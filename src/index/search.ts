import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

type Row = Record<string, unknown>

/**
 * Turn a person's query into an FTS5 expression. Words and "quoted phrases"
 * must all match; OR joins alternatives; -word excludes; word* is a prefix.
 * Every term is quoted, so punctuation such as src/cli.ts or foo() is safe.
 */
export function toFtsQuery(query: string): string {
  const parts: string[] = []
  const re = /(-?)"([^"]*)"|(\S+)/g
  for (const m of query.matchAll(re)) {
    const neg = m[1] === '-' || (m[3]?.startsWith('-') && m[3].length > 1)
    if (m[3] && /^(OR|AND)$/.test(m[3])) {
      if (parts.length) {
        parts.push(m[3])
      }
      continue
    }
    let term = m[2] ?? m[3]?.replace(/^-/, '') ?? ''
    const prefix = !m[2] && term.endsWith('*') && term.length > 1
    if (prefix) {
      term = term.slice(0, -1)
    }
    if (!term.trim()) {
      continue
    }
    const quoted = `"${term.replace(/"/g, '""')}"${prefix ? '*' : ''}`
    if (neg) {
      if (parts.length && !/^(OR|AND)$/.test(parts[parts.length - 1] ?? '')) {
        parts.push(`NOT ${quoted}`)
      }
      continue
    }
    parts.push(quoted)
  }
  while (parts.length && /^(OR|AND)$/.test(parts[parts.length - 1] ?? '')) {
    parts.pop()
  }
  return parts.join(' ')
}

export interface SearchFilters {
  source?: string
  project?: string
  since?: string
  limit?: number
}

function filterSql(
  f: SearchFilters,
  alias = 'c',
): { sql: string; params: SQLInputValue[] } {
  const clauses: string[] = []
  const params: SQLInputValue[] = []
  if (f.source) {
    clauses.push(`${alias}.source = ?`)
    params.push(f.source)
  }
  if (f.project) {
    clauses.push(
      `${alias}.project_id IN (SELECT id FROM projects WHERE slug = ? OR slug LIKE ?)`,
    )
    params.push(f.project, `%/${f.project}`)
  }
  if (f.since) {
    clauses.push(`${alias}.last_event_at >= ?`)
    params.push(f.since)
  }
  return { sql: clauses.length ? `AND ${clauses.join(' AND ')}` : '', params }
}

/** "7d", "2w", "3m" or an ISO date, as an ISO timestamp. */
export function parseSince(value: string | undefined): string | undefined {
  if (!value) {
    return undefined
  }
  const m = /^(\d+)([dwm])$/.exec(value)
  if (m) {
    const days = Number(m[1]) * (m[2] === 'd' ? 1 : m[2] === 'w' ? 7 : 30)
    return new Date(Date.now() - days * 86_400_000).toISOString()
  }
  const t = Date.parse(value)
  if (Number.isNaN(t)) {
    throw new Error(`Can't read --since "${value}". Use 7d, 2w, 3m or a date.`)
  }
  return new Date(t).toISOString()
}

export interface ConversationHit {
  id: number
  title: string | null
  source: string
  project: string | null
  machine: string | null
  started_at: string | null
  last_event_at: string | null
  hits: number
  score: number
  best_event_id: number | null
  snippet: string | null
}

