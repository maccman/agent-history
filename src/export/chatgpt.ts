import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { RedactionTally, redactDeep } from '../redact.js'
import { SYNC_SETTINGS } from '../settings.js'
import { omitBinaryDeep, preview } from '../text.js'
import {
  SEGMENT_FORMAT,
  type MirrorWriter,
  type SegmentHeader,
} from './mirror.js'
import type { ExportState, FileState } from './state.js'

export const CHATGPT = 'chatgpt'

interface Node {
  id: string
  parent: string | null
  children?: string[]
  message: Message | null
}

interface Message {
  id: string
  author: { role: string; name?: string | null }
  create_time?: number | null
  content?: {
    content_type?: string
    parts?: unknown[]
    text?: string
    language?: string
    thoughts?: unknown[]
    content?: string
  }
  recipient?: string
  metadata?: Record<string, unknown>
}

export interface ChatGPTConversation {
  id?: string
  conversation_id?: string
  title?: string
  create_time?: number
  update_time?: number
  mapping: Record<string, Node>
  current_node?: string
  default_model_slug?: string
  is_archived?: boolean
  gizmo_id?: string | null
}

/** conversations.json from an export zip, its unzipped folder, or the file itself. */
export function readChatGPTExport(input: string): ChatGPTConversation[] {
  const st = fs.statSync(input)
  let text: string
  if (st.isDirectory()) {
    text = fs.readFileSync(path.join(input, 'conversations.json'), 'utf8')
  } else if (input.endsWith('.zip')) {
    text = execFileSync('unzip', ['-p', input, 'conversations.json'], {
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024 * 1024,
    })
  } else {
    text = fs.readFileSync(input, 'utf8')
  }
  const data = JSON.parse(text) as unknown
  if (!Array.isArray(data)) {
    throw new Error(
      `${input} doesn't look like a ChatGPT export: conversations.json should be a list.`,
    )
  }
  return data as ChatGPTConversation[]
}

/** Messages on the conversation's current branch, oldest first. Edits create branches; only the one shown is kept. */
export function activeBranch(conv: ChatGPTConversation): Message[] {
  const out: Message[] = []
  let id: string | null | undefined = conv.current_node
  if (!id || !conv.mapping[id]) {
    // No current node: follow the last child from the root.
    const root = Object.values(conv.mapping).find((n) => !n.parent)
    id = root?.id
    while (id && conv.mapping[id]?.children?.length) {
      const kids: string[] = conv.mapping[id]?.children ?? []
      id = kids[kids.length - 1]
    }
  }
  const seen = new Set<string>()
  while (id && conv.mapping[id] && !seen.has(id)) {
    seen.add(id)
    const node: Node = conv.mapping[id] as Node
    if (node.message) {
      out.push(node.message)
    }
    id = node.parent
  }
  return out.reverse()
}

function trimMessage(
  m: Message,
  tally: RedactionTally,
): Record<string, unknown> | null {
  const rec = JSON.parse(JSON.stringify(m)) as Record<string, unknown> & {
    content?: Message['content']
    metadata?: Record<string, unknown>
  }
  const role = m.author?.role
  const ct = m.content?.content_type ?? ''
  // Empty system scaffolding and hidden context messages carry nothing to search.
  if (
    role === 'system' &&
    !(m.content?.parts ?? []).some((p) => typeof p === 'string' && p.trim())
  ) {
    return null
  }
  if (rec.metadata) {
    // Keep only what the index uses; the rest is UI state.
    const meta = rec.metadata
    rec.metadata = {
      model_slug: meta.model_slug,
      attachments: Array.isArray(meta.attachments)
        ? (meta.attachments as Array<Record<string, unknown>>).map((a) => ({
            name: a.name,
            mime_type: a.mime_type,
            size: a.size,
          }))
        : undefined,
      is_visually_hidden_from_conversation:
        meta.is_visually_hidden_from_conversation,
    }
  }
  omitBinaryDeep(rec)
  if (
    role === 'tool' ||
    ct === 'execution_output' ||
    ct === 'tether_browsing_display' ||
    ct === 'tether_quote'
  ) {
    const c = rec.content as Record<string, unknown>
    for (const key of ['text', 'result', 'content']) {
      if (typeof c?.[key] === 'string') {
        const p = preview(
          c[key] as string,
          SYNC_SETTINGS.toolOutputHeadBytes,
          SYNC_SETTINGS.toolOutputTailBytes,
        )
        c[key] = p.text
        if (p.truncated) {
          c._ah_truncated = true
        }
      }
    }
    if (Array.isArray(c?.parts)) {
      c.parts = (c.parts as unknown[]).map((p) =>
        typeof p === 'string'
          ? preview(
              p,
              SYNC_SETTINGS.toolOutputHeadBytes,
              SYNC_SETTINGS.toolOutputTailBytes,
            ).text
          : p,
      )
    }
  }
  // Image parts (asset pointers) carry no text; mark them.
  if (Array.isArray(rec.content?.parts)) {
    rec.content.parts = rec.content.parts.map((p) =>
      p &&
      typeof p === 'object' &&
      String((p as Record<string, unknown>).content_type ?? '').includes(
        'image',
      )
        ? { content_type: 'image_omitted' }
        : p,
    )
  }
  return redactDeep(rec, tally)
}

