import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../config.js'
import { openIndexReadOnly } from '../index/db.js'
import { Embedder, fromBlob, queryText } from '../index/embed.js'
import {
  parseSince,
  recentConversations,
  resolveConversation,
  searchConversations,
  searchEvents,
  searchExact,
  searchFiles,
  searchHybrid,
  searchLinks,
  transcriptRows,
  type SearchFilters,
} from '../index/search.js'
import { resolvePaths } from '../paths.js'

export interface ReadOptions {
  source?: string
  project?: string
  since?: string
  limit?: number
  json?: boolean
}

function filters(o: ReadOptions): SearchFilters {
  return {
    source: o.source,
    project: o.project,
    since: parseSince(o.since),
    limit: o.limit,
  }
}

function day(ts: unknown): string {
  return typeof ts === 'string' ? ts.slice(0, 10) : '          '
}

function out(rows: unknown, json: boolean | undefined, text: () => void): void {
  if (json) {
    console.log(JSON.stringify(rows, null, 2))
  } else {
    text()
  }
}

function oneLine(text: unknown, max = 220): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

export async function searchCommand(
  query: string,
  o: ReadOptions & {
    events?: boolean
    exact?: boolean
    dialogue?: boolean
    semantic?: boolean
  },
): Promise<void> {
  const db = openIndexReadOnly(resolvePaths().indexPath)
  try {
    if (o.semantic) {
      const embedder = await Embedder.start()
      let vector: Float32Array
      try {
        const [v] = await embedder.embed([queryText(query)])
        if (!v) {
          throw new Error('No embedding for the query.')
        }
        vector = v
      } finally {
        embedder.close()
      }
      const rows = searchHybrid(db, query, vector, filters(o), fromBlob)
      out(rows, o.json, () => {
        if (!rows.length) {
          console.log(
            'No matches. Run "agent-history embed" if no chunks are embedded yet.',
          )
        }
        for (const r of rows) {
          const why = [
            r.semantic_rank ? `meaning #${r.semantic_rank}` : null,
            r.keyword_rank ? `words #${r.keyword_rank}` : null,
          ]
            .filter(Boolean)
            .join(', ')
          console.log(
            `#${r.id} ${day(r.last_event_at)} ${r.source} ${r.project ?? '-'}  ${oneLine(r.title, 80) || '(untitled)'}  [${why}]`,
          )
          if (r.snippet) {
            console.log(`    ${oneLine(r.snippet)}`)
          }
        }
      })
      return
    }
    if (o.exact || o.events) {
      const rows = o.exact
        ? searchExact(db, query, filters(o))
        : searchEvents(db, query, { ...filters(o), dialogueOnly: o.dialogue })
      out(rows, o.json, () => {
        if (!rows.length) {
          console.log('No matches.')
        }
        for (const r of rows) {
          console.log(
            `#${r.conversation_id} ${day(r.occurred_at)} turn ${r.turn_index ?? '-'} ${r.kind}  ${oneLine(r.title, 70)}`,
          )
          console.log(`    ${oneLine(r.snippet)}`)
        }
      })
      return
    }
    const rows = searchConversations(db, query, filters(o))
    out(rows, o.json, () => {
      if (!rows.length) {
        console.log('No matches.')
      }
      for (const r of rows) {
        console.log(
          `#${r.id} ${day(r.last_event_at)} ${r.source} ${r.project ?? '-'}  ${oneLine(r.title, 80) || '(untitled)'}  [${r.hits} hits]`,
        )
        if (r.snippet) {
          console.log(`    ${oneLine(r.snippet)}`)
        }
      }
    })
  } finally {
    db.close()
  }
}

