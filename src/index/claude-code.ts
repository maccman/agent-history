import type { FileRecord } from '../export/files.js'
import { capChars } from '../text.js'
import { SYNC_SETTINGS } from '../settings.js'
import { describeTool, findCloudFiles, linkRelation } from './tools.js'

/** What the parser remembers about a conversation between segments. */
export interface ParserState {
  turnIndex: number
  /** API response ids whose token usage is already counted. */
  seenApi: string[]
  /** First source line not yet read, so a segment that overlaps an earlier one adds nothing twice. */
  nextLine?: number
}

export interface EventRow {
  ordinal: number
  sub_index: number
  turn_index: number | null
  source_event_id: string
  parent_source_event_id: string | null
  occurred_at: string | null
  role: string
  kind: string
  is_meta: number
  model: string | null
  text: string | null
  tool_name: string | null
  tool_category: string | null
  tool_server: string | null
  tool_call_id: string | null
  tool_summary: string | null
  tool_input: string | null
  tool_status: string | null
  api_message_id: string | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
}

export interface ToolResultPatch {
  tool_call_id: string
  ordinal: number
  source_event_id: string
  turn_index: number | null
  output: string
  bytes: number | null
  truncated: number
  status: string
  exit_code: number | null
  completed_at: string | null
}

export interface LinkRow {
  kind: string
  relation: string | null
  url: string
  provider: string | null
  external_id: string | null
  file_type: string | null
  repo: string | null
  number: number | null
  title: string | null
  occurred_at: string | null
}

export interface ConversationUpdate {
  title?: string
  firstUserMessage?: string
  model?: string
  gitBranch?: string
  costUsd?: number
  agentName?: string
  touchesProductionData?: boolean
  redactions: number
  startedAt: string | null
  lastEventAt: string | null
}

export interface ParsedSegment {
  events: EventRow[]
  patches: ToolResultPatch[]
  files: FileRecord[]
  links: LinkRow[]
  conversation: ConversationUpdate
}

type Rec = Record<string, unknown> & {
  type?: string
  uuid?: string
  parentUuid?: string | null
  logicalParentUuid?: string | null
  timestamp?: string
  isMeta?: boolean
  isCompactSummary?: boolean
  message?: {
    id?: string
    model?: string
    content?: unknown
    usage?: Record<string, number>
  }
  toolUseResult?: Record<string, unknown>
  _ah?: { line?: number }
}

const INJECTED = [
  '<system-reminder>',
  '<task-notification>',
  '<local-command-stdout>',
  '<local-command-stderr>',
  '<local-command-caveat>',
  '<ci-monitor-event>',
  '<side-sessions-event>',
  '<user-prompt-submit-hook>',
  'Caveat: The messages below',
  '[Request interrupted by user',
]

function isInjected(text: string): boolean {
  const t = text.trimStart()
  return INJECTED.some((p) => t.startsWith(p))
}

