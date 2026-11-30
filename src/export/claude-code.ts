import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  hashPrefix,
  listDir,
  readCompleteLines,
  readJson,
  statOrNull,
} from '../fsutil.js'
import type { GitCache } from '../git.js'
import type { Paths } from '../paths.js'
import {
  RedactionTally,
  isProductionDataCommand,
  maskQueryLiterals,
  productionMarkers,
  productionPlaceholder,
  redactDeep,
} from '../redact.js'
import { SYNC_SETTINGS } from '../settings.js'
import {
  omitBinaryDeep,
  preview,
  previewStringsDeep,
  truncateStringsDeep,
} from '../text.js'
import {
  FileResolver,
  changedFiles,
  extractPaths,
  scanFolder,
  type FileCandidate,
} from './files.js'
import {
  SEGMENT_FORMAT,
  type MirrorWriter,
  type SegmentHeader,
} from './mirror.js'
import type { ExportState, FileState } from './state.js'

export const SOURCE = 'claude_code'

/** Records left out of the mirror: they repeat the transcript or are internal. */
const DROP_TYPES = new Set([
  'api-request',
  'api-request-blob',
  'api-request-shape',
])

/** Attachment types that are injected boilerplate (tool lists, reminders). */
const DROP_ATTACHMENTS = new Set([
  'deferred_tools_record',
  'deferred_tools_delta',
  'mcp_instructions_delta',
  'skill_listing',
  'agent_listing_delta',
  'silent_turn_reminder',
  'total_tokens_reminder',
  'batching_reminder_sent',
  'critical_system_reminder',
  'credential_org',
  'date',
  'model',
  'auto_mode',
  'auto_mode_exit',
  'command_permissions',
  'prompt_snapshot',
  'environment',
  'remote_session_change',
])

/** Tools whose output can carry data read from somewhere else. */
function returnsContent(name: string): boolean {
  if (name.startsWith('mcp__')) {
    return !name.startsWith('mcp__ccd_')
  }
  return [
    'Bash',
    'Read',
    'Grep',
    'Glob',
    'BashOutput',
    'TaskOutput',
    'NotebookRead',
  ].includes(name)
}

const FILE_TOOLS: Record<string, FileCandidate['action']> = {
  Write: 'write',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Read: 'read',
}

export interface ClaudeTranscript {
  kind: 'main' | 'subagent'
  sessionId: string
  agentId: string | null
  sourceConversationId: string
  file: string
  projectDirName: string
  meta: Record<string, unknown> | null
}

/** Main transcripts first, so parents exist before their subagents. */
export function discoverClaude(paths: Paths): ClaudeTranscript[] {
  const main: ClaudeTranscript[] = []
  const subs: ClaudeTranscript[] = []
  for (const projectDirName of listDir(paths.claudeProjectsDir)) {
    const projectDir = path.join(paths.claudeProjectsDir, projectDirName)
    for (const entry of listDir(projectDir)) {
      const full = path.join(projectDir, entry)
      if (entry.endsWith('.jsonl')) {
        const sessionId = entry.slice(0, -'.jsonl'.length)
        main.push({
          kind: 'main',
          sessionId,
          agentId: null,
          sourceConversationId: sessionId,
          file: full,
          projectDirName,
          meta: null,
        })
        continue
      }
      const subDir = path.join(full, 'subagents')
      for (const sub of listDir(subDir)) {
        if (!sub.startsWith('agent-') || !sub.endsWith('.jsonl')) {
          continue
        }
        const agentId = sub.slice('agent-'.length, -'.jsonl'.length)
        subs.push({
          kind: 'subagent',
          sessionId: entry,
          agentId,
          sourceConversationId: `${entry}/${agentId}`,
          file: path.join(subDir, sub),
          projectDirName,
          meta: readJson(path.join(subDir, `agent-${agentId}.meta.json`)),
        })
      }
    }
  }
  return [...main, ...subs]
}

export interface DesktopSession {
  local_id: string
  title: string | null
  title_source: string | null
  archived: boolean
  created_at: string | null
  last_activity_at: string | null
  branch: string | null
  worktree_name: string | null
  model: string | null
  effort: string | null
}

