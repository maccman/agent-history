import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureDir, listDir } from '../fsutil.js'
import type { GitCache } from '../git.js'
import type { Paths } from '../paths.js'
import { redactDeep } from '../redact.js'
import { SYNC_SETTINGS } from '../settings.js'
import {
  omitBinaryDeep,
  preview,
  previewStringsDeep,
  truncateStringsDeep,
} from '../text.js'
import type { ExportOptions, ExportResult } from './claude-code.js'
import { extractPaths, type FileCandidate } from './files.js'
import {
  baseMeta,
  exportLineSource,
  noteTimestamp,
  productionCheck,
  redactProductionOutput,
  skip,
  type LineContext,
  type LineSourceFile,
} from './lines.js'
import type { MirrorWriter } from './mirror.js'
import type { ExportState } from './state.js'

export const CODEX = 'codex'

const ROLLOUT =
  /rollout-[0-9T:-]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/

/** Event types worth keeping; response_item records repeat the same content as items. */
const KEEP_EVENT_MSG = new Set([
  'item_completed',
  'task_started',
  'task_complete',
  'turn_aborted',
])
const KEEP_TYPES = new Set([
  'session_meta',
  'turn_context',
  'compacted',
  'token_usage_record',
  'event_msg',
])

export function discoverCodex(paths: Paths): LineSourceFile[] {
  const byThread = new Map<string, { file: string; mtime: number }>()
  const walk = (dir: string, depth: number) => {
    for (const entry of listDir(dir)) {
      const full = path.join(dir, entry)
      const m = ROLLOUT.exec(entry)
      if (m?.[1]) {
        const mtime = fs.statSync(full).mtimeMs
        const prev = byThread.get(m[1])
        // A thread can briefly exist as both .jsonl and .jsonl.zst; take the newer.
        if (!prev || mtime > prev.mtime) {
          byThread.set(m[1], { file: full, mtime })
        }
      } else if (depth < 4 && !entry.includes('.')) {
        walk(full, depth + 1)
      }
    }
  }
  walk(path.join(paths.codexDir, 'sessions'), 0)
  walk(path.join(paths.codexDir, 'archived_sessions'), 0)
  return [...byThread.entries()].map(([id, v]) => ({
    source: CODEX,
    sourceConversationId: id,
    file: v.file,
    fileKind: 'rollout',
    stateKey: `${CODEX}:${id}`,
  }))
}

export interface CodexThread {
  title: string | null
  archived: boolean
  git_branch: string | null
  git_origin_url: string | null
  model: string | null
  reasoning_effort: string | null
  agent_nickname: string | null
  agent_role: string | null
  agent_path: string | null
  thread_source: string | null
  source: string | null
  cwd: string | null
}

/** Titles, archive state and agent names from Codex's own thread table (read from a copy). */
export function loadCodexThreads(paths: Paths): Map<string, CodexThread> {
  const map = new Map<string, CodexThread>()
  const src = path.join(paths.codexDir, 'state_5.sqlite')
  if (!fs.existsSync(src)) {
    return map
  }
  ensureDir(paths.tmpDir)
  const copy = path.join(paths.tmpDir, `codex-state-${process.pid}.sqlite`)
  try {
    fs.copyFileSync(src, copy)
    if (fs.existsSync(`${src}-wal`)) {
      fs.copyFileSync(`${src}-wal`, `${copy}-wal`)
    }
    const db = new DatabaseSync(copy)
    try {
      const rows = db
        .prepare(
          `SELECT id, coalesce(nullif(name, ''), nullif(title, '')) AS title, archived, git_branch, git_origin_url,
                  model, reasoning_effort, agent_nickname, agent_role, agent_path, thread_source, source, cwd
             FROM threads`,
        )
        .all() as Array<Record<string, unknown>>
      for (const r of rows) {
        const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
        map.set(String(r.id), {
          title: s(r.title),
          archived: Number(r.archived) === 1,
          git_branch: s(r.git_branch),
          git_origin_url: s(r.git_origin_url),
          model: s(r.model),
          reasoning_effort: s(r.reasoning_effort),
          agent_nickname: s(r.agent_nickname),
          agent_role: s(r.agent_role),
          agent_path: s(r.agent_path),
          thread_source: s(r.thread_source),
          source: s(r.source),
          cwd: s(r.cwd),
        })
      }
    } finally {
      db.close()
    }
  } catch {
    // Codex's own database is optional context.
  } finally {
    for (const f of [copy, `${copy}-wal`, `${copy}-shm`]) {
      fs.rmSync(f, { force: true })
    }
  }
  return map
}

