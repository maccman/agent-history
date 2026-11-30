import type { FileRecord } from '../export/files.js'
import { SYNC_SETTINGS } from '../settings.js'
import { capChars } from '../text.js'
import type { EventRow, ParsedSegment, ParserState } from './claude-code.js'
import { describeTool, findCloudFiles, linkRelation } from './tools.js'

type Step = Record<string, unknown> & { _ah?: { line?: number } }

/** Parser state plus the queue of tool calls still waiting for their result step. */
interface AntigravityState extends ParserState {
  pending?: string[]
}

function status(step: Step): string {
  if (step._ah_redacted) {
    return 'redacted'
  }
  switch (step.status) {
    case 'ERROR':
    case 'INVALID':
      return 'error'
    case 'RUNNING':
      return 'running'
    default:
      return 'completed'
  }
}

/** Turn exported Antigravity steps into index rows. Results pair with calls in order. */
export function parseAntigravitySegment(
  records: unknown[],
  parserState: ParserState,
): ParsedSegment {
  const state = parserState as AntigravityState
  const pending = state.pending ?? []
  const out: ParsedSegment = {
    events: [],
    patches: [],
    files: [],
    links: [],
    conversation: { redactions: 0, startedAt: null, lastEventAt: null },
  }
  const conv = out.conversation
  const callInputs = new Map<string, string>()
  for (const raw of records) {
    const step = raw as Step
    const type = String(step.type ?? '')
    if (type === '_ah.segment') {
      conv.redactions += Number(
        (step as { redactions?: number }).redactions ?? 0,
      )
      continue
    }
    if (type === '_ah.file') {
      out.files.push(step as unknown as FileRecord)
      continue
    }
    const ordinal = step._ah?.line ?? 0
    const ts = typeof step.created_at === 'string' ? step.created_at : null
    if (ts) {
      if (!conv.startedAt || ts < conv.startedAt) {
        conv.startedAt = ts
      }
      if (!conv.lastEventAt || ts > conv.lastEventAt) {
        conv.lastEventAt = ts
      }
    }
    const model = typeof step.model === 'string' ? step.model : null
    if (model) {
      conv.model = model
    }
    const id = `step-${String(step.step_index ?? ordinal)}`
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
    const content = typeof step.content === 'string' ? step.content : ''
    switch (type) {
      case 'USER_INPUT': {
        if (!content.trim()) {
          break
        }
        state.turnIndex += 1
        if (!conv.firstUserMessage) {
          conv.firstUserMessage =
            capChars(content, SYNC_SETTINGS.firstUserMessageMaxChars) ??
            undefined
        }
        out.events.push({
          ...base,
          turn_index: state.turnIndex,
          sub_index: 0,
          source_event_id: id,
          role: 'user',
          kind: 'user_message',
          is_meta: 0,
          text: content,
        })
        break
      }
      case 'PLANNER_RESPONSE': {
        let sub = 0
        const tokens = {
          input_tokens:
            typeof step.input_tokens === 'number' ? step.input_tokens : null,
          output_tokens:
            typeof step.output_tokens === 'number' ? step.output_tokens : null,
          cache_read_tokens:
            typeof step.cache_read_tokens === 'number'
              ? step.cache_read_tokens
              : null,
        }
        let usage: typeof tokens | Record<string, never> = tokens
        const take = () => {
          const u = usage
          usage = {}
          return u
        }
        if (typeof step.thinking === 'string' && step.thinking.trim()) {
          out.events.push({
            ...base,
            ...take(),
            sub_index: sub++,
            source_event_id: `${id}:thinking`,
            role: 'assistant',
            kind: 'reasoning',
            is_meta: 0,
            text: step.thinking,
          })
        }
        if (content.trim()) {
          out.events.push({
            ...base,
            ...take(),
            sub_index: sub++,
            source_event_id: id,
            role: 'assistant',
            kind: 'assistant_message',
            is_meta: 0,
            text: content,
          })
          for (const f of findCloudFiles(content)) {
            out.links.push({
              kind: 'cloud_file',
              relation: linkRelation(content),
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
        const calls =
          (step.tool_calls as Array<Record<string, unknown>> | undefined) ?? []
        calls.forEach((call, i) => {
          const name = String(call.name ?? '')
          const args = (call.args ?? {}) as Record<string, unknown>
          const callId = `${id}:call${i}`
          const d = describeTool(name, args)
          callInputs.set(callId, JSON.stringify(args))
          pending.push(callId)
          out.events.push({
            ...base,
            ...take(),
            sub_index: sub++,
            source_event_id: callId,
            role: 'assistant',
            kind: 'tool_call',
            is_meta: 0,
            text: null,
            tool_name: name,
            tool_category: d.category,
            tool_server: d.server,
            tool_call_id: callId,
            tool_summary: d.summary,
            tool_input: JSON.stringify(args),
            tool_status: 'running',
          })
        })
        break
      }
      case 'GENERIC': {
        const callId = pending.shift() ?? `${id}:orphan`
        if (step._ah_redacted) {
          conv.touchesProductionData = true
        }
        out.patches.push({
          tool_call_id: callId,
          ordinal,
          source_event_id: `${id}:result`,
          turn_index: base.turn_index,
          output: content,
          bytes:
            typeof step._ah_bytes === 'number'
              ? step._ah_bytes
              : Buffer.byteLength(content),
          truncated: step._ah_truncated ? 1 : 0,
          status: status(step),
          exit_code: null,
          completed_at: ts,
        })
        const context = callInputs.get(callId) ?? content
        for (const f of findCloudFiles(content)) {
          out.links.push({
            kind: 'cloud_file',
            relation: linkRelation(context),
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
        break
      }
      case 'SYSTEM_MESSAGE':
      case 'CHECKPOINT':
      case 'ERROR_MESSAGE': {
        const text =
          content ||
          (typeof step.error === 'string'
            ? step.error
            : JSON.stringify(step.error ?? ''))
        if (text && text !== '""') {
          out.events.push({
            ...base,
            sub_index: 0,
            source_event_id: id,
            role: 'system',
            kind:
              type === 'CHECKPOINT'
                ? 'compaction'
                : type === 'ERROR_MESSAGE'
                  ? 'error'
                  : 'system',
            is_meta: 1,
            text: capChars(text, 8000),
          })
        }
        break
      }
      default:
        break
    }
  }
  state.pending = pending.slice(-200)
  return out
}
