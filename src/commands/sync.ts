import fs from 'node:fs'
import path from 'node:path'
import { exportAntigravity } from '../export/antigravity.js'
import {
  importChatGPT,
  readChatGPTExport,
  type ChatGPTImportResult,
} from '../export/chatgpt.js'
import { exportClaude, type ExportResult } from '../export/claude-code.js'
import { loadConfig } from '../config.js'
import { exportCodex } from '../export/codex.js'
import { MirrorWriter } from '../export/mirror.js'
import { loadExportState, saveExportState } from '../export/state.js'
import { GitCache } from '../git.js'
import { requestICloudDownloads } from '../icloud.js'
import { openIndex } from '../index/db.js'
import { embedPending, embeddingsAvailable } from '../index/embed.js'
import { ingestMirror, type IndexResult } from '../index/ingest.js'
import { loadMachine, machineInfo, machineMirrorDir } from '../machine.js'
import { resolvePaths, type Paths } from '../paths.js'

export const SOURCES = ['claude_code', 'codex', 'antigravity'] as const

const MIRROR_README = `# Agent History

This folder holds agent conversations (Claude Code, Codex, Antigravity)
exported by each Mac under machines/. Files here are written once and never
changed; each Mac writes only to its own folder. Don't edit them.

Search them on any Mac with the agent-history skill or CLI. To add another
Mac:

    git clone https://github.com/maccman/agent-history.git ~/repos/agent-history
    ~/repos/agent-history/scripts/setup-mac.sh

config.json, if present, holds settings every Mac shares (see the repo's
docs/design.md).

Each Mac keeps its own search index in
~/Library/Application Support/agent-history, outside iCloud.
`

/** A note in the mirror saying what the folder is and how to add a Mac. */
function writeMirrorReadme(paths: Paths): void {
  const file = path.join(paths.mirrorRoot, 'README.md')
  try {
    if (fs.readFileSync(file, 'utf8') === MIRROR_README) {
      return
    }
  } catch {
    // not written yet
  }
  fs.mkdirSync(paths.mirrorRoot, { recursive: true })
  fs.writeFileSync(file, MIRROR_README)
}

export interface ExportCommandOptions {
  source?: string
  session?: string
  limit?: number
  dryRun?: boolean
  verbose?: boolean
}

function checkMirror(paths: Paths): void {
  const parent = paths.mirrorRoot.split('/').slice(0, -1).join('/')
  if (!fs.existsSync(parent)) {
    throw new Error(
      `The mirror's parent folder doesn't exist: ${parent}. Turn on iCloud Drive, or set AGENT_HISTORY_MIRROR.`,
    )
  }
}

export function runExport(
  opts: ExportCommandOptions,
  paths = resolvePaths(),
): ExportResult & {
  bySource: Record<string, ExportResult>
  mirror: MirrorWriter['stats']
} {
  checkMirror(paths)
  // Read before anything is written: a bad config stops the export.
  const config = loadConfig(paths)
  const identity = loadMachine(paths)
  const mirror = new MirrorWriter(
    machineMirrorDir(paths, identity),
    paths.tmpDir,
    opts.dryRun,
  )
  mirror.writeMachine(machineInfo(identity, paths))
  if (!opts.dryRun) {
    writeMirrorReadme(paths)
  }
  const state = loadExportState(paths)
  const save = () => {
    if (!opts.dryRun) {
      saveExportState(paths, state)
    }
  }
  if (
    opts.source &&
    !SOURCES.includes(opts.source as (typeof SOURCES)[number])
  ) {
    throw new Error(
      `Unknown source "${opts.source}". Use one of: ${SOURCES.join(', ')}.`,
    )
  }
  const git = new GitCache(`${paths.stateDir}/git-cache.json`)
  const exportOpts = {
    sessionId: opts.session,
    limit: opts.limit,
    log: opts.verbose ? (l: string) => console.error(l) : undefined,
    productionCommands: config.productionCommands,
  }
  const exporters = {
    claude_code: exportClaude,
    codex: exportCodex,
    antigravity: exportAntigravity,
  }
  const total: ExportResult = {
    transcripts: 0,
    changed: 0,
    lines: 0,
    skipped: 0,
    redactions: 0,
    files: 0,
    errors: [],
  }
  const bySource: Record<string, ExportResult> = {}
  for (const source of SOURCES) {
    if (opts.source && opts.source !== source) {
      continue
    }
    const r = exporters[source](paths, state, mirror, git, exportOpts, save)
    bySource[source] = r
    for (const k of [
      'transcripts',
      'changed',
      'lines',
      'skipped',
      'redactions',
      'files',
    ] as const) {
      total[k] += r[k]
    }
    total.errors.push(...r.errors)
  }
  if (!opts.dryRun) {
    git.save()
  }
  return { ...total, bySource, mirror: mirror.stats }
}