/** Claude Desktop's Code-tab records, keyed by CLI session id. */
export function loadDesktopSessions(paths: Paths): Map<string, DesktopSession> {
  const map = new Map<string, DesktopSession>()
  for (const a of listDir(paths.claudeDesktopSessionsDir)) {
    for (const b of listDir(path.join(paths.claudeDesktopSessionsDir, a))) {
      const dir = path.join(paths.claudeDesktopSessionsDir, a, b)
      for (const f of listDir(dir)) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) {
          continue
        }
        const d = readJson<Record<string, unknown>>(path.join(dir, f))
        const cli = d?.cliSessionId
        if (typeof cli !== 'string') {
          continue
        }
        const ms = (v: unknown) =>
          typeof v === 'number' ? new Date(v).toISOString() : null
        const str = (v: unknown) => (typeof v === 'string' ? v : null)
        map.set(cli, {
          local_id: String(d?.sessionId ?? f.slice(0, -5)),
          title: str(d?.title),
          title_source: str(d?.titleSource),
          archived: d?.isArchived === true,
          created_at: ms(d?.createdAt),
          last_activity_at: ms(d?.lastActivityAt),
          branch: str(d?.branch),
          worktree_name: str(d?.worktreeName),
          model: str(d?.model),
          effort: str(d?.effort),
        })
      }
    }
  }
  return map
}

interface Rec {
  type?: string
  uuid?: string
  timestamp?: string
  cwd?: string
  gitBranch?: string
  isMeta?: boolean
  message?: { content?: unknown; model?: string }
  toolUseResult?: unknown
  attachment?: {
    type?: string
    content?: { file?: { filePath?: string } }
  } & Record<string, unknown>
  [k: string]: unknown
}

interface BatchContext {
  production: Set<string>
  /** Commands of open production calls, to find where their output went. */
  productionCommands: Map<string, string>
  markers: Set<string>
  productionSeen: boolean
  /** The config's productionCommands. */
  productionTriggers: readonly string[]
  tally: RedactionTally
  candidates: FileCandidate[]
  skipped: Record<string, number>
  firstTs: string | null
  lastTs: string | null
  cwd: string | null
  home: string
}

function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        b && typeof b === 'object' && (b as { type?: string }).type === 'text'
          ? String((b as { text?: unknown }).text ?? '')
          : '',
      )
      .join('\n')
  }
  return ''
}

