import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import zlib from 'node:zlib'
import { listDir, readJson } from '../fsutil.js'
import type { Paths } from '../paths.js'
import { SYNC_SETTINGS } from '../settings.js'
import { parseAntigravitySegment } from './antigravity.js'
import { parseChatGPTSegment } from './chatgpt.js'
import {
  parseClaudeSegment,
  type ParsedSegment,
  type ParserState,
} from './claude-code.js'
import { rebuildChunks } from './chunks.js'
import { parseCodexSegment } from './codex.js'

export interface IndexResult {
  machines: number
  conversations: number
  segments: number
  events: number
  patches: number
  files: number
  links: number
  /** Segments not readable yet (for example still downloading from iCloud). */
  pending: number
  /** Semantic-search chunks added or changed. */
  chunks: number
  errors: string[]
}

interface ConversationMeta {
  source: string
  source_conversation_id: string
  kind?: string
  parent_source_conversation_id?: string | null
  spawned_by_tool_call_id?: string | null
  agent_type?: string | null
  description?: string | null
  model?: string | null
  cwd?: string | null
  project?: { slug: string; remote: string | null } | null
  title?: string | null
  title_source?: string | null
  archived?: boolean
  git_branch?: string | null
  desktop?: {
    title: string | null
    title_source: string | null
    archived: boolean
    branch: string | null
  } | null
  generation?: number
  source_path?: string
  first_event_at?: string | null
  last_event_at?: string | null
}

type Row = Record<string, unknown>

const PARSERS: Record<
  string,
  (records: unknown[], state: ParserState) => ParsedSegment
> = {
  claude_code: parseClaudeSegment,
  codex: parseCodexSegment,
  antigravity: parseAntigravitySegment,
  chatgpt: parseChatGPTSegment,
}

class Writer {
  private readonly s: Record<string, StatementSync>

