import fs from 'node:fs'
import zlib from 'node:zlib'
import { readCompleteLines, sha256, statOrNull } from '../fsutil.js'
import type { GitCache } from '../git.js'
import type { Paths } from '../paths.js'
import {
  RedactionTally,
  isProductionDataCommand,
  maskQueryLiterals,
  productionMarkers,
  productionPlaceholder,
} from '../redact.js'
import { SYNC_SETTINGS } from '../settings.js'
import type { ExportResult, ExportOptions } from './claude-code.js'
import { FileResolver, extractPaths, type FileCandidate } from './files.js'
import {
  SEGMENT_FORMAT,
  type MirrorWriter,
  type SegmentHeader,
} from './mirror.js'
import type { ExportState, FileState } from './state.js'

/** Per-batch working state handed to a source's trim function. */
export interface LineContext {
  tally: RedactionTally
  candidates: FileCandidate[]
  skipped: Record<string, number>
  markers: Set<string>
  productionSeen: boolean
  /** The config's productionCommands. */
  productionTriggers: readonly string[]
  firstTs: string | null
  lastTs: string | null
  cwd: string | null
  home: string
  /** Source-specific state persisted between runs (FileState.extra). */
  extra: Record<string, unknown>
}

export interface LineSourceFile {
  source: string
  sourceConversationId: string
  file: string
  fileKind: string
  /** Key in the export state; stable even if the file moves. */
  stateKey: string
}

export interface LineSourceSpec {
  /** Trim and redact one record; null leaves it out of the mirror. */
  trim(
    rec: Record<string, unknown>,
    line: number,
    ctx: LineContext,
  ): Record<string, unknown> | null
  /** Extra file candidates, such as an agent's own artifact folder. */
  scan?(
    f: LineSourceFile,
    window: { start: number; end: number },
    ctx: LineContext,
  ): FileCandidate[]
  /** meta.json content; the working directory is in state.extra.cwd. */
  meta(f: LineSourceFile, state: FileState): Record<string, unknown>
}

export function skip(ctx: LineContext, kind: string): null {
  ctx.skipped[kind] = (ctx.skipped[kind] ?? 0) + 1
  return null
}

export function noteTimestamp(ctx: LineContext, ts: unknown): void {
  if (typeof ts !== 'string' || !ts) {
    return
  }
  if (!ctx.firstTs || ts < ctx.firstTs) {
    ctx.firstTs = ts
  }
  if (!ctx.lastTs || ts > ctx.lastTs) {
    ctx.lastTs = ts
  }
}

/**
 * Production check for a tool call whose input and output arrive together
 * (Codex items) or in order (Antigravity steps). Returns the masked command
 * and whether the output must be replaced.
 */
export function productionCheck(
  ctx: LineContext,
  command: string | null,
  inputText: string,
): { production: boolean; command: string | null } {
  const queries = isProductionDataCommand(command, ctx.productionTriggers)
  const readsBack = [...ctx.markers].some((m) => inputText.includes(m))
  if (!queries && !readsBack) {
    return { production: false, command }
  }
  ctx.productionSeen = true
  if (command) {
    for (const p of extractPaths(command, ctx.home)) {
      ctx.markers.add(p)
    }
  }
  return {
    production: true,
    command:
      queries && command ? maskQueryLiterals(command, ctx.tally) : command,
  }
}

/** Replace a production call's output, remembering where that output went. */
export function redactProductionOutput(
  ctx: LineContext,
  command: string | null,
  output: string,
): string {
  for (const m of productionMarkers(command ?? '', output)) {
    ctx.markers.add(m)
  }
  ctx.tally.add('production_data')
  return productionPlaceholder(output)
}

function emptyState(f: LineSourceFile): FileState {
  return {
    source: f.source,
    sourceConversationId: f.sourceConversationId,
    size: 0,
    mtimeMs: 0,
    offset: 0,
    line: 0,
    prefixLen: 0,
    prefixSha: null,
    generation: 1,
    productionCalls: [],
    firstTs: null,
    lastTs: null,
    files: {},
  }
}

interface NewLines {
  lines: Array<{ text: string; line: number }>
  /** Byte offset reached, for plain files read incrementally. */
  offset: number
  totalLines: number
  prefixLen: number
  prefixSha: string | null
  rewritten: boolean
}