/** Trim and redact one record for the mirror. Returns null to leave it out. */
export function trimClaudeRecord(
  rec: Rec,
  line: number,
  ctx: BatchContext,
): Rec | null {
  const type = rec.type ?? 'unknown'
  if (DROP_TYPES.has(type)) {
    ctx.skipped[type] = (ctx.skipped[type] ?? 0) + 1
    return null
  }
  if (
    type === 'attachment' &&
    DROP_ATTACHMENTS.has(rec.attachment?.type ?? '')
  ) {
    const k = `attachment:${rec.attachment?.type}`
    ctx.skipped[k] = (ctx.skipped[k] ?? 0) + 1
    return null
  }
  if (rec.timestamp) {
    if (!ctx.firstTs || rec.timestamp < ctx.firstTs) {
      ctx.firstTs = rec.timestamp
    }
    if (!ctx.lastTs || rec.timestamp > ctx.lastTs) {
      ctx.lastTs = rec.timestamp
    }
  }
  if (rec.cwd && !ctx.cwd) {
    ctx.cwd = rec.cwd
  }

  omitBinaryDeep(rec)
  delete rec.wireToolInputs
  delete rec.wireIngestContext

  const content = rec.message?.content
  if (type === 'assistant' && Array.isArray(content)) {
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_use') {
        continue
      }
      const name = String(block.name ?? '')
      const input = (block.input ?? {}) as Record<string, unknown>
      const inputText = JSON.stringify(input)
      const readsProductionOutput =
        returnsContent(name) &&
        [...ctx.markers].some((m) => inputText.includes(m))
      const queriesProduction =
        name === 'Bash' &&
        isProductionDataCommand(
          String(input.command ?? ''),
          ctx.productionTriggers,
        )
      if (queriesProduction || readsProductionOutput) {
        ctx.production.add(String(block.id))
        ctx.productionCommands.set(
          String(block.id),
          String(input.command ?? ''),
        )
        ctx.productionSeen = true
        for (const p of extractPaths(String(input.command ?? ''), ctx.home)) {
          ctx.markers.add(p)
        }
      }
      if (queriesProduction && typeof input.command === 'string') {
        input.command = maskQueryLiterals(input.command, ctx.tally)
      }
      const action = FILE_TOOLS[name]
      const filePath = input.file_path ?? input.notebook_path
      if (action && typeof filePath === 'string') {
        ctx.candidates.push({
          path: filePath,
          action,
          detectedBy: 'tool_call',
          eventUuid: rec.uuid ?? null,
          ts: rec.timestamp ?? null,
        })
      }
      if (name === 'Bash' && typeof input.command === 'string') {
        for (const p of extractPaths(input.command, ctx.home)) {
          ctx.candidates.push({
            path: p,
            action: 'mention',
            detectedBy: 'mention',
            eventUuid: rec.uuid ?? null,
            ts: rec.timestamp ?? null,
          })
        }
      }
      block.input = truncateStringsDeep(
        input,
        SYNC_SETTINGS.toolInputStringMaxBytes,
      ).value
    }
    for (const p of extractPaths(textOf(content), ctx.home)) {
      ctx.candidates.push({
        path: p,
        action: 'mention',
        detectedBy: 'mention',
        eventUuid: rec.uuid ?? null,
        ts: rec.timestamp ?? null,
      })
    }
  }

  if (type === 'user' && !rec.isMeta) {
    for (const p of extractPaths(textOf(content), ctx.home)) {
      ctx.candidates.push({
        path: p,
        action: 'mention',
        detectedBy: 'mention',
        eventUuid: rec.uuid ?? null,
        ts: rec.timestamp ?? null,
      })
    }
  }

  if (type === 'user' && Array.isArray(content)) {
    let productionResult = false
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_result') {
        continue
      }
      const id = String(block.tool_use_id ?? '')
      const original = textOf(block.content)
      if (ctx.production.has(id)) {
        ctx.production.delete(id)
        const resultText = `${original}\n${JSON.stringify(rec.toolUseResult ?? '')}`
        for (const m of productionMarkers(
          ctx.productionCommands.get(id) ?? '',
          resultText,
        )) {
          ctx.markers.add(m)
        }
        ctx.productionCommands.delete(id)
        productionResult = true
        block.content = productionPlaceholder(original)
        block._ah_redacted = 'production_data'
        block._ah_bytes = Buffer.byteLength(original)
        ctx.tally.add('production_data')
        continue
      }
      for (const p of extractPaths(original, ctx.home)) {
        ctx.candidates.push({
          path: p,
          action: 'mention',
          detectedBy: 'mention',
          eventUuid: rec.uuid ?? null,
          ts: rec.timestamp ?? null,
        })
      }
      const pv = preview(
        original,
        SYNC_SETTINGS.toolOutputHeadBytes,
        SYNC_SETTINGS.toolOutputTailBytes,
      )
      block._ah_bytes = pv.bytes
      if (pv.truncated) {
        block._ah_truncated = true
        block.content = pv.text
      }
    }
    if (rec.toolUseResult !== undefined) {
      rec.toolUseResult = productionResult
        ? { _ah_redacted: 'production_data' }
        : previewStringsDeep(
            rec.toolUseResult,
            SYNC_SETTINGS.toolOutputHeadBytes,
            SYNC_SETTINGS.toolOutputTailBytes,
          )
    }
  }

  if (type === 'attachment' && rec.attachment) {
    const filePath = rec.attachment.content?.file?.filePath
    if (rec.attachment.type === 'file' && typeof filePath === 'string') {
      ctx.candidates.push({
        path: filePath,
        action: 'read',
        detectedBy: 'tool_call',
        eventUuid: rec.uuid ?? null,
        ts: rec.timestamp ?? null,
      })
    }
    rec.attachment = previewStringsDeep(rec.attachment, 2048, 512)
  }
  if (type === 'system') {
    Object.assign(
      rec,
      previewStringsDeep(
        { ...rec },
        SYNC_SETTINGS.toolOutputHeadBytes,
        SYNC_SETTINGS.toolOutputTailBytes,
      ),
    )
  }

  const clean = redactDeep(rec, ctx.tally)
  clean._ah = { line }
  return clean
}