/** Conversations ranked by their best BM25 hits, with title matches weighted up. */
export function searchConversations(
  db: DatabaseSync,
  query: string,
  f: SearchFilters = {},
): ConversationHit[] {
  const q = toFtsQuery(query)
  if (!q) {
    return []
  }
  const filter = filterSql(f)
  const rows = db
    .prepare(
      `
      WITH hits AS (
        SELECT e.conversation_id AS cid, e.id AS eid, bm25(events_fts, 4.0, 2.0, 1.0) AS score
          FROM events_fts
          JOIN events e ON e.id = events_fts.rowid
          JOIN conversations c ON c.id = e.conversation_id
         WHERE events_fts MATCH ? ${filter.sql}
         ORDER BY score
         LIMIT 5000
      ),
      agg AS (
        SELECT cid, count(*) AS hits, min(score) AS best,
               (SELECT h2.eid FROM hits h2 WHERE h2.cid = hits.cid ORDER BY h2.score LIMIT 1) AS best_eid
          FROM hits GROUP BY cid
      ),
      titles AS (
        SELECT rowid AS cid, bm25(conversations_fts, 5.0, 1.0) AS tscore
          FROM conversations_fts WHERE conversations_fts MATCH ?
      )
      SELECT c.id, coalesce(c.title, substr(c.first_user_message, 1, 120)) AS title, c.source, p.slug AS project, m.hostname AS machine, c.started_at, c.last_event_at,
             coalesce(agg.hits, 0) AS hits, agg.best_eid AS best_event_id,
             coalesce(agg.best, 0) + 1.5 * coalesce(titles.tscore, 0) - ln(1 + coalesce(agg.hits, 0)) AS score
        FROM (SELECT cid FROM agg UNION SELECT cid FROM titles) ids
        JOIN conversations c ON c.id = ids.cid
        LEFT JOIN agg ON agg.cid = c.id
        LEFT JOIN titles ON titles.cid = c.id
        LEFT JOIN projects p ON p.id = c.project_id
        LEFT JOIN machines m ON m.id = c.machine_id
       WHERE 1 = 1 ${filter.sql}
       ORDER BY score
       LIMIT ?`,
    )
    .all(
      q,
      ...filter.params,
      q,
      ...filter.params,
      f.limit ?? 15,
    ) as unknown as ConversationHit[]
  const snip = db.prepare(
    `SELECT snippet(events_fts, -1, '«', '»', '…', 14) AS s FROM events_fts WHERE events_fts MATCH ? AND rowid = cast(? AS INTEGER)`,
  )
  for (const r of rows) {
    r.snippet = r.best_event_id
      ? ((snip.get(q, r.best_event_id) as { s?: string } | undefined)?.s ??
        null)
      : null
  }
  return rows
}

export interface EventHit {
  event_id: number
  conversation_id: number
  title: string | null
  source: string
  kind: string
  turn_index: number | null
  occurred_at: string | null
  score: number
  snippet: string
}

/** Individual messages and tool calls. */
export function searchEvents(
  db: DatabaseSync,
  query: string,
  f: SearchFilters & { dialogueOnly?: boolean } = {},
): EventHit[] {
  const q = toFtsQuery(query)
  if (!q) {
    return []
  }
  const filter = filterSql(f)
  const kinds = f.dialogueOnly
    ? `AND e.kind IN ('user_message', 'assistant_message')`
    : ''
  return db
    .prepare(
      `
      SELECT e.id AS event_id, e.conversation_id, coalesce(c.title, substr(c.first_user_message, 1, 120)) AS title, c.source, e.kind, e.turn_index, e.occurred_at,
             bm25(events_fts, 4.0, 2.0, 1.0) AS score,
             snippet(events_fts, -1, '«', '»', '…', 14) AS snippet
        FROM events_fts
        JOIN events e ON e.id = events_fts.rowid
        JOIN conversations c ON c.id = e.conversation_id
       WHERE events_fts MATCH ? ${kinds} ${filter.sql}
       ORDER BY score
       LIMIT ?`,
    )
    .all(q, ...filter.params, f.limit ?? 20) as unknown as EventHit[]
}

/** Exact substring search over what people and assistants wrote (3+ characters). */
export function searchExact(
  db: DatabaseSync,
  text: string,
  f: SearchFilters = {},
): EventHit[] {
  if (text.length < 3) {
    throw new Error('Exact search needs at least 3 characters.')
  }
  const filter = filterSql(f)
  return db
    .prepare(
      `
      SELECT e.id AS event_id, e.conversation_id, coalesce(c.title, substr(c.first_user_message, 1, 120)) AS title, c.source, e.kind, e.turn_index, e.occurred_at,
             0 AS score, snippet(dialogue_trigram, 0, '«', '»', '…', 14) AS snippet
        FROM dialogue_trigram
        JOIN events e ON e.id = dialogue_trigram.rowid
        JOIN conversations c ON c.id = e.conversation_id
       WHERE dialogue_trigram MATCH ? ${filter.sql}
       ORDER BY e.occurred_at DESC
       LIMIT ?`,
    )
    .all(
      `"${text.replace(/"/g, '""')}"`,
      ...filter.params,
      f.limit ?? 20,
    ) as unknown as EventHit[]
}