/** New lines since the last run, from a plain file by offset or a compressed one by line count. */
function readNewLines(f: LineSourceFile, fs0: FileState): NewLines {
  const compressed = f.file.endsWith('.zst')
  const samePath = fs0.path === f.file
  if (!compressed && (samePath || fs0.line === 0)) {
    const start = samePath ? fs0.offset : 0
    const current =
      fs0.offset > 0 && samePath ? prefixOfFile(f.file, fs0.prefixLen) : null
    const rewritten = samePath && fs0.offset > 0 && current !== fs0.prefixSha
    const from = rewritten ? 0 : start
    const out: NewLines['lines'] = []
    let line = rewritten ? 0 : fs0.line
    let offset = from
    for (;;) {
      const chunk = readCompleteLines(
        f.file,
        offset,
        SYNC_SETTINGS.batchMaxBytes,
      )
      if (chunk.lines.length === 0) {
        break
      }
      for (const l of chunk.lines) {
        out.push({ text: l.text, line })
        line += 1
      }
      offset = chunk.end
    }
    const prefixLen = Math.min(offset, 65536)
    return {
      lines: out,
      offset,
      totalLines: line,
      prefixLen,
      prefixSha: prefixOfFile(f.file, prefixLen),
      rewritten,
    }
  }
  // Compressed, or the file moved: read it whole and skip what was exported.
  const raw = fs.readFileSync(f.file)
  const buf = compressed ? zlib.zstdDecompressSync(raw) : raw
  const end = buf.lastIndexOf(0x0a) + 1
  const body = buf.subarray(0, end)
  const rewritten =
    fs0.line > 0 && sha256(body.subarray(0, fs0.prefixLen)) !== fs0.prefixSha
  const skipLines = rewritten ? 0 : fs0.line
  const all = body.toString('utf8').split('\n')
  all.pop()
  const prefixLen = Math.min(end, 65536)
  return {
    lines: all
      .slice(skipLines)
      .map((text, i) => ({ text, line: skipLines + i })),
    offset: compressed ? 0 : end,
    totalLines: all.length,
    prefixLen,
    prefixSha: sha256(body.subarray(0, prefixLen)),
    rewritten,
  }
}