export function runIndex(
  opts: { rebuild?: boolean; verbose?: boolean },
  paths = resolvePaths(),
): IndexResult {
  // Other Macs' new files may still be only in iCloud; start them all
  // downloading before the index reads them one by one.
  requestICloudDownloads(path.join(paths.mirrorRoot, 'machines'))
  const { db } = openIndex(paths.indexPath, { rebuild: opts.rebuild })
  try {
    return ingestMirror(
      db,
      paths,
      opts.verbose ? (l) => console.error(l) : undefined,
    )
  } finally {
    db.close()
  }
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function printExport(r: ReturnType<typeof runExport>): void {
  const per = Object.entries(r.bySource)
    .map(([k, v]) => `${k} ${v.changed}/${v.transcripts}`)
    .join(', ')
  console.log(
    `export: ${per} changed; ${r.lines} lines, ${r.skipped} records left out, ` +
      `${r.redactions} redactions, ${r.files} file references; wrote ${r.mirror.segments} segments ` +
      `(${mb(r.mirror.segmentBytes)}) and ${r.mirror.files} files (${mb(r.mirror.fileBytes)})`,
  )
  printExportErrors(r)
}

/** Transcripts that failed to export; the rest were exported, and these are retried next run. */
function printExportErrors(r: { errors: string[] }): void {
  for (const e of r.errors.slice(0, 10)) {
    console.error(`  error: ${e}`)
  }
  if (r.errors.length > 10) {
    console.error(`  …and ${r.errors.length - 10} more`)
  }
}

export function printIndex(r: IndexResult): void {
  console.log(
    `index: ${r.segments} new segments from ${r.machines} machines, ${r.events} events, ${r.patches} tool results, ` +
      `${r.files} files, ${r.links} links${r.pending ? `, ${r.pending} segments not readable yet` : ''}`,
  )
  for (const e of r.errors.slice(0, 10)) {
    console.error(`  error: ${e}`)
  }
}

/** One sync at a time per Mac: the schedule and the Claude Code hook can overlap. */
function acquireLock(paths: Paths): (() => void) | null {
  const lock = `${paths.stateDir}/sync.lock`
  fs.mkdirSync(paths.stateDir, { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx')
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)
      return () => fs.rmSync(lock, { force: true })
    } catch {
      const pid = Number(fs.readFileSync(lock, 'utf8').trim())
      let alive: boolean
      try {
        process.kill(pid, 0)
        alive = true
      } catch {
        alive = false
      }
      if (alive) {
        return null
      }
      fs.rmSync(lock, { force: true })
    }
  }
  return null
}

/**
 * Run a command that writes the mirror or the index under the sync lock.
 * Without it, a manual export racing the hook's sync writes the same lines
 * twice.
 */
export async function withSyncLock<T>(
  fn: () => T | Promise<T>,
  paths = resolvePaths(),
): Promise<T> {
  const release = acquireLock(paths)
  if (!release) {
    throw new Error(
      'Another sync is running on this Mac; try again when it finishes.',
    )
  }
  try {
    return await fn()
  } finally {
    release()
  }
}

export async function runEmbed(
  opts: { limit?: number; verbose?: boolean },
  paths = resolvePaths(),
): Promise<number> {
  if (!embeddingsAvailable()) {
    throw new Error(
      'uv is not installed, so semantic search is unavailable. Install it with: brew install uv',
    )
  }
  const { db } = openIndex(paths.indexPath)
  try {
    return await embedPending(db, {
      limit: opts.limit,
      log: opts.verbose ? (l) => console.error(l) : undefined,
    })
  } finally {
    db.close()
  }
}

export async function runSync(
  opts: {
    session?: string
    embed?: boolean
    quiet?: boolean
    verbose?: boolean
  },
  paths = resolvePaths(),
): Promise<void> {
  const release = acquireLock(paths)
  if (!release) {
    if (!opts.quiet) {
      console.log('Another sync is running; skipped.')
    }
    return
  }
  try {
    const e = runExport({ session: opts.session, verbose: opts.verbose }, paths)
    const i = runIndex({ verbose: opts.verbose }, paths)
    let embedded = 0
    if (opts.embed !== false && i.chunks > 0 && embeddingsAvailable()) {
      try {
        embedded = await runEmbed({ verbose: opts.verbose }, paths)
      } catch (err) {
        console.error(
          `embed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    if (!opts.quiet) {
      printExport(e)
      printIndex(i)
      if (embedded) {
        console.log(`embed: ${embedded} chunks embedded`)
      }
    } else {
      printExportErrors(e)
      if (i.errors.length) {
        printIndex(i)
      }
    }
  } finally {
    release()
  }
}

/** Import a ChatGPT data export (zip, folder or conversations.json), then index it. */
export function runImportChatGPT(
  input: string,
  opts: { dryRun?: boolean } = {},
  paths = resolvePaths(),
): ChatGPTImportResult & { index: IndexResult | null } {
  checkMirror(paths)
  const conversations = readChatGPTExport(input)
  const identity = loadMachine(paths)
  const mirror = new MirrorWriter(
    machineMirrorDir(paths, identity),
    paths.tmpDir,
    opts.dryRun,
  )
  mirror.writeMachine(machineInfo(identity, paths))
  const state = loadExportState(paths)
  const result = importChatGPT(conversations, state, mirror, () => {
    if (!opts.dryRun) {
      saveExportState(paths, state)
    }
  })
  return { ...result, index: opts.dryRun ? null : runIndex({}, paths) }
}