function addMentions(ctx: LineContext, text: unknown, ts: string | null): void {
  if (typeof text !== 'string') {
    return
  }
  for (const p of extractPaths(text, ctx.home)) {
    ctx.candidates.push({
      path: p,
      action: 'mention',
      detectedBy: 'mention',
      ts,
    })
  }
}

const HEAD = SYNC_SETTINGS.toolOutputHeadBytes
const TAIL = SYNC_SETTINGS.toolOutputTailBytes

/**
 * Codex writes items in two shapes: camelCase in its SQLite projection and
 * PascalCase types with snake_case fields in rollout files. Normalise to one
 * camelCase shape so the index parser handles a single form. Returns null
 * for items worth dropping (sleeps).
 */
export function normalizeCodexItem(
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  const t = String(raw.type ?? '')
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null) {
        return raw[k]
      }
    }
    return undefined
  }
  const durationMs = (() => {
    const d = raw.duration as { secs?: number; nanos?: number } | undefined
    if (d && typeof d.secs === 'number') {
      return Math.round(d.secs * 1000 + (d.nanos ?? 0) / 1e6)
    }
    return typeof raw.durationMs === 'number' ? raw.durationMs : undefined
  })()
  const base = {
    id: raw.id,
    status:
      typeof raw.status === 'string' ? raw.status.toLowerCase() : raw.status,
    durationMs,
    _orig_type: t,
  }
  const lower = t.charAt(0).toLowerCase() + t.slice(1)
  if (t === 'Extension' || t === 'extension') {
    if (kind === 'clock.sleep') {
      return null
    }
    if (kind === 'web.search') {
      return {
        ...base,
        type: 'webSearch',
        query: raw.query,
        action: raw.action,
        results: raw.results,
      }
    }
    if (kind.startsWith('image_gen')) {
      return {
        ...base,
        type: 'imageGeneration',
        revisedPrompt: pick('revisedPrompt', 'revised_prompt'),
        savedPath: pick('savedPath', 'saved_path'),
        result: raw.result,
      }
    }
    return { ...raw, ...base, type: 'extension', kind }
  }
  switch (lower) {
    case 'commandExecution': {
      const cmd = raw.command
      let command: string
      if (Array.isArray(cmd)) {
        const i = cmd.findIndex((c) => c === '-lc' || c === '-c')
        command = (i >= 0 ? cmd.slice(i + 1) : cmd).map(String).join(' ')
      } else {
        command = String(cmd ?? '')
      }
      return {
        ...base,
        type: 'commandExecution',
        command,
        cwd: raw.cwd,
        aggregatedOutput: pick('aggregatedOutput', 'aggregated_output') ?? '',
        exitCode: pick('exitCode', 'exit_code'),
      }
    }
    case 'fileChange': {
      const ch = raw.changes
      const changes = Array.isArray(ch)
        ? ch
        : Object.entries(
            (ch ?? {}) as Record<string, Record<string, unknown>>,
          ).map(([p, v]) => ({
            path: p,
            kind: { type: String(v.type ?? 'update') },
            diff: v.unified_diff ?? v.diff ?? v.content ?? '',
          }))
      return { ...base, type: 'fileChange', changes }
    }
    case 'mcpToolCall':
      return {
        ...base,
        type: 'mcpToolCall',
        server: raw.server,
        tool: raw.tool,
        arguments: raw.arguments,
        result: raw.result,
      }
    case 'dynamicToolCall':
      return {
        ...base,
        type: 'dynamicToolCall',
        namespace: raw.namespace,
        tool: raw.tool,
        arguments: raw.arguments,
        contentItems: pick('contentItems', 'content_items'),
        success: raw.success,
      }
    case 'agentMessage': {
      const text =
        typeof raw.text === 'string'
          ? raw.text
          : ((raw.content as Array<Record<string, unknown>> | undefined) ?? [])
              .map((c) => String(c.text ?? ''))
              .join('\n')
      return { ...base, type: 'agentMessage', text, phase: raw.phase }
    }
    case 'userMessage':
      return { ...base, type: 'userMessage', content: raw.content }
    case 'reasoning':
      return {
        ...base,
        type: 'reasoning',
        summary: pick('summary', 'summary_text') ?? [],
        content: pick('content', 'raw_content') ?? [],
      }
    case 'subAgentActivity':
      return {
        ...base,
        type: 'subAgentActivity',
        kind: raw.kind,
        agentThreadId: pick('agentThreadId', 'agent_thread_id'),
        agentPath: pick('agentPath', 'agent_path'),
      }
    case 'collabAgentToolCall':
      return {
        ...base,
        type: 'collabAgentToolCall',
        tool: raw.tool,
        prompt: raw.prompt,
        receiverThreadIds: pick('receiverThreadIds', 'receiver_thread_ids'),
      }
    case 'imageView':
      return { ...base, type: 'imageView', path: raw.path }
    case 'imageGeneration':
      return {
        ...base,
        type: 'imageGeneration',
        revisedPrompt: pick('revisedPrompt', 'revised_prompt'),
        savedPath: pick('savedPath', 'saved_path'),
        result: raw.result,
      }
    case 'contextCompaction':
      return { ...base, type: 'contextCompaction' }
    case 'sleep':
      return null
    default:
      return { ...raw, ...base, type: lower }
  }
}

