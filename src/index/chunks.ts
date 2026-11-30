import type { DatabaseSync } from 'node:sqlite'
import { sha256 } from '../fsutil.js'
import { splitChunks } from '../text.js'

/** Characters per chunk: comfortably inside the embedding model's context. */
const CHUNK_CHARS = 1800
/** Turn index used for the conversation-level chunk (title and first prompt). */
export const CONVERSATION_CHUNK = -1

/**
 * Rebuild the semantic-search chunks of some conversations from their
 * events: one chunk per turn (prompt, answers and tool summaries) plus one
 * for the title and first prompt. Unchanged chunks keep their embeddings.
 */
export function rebuildChunks(
  db: DatabaseSync,
  conversationIds: Iterable<number>,
): number {
  const turns = db.prepare(`
    SELECT turn_index,
           group_concat(
             CASE kind
               WHEN 'user_message' THEN 'User: ' || text
               WHEN 'assistant_message' THEN 'Assistant: ' || text
               WHEN 'tool_call' THEN 'Tool: ' || coalesce(tool_summary, tool_name)
             END,
             char(10)
           ) AS body
      FROM (SELECT * FROM events
             WHERE conversation_id = ? AND is_meta = 0 AND turn_index IS NOT NULL
               AND kind IN ('user_message', 'assistant_message', 'tool_call')
             ORDER BY ordinal, sub_index)
     GROUP BY turn_index`)
  const conv = db.prepare(
    'SELECT title, first_user_message FROM conversations WHERE id = ?',
  )
  const existing = db.prepare(
    'SELECT turn_index, chunk_index, content_sha FROM chunks WHERE conversation_id = ?',
  )
  const upsert = db.prepare(`
    INSERT INTO chunks (conversation_id, turn_index, chunk_index, content, content_sha) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (conversation_id, turn_index, chunk_index) DO UPDATE SET
      content = excluded.content, content_sha = excluded.content_sha, embedding = NULL, model = NULL
    WHERE chunks.content_sha <> excluded.content_sha`)
  const remove = db.prepare(
    'DELETE FROM chunks WHERE conversation_id = ? AND turn_index = ? AND chunk_index = ?',
  )
  let changed = 0
  db.exec('BEGIN')
  try {
    for (const id of conversationIds) {
      const wanted = new Map<string, string>()
      const c = conv.get(id) as
        { title: string | null; first_user_message: string | null } | undefined
      const header = [c?.title, c?.first_user_message]
        .filter(Boolean)
        .join('\n')
      if (header) {
        wanted.set(`${CONVERSATION_CHUNK}:0`, header.slice(0, CHUNK_CHARS))
      }
      for (const t of turns.all(id) as Array<{
        turn_index: number
        body: string | null
      }>) {
        if (!t.body) {
          continue
        }
        splitChunks(t.body, CHUNK_CHARS).forEach((piece, i) =>
          wanted.set(`${t.turn_index}:${i}`, piece),
        )
      }
      const have = new Map<string, string>()
      for (const r of existing.all(id) as Array<{
        turn_index: number
        chunk_index: number
        content_sha: string
      }>) {
        have.set(`${r.turn_index}:${r.chunk_index}`, r.content_sha)
      }
      for (const [key, content] of wanted) {
        const sha = sha256(content)
        if (have.get(key) === sha) {
          continue
        }
        const [turn, chunk] = key.split(':').map(Number)
        upsert.run(id, turn ?? 0, chunk ?? 0, content, sha)
        changed += 1
      }
      for (const key of have.keys()) {
        if (!wanted.has(key)) {
          const [turn, chunk] = key.split(':').map(Number)
          remove.run(id, turn ?? 0, chunk ?? 0)
        }
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return changed
}