export function resolveConversation(db: DatabaseSync, ref: string): Row | null {
  const byId = /^\d+$/.test(ref)
    ? db.prepare('SELECT * FROM conversations WHERE id = ?').get(Number(ref))
    : undefined
  if (byId) {
    return byId as Row
  }
  const rows = db
    .prepare(
      'SELECT * FROM conversations WHERE source_conversation_id = ? OR source_conversation_id LIKE ? LIMIT 2',
    )
    .all(ref, `${ref}%`) as Row[]
  if (rows.length > 1) {
    throw new Error(
      `"${ref}" matches more than one conversation; use more of the id.`,
    )
  }
  return rows[0] ?? null
}

export interface TranscriptOptions {
  tools?: boolean
  reasoning?: boolean
  meta?: boolean
  maxToolOutput?: number
  turns?: [number, number]
}

export function transcriptRows(
  db: DatabaseSync,
  conversationId: number,
  o: TranscriptOptions = {},
): Row[] {
  const clauses = ['conversation_id = ?']
  const params: SQLInputValue[] = [conversationId]
  if (!o.tools) {
    clauses.push(`kind NOT IN ('tool_call', 'tool_result')`)
  }
  if (!o.reasoning) {
    clauses.push(`kind <> 'reasoning'`)
  }
  if (!o.meta) {
    clauses.push('is_meta = 0')
  }
  if (o.turns) {
    clauses.push('turn_index BETWEEN ? AND ?')
    params.push(o.turns[0], o.turns[1])
  }
  return db
    .prepare(
      `
      SELECT id, turn_index, occurred_at, role, kind, text, tool_category, tool_name, tool_summary, tool_status,
             tool_output, tool_output_truncated
        FROM events WHERE ${clauses.join(' AND ')} ORDER BY ordinal, sub_index`,
    )
    .all(...params) as Row[]
}

export function recentConversations(
  db: DatabaseSync,
  f: SearchFilters = {},
): Row[] {
  const filter = filterSql(f)
  return db
    .prepare(
      `
      SELECT c.id, coalesce(c.title, substr(c.first_user_message, 1, 120)) AS title, c.source, c.kind, p.slug AS project, m.hostname AS machine, c.started_at, c.last_event_at,
             (SELECT count(DISTINCT turn_index) FROM events e WHERE e.conversation_id = c.id) AS turns
        FROM conversations c
        LEFT JOIN projects p ON p.id = c.project_id
        LEFT JOIN machines m ON m.id = c.machine_id
       WHERE c.kind <> 'subagent' ${filter.sql}
       ORDER BY c.last_event_at DESC
       LIMIT ?`,
    )
    .all(...filter.params, f.limit ?? 20) as Row[]
}

export function searchFiles(
  db: DatabaseSync,
  fragment: string,
  f: SearchFilters & { stored?: boolean } = {},
): Row[] {
  const filter = filterSql(f)
  const stored = f.stored ? 'AND fr.sha256 IS NOT NULL' : ''
  const match = fragment.length >= 3
  return db
    .prepare(
      `
      SELECT fr.id, fr.conversation_id, coalesce(c.title, substr(c.first_user_message, 1, 120)) AS title, fr.role, fr.action, fr.path, fr.bytes, fr.sha256,
             fr.machine_folder, fr.stored_path, fr.occurred_at
        FROM file_refs fr
        JOIN conversations c ON c.id = fr.conversation_id
       WHERE ${match ? 'fr.id IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?)' : 'fr.path LIKE ?'}
             ${stored} ${filter.sql}
       ORDER BY fr.occurred_at DESC
       LIMIT ?`,
    )
    .all(
      match ? `path : "${fragment.replace(/"/g, '""')}"` : `%${fragment}%`,
      ...filter.params,
      f.limit ?? 30,
    ) as Row[]
}

export function searchLinks(
  db: DatabaseSync,
  opts: SearchFilters & { kind?: string; text?: string },
): Row[] {
  const filter = filterSql(opts)
  const clauses: string[] = []
  const params: SQLInputValue[] = []
  if (opts.kind) {
    clauses.push('l.kind = ?')
    params.push(opts.kind)
  }
  if (opts.text) {
    clauses.push(
      '(l.url LIKE ? OR l.title LIKE ? OR l.repo LIKE ? OR c.title LIKE ?)',
    )
    const like = `%${opts.text}%`
    params.push(like, like, like, like)
  }
  return db
    .prepare(
      `
      SELECT l.conversation_id, coalesce(c.title, substr(c.first_user_message, 1, 120)) AS conversation, l.kind, l.relation, l.file_type, l.title, l.url, l.repo,
             l.number, l.occurred_at
        FROM links l JOIN conversations c ON c.id = l.conversation_id
       WHERE 1 = 1 ${clauses.length ? `AND ${clauses.join(' AND ')}` : ''} ${filter.sql}
       ORDER BY l.occurred_at DESC
       LIMIT ?`,
    )
    .all(...params, ...filter.params, opts.limit ?? 30) as Row[]
}