function trimItem(
  item: Record<string, unknown>,
  ctx: LineContext,
  ts: string | null,
): void {
  const type = String(item.type ?? '')
  const out = (key: string) => {
    if (typeof item[key] === 'string') {
      const p = preview(item[key] as string, HEAD, TAIL)
      item[key] = p.text
      item._ah_bytes = p.bytes
      if (p.truncated) {
        item._ah_truncated = true
      }
    }
  }
  switch (type) {
    case 'commandExecution': {
      const command = typeof item.command === 'string' ? item.command : null
      const check = productionCheck(
        ctx,
        command,
        JSON.stringify({ command, cwd: item.cwd }),
      )
      addMentions(ctx, command, ts)
      if (check.production) {
        item.command = check.command
        item.aggregatedOutput = redactProductionOutput(
          ctx,
          command,
          String(item.aggregatedOutput ?? ''),
        )
        item._ah_redacted = 'production_data'
      } else {
        addMentions(ctx, item.aggregatedOutput, ts)
        out('aggregatedOutput')
      }
      break
    }
    case 'fileChange': {
      for (const c of (item.changes as
        Array<Record<string, unknown>> | undefined) ?? []) {
        const kind = String(
          (c.kind as { type?: string } | undefined)?.type ?? 'update',
        )
        if (typeof c.path === 'string') {
          ctx.candidates.push({
            path: c.path,
            action:
              kind === 'add' ? 'create' : kind === 'delete' ? 'delete' : 'edit',
            detectedBy: 'tool_call',
            ts,
          })
        }
        if (typeof c.diff === 'string') {
          c.diff = preview(c.diff, HEAD, TAIL).text
        }
      }
      break
    }
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const inputText = JSON.stringify(item.arguments ?? {})
      const check = productionCheck(ctx, null, inputText)
      item.arguments = truncateStringsDeep(
        item.arguments ?? {},
        SYNC_SETTINGS.toolInputStringMaxBytes,
      ).value
      if (check.production) {
        item.result = {
          _ah_redacted: redactProductionOutput(
            ctx,
            null,
            JSON.stringify(item.result ?? item.contentItems ?? ''),
          ),
        }
        delete item.contentItems
      } else {
        item.result = previewStringsDeep(item.result ?? null, HEAD, TAIL)
        item.contentItems = previewStringsDeep(
          item.contentItems ?? null,
          HEAD,
          TAIL,
        )
      }
      break
    }
    case 'webSearch': {
      const results = Array.isArray(item.results)
        ? item.results.slice(0, 10)
        : item.results
      item.results = previewStringsDeep(results ?? null, 512, 0)
      break
    }
    case 'imageView':
    case 'imageGeneration': {
      const p = item.path ?? item.savedPath
      if (typeof p === 'string') {
        ctx.candidates.push({
          path: p,
          action: type === 'imageGeneration' ? 'create' : 'view',
          detectedBy: 'tool_call',
          ts,
        })
      }
      break
    }
    case 'agentMessage':
      addMentions(ctx, item.text, ts)
      break
    case 'userMessage':
      break
    default: {
      Object.assign(item, previewStringsDeep({ ...item }, HEAD, TAIL))
    }
  }
}