export function showCommand(
  ref: string,
  o: {
    tools?: boolean
    reasoning?: boolean
    meta?: boolean
    maxOutput?: number
    turns?: string
    json?: boolean
  },
): void {
  const db = openIndexReadOnly(resolvePaths().indexPath)
  try {
    const conv = resolveConversation(db, ref)
    if (!conv) {
      throw new Error(`No conversation "${ref}".`)
    }
    let turns: [number, number] | undefined
    if (o.turns) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(o.turns)
      if (!m) {
        throw new Error('--turns takes N or N-M.')
      }
      turns = [Number(m[1]), Number(m[2] ?? m[1])]
    }
    const rows = transcriptRows(db, Number(conv.id), {
      tools: o.tools,
      reasoning: o.reasoning,
      meta: o.meta,
      turns,
    })
    const subagents = db
      .prepare(
        'SELECT id, agent_type, agent_name, title FROM conversations WHERE parent_id = ? ORDER BY started_at',
      )
      .all(Number(conv.id))
    const files = db
      .prepare(
        'SELECT role, action, path, sha256 IS NOT NULL AS stored FROM file_refs WHERE conversation_id = ? ORDER BY occurred_at',
      )
      .all(Number(conv.id))
    const links = db
      .prepare(
        'SELECT kind, relation, url, title FROM links WHERE conversation_id = ? ORDER BY occurred_at',
      )
      .all(Number(conv.id))
    if (o.json) {
      console.log(
        JSON.stringify(
          { conversation: conv, events: rows, subagents, files, links },
          null,
          2,
        ),
      )
      return
    }
    const max = o.maxOutput ?? 1500
    console.log(
      `# ${conv.title ?? String(conv.first_user_message ?? '(untitled)').slice(0, 120)}`,
    )
    console.log(
      `#${conv.id} · ${conv.source} · ${conv.kind} · ${day(conv.started_at)} to ${day(conv.last_event_at)} · ${conv.cwd ?? ''}`,
    )
    if (conv.touches_production_data) {
      console.log(
        'Note: this conversation queried production data; that output was redacted at sync.',
      )
    }
    let lastTurn: unknown = undefined
    for (const r of rows) {
      if (r.turn_index !== lastTurn) {
        console.log(`\n## Turn ${r.turn_index ?? '-'} (${day(r.occurred_at)})`)
        lastTurn = r.turn_index
      }
      if (r.kind === 'tool_call' || r.kind === 'tool_result') {
        const status =
          r.tool_status && r.tool_status !== 'completed'
            ? ` (${String(r.tool_status)})`
            : ''
        console.log(
          `- [${String(r.tool_category ?? r.tool_name ?? 'tool')}] ${oneLine(r.tool_summary ?? r.tool_name, 300)}${status}`,
        )
        if (max > 0 && r.tool_output) {
          const text = String(r.tool_output)
          console.log(
            `  → ${text.slice(0, max).replace(/\n/g, '\n    ')}${text.length > max || r.tool_output_truncated ? ' …' : ''}`,
          )
        }
      } else {
        const who =
          r.kind === 'reasoning'
            ? 'Reasoning'
            : r.role === 'user'
              ? 'User'
              : r.role === 'assistant'
                ? 'Assistant'
                : String(r.kind)
        console.log(`\n**${who}:** ${String(r.text ?? '')}`)
      }
    }
    if (subagents.length) {
      console.log('\n## Subagents')
      for (const s of subagents as Array<Record<string, unknown>>) {
        console.log(
          `- #${s.id} ${String(s.agent_type ?? '')}: ${oneLine(s.agent_name ?? s.title, 120)}`,
        )
      }
    }
    if (files.length) {
      console.log('\n## Files')
      for (const f of files as Array<Record<string, unknown>>) {
        console.log(
          `- ${String(f.role)} ${String(f.action ?? '')} ${String(f.path)}${f.stored ? ' (stored)' : ''}`,
        )
      }
    }
    if (links.length) {
      console.log('\n## Links')
      for (const l of links as Array<Record<string, unknown>>) {
        console.log(
          `- ${String(l.kind)} ${String(l.relation ?? '')} ${String(l.title ?? '')} ${String(l.url)}`,
        )
      }
    }
  } finally {
    db.close()
  }
}

