import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureDir, listDir } from '../fsutil.js'
import type { GitCache } from '../git.js'
import type { Paths } from '../paths.js'
import { redactDeep } from '../redact.js'
import { SYNC_SETTINGS } from '../settings.js'
import { omitBinaryDeep, preview, truncateStringsDeep } from '../text.js'
import type { ExportOptions, ExportResult } from './claude-code.js'
import { extractPaths, scanFolder } from './files.js'
import {
  baseMeta,
  exportLineSource,
  noteTimestamp,
  productionCheck,
  redactProductionOutput,
  type LineContext,
  type LineSourceFile,
} from './lines.js'
import type { MirrorWriter } from './mirror.js'
import type { ExportState } from './state.js'

export const ANTIGRAVITY = 'antigravity'

export function discoverAntigravity(paths: Paths): LineSourceFile[] {
  const brain = path.join(paths.antigravityDir, 'brain')
  const out: LineSourceFile[] = []
  for (const id of listDir(brain)) {
    const file = path.join(
      brain,
      id,
      '.system_generated',
      'logs',
      'transcript_full.jsonl',
    )
    if (fs.existsSync(file)) {
      out.push({
        source: ANTIGRAVITY,
        sourceConversationId: id,
        file,
        fileKind: 'transcript',
        stateKey: file,
      })
    }
  }
  return out
}

export interface AntigravitySummary {
  title: string | null
  preview: string | null
  workspace: string | null
  parent: string | null
  agent_name: string | null
}

export function loadAntigravitySummaries(
  paths: Paths,
): Map<string, AntigravitySummary> {
  const map = new Map<string, AntigravitySummary>()
  const src = path.join(paths.antigravityDir, 'conversation_summaries.db')
  if (!fs.existsSync(src)) {
    return map
  }
  ensureDir(paths.tmpDir)
  const copy = path.join(
    paths.tmpDir,
    `antigravity-summaries-${process.pid}.db`,
  )
  try {
    fs.copyFileSync(src, copy)
    if (fs.existsSync(`${src}-wal`)) {
      fs.copyFileSync(`${src}-wal`, `${copy}-wal`)
    }
    const db = new DatabaseSync(copy)
    try {
      const rows = db
        .prepare(
          'SELECT conversation_id, title, preview, workspace_uris, parent_conversation_id, agent_name FROM conversation_summaries',
        )
        .all() as Array<Record<string, unknown>>
      for (const r of rows) {
        const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
        let workspace: string | null = null
        try {
          const uris = JSON.parse(String(r.workspace_uris ?? '[]')) as string[]
          workspace = uris[0]
            ? decodeURIComponent(uris[0].replace(/^file:\/\//, ''))
            : null
        } catch {
          workspace = null
        }
        map.set(String(r.conversation_id), {
          title: s(r.title),
          preview: s(r.preview),
          workspace,
          parent: s(r.parent_conversation_id),
          agent_name: s(r.agent_name),
        })
      }
    } finally {
      db.close()
    }
  } catch {
    // optional context
  } finally {
    for (const f of [copy, `${copy}-wal`, `${copy}-shm`]) {
      fs.rmSync(f, { force: true })
    }
  }
  return map
}

const PATH_ARGS: Record<string, 'read' | 'write' | 'edit'> = {
  read_file: 'read',
  write_file: 'write',
  edit_file: 'edit',
}

interface Pending {
  production: boolean
  command: string | null
}

function mentions(ctx: LineContext, text: unknown, ts: string | null): void {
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

/** Trim and redact one Antigravity step. Tool results follow their calls in order. */
export function trimAntigravityStep(
  rec: Record<string, unknown>,
  _line: number,
  ctx: LineContext,
): Record<string, unknown> | null {
  const ts = typeof rec.created_at === 'string' ? rec.created_at : null
  noteTimestamp(ctx, ts)
  omitBinaryDeep(rec)
  const queue = ((ctx.extra.pending as Pending[] | undefined) ?? []).slice()
  const type = String(rec.type ?? '')
  if (type === 'PLANNER_RESPONSE') {
    mentions(ctx, rec.content, ts)
    for (const call of (rec.tool_calls as
      Array<Record<string, unknown>> | undefined) ?? []) {
      const name = String(call.name ?? '')
      const args = (call.args ?? {}) as Record<string, unknown>
      const command =
        typeof args.CommandLine === 'string' ? args.CommandLine : null
      const check = productionCheck(
        ctx,
        name === 'run_command' ? command : null,
        JSON.stringify(args),
      )
      if (check.production && command) {
        args.CommandLine = check.command
      }
      const action = PATH_ARGS[name]
      if (action && typeof args.Path === 'string') {
        ctx.candidates.push({
          path: args.Path,
          action,
          detectedBy: 'tool_call',
          ts,
        })
      }
      mentions(ctx, command, ts)
      call.args = truncateStringsDeep(
        args,
        SYNC_SETTINGS.toolInputStringMaxBytes,
      ).value
      queue.push({ production: check.production, command })
    }
  } else if (type === 'GENERIC') {
    const pending = queue.shift()
    const content = typeof rec.content === 'string' ? rec.content : ''
    if (pending?.production) {
      rec.content = redactProductionOutput(ctx, pending.command, content)
      rec._ah_redacted = 'production_data'
    } else {
      mentions(ctx, content, ts)
      const p = preview(
        content,
        SYNC_SETTINGS.toolOutputHeadBytes,
        SYNC_SETTINGS.toolOutputTailBytes,
      )
      rec.content = p.text
      rec._ah_bytes = p.bytes
      if (p.truncated) {
        rec._ah_truncated = true
      }
    }
  } else if (type === 'USER_INPUT') {
    mentions(ctx, rec.content, ts)
  }
  for (const m of (rec.media as Array<Record<string, unknown>> | undefined) ??
    []) {
    if (typeof m.uri === 'string') {
      const p = decodeURIComponent(m.uri.replace(/^file:\/\//, ''))
      ctx.candidates.push({
        path: p,
        action: 'view',
        detectedBy: 'tool_call',
        ts,
      })
    }
  }
  ctx.extra.pending = queue.slice(-200)
  return redactDeep(rec, ctx.tally)
}

export function exportAntigravity(
  paths: Paths,
  state: ExportState,
  mirror: MirrorWriter,
  git: GitCache,
  opts: ExportOptions,
  save: () => void,
): ExportResult {
  const summaries = loadAntigravitySummaries(paths)
  return exportLineSource(
    discoverAntigravity(paths),
    {
      trim: trimAntigravityStep,
      // The brain folder is this conversation's own artifact store.
      scan: (f) =>
        scanFolder(
          path.join(paths.antigravityDir, 'brain', f.sourceConversationId),
          { start: 0, end: Infinity },
          4,
          2000,
          'source_artifact',
        ),
      meta: (f, fs0) => {
        const s = summaries.get(f.sourceConversationId) ?? null
        const cwd = s?.workspace ?? null
        const repo = git.repoFor(cwd)
        return {
          ...baseMeta(f, fs0),
          kind: s?.parent ? 'subagent' : 'main',
          parent_source_conversation_id: s?.parent ?? null,
          agent_type: s?.agent_name ?? null,
          description: s?.parent ? (s.preview ?? null) : null,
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
          title: s?.title ?? null,
          title_source: s?.title ? 'source' : null,
          archived: false,
          git_branch: null,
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