function blockText(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  return content
    .map((b) => {
      if (!b || typeof b !== 'object') {
        return ''
      }
      const block = b as Record<string, unknown>
      if (block.type === 'text') {
        return String(block.text ?? '')
      }
      if (block.type === 'image') {
        return '[image omitted]'
      }
      if (block.type === 'tool_reference') {
        return `[tool: ${String(block.tool_name ?? block.name ?? '')}]`
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function toolStatus(
  block: Record<string, unknown>,
  rec: Rec,
  output: string,
): string {
  if (block._ah_redacted) {
    return 'redacted'
  }
  if (
    rec.toolUseResult &&
    (rec.toolUseResult as Record<string, unknown>).interrupted === true
  ) {
    return 'interrupted'
  }
  if (block.is_error) {
    if (
      /doesn't want to proceed|was rejected|permission to use .* has been denied|denied by/i.test(
        output,
      )
    ) {
      return 'denied'
    }
    return 'error'
  }
  return 'completed'
}

/** Turn exported Claude Code records into index rows. */
export function parseClaudeSegment(
  records: unknown[],
  state: ParserState,
): ParsedSegment {
  const out: ParsedSegment = {
    events: [],
    patches: [],
    files: [],
    links: [],
    conversation: { redactions: 0, startedAt: null, lastEventAt: null },
  }
  const conv = out.conversation
  const seen = new Set(state.seenApi)
  const linkSeen = new Set<string>()
  // Inputs of tool calls in this segment, so a link in a result is judged by the command that made it.
  const callInputs = new Map<string, string>()

  const addCloudLinks = (
    text: string | null | undefined,
    context: string,
    ts: string | null,
  ) => {
    for (const f of findCloudFiles(text)) {
      if (linkSeen.has(f.externalId)) {
        continue
      }
      linkSeen.add(f.externalId)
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
  }

  for (const raw of records) {
    const rec = raw as Rec
    const type = rec.type
    if (type === '_ah.segment') {
      conv.redactions += Number(
        (rec as { redactions?: number }).redactions ?? 0,
      )
      continue
    }
    if (type === '_ah.file') {
      out.files.push(rec as unknown as FileRecord)
      continue
    }
    const ordinal = rec._ah?.line ?? 0
    const ts = rec.timestamp ?? null
    if (ts) {
      if (!conv.startedAt || ts < conv.startedAt) {
        conv.startedAt = ts
      }
      if (!conv.lastEventAt || ts > conv.lastEventAt) {
        conv.lastEventAt = ts
      }
    }
    if (typeof rec.gitBranch === 'string' && rec.gitBranch) {
      conv.gitBranch = rec.gitBranch
    }
    const uuid = rec.uuid ?? `line-${ordinal}`
    const parent = rec.parentUuid ?? rec.logicalParentUuid ?? null

    const base = {
      ordinal,
      turn_index: state.turnIndex >= 0 ? state.turnIndex : null,
      parent_source_event_id: parent,
      occurred_at: ts,
      model: null as string | null,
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

    switch (type) {
      case 'user': {
        const content = rec.message?.content
        let hasToolResult = false
        if (Array.isArray(content)) {
          for (const b of content as Array<Record<string, unknown>>) {
            if (b.type !== 'tool_result') {
              continue
            }
            hasToolResult = true
            const output = blockText(b.content)
            if (b._ah_redacted) {
              conv.touchesProductionData = true
            }
            const exit = /^Exit code (\d+)/.exec(output)
            out.patches.push({
              tool_call_id: String(b.tool_use_id ?? ''),
              ordinal,
              source_event_id: `${uuid}:${String(b.tool_use_id ?? '')}`,
              turn_index: base.turn_index,
              output,
              bytes:
                typeof b._ah_bytes === 'number'
                  ? b._ah_bytes
                  : Buffer.byteLength(output),
              truncated: b._ah_truncated ? 1 : 0,
              status: toolStatus(b, rec, output),
              exit_code: exit ? Number(exit[1]) : null,
              completed_at: ts,
            })
            addCloudLinks(
              output,
              callInputs.get(String(b.tool_use_id ?? '')) ?? output,
              ts,
            )
          }
        }
        // Claude Code appends injected context (rules, reminders) to the
        // person's own message; keep only what they wrote.
        const text = blockText(content)
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
          .trim()
        if (!text) {
          break
        }
        const compaction = rec.isCompactSummary === true
        const meta =
          rec.isMeta === true || compaction || hasToolResult || isInjected(text)
        if (!meta) {
          state.turnIndex += 1
          if (!conv.firstUserMessage) {
            conv.firstUserMessage =
              capChars(text, SYNC_SETTINGS.firstUserMessageMaxChars) ??
              undefined
          }
        }
        out.events.push({
          ...base,
          turn_index: state.turnIndex >= 0 ? state.turnIndex : null,
          sub_index: 0,
          source_event_id: uuid,
          role: compaction ? 'system' : 'user',
          kind: compaction ? 'compaction' : 'user_message',
          is_meta: meta ? 1 : 0,
          text,
        })
        break
      }
      case 'assistant': {
        const m = rec.message ?? {}
        const model = m.model && m.model !== '<synthetic>' ? m.model : null
        if (model) {
          conv.model = model
        }
        const blocks = Array.isArray(m.content)
          ? (m.content as Array<Record<string, unknown>>)
          : []
        let usageAssigned = false
        blocks.forEach((b, i) => {
          const usage = m.usage
          const apiId = m.id ?? null
          const takeUsage =
            !usageAssigned &&
            apiId !== null &&
            usage !== undefined &&
            !seen.has(apiId)
          if (takeUsage && apiId) {
            seen.add(apiId)
            usageAssigned = true
          }
          const tokens = takeUsage
            ? {
                input_tokens: usage?.input_tokens ?? null,
                output_tokens: usage?.output_tokens ?? null,
                cache_read_tokens: usage?.cache_read_input_tokens ?? null,
                cache_write_tokens: usage?.cache_creation_input_tokens ?? null,
              }
            : {}
          const row = {
            ...base,
            ...tokens,
            sub_index: i,
            source_event_id: i === 0 ? uuid : `${uuid}:${i}`,
            role: 'assistant',
            model,
            api_message_id: apiId,
          }
          if (b.type === 'text') {
            const text = String(b.text ?? '')
            if (!text.trim()) {
              return
            }
            const error = rec.isApiErrorMessage === true
            out.events.push({
              ...row,
              kind: error ? 'error' : 'assistant_message',
              is_meta: error ? 1 : 0,
              text,
            })
            addCloudLinks(text, text, ts)
          } else if (b.type === 'thinking') {
            const text = String(b.thinking ?? '')
            if (!text.trim()) {
              return
            }
            out.events.push({ ...row, kind: 'reasoning', is_meta: 0, text })
          } else if (b.type === 'tool_use') {
            const name = String(b.name ?? '')
            const input = (b.input ?? {}) as Record<string, unknown>
            const d = describeTool(name, input)
            out.events.push({
              ...row,
              kind: 'tool_call',
              is_meta: 0,
              text: null,
              tool_name: name,
              tool_category: d.category,
              tool_server: d.server,
              tool_call_id: String(b.id ?? ''),
              tool_summary: d.summary,
              tool_input: JSON.stringify(input),
              tool_status: 'running',
            })
            callInputs.set(String(b.id ?? ''), JSON.stringify(input))
            addCloudLinks(JSON.stringify(input), JSON.stringify(input), ts)
          }
        })
        break
      }
      case 'system': {
        const subtype = String(rec.subtype ?? '')
        let text: string | null = null
        let kind = 'system'
        if (subtype === 'compact_boundary') {
          const cm = (rec.compactMetadata ?? {}) as Record<string, unknown>
          text = `Context compacted (${String(cm.trigger ?? 'auto')}, ${String(cm.preTokens ?? '?')} → ${String(cm.postTokens ?? '?')} tokens)`
          kind = 'compaction'
        } else if (subtype === 'api_error') {
          text = `API error: ${capChars(JSON.stringify(rec.error ?? rec.content ?? ''), 500)}`
          kind = 'error'
        } else if (
          subtype === 'informational' &&
          typeof rec.content === 'string'
        ) {
          text = rec.content
        } else if (
          subtype === 'stop_hook_summary' &&
          Array.isArray(rec.hookErrors) &&
          rec.hookErrors.length > 0
        ) {
          text = `Hook errors: ${capChars(JSON.stringify(rec.hookErrors), 1000)}`
        }
        if (text) {
          out.events.push({
            ...base,
            sub_index: 0,
            source_event_id: uuid,
            role: 'system',
            kind,
            is_meta: 1,
            text,
          })
        }
        break
      }
      case 'custom-title':
        if (typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
          conv.title = rec.customTitle.trim()
        }
        break
      case 'agent-name':
        if (typeof rec.agentName === 'string') {
          conv.agentName = rec.agentName
        }
        break
      case 'cost-state':
        if (typeof rec.totalCostUSD === 'number') {
          conv.costUsd = rec.totalCostUSD
        }
        break
      case 'pr-link':
        if (typeof rec.prUrl === 'string') {
          out.links.push({
            kind: 'pull_request',
            relation: null,
            url: rec.prUrl,
            provider: 'github',
            external_id: null,
            file_type: null,
            repo:
              typeof rec.prRepository === 'string' ? rec.prRepository : null,
            number: typeof rec.prNumber === 'number' ? rec.prNumber : null,
            title: null,
            occurred_at: ts,
          })
        }
        break
      case 'frame-link':
        if (typeof rec.frameUrl === 'string') {
          out.links.push({
            kind: 'artifact',
            relation: 'created',
            url: rec.frameUrl,
            provider: 'claude_artifacts',
            external_id: null,
            file_type: null,
            repo: null,
            number: null,
            title: typeof rec.title === 'string' ? rec.title : null,
            occurred_at: ts,
          })
        }
        break
      default:
        break
    }
  }
  state.seenApi = [...seen].slice(-5000)
  return out
}