export function recentCommand(o: ReadOptions): void {
  const db = openIndexReadOnly(resolvePaths().indexPath)
  try {
    const rows = recentConversations(db, filters(o))
    out(rows, o.json, () => {
      for (const r of rows) {
        console.log(
          `#${String(r.id)} ${day(r.last_event_at)} ${String(r.source)} ${String(r.project ?? '-')} ${String(r.machine ?? '')}  ${oneLine(r.title, 80) || '(untitled)'}`,
        )
      }
    })
  } finally {
    db.close()
  }
}

export function filesCommand(
  fragment: string,
  o: ReadOptions & { stored?: boolean; copyTo?: string },
): void {
  const paths = resolvePaths()
  const db = openIndexReadOnly(paths.indexPath)
  try {
    const rows = searchFiles(db, fragment, { ...filters(o), stored: o.stored })
    if (o.copyTo) {
      for (const r of rows) {
        if (!r.stored_path) {
          continue
        }
        const from = path.join(
          paths.mirrorRoot,
          'machines',
          String(r.machine_folder),
          String(r.stored_path),
        )
        const to = path.join(o.copyTo, path.basename(String(r.path)))
        fs.mkdirSync(o.copyTo, { recursive: true })
        fs.copyFileSync(from, to)
        console.log(`copied ${to}`)
      }
      return
    }
    out(rows, o.json, () => {
      if (!rows.length) {
        console.log('No matches.')
      }
      for (const r of rows) {
        console.log(
          `#${String(r.conversation_id)} ${day(r.occurred_at)} ${String(r.role)} ${String(r.action ?? '')} ${String(r.path)}${r.sha256 ? ' (stored)' : ''}`,
        )
      }
    })
  } finally {
    db.close()
  }
}

export function linksCommand(
  text: string | undefined,
  o: ReadOptions & { kind?: string },
): void {
  const db = openIndexReadOnly(resolvePaths().indexPath)
  try {
    const rows = searchLinks(db, { ...filters(o), kind: o.kind, text })
    out(rows, o.json, () => {
      if (!rows.length) {
        console.log('No matches.')
      }
      for (const r of rows) {
        console.log(
          `#${String(r.conversation_id)} ${day(r.occurred_at)} ${String(r.kind)} ${String(r.relation ?? '')} ${String(r.title ?? '')} ${String(r.url)}`,
        )
      }
    })
  } finally {
    db.close()
  }
}

export function statusCommand(o: { json?: boolean }): void {
  const paths = resolvePaths()
  const status: Record<string, unknown> = {
    mirror: paths.mirrorRoot,
    mirror_exists: fs.existsSync(paths.mirrorRoot),
    config: paths.configPath,
    index: paths.indexPath,
    index_exists: fs.existsSync(paths.indexPath),
  }
  try {
    status.production_commands = loadConfig(paths).productionCommands
  } catch (err) {
    status.config_error = err instanceof Error ? err.message : String(err)
  }
  if (status.index_exists) {
    const db = openIndexReadOnly(paths.indexPath)
    try {
      status.machines = db
        .prepare(
          'SELECT folder, hostname, updated_at FROM machines ORDER BY folder',
        )
        .all()
      status.conversations = db
        .prepare(
          'SELECT source, kind, count(*) AS n, max(last_event_at) AS latest FROM conversations GROUP BY 1, 2 ORDER BY 1, 2',
        )
        .all()
      status.events = (
        db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }
      ).n
      status.stored_files = (
        db
          .prepare(
            'SELECT count(*) AS n FROM file_refs WHERE sha256 IS NOT NULL',
          )
          .get() as { n: number }
      ).n
      status.last_ingest = (
        db
          .prepare('SELECT max(ingested_at) AS t FROM ingested_segments')
          .get() as { t: string | null }
      ).t
      status.index_bytes = fs.statSync(paths.indexPath).size
    } finally {
      db.close()
    }
  }
  console.log(
    o.json
      ? JSON.stringify(status, null, 2)
      : Object.entries(status)
          .map(
            ([k, v]) =>
              `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`,
          )
          .join('\n'),
  )
}