const STOPWORDS = new Set(
  (
    'a an and are as at be but by can could did do does for from had has have how i if in into is it its ' +
    'me my of on or our should so that the their them then there these they this to was we were what when ' +
    'where which who why will with would you your about after all any been before both each just more most ' +
    'not now only other out over same some such than too very'
  ).split(' '),
)

/**
 * For the keyword half of a hybrid search: the query's meaningful words,
 * any of which may match, so a question phrased in full still finds hits.
 */
export function anyTermQuery(query: string): string {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.-]+/u)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
  return [...new Set(words)].join(' OR ')
}

export interface SemanticHit {
  id: number
  title: string | null
  source: string
  project: string | null
  last_event_at: string | null
  similarity: number | null
  keyword_rank: number | null
  semantic_rank: number | null
  score: number
  turn_index: number | null
  snippet: string | null
}

/**
 * Semantic and keyword results for conversations, merged with Reciprocal
 * Rank Fusion. `queryVector` is the normalised embedding of the query.
 */
export function searchHybrid(
  db: DatabaseSync,
  query: string,
  queryVector: Float32Array,
  f: SearchFilters = {},
  fromBlob: (b: Uint8Array) => Float32Array,
): SemanticHit[] {
  const filter = filterSql(f)
  const rows = db
    .prepare(
      `
      SELECT ch.conversation_id AS cid, ch.turn_index, ch.content, ch.embedding
        FROM chunks ch JOIN conversations c ON c.id = ch.conversation_id
       WHERE ch.embedding IS NOT NULL ${filter.sql}`,
    )
    .all(...filter.params) as Array<{
    cid: number
    turn_index: number
    content: string
    embedding: Uint8Array
  }>
  const best = new Map<number, { sim: number; turn: number; content: string }>()
  for (const r of rows) {
    const v = fromBlob(r.embedding)
    let sim = 0
    for (let i = 0; i < v.length; i++) {
      sim += (v[i] ?? 0) * (queryVector[i] ?? 0)
    }
    const prev = best.get(r.cid)
    if (!prev || sim > prev.sim) {
      best.set(r.cid, { sim, turn: r.turn_index, content: r.content })
    }
  }
  const semantic = [...best.entries()]
    .sort((a, b) => b[1].sim - a[1].sim)
    .slice(0, 100)
  const anyTerm = anyTermQuery(query)
  const keyword = anyTerm
    ? searchConversations(db, anyTerm, { ...f, limit: 100 })
    : []
  const k = 60
  const fused = new Map<number, SemanticHit>()
  semantic.forEach(([cid, s], i) => {
    fused.set(cid, {
      id: cid,
      title: null,
      source: '',
      project: null,
      last_event_at: null,
      similarity: s.sim,
      keyword_rank: null,
      semantic_rank: i + 1,
      score: 1 / (k + i + 1),
      turn_index: s.turn >= 0 ? s.turn : null,
      snippet: s.content.replace(/\s+/g, ' ').slice(0, 220),
    })
  })
  keyword.forEach((h, i) => {
    const hit = fused.get(h.id) ?? {
      id: h.id,
      title: null,
      source: '',
      project: null,
      last_event_at: null,
      similarity: null,
      keyword_rank: null,
      semantic_rank: null,
      score: 0,
      turn_index: null,
      snippet: null,
    }
    hit.keyword_rank = i + 1
    hit.score += 1 / (k + i + 1)
    hit.snippet = h.snippet ?? hit.snippet
    fused.set(h.id, hit)
  })
  const top = [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, f.limit ?? 15)
  const meta = db.prepare(`
    SELECT coalesce(c.title, substr(c.first_user_message, 1, 120)) AS title, c.source, p.slug AS project, c.last_event_at
      FROM conversations c LEFT JOIN projects p ON p.id = c.project_id WHERE c.id = ?`)
  for (const h of top) {
    const m = meta.get(h.id) as {
      title: string | null
      source: string
      project: string | null
      last_event_at: string | null
    }
    Object.assign(h, m)
  }
  return top
}