function emptyState(t: ClaudeTranscript): FileState {
  return {
    source: SOURCE,
    sourceConversationId: t.sourceConversationId,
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

export interface ExportResult {
  transcripts: number
  changed: number
  lines: number
  skipped: number
  redactions: number
  files: number
  /** Transcripts that failed, with why. They're retried on the next run. */
  errors: string[]
}

export interface ExportOptions {
  sessionId?: string
  /** Stop after this many changed transcripts (for trial runs). */
  limit?: number
  log?: (line: string) => void
  /** Text that marks a shell command as reading production data. */
  productionCommands?: readonly string[]
}

/** Export new Claude Code transcript lines and files to this Mac's mirror folder. */
export function exportClaude(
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
  const desktop = loadDesktopSessions(paths)
  const resolver = new FileResolver(git, mirror)
  const uid = os.userInfo().uid
  const now = Date.now()

  for (const t of discoverClaude(paths)) {
    if (opts.sessionId && t.sessionId !== opts.sessionId) {
      continue
    }
    result.transcripts += 1
    const st = statOrNull(t.file)
    if (!st) {
      continue
    }
    let fs0 = state.files[t.file] ?? emptyState(t)

    const prefixSha = fs0.offset > 0 ? hashPrefix(t.file, fs0.prefixLen) : null
    if (
      fs0.offset > 0 &&
      (st.size < fs0.offset || prefixSha !== fs0.prefixSha)
    ) {
      opts.log?.(`rewritten, re-exporting: ${t.file}`)
      fs0 = { ...emptyState(t), generation: fs0.generation + 1 }
    }
    const hasNewBytes = st.size > fs0.offset
    const inGrace =
      fs0.lastTs !== null &&
      now - Date.parse(fs0.lastTs) < SYNC_SETTINGS.scanGraceMs
    if (!hasNewBytes && !inGrace) {
      writeClaudeMeta(t, fs0, desktop, git, mirror)
      continue
    }
    if (opts.limit !== undefined && result.changed >= opts.limit) {
      break
    }
    result.changed += 1

    // One transcript that fails (an unreadable file, say) mustn't stop the
    // rest. Its state is saved only after each segment is written, so the
    // next run picks up where it stopped.
    try {
      let offset = fs0.offset
      let line = fs0.line
      do {
        const chunk = readCompleteLines(
          t.file,
          offset,
          SYNC_SETTINGS.batchMaxBytes,
        )
        const ctx: BatchContext = {
          production: new Set(fs0.productionCalls),
          productionCommands: new Map(),
          markers: new Set(fs0.productionMarkers ?? []),
          productionSeen: false,
          productionTriggers: opts.productionCommands ?? [],
          tally: new RedactionTally(),
          candidates: [],
          skipped: {},
          firstTs: fs0.firstTs,
          lastTs: fs0.lastTs,
          cwd: null,
          home: paths.home,
        }
        const records: unknown[] = []
        const startLine = line
        const startByte = offset
        for (const l of chunk.lines) {
          if (l.text.trim()) {
            try {
              const out = trimClaudeRecord(JSON.parse(l.text) as Rec, line, ctx)
              if (out) {
                records.push(out)
              }
            } catch {
              ctx.skipped.unparseable = (ctx.skipped.unparseable ?? 0) + 1
            }
          }
          line += 1
        }
        offset = chunk.end

        // Files: from this batch's records, plus scans of folders only this session used.
        const window = {
          start: (ctx.firstTs ? Date.parse(ctx.firstTs) : now) - 60_000,
          end:
            (ctx.lastTs ? Date.parse(ctx.lastTs) : now) +
            SYNC_SETTINGS.scanGraceMs,
        }
        if (t.kind === 'main') {
          const scratch = path.join(
            '/private/tmp',
            `claude-${uid}`,
            t.projectDirName,
            t.sessionId,
            'scratchpad',
          )
          ctx.candidates.push(...scanFolder(scratch, window))
        }
        // A Claude worktree belongs to one session, so its untracked files are that session's output.
        const repo = git.repoFor(ctx.cwd ?? firstCwd(t.file))
        if (repo?.worktreeName && fs.existsSync(repo.root)) {
          ctx.candidates.push(
            ...changedFiles(git.untrackedFiles(repo.root), window),
          )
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

        if (records.length > 0) {
          const header: SegmentHeader = {
            type: '_ah.segment',
            format: SEGMENT_FORMAT,
            source: SOURCE,
            source_conversation_id: t.sourceConversationId,
            file_kind: t.kind === 'main' ? 'transcript' : 'subagent_transcript',
            generation: fs0.generation,
            start_line: startLine,
            end_line: line,
            start_byte: startByte,
            end_byte: offset,
            exported_at: new Date().toISOString(),
            skipped: ctx.skipped,
            redactions: ctx.tally.count,
          }
          mirror.writeSegment(header, records)
        }
        result.lines += line - startLine
        result.skipped += Object.values(ctx.skipped).reduce((a, b) => a + b, 0)
        result.redactions += ctx.tally.count
        result.files += fileRecords.length

        fs0 = {
          ...fs0,
          size: st.size,
          mtimeMs: st.mtimeMs,
          offset,
          line,
          prefixLen: Math.min(offset, 65536),
          prefixSha: hashPrefix(t.file, Math.min(offset, 65536)),
          productionCalls: [...ctx.production],
          productionSeen,
          productionMarkers: [...ctx.markers].slice(-500),
          firstTs: ctx.firstTs,
          lastTs: ctx.lastTs,
        }
        state.files[t.file] = fs0
        save()
        if (chunk.lines.length === 0) {
          break
        }
      } while (offset < st.size)

      writeClaudeMeta(t, fs0, desktop, git, mirror)
    } catch (err) {
      result.errors.push(
        `${t.file}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return result
}

function writeClaudeMeta(
  t: ClaudeTranscript,
  fs0: FileState,
  desktop: Map<string, DesktopSession>,
  git: GitCache,
  mirror: MirrorWriter,
): void {
  if (fs0.offset === 0) {
    return
  }
  const cwd = firstCwd(t.file)
  const repo = git.repoFor(cwd)
  const d = t.kind === 'main' ? (desktop.get(t.sessionId) ?? null) : null
  mirror.writeMeta(SOURCE, t.sourceConversationId, {
    format: SEGMENT_FORMAT,
    source: SOURCE,
    source_conversation_id: t.sourceConversationId,
    kind: t.kind,
    parent_source_conversation_id: t.kind === 'subagent' ? t.sessionId : null,
    spawned_by_tool_call_id: (t.meta?.toolUseId as string | undefined) ?? null,
    agent_type: (t.meta?.agentType as string | undefined) ?? null,
    description: (t.meta?.description as string | undefined) ?? null,
    model: (t.meta?.model as string | undefined) ?? d?.model ?? null,
    cwd,
    project: repo
      ? {
          slug: repo.slug,
          remote: repo.remote,
          root: repo.root,
          is_worktree: repo.isWorktree,
          worktree_name: repo.worktreeName,
        }
      : null,
    desktop: d,
    generation: fs0.generation,
    source_path: t.file,
    first_event_at: fs0.firstTs,
    last_event_at: fs0.lastTs,
  })
}

const cwdCache = new Map<string, string | null>()

function firstCwd(file: string): string | null {
  if (cwdCache.has(file)) {
    return cwdCache.get(file) ?? null
  }
  let cwd: string | null = null
  const chunk = readCompleteLines(file, 0, 256 * 1024)
  for (const l of chunk.lines) {
    const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(l.text)
    if (m?.[1]) {
      cwd = JSON.parse(`"${m[1]}"`) as string
      break
    }
  }
  cwdCache.set(file, cwd)
  return cwd
}