  constructor(private readonly db: DatabaseSync) {
    this.s = {
      machine: db.prepare(`
        INSERT INTO machines (machine_key, folder, hostname, os, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (machine_key) DO UPDATE SET folder = excluded.folder, hostname = excluded.hostname,
          os = excluded.os, updated_at = excluded.updated_at
        RETURNING id`),
      project: db.prepare(`
        INSERT INTO projects (slug, remote) VALUES (?, ?)
        ON CONFLICT (slug) DO UPDATE SET remote = coalesce(excluded.remote, projects.remote)
        RETURNING id`),
      findConv: db.prepare(
        `SELECT id, generation, parser_state, machine_id, last_event_at FROM conversations WHERE source = ? AND source_conversation_id = ?`,
      ),
      forgetSegments: db.prepare(
        `DELETE FROM ingested_segments WHERE path LIKE ?`,
      ),
      setOwner: db.prepare(
        `UPDATE conversations SET machine_id = ? WHERE id = ?`,
      ),
      insertConv: db.prepare(`
        INSERT INTO conversations (source, source_conversation_id, machine_id, kind) VALUES (?, ?, ?, ?) RETURNING id`),
      updateConvMeta: db.prepare(`
        UPDATE conversations SET machine_id = ?, kind = ?, parent_source_conversation_id = ?, spawned_by_tool_call_id = ?,
          agent_type = ?, agent_name = coalesce(?, agent_name), project_id = ?, cwd = ?,
          git_branch = coalesce(?, git_branch), model = coalesce(model, ?),
          title = CASE WHEN ? IS NOT NULL THEN ? ELSE title END,
          title_source = CASE WHEN ? IS NOT NULL THEN ? ELSE title_source END,
          is_archived = ?, mirror_dir = ?, source_path = ?,
          started_at = coalesce(started_at, ?),
          last_event_at = CASE WHEN ? IS NOT NULL AND (last_event_at IS NULL OR ? > last_event_at) THEN ? ELSE last_event_at END
        WHERE id = ?`),
      resetConv: db.prepare(
        `UPDATE conversations SET generation = ?, parser_state = NULL, first_user_message = NULL WHERE id = ?`,
      ),
      deleteEvents: db.prepare(`DELETE FROM events WHERE conversation_id = ?`),
      deleteFiles: db.prepare(
        `DELETE FROM file_refs WHERE conversation_id = ?`,
      ),
      deleteLinks: db.prepare(`DELETE FROM links WHERE conversation_id = ?`),
      updateConvParsed: db.prepare(`
        UPDATE conversations SET
          title = CASE WHEN title_source IS NULL AND ? IS NOT NULL THEN ? ELSE title END,
          first_user_message = coalesce(first_user_message, ?),
          model = coalesce(?, model),
          git_branch = coalesce(?, git_branch),
          cost_usd = coalesce(?, cost_usd),
          agent_name = coalesce(agent_name, ?),
          touches_production_data = max(touches_production_data, ?),
          redaction_count = redaction_count + ?,
          started_at = CASE WHEN started_at IS NULL OR ? < started_at THEN coalesce(?, started_at) ELSE started_at END,
          last_event_at = CASE WHEN last_event_at IS NULL OR ? > last_event_at THEN coalesce(?, last_event_at) ELSE last_event_at END,
          parser_state = ?
        WHERE id = ?`),
      insertEvent: db.prepare(`
        INSERT INTO events (conversation_id, ordinal, sub_index, turn_index, source_event_id, parent_source_event_id,
          occurred_at, role, kind, is_meta, model, text, tool_name, tool_category, tool_server, tool_call_id,
          tool_summary, tool_input, tool_status, api_message_id, input_tokens, output_tokens, cache_read_tokens,
          cache_write_tokens)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (conversation_id, source_event_id) DO UPDATE SET
          ordinal = excluded.ordinal, sub_index = excluded.sub_index, turn_index = excluded.turn_index,
          kind = excluded.kind, is_meta = excluded.is_meta, text = excluded.text, model = excluded.model,
          tool_summary = excluded.tool_summary, tool_input = excluded.tool_input`),
      patch: db.prepare(`
        UPDATE events SET tool_output = ?, tool_output_bytes = ?, tool_output_truncated = ?, tool_status = ?,
          tool_exit_code = ?, completed_at = ?
        WHERE conversation_id = ? AND tool_call_id = ?`),
      insertResult: db.prepare(`
        INSERT OR IGNORE INTO events (conversation_id, ordinal, sub_index, turn_index, source_event_id, occurred_at,
          role, kind, is_meta, tool_call_id, tool_output, tool_output_bytes, tool_output_truncated, tool_status,
          tool_exit_code, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, 'tool', 'tool_result', 0, ?, ?, ?, ?, ?, ?, ?)`),
      file: db.prepare(`
        INSERT INTO file_refs (conversation_id, machine_folder, role, action, detected_by, path, relative_path, project,
          git_commit, mime, bytes, mtime, sha256, stored_path, extracted_text, event_source_id, occurred_at, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (conversation_id, path) DO UPDATE SET role = excluded.role, action = excluded.action,
          detected_by = excluded.detected_by, relative_path = excluded.relative_path, project = excluded.project,
          git_commit = excluded.git_commit, mime = excluded.mime, bytes = excluded.bytes, mtime = excluded.mtime,
          sha256 = coalesce(excluded.sha256, file_refs.sha256), stored_path = coalesce(excluded.stored_path, file_refs.stored_path),
          extracted_text = coalesce(excluded.extracted_text, file_refs.extracted_text), note = excluded.note`),
      link: db.prepare(`
        INSERT OR IGNORE INTO links (conversation_id, kind, relation, url, provider, external_id, file_type, repo, number, title, occurred_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      segmentSeen: db.prepare(`SELECT 1 FROM ingested_segments WHERE path = ?`),
      segmentDone: db.prepare(
        `INSERT OR REPLACE INTO ingested_segments (path, bytes, records, ingested_at) VALUES (?, ?, ?, ?)`,
      ),
    }
  }

  stmt(name: string): StatementSync {
    const s = this.s[name]
    if (!s) {
      throw new Error(`no statement ${name}`)
    }
    return s
  }
}

function readExtracted(
  machineDir: string,
  rel: string | null,
  storedText: string | null,
): string | null {
  if (!rel) {
    rel = storedText
  }
  if (!rel) {
    return null
  }
  try {
    return fs
      .readFileSync(path.join(machineDir, rel), 'utf8')
      .slice(0, SYNC_SETTINGS.extractedTextMaxChars)
  } catch {
    return null
  }
}

function decodeSegment(file: string): unknown[] {
  const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
  const out: unknown[] = []
  for (const line of text.split('\n')) {
    if (line) {
      out.push(JSON.parse(line))
    }
  }
  return out
}

/** Read every machine's folder in the mirror and bring the local index up to date. */
export function ingestMirror(
  db: DatabaseSync,
  paths: Paths,
  log?: (line: string) => void,
): IndexResult {
  const result: IndexResult = {
    machines: 0,
    conversations: 0,
    segments: 0,
    events: 0,
    patches: 0,
    files: 0,
    links: 0,
    pending: 0,
    chunks: 0,
    errors: [],
  }
  const w = new Writer(db)
  const touched = new Set<number>()
  const machinesDir = path.join(paths.mirrorRoot, 'machines')

  for (const folder of listDir(machinesDir).sort()) {
    const machineDir = path.join(machinesDir, folder)
    const info = readJson<Row>(path.join(machineDir, 'machine.json'))
    if (!info?.machine_key) {
      continue
    }
    result.machines += 1
    const machineId = (
      w
        .stmt('machine')
        .get(
          info.machine_key as string,
          folder,
          (info.hostname as string) ?? null,
          (info.os as string) ?? null,
          (info.updated_at as string) ?? null,
        ) as { id: number }
    ).id

    for (const source of Object.keys(PARSERS)) {
      const parse = PARSERS[source]
      if (!parse) {
        continue
      }
      const sourceDir = path.join(machineDir, source)
      // Parents before subagents ("<session>__<agent>").
      const dirs = listDir(sourceDir).sort(
        (a, b) =>
          Number(a.includes('__')) - Number(b.includes('__')) ||
          a.localeCompare(b),
      )
      for (const key of dirs) {
        const convDir = path.join(sourceDir, key)
        const meta = readJson<ConversationMeta>(path.join(convDir, 'meta.json'))
        if (!meta) {
          continue
        }
        try {
          const n = ingestConversation(
            db,
            w,
            paths,
            machineId,
            folder,
            machineDir,
            convDir,
            meta,
            parse,
            result,
          )
          if (n.segments > 0) {
            result.conversations += 1
            touched.add(n.id)
          }
        } catch (err) {
          result.errors.push(
            `${convDir}: ${err instanceof Error ? err.message : String(err)}`,
          )
          try {
            db.exec('ROLLBACK')
          } catch {
            // no open transaction
          }
        }
      }
    }
  }

  // Link subagents to their parents and work out tree roots.
  db.exec(`
    UPDATE conversations SET parent_id = (
      SELECT p.id FROM conversations p
       WHERE p.source = conversations.source AND p.source_conversation_id = conversations.parent_source_conversation_id)
     WHERE parent_source_conversation_id IS NOT NULL;
    UPDATE conversations SET root_id = id, depth = 0 WHERE parent_id IS NULL;
  `)
  for (let i = 0; i < 4; i++) {
    db.exec(`
      UPDATE conversations SET
        root_id = (SELECT p.root_id FROM conversations p WHERE p.id = conversations.parent_id),
        depth = (SELECT p.depth + 1 FROM conversations p WHERE p.id = conversations.parent_id)
       WHERE parent_id IS NOT NULL`)
  }
  if (result.events > 5000) {
    db.exec(`INSERT INTO events_fts(events_fts) VALUES ('optimize')`)
  }
  result.chunks = rebuildChunks(db, touched)
  log?.(`indexed ${result.segments} segments, ${result.events} events`)
  return result
}

function ingestConversation(
  db: DatabaseSync,
  w: Writer,
  paths: Paths,
  machineId: number,
  folder: string,
  machineDir: string,
  convDir: string,
  meta: ConversationMeta,
  parse: (records: unknown[], state: ParserState) => ParsedSegment,
  result: IndexResult,
): { segments: number; id: number } {
  const generation = meta.generation ?? 1
  const genDir = path.join(convDir, `g${generation}`)
  const pendingSegments = listDir(genDir)
    .filter((f) => f.endsWith('.jsonl.zst'))
    .sort()
    .map((f) => path.join(genDir, f))
    .filter(
      (f) => !w.stmt('segmentSeen').get(path.relative(paths.mirrorRoot, f)),
    )

  db.exec('BEGIN')
  let conv = w
    .stmt('findConv')
    .get(meta.source, meta.source_conversation_id) as
    | {
        id: number
        generation: number
        parser_state: string | null
        machine_id: number | null
        last_event_at: string | null
      }
    | undefined
  // The same session can exist on two Macs (a copied ~/.claude, or a session
  // continued elsewhere). One Mac owns each conversation: whichever has the
  // latest copy. Other copies are skipped; if another Mac's copy becomes
  // newer, it takes over and the conversation is read again from its copy.
  if (conv && conv.machine_id !== null && conv.machine_id !== machineId) {
    if ((meta.last_event_at ?? '') <= (conv.last_event_at ?? '')) {
      db.exec('COMMIT')
      return { segments: 0, id: conv.id }
    }
    w.stmt('deleteEvents').run(conv.id)
    w.stmt('deleteFiles').run(conv.id)
    w.stmt('deleteLinks').run(conv.id)
    w.stmt('forgetSegments').run(
      `machines/%/${meta.source}/${path.basename(convDir)}/%`,
    )
    w.stmt('resetConv').run(generation, conv.id)
    w.stmt('setOwner').run(machineId, conv.id)
    conv = { ...conv, generation, parser_state: null, machine_id: machineId }
  }
  if (!conv) {
    const id = (
      w
        .stmt('insertConv')
        .get(
          meta.source,
          meta.source_conversation_id,
          machineId,
          meta.kind ?? 'main',
        ) as { id: number }
    ).id
    conv = {
      id,
      generation,
      parser_state: null,
      machine_id: machineId,
      last_event_at: null,
    }
  }
  if (conv.generation !== generation) {
    w.stmt('deleteEvents').run(conv.id)
    w.stmt('deleteFiles').run(conv.id)
    w.stmt('deleteLinks').run(conv.id)
    w.stmt('resetConv').run(generation, conv.id)
    conv.parser_state = null
  }
  const projectId = meta.project?.slug
    ? (
        w
          .stmt('project')
          .get(meta.project.slug, meta.project.remote ?? null) as { id: number }
      ).id
    : null
  const desktopTitle = meta.desktop?.title ?? meta.title ?? null
  const titleSource = desktopTitle
    ? (meta.desktop?.title_source ?? meta.title_source) === 'user'
      ? 'user'
      : 'source'
    : null
  w.stmt('updateConvMeta').run(
    machineId,
    meta.kind ?? 'main',
    meta.parent_source_conversation_id ?? null,
    meta.spawned_by_tool_call_id ?? null,
    meta.agent_type ?? null,
    meta.description ?? null,
    projectId,
    meta.cwd ?? null,
    meta.desktop?.branch ?? meta.git_branch ?? null,
    meta.model ?? null,
    desktopTitle,
    desktopTitle,
    titleSource,
    titleSource,
    (meta.desktop?.archived ?? meta.archived) ? 1 : 0,
    path.relative(paths.mirrorRoot, convDir),
    meta.source_path ?? null,
    meta.first_event_at ?? null,
    meta.last_event_at ?? null,
    meta.last_event_at ?? null,
    meta.last_event_at ?? null,
    conv.id,
  )
  db.exec('COMMIT')

  const state: ParserState = conv.parser_state
    ? (JSON.parse(conv.parser_state) as ParserState)
    : { turnIndex: -1, seenApi: [] }

  for (const file of pendingSegments) {
    let records: unknown[]
    const stat = fs.statSync(file)
    try {
      records = decodeSegment(file)
    } catch {
      result.pending += 1
      continue
    }
    // Segments overlap only if two exports raced; skip lines already read so
    // a repeated line can't count a turn twice.
    const from = state.nextLine ?? 0
    let maxLine = -1
    let repeated = 0
    const fresh = records.filter((r) => {
      const line = (r as { _ah?: { line?: unknown } })._ah?.line
      if (typeof line !== 'number') {
        return true
      }
      if (line < from) {
        repeated += 1
        return false
      }
      maxLine = Math.max(maxLine, line)
      return true
    })
    if (maxLine >= 0) {
      state.nextLine = maxLine + 1
    }
    const parsed = parse(repeated > 0 && maxLine < 0 ? [] : fresh, state)
    db.exec('BEGIN')
    for (const e of parsed.events) {
      w.stmt('insertEvent').run(
        conv.id,
        e.ordinal,
        e.sub_index,
        e.turn_index,
        e.source_event_id,
        e.parent_source_event_id,
        e.occurred_at,
        e.role,
        e.kind,
        e.is_meta,
        e.model,
        e.text,
        e.tool_name,
        e.tool_category,
        e.tool_server,
        e.tool_call_id,
        e.tool_summary,
        e.tool_input,
        e.tool_status,
        e.api_message_id,
        e.input_tokens,
        e.output_tokens,
        e.cache_read_tokens,
        e.cache_write_tokens,
      )
    }
    parsed.patches.forEach((p, i) => {
      const r = w
        .stmt('patch')
        .run(
          p.output,
          p.bytes,
          p.truncated,
          p.status,
          p.exit_code,
          p.completed_at,
          conv.id,
          p.tool_call_id,
        )
      if (Number(r.changes) === 0) {
        w.stmt('insertResult').run(
          conv.id,
          p.ordinal,
          10 + i,
          p.turn_index,
          p.source_event_id,
          p.completed_at,
          p.tool_call_id,
          p.output,
          p.bytes,
          p.truncated,
          p.status,
          p.exit_code,
          p.completed_at,
        )
      }
    })
    for (const f of parsed.files) {
      w.stmt('file').run(
        conv.id,
        folder,
        f.role,
        f.action,
        f.detected_by,
        f.path,
        f.relative_path,
        f.project,
        f.git_commit,
        f.mime,
        f.bytes,
        f.mtime,
        f.sha256,
        f.stored_path,
        readExtracted(
          machineDir,
          f.extracted_path,
          f.mime && /^(text\/|application\/json)/.test(f.mime)
            ? f.stored_path
            : null,
        ),
        f.event_uuid,
        f.ts,
        f.note,
      )
    }
    for (const l of parsed.links) {
      w.stmt('link').run(
        conv.id,
        l.kind,
        l.relation,
        l.url,
        l.provider,
        l.external_id,
        l.file_type,
        l.repo,
        l.number,
        l.title,
        l.occurred_at,
      )
    }
    const c = parsed.conversation
    w.stmt('updateConvParsed').run(
      c.title ?? null,
      c.title ?? null,
      c.firstUserMessage ?? null,
      c.model ?? null,
      c.gitBranch ?? null,
      c.costUsd ?? null,
      c.agentName ?? null,
      c.touchesProductionData ? 1 : 0,
      c.redactions,
      c.startedAt,
      c.startedAt,
      c.lastEventAt,
      c.lastEventAt,
      JSON.stringify(state),
      conv.id,
    )
    w.stmt('segmentDone').run(
      path.relative(paths.mirrorRoot, file),
      stat.size,
      records.length,
      new Date().toISOString(),
    )
    db.exec('COMMIT')
    result.segments += 1
    result.events += parsed.events.length
    result.patches += parsed.patches.length
    result.files += parsed.files.length
    result.links += parsed.links.length
  }
  return { segments: pendingSegments.length, id: conv.id }
}