function prefixOfFile(file: string, len: number): string | null {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(len)
      const n = fs.readSync(fd, buf, 0, len, 0)
      return sha256(buf.subarray(0, n))
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

/** Export one line-based source (Codex rollouts, Antigravity transcripts). */
export function exportLineSource(
  files: LineSourceFile[],
  spec: LineSourceSpec,
  paths: Paths,
  state: ExportState,
  mirror: MirrorWriter,
  git: GitCache,
  opts: ExportOptions,
  save: () => void,
): ExportResult {
  const result: ExportResult = {
    transcripts: 0,
    changed: 0,
    lines: 0,
    skipped: 0,
    redactions: 0,
    files: 0,
    errors: [],
  }
  const resolver = new FileResolver(git, mirror)
  const now = Date.now()
  for (const f of files) {
    if (opts.sessionId && f.sourceConversationId !== opts.sessionId) {
      continue
    }
    result.transcripts += 1
    const st = statOrNull(f.file)
    if (!st) {
      continue
    }
    let fs0 = state.files[f.stateKey] ?? emptyState(f)
    const unchanged =
      fs0.path === f.file && st.size === fs0.size && st.mtimeMs === fs0.mtimeMs
    const inGrace =
      fs0.lastTs !== null &&
      now - Date.parse(fs0.lastTs) < SYNC_SETTINGS.scanGraceMs
    if (unchanged && !inGrace) {
      if (fs0.line > 0) {
        mirror.writeMeta(f.source, f.sourceConversationId, spec.meta(f, fs0))
      }
      continue
    }
    if (opts.limit !== undefined && result.changed >= opts.limit) {
      break
    }
    result.changed += 1

    // As in exportClaude: one failing transcript mustn't stop the rest.
    try {
      let read: NewLines
      try {
        read = readNewLines(f, fs0)
      } catch (err) {
        opts.log?.(
          `skipped ${f.file}: ${err instanceof Error ? err.message : String(err)}`,
        )
        continue
      }
      if (read.rewritten) {
        opts.log?.(`rewritten, re-exporting: ${f.file}`)
        fs0 = { ...emptyState(f), generation: fs0.generation + 1 }
      }

      let cwd: string | null = null
      const batches: Array<NewLines['lines']> = []
      let size = 0
      let batch: NewLines['lines'] = []
      for (const l of read.lines) {
        batch.push(l)
        size += l.text.length
        if (size > SYNC_SETTINGS.batchMaxBytes) {
          batches.push(batch)
          batch = []
          size = 0
        }
      }
      batches.push(batch)

      for (const lines of batches) {
        const ctx: LineContext = {
          tally: new RedactionTally(),
          candidates: [],
          skipped: {},
          markers: new Set(fs0.productionMarkers ?? []),
          productionSeen: false,
          productionTriggers: opts.productionCommands ?? [],
          firstTs: fs0.firstTs,
          lastTs: fs0.lastTs,
          cwd: null,
          home: paths.home,
          extra: { ...(fs0.extra ?? {}) },
        }
        const records: unknown[] = []
        for (const l of lines) {
          if (!l.text.trim()) {
            continue
          }
          try {
            const out = spec.trim(
              JSON.parse(l.text) as Record<string, unknown>,
              l.line,
              ctx,
            )
            if (out) {
              out._ah = { line: l.line }
              records.push(out)
            }
          } catch {
            skip(ctx, 'unparseable')
          }
        }
        cwd = cwd ?? ctx.cwd
        const window = {
          start: (ctx.firstTs ? Date.parse(ctx.firstTs) : now) - 60_000,
          end:
            (ctx.lastTs ? Date.parse(ctx.lastTs) : now) +
            SYNC_SETTINGS.scanGraceMs,
        }
        if (spec.scan) {
          ctx.candidates.push(...spec.scan(f, window, ctx))
        }
        const productionSeen = Boolean(fs0.productionSeen) || ctx.productionSeen
        const fileRecords = resolver.resolve(
          ctx.candidates,
          window,
          fs0.files,
          ctx.tally,
          productionSeen,
        )
        records.push(...fileRecords)
        const startLine = lines[0]?.line ?? read.totalLines
        const endLine = lines.length
          ? (lines[lines.length - 1]?.line ?? 0) + 1
          : read.totalLines
        if (records.length > 0) {
          const header: SegmentHeader = {
            type: '_ah.segment',
            format: SEGMENT_FORMAT,
            source: f.source,
            source_conversation_id: f.sourceConversationId,
            file_kind: f.fileKind,
            generation: fs0.generation,
            start_line: startLine,
            end_line: endLine,
            start_byte: 0,
            end_byte: read.offset,
            exported_at: new Date().toISOString(),
            skipped: ctx.skipped,
            redactions: ctx.tally.count,
          }
          mirror.writeSegment(header, records)
        }
        result.lines += lines.length
        result.skipped += Object.values(ctx.skipped).reduce((a, b) => a + b, 0)
        result.redactions += ctx.tally.count
        result.files += fileRecords.length
        fs0 = {
          ...fs0,
          line: endLine,
          productionSeen,
          productionMarkers: [...ctx.markers].slice(-500),
          firstTs: ctx.firstTs,
          lastTs: ctx.lastTs,
          extra: ctx.extra,
        }
      }
      fs0 = {
        ...fs0,
        path: f.file,
        size: st.size,
        mtimeMs: st.mtimeMs,
        offset: read.offset,
        line: read.totalLines,
        prefixLen: read.prefixLen,
        prefixSha: read.prefixSha,
        extra: { ...fs0.extra, cwd: cwd ?? fs0.extra?.cwd ?? null },
      }
      state.files[f.stateKey] = fs0
      save()
      mirror.writeMeta(f.source, f.sourceConversationId, spec.meta(f, fs0))
    } catch (err) {
      result.errors.push(
        `${f.file}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return result
}

/** Shared header for meta.json. */
export function baseMeta(
  f: LineSourceFile,
  fs0: FileState,
): Record<string, unknown> {
  return {
    format: SEGMENT_FORMAT,
    source: f.source,
    source_conversation_id: f.sourceConversationId,
    generation: fs0.generation,
    source_path: f.file,
    first_event_at: fs0.firstTs,
    last_event_at: fs0.lastTs,
  }
}
