import { SYNC_SETTINGS } from '../settings.js'
import { capChars, firstLine } from '../text.js'
import type { EventRow, ParsedSegment, ParserState } from './claude-code.js'
import { findCloudFiles, linkRelation } from './tools.js'

type Rec = Record<string, unknown> & {
  _ah?: { line?: number }
  author?: { role?: string; name?: string | null }
  create_time?: number | null
  recipient?: string
  content?: {
    content_type?: string
    parts?: unknown[]
    text?: string
    thoughts?: Array<{ summary?: string; content?: string }>
    content?: string
  }
  metadata?: {
    model_slug?: string
    attachments?: Array<{ name?: string }>
    is_visually_hidden_from_conversation?: boolean
  }
}

interface ChatState extends ParserState {
  pending?: string[]
}

function textOf(content: Rec['content']): string {
  if (!content) {
    return ''
  }
  const parts = (content.parts ?? []).map((p) => {
    if (typeof p === 'string') {
      return p
    }
    if (p && typeof p === 'object') {
      const o = p as Record<string, unknown>
      if (String(o.content_type ?? '').includes('image')) {
        return '[image omitted]'
      }
      if (typeof o.text === 'string') {
        return o.text
      }
    }
    return ''
  })
  const thoughts = (content.thoughts ?? []).map((t) =>
    [t.summary, t.content].filter(Boolean).join('\n'),
  )
  return [...parts, content.text ?? '', content.content ?? '', ...thoughts]
    .filter((s) => s && s.trim())
    .join('\n')
}

/** What a ChatGPT tool recipient does, in the shared vocabulary. */
function category(recipient: string): string {
  if (recipient === 'python' || recipient.startsWith('python')) {
    return 'shell'
  }
  if (
    recipient.includes('browser') ||
    recipient === 'web' ||
    recipient.startsWith('web.')
  ) {
    return 'web_search'
  }
  if (
    recipient.includes('dalle') ||
    recipient.includes('image') ||
    recipient === 't2uay3k.sj1i4kz'
  ) {
    return 'image_generation'
  }
  if (recipient.includes('file_search') || recipient.includes('myfiles')) {
    return 'search'
  }
  if (recipient.startsWith('canmore')) {
    return 'write'
  }
  return 'other'
}

/** Turn an imported ChatGPT conversation into index rows. */
export function parseChatGPTSegment(
  records: unknown[],
  parserState: ParserState,
): ParsedSegment {
  const state = parserState as ChatState
  const pending = state.pending ?? []
  const out: ParsedSegment = {
    events: [],
    patches: [],
    files: [],
    links: [],
    conversation: { redactions: 0, startedAt: null, lastEventAt: null },
  }
  const conv = out.conversation
  for (const raw of records) {
    const rec = raw as Rec
    if (rec.type === '_ah.segment') {
      conv.redactions += Number(
        (rec as { redactions?: number }).redactions ?? 0,
      )
      continue
    }
    const ordinal = rec._ah?.line ?? 0
    const ts =
      typeof rec.create_time === 'number'
        ? new Date(rec.create_time * 1000).toISOString()
        : null
    if (ts) {
      if (!conv.startedAt || ts < conv.startedAt) {
        conv.startedAt = ts
      }
      if (!conv.lastEventAt || ts > conv.lastEventAt) {
        conv.lastEventAt = ts
      }
    }
    const model = rec.metadata?.model_slug ?? null
    if (model) {
      conv.model = model
    }
    const role = rec.author?.role ?? ''
    const ct = rec.content?.content_type ?? ''
    const recipient = rec.recipient ?? 'all'
    const id = String(rec.id ?? `msg-${ordinal}`)
    const text = textOf(rec.content)
    const hidden = rec.metadata?.is_visually_hidden_from_conversation === true
    const base: Omit<
      EventRow,
      'kind' | 'role' | 'text' | 'sub_index' | 'source_event_id' | 'is_meta'
    > = {
      ordinal,
      turn_index: state.turnIndex >= 0 ? state.turnIndex : null,
      parent_source_event_id: null,
      occurred_at: ts,
      model,
      tool_name: null,
      tool_category: null,
      tool_server: null,
      tool_call_id: null,
      tool_summary: null,
      tool_input: null,
      tool_status: null,
      api_message_id: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
    }
    if (role === 'user') {
      const attachments = (rec.metadata?.attachments ?? [])
        .map((a) => `[attached: ${String(a.name ?? 'file')}]`)
        .join('\n')
      const body = [text, attachments].filter(Boolean).join('\n')
      if (!body.trim()) {
        continue
      }
      if (!hidden) {
        state.turnIndex += 1
        if (!conv.firstUserMessage) {
          conv.firstUserMessage =
            capChars(body, SYNC_SETTINGS.firstUserMessageMaxChars) ?? undefined
        }
      }
      out.events.push({
        ...base,
        turn_index: state.turnIndex >= 0 ? state.turnIndex : null,
        sub_index: 0,
        source_event_id: id,
        role: 'user',
        kind: 'user_message',
        is_meta: hidden ? 1 : 0,
        text: body,
      })
      continue
    }
    if (role === 'system') {
      if (text.trim()) {
        out.events.push({
          ...base,
          sub_index: 0,
          source_event_id: id,
          role: 'system',
          kind: 'system',
          is_meta: 1,
          text,
        })
      }
      continue
    }
    if (role === 'tool') {
      const callId = pending.shift() ?? `${id}:orphan`
      out.patches.push({
        tool_call_id: callId,
        ordinal,
        source_event_id: `${id}:result`,
        turn_index: base.turn_index,
        output: text,
        bytes: Buffer.byteLength(text),
        truncated: 0,
        status: 'completed',
        exit_code: null,
        completed_at: ts,
      })
      continue
    }
    if (role === 'assistant') {
      if (ct === 'thoughts' || ct === 'reasoning_recap') {
        if (text.trim()) {
          out.events.push({
            ...base,
            sub_index: 0,
            source_event_id: id,
            role: 'assistant',
            kind: 'reasoning',
            is_meta: 0,
            text,
          })
        }
        continue
      }
      if (recipient !== 'all') {
        pending.push(id)
        out.events.push({
          ...base,
          sub_index: 0,
          source_event_id: id,
          role: 'assistant',
          kind: 'tool_call',
          is_meta: 0,
          text: null,
          tool_name: recipient,
          tool_category: category(recipient),
          tool_server: null,
          tool_call_id: id,
          tool_summary: firstLine(`${recipient}: ${text}`),
          tool_input: JSON.stringify({
            recipient,
            input: text.slice(0, SYNC_SETTINGS.toolInputStringMaxBytes),
          }),
          tool_status: 'running',
        })
        continue
      }
      if (text.trim()) {
        out.events.push({
          ...base,
          sub_index: 0,
          source_event_id: id,
          role: 'assistant',
          kind: 'assistant_message',
          is_meta: 0,
          text,
        })
        for (const f of findCloudFiles(text)) {
          out.links.push({
            kind: 'cloud_file',
            relation: linkRelation(text),
            url: f.url,
            provider: 'google_drive',
            external_id: f.externalId,
            file_type: f.fileType,
            repo: null,
            number: null,
            title: null,
            occurred_at: ts,
          })
        }
      }
    }
  }
  state.pending = pending.slice(-200)
  return out
}