export interface ChatGPTImportResult {
  conversations: number
  imported: number
  unchanged: number
  messages: number
  redactions: number
}

/**
 * Import a ChatGPT data export into this Mac's mirror folder. Each export is
 * a snapshot, so a conversation is written again (as a new generation) only
 * when its update time changed.
 */
export function importChatGPT(
  conversations: ChatGPTConversation[],
  state: ExportState,
  mirror: MirrorWriter,
  save: () => void,
): ChatGPTImportResult {
  const result: ChatGPTImportResult = {
    conversations: conversations.length,
    imported: 0,
    unchanged: 0,
    messages: 0,
    redactions: 0,
  }
  for (const conv of conversations) {
    const id = conv.conversation_id ?? conv.id
    if (!id || !conv.mapping) {
      continue
    }
    const key = `${CHATGPT}:${id}`
    const prev = state.files[key]
    const version = String(conv.update_time ?? conv.create_time ?? 0)
    if (prev && prev.extra?.update_time === version) {
      result.unchanged += 1
      continue
    }
    const tally = new RedactionTally()
    const records: unknown[] = []
    activeBranch(conv).forEach((m, i) => {
      const r = trimMessage(m, tally)
      if (r) {
        r._ah = { line: i }
        records.push(r)
      }
    })
    const generation = (prev?.generation ?? 0) + 1
    const ts = (t: number | undefined | null) =>
      typeof t === 'number' ? new Date(t * 1000).toISOString() : null
    const header: SegmentHeader = {
      type: '_ah.segment',
      format: SEGMENT_FORMAT,
      source: CHATGPT,
      source_conversation_id: id,
      file_kind: 'export',
      generation,
      start_line: 0,
      end_line: records.length,
      start_byte: 0,
      end_byte: 0,
      exported_at: new Date().toISOString(),
      skipped: {},
      redactions: tally.count,
    }
    mirror.writeSegment(header, records)
    const fs0: FileState = {
      source: CHATGPT,
      sourceConversationId: id,
      size: 0,
      mtimeMs: 0,
      offset: 0,
      line: records.length,
      prefixLen: 0,
      prefixSha: null,
      generation,
      productionCalls: [],
      firstTs: ts(conv.create_time),
      lastTs: ts(conv.update_time),
      files: {},
      extra: { update_time: version },
    }
    state.files[key] = fs0
    mirror.writeMeta(CHATGPT, id, {
      format: SEGMENT_FORMAT,
      source: CHATGPT,
      source_conversation_id: id,
      kind: 'chat',
      generation,
      title: conv.title ?? null,
      title_source: conv.title ? 'source' : null,
      archived: conv.is_archived === true,
      model: conv.default_model_slug ?? null,
      cwd: null,
      project: null,
      first_event_at: fs0.firstTs,
      last_event_at: fs0.lastTs,
      gizmo_id: conv.gizmo_id ?? null,
    })
    result.imported += 1
    result.messages += records.length
    result.redactions += tally.count
  }
  save()
  return result
}