/** Trim and redact one Codex rollout record. */
export function trimCodexRecord(
  rec: Record<string, unknown>,
  _line: number,
  ctx: LineContext,
): Record<string, unknown> | null {
  const type = String(rec.type ?? '')
  const payload = (rec.payload ?? {}) as Record<string, unknown>
  const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null
  if (!KEEP_TYPES.has(type)) {
    return skip(ctx, type)
  }
  if (type === 'event_msg' && !KEEP_EVENT_MSG.has(String(payload.type ?? ''))) {
    return skip(ctx, `event_msg:${String(payload.type)}`)
  }
  noteTimestamp(ctx, ts)
  omitBinaryDeep(rec)
  if (type === 'session_meta') {
    delete payload.base_instructions
    if (typeof payload.cwd === 'string') {
      ctx.cwd = ctx.cwd ?? payload.cwd
    }
  }
  if (type === 'turn_context' && typeof payload.cwd === 'string') {
    ctx.cwd = ctx.cwd ?? payload.cwd
  }
  if (type === 'compacted') {
    delete payload.replacement_history
    delete payload.retained_context
    rec.payload = previewStringsDeep(payload, HEAD, TAIL)
  }
  if (
    type === 'event_msg' &&
    payload.type === 'item_completed' &&
    payload.item &&
    typeof payload.item === 'object'
  ) {
    const item = normalizeCodexItem(payload.item as Record<string, unknown>)
    if (!item) {
      return skip(ctx, 'item:sleep')
    }
    payload.item = item
    // User images are local files; record their paths (path only, like all images).
    if (item.type === 'userMessage') {
      for (const c of (item.content as
        Array<Record<string, unknown>> | undefined) ?? []) {
        if (typeof c.path === 'string') {
          ctx.candidates.push({
            path: c.path,
            action: 'view',
            detectedBy: 'tool_call',
            ts,
          })
        }
      }
    }
    trimItem(item, ctx, ts)
  }
  if (
    type === 'event_msg' &&
    payload.type === 'task_complete' &&
    typeof payload.last_agent_message === 'string'
  ) {
    payload.last_agent_message = preview(
      payload.last_agent_message,
      512,
      0,
    ).text
  }
  return redactDeep(rec, ctx.tally)
}

export function exportCodex(
  paths: Paths,
  state: ExportState,
  mirror: MirrorWriter,
  git: GitCache,
  opts: ExportOptions,
  save: () => void,
): ExportResult {
  const threads = loadCodexThreads(paths)
  const files = discoverCodex(paths)
  return exportLineSource(
    files,
    {
      trim: trimCodexRecord,
      meta: (f, fs0) => {
        const t = threads.get(f.sourceConversationId) ?? null
        const cwd =
          (fs0.extra?.cwd as string | null | undefined) ?? t?.cwd ?? null
        const repo = git.repoFor(cwd)
        const source = t?.source ?? ''
        const parent = /"parent_thread_id":"([^"]+)"/.exec(source)?.[1] ?? null
        const kind =
          t?.thread_source === 'subagent' || parent
            ? 'subagent'
            : t?.thread_source === 'guardian_review'
              ? 'review'
              : 'main'
        return {
          ...baseMeta(f, fs0),
          kind,
          parent_source_conversation_id: parent,
          agent_type: t?.agent_role ?? (kind === 'review' ? 'guardian' : null),
          description: t?.agent_nickname
            ? `${t.agent_nickname}${t.agent_path ? ` (${t.agent_path})` : ''}`
            : null,
          model: t?.model ?? null,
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
          title: t?.title ?? null,
          title_source: t?.title ? 'source' : null,
          archived: t?.archived ?? false,
          git_branch: t?.git_branch ?? null,
        }
      },
    },
    paths,
    state,
    mirror,
    git,
    opts,
    save,
  )
}

export type { FileCandidate }
