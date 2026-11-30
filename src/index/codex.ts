import type { FileRecord } from '../export/files.js'
import { SYNC_SETTINGS } from '../settings.js'
import { capChars, firstLine } from '../text.js'
import type { EventRow, ParsedSegment, ParserState } from './claude-code.js'
import { describeTool, findCloudFiles, linkRelation } from './tools.js'

type Rec = Record<string, unknown> & { _ah?: { line?: number } }
type Item = Record<string, unknown>

function textParts(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : ''
  }
  return content
    .map((c) => {
      if (typeof c === 'string') {
        return c
      }
      const part = c as Record<string, unknown>
      if (typeof part.text === 'string') {
        return part.text
      }
      if (String(part.type ?? '').includes('image')) {
        return '[image omitted]'
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function iso(ms: unknown): string | null {
  return typeof ms === 'number' ? new Date(ms).toISOString() : null
}

function status(item: Item): string {
  if (item._ah_redacted) {
    return 'redacted'
  }
  const s = String(item.status ?? 'completed')
  if (s === 'failed' || item.success === false) {
    return 'error'
  }
  if (s === 'declined' || s === 'rejected') {
    return 'denied'
  }
  if (s === 'inProgress' || s === 'running') {
    return 'running'
  }
  return 'completed'
}

/** Name, input and output text of a Codex tool item, in the shared shape. */
function toolOf(item: Item): {
  name: string
  input: Record<string, unknown>
  output: string
  exit: number | null
} | null {
  switch (item.type) {
    case 'commandExecution':
      return {
        name: 'shell',
        input: { command: item.command, cwd: item.cwd },
        output: String(item.aggregatedOutput ?? ''),
        exit: typeof item.exitCode === 'number' ? item.exitCode : null,
      }
    case 'fileChange': {
      const changes =
        (item.changes as Array<Record<string, unknown>> | undefined) ?? []
      return {
        name: 'apply_patch',
        input: { paths: changes.map((c) => c.path) },
        output: changes
          .map((c) => `${String(c.path)}\n${String(c.diff ?? '')}`)
          .join('\n'),
        exit: null,
      }
    }
    case 'mcpToolCall': {
      const result = item.result as Record<string, unknown> | undefined
      return {
        name: `mcp__${String(item.server ?? '')}__${String(item.tool ?? '')}`,
        input: (item.arguments as Record<string, unknown>) ?? {},
        output:
          typeof result?._ah_redacted === 'string'
            ? result._ah_redacted
            : textParts(result?.content),
        exit: null,
      }
    }
    case 'dynamicToolCall':
      return {
        name: `${String(item.namespace ?? 'dynamic')}.${String(item.tool ?? '')}`,
        input: (item.arguments as Record<string, unknown>) ?? {},
        output: textParts(item.contentItems),
        exit: null,
      }
    case 'webSearch': {
      const results =
        (item.results as Array<Record<string, unknown>> | undefined) ?? []
      return {
        name: 'web_search',
        input: { query: item.query },
        output: results
          .map((r) => `${String(r.title ?? '')} ${String(r.url ?? '')}`)
          .join('\n'),
        exit: null,
      }
    }
    case 'imageView':
      return {
        name: 'image_view',
        input: { path: item.path },
        output: '',
        exit: null,
      }
    case 'imageGeneration':
      return {
        name: 'image_generation',
        input: { prompt: item.revisedPrompt },
        output: String(item.savedPath ?? ''),
        exit: null,
      }
    case 'collabAgentToolCall':
      return {
        name: 'collab_agent',
        input: {
          tool: item.tool,
          prompt: item.prompt,
          receivers: item.receiverThreadIds,
        },
        output: '',
        exit: null,
      }
    default:
      return null
  }
}

const CATEGORY: Record<string, string> = {
  shell: 'shell',
  apply_patch: 'edit',
  web_search: 'web_search',
  image_view: 'image_view',
  image_generation: 'image_generation',
  collab_agent: 'subagent',
}

/** Turn exported Codex records into index rows. */
export function parseCodexSegment(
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
  for (const raw of records) {
    const rec = raw as Rec
    const type = String(rec.type ?? '')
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
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null
    if (ts) {
      if (!conv.startedAt || ts < conv.startedAt) {
        conv.startedAt = ts
      }
      if (!conv.lastEventAt || ts > conv.lastEventAt) {
        conv.lastEventAt = ts
      }
    }
    const payload = (rec.payload ?? {}) as Record<string, unknown>
    if (type === 'turn_context' && typeof payload.model === 'string') {
      conv.model = payload.model
      continue
    }
    const base: Omit<
      EventRow,
      'kind' | 'role' | 'text' | 'sub_index' | 'source_event_id' | 'is_meta'
    > = {
      ordinal,
      turn_index: state.turnIndex >= 0 ? state.turnIndex : null,
      parent_source_event_id: null,
      occurred_at: ts,
      model: conv.model ?? null,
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
    if (type === 'compacted') {
      out.events.push({
        ...base,
        sub_index: 0,
        source_event_id: `compacted:${ordinal}`,
        role: 'system',
        kind: 'compaction',
        is_meta: 1,
        text: capChars(String(payload.message ?? 'Context compacted'), 4000),
      })
      continue
    }
    if (type !== 'event_msg') {
      continue
    }
    if (payload.type === 'turn_aborted') {
      out.events.push({
        ...base,
        sub_index: 0,
        source_event_id: `aborted:${ordinal}`,
        role: 'system',
        kind: 'system',
        is_meta: 1,
        text: `Turn aborted: ${String(payload.reason ?? '')}`,
      })
      continue
    }
    if (payload.type !== 'item_completed' || !payload.item) {
      continue
    }
    const item = payload.item as Item
    const id = `${String(payload.turn_id ?? '')}/${String(item.id ?? ordinal)}`
    const started = iso(payload.started_at_ms) ?? ts
    const itemType = String(item.type ?? '')
    if (itemType === 'userMessage') {
      const text = textParts(item.content)
      if (!text.trim()) {
        continue
      }
      state.turnIndex += 1
      if (!conv.firstUserMessage) {
        conv.firstUserMessage =
          capChars(text, SYNC_SETTINGS.firstUserMessageMaxChars) ?? undefined
      }
      out.events.push({
        ...base,
        turn_index: state.turnIndex,
        occurred_at: started,
        sub_index: 0,
        source_event_id: id,
        role: 'user',
        kind: 'user_message',
        is_meta: 0,
        text,
      })
      continue
    }
    if (itemType === 'agentMessage') {
      const text = String(item.text ?? '')
      if (text.trim()) {
        out.events.push({
          ...base,
          occurred_at: started,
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
      continue
    }
    if (itemType === 'reasoning') {
      const text = [textParts(item.summary), textParts(item.content)]
        .filter(Boolean)
        .join('\n')
      if (text.trim()) {
        out.events.push({
          ...base,
          occurred_at: started,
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
    if (itemType === 'contextCompaction') {
      out.events.push({
        ...base,
        occurred_at: started,
        sub_index: 0,
        source_event_id: id,
        role: 'system',
        kind: 'compaction',
        is_meta: 1,
        text: 'Context compacted',
      })
      continue
    }
    if (itemType === 'subAgentActivity') {
      out.events.push({
        ...base,
        occurred_at: started,
        sub_index: 0,
        source_event_id: id,
        role: 'system',
        kind: 'system',
        is_meta: 1,
        text: `Subagent ${String(item.agentPath ?? '')} ${String(item.kind ?? '')}`,
      })
      continue
    }
    const tool = toolOf(item)
    if (!tool) {
      continue
    }
    const described = describeTool(tool.name, tool.input)
    const category = CATEGORY[tool.name] ?? described.category
    const summary =
      tool.name === 'shell'
        ? firstLine(String(tool.input.command ?? ''))
        : tool.name === 'apply_patch'
          ? firstLine(
              `edit ${((tool.input.paths as unknown[]) ?? []).map(String).join(', ')}`,
            )
          : tool.name === 'web_search'
            ? firstLine(`search: ${String(tool.input.query ?? '')}`)
            : described.summary
    out.events.push({
      ...base,
      occurred_at: started,
      sub_index: 0,
      source_event_id: id,
      role: 'assistant',
      kind: 'tool_call',
      is_meta: 0,
      text: null,
      tool_name: tool.name,
      tool_category: category,
      tool_server: described.server,
      tool_call_id: id,
      tool_summary: summary,
      tool_input: JSON.stringify(tool.input),
      tool_status: status(item),
    })
    if (item._ah_redacted) {
      conv.touchesProductionData = true
    }
    out.patches.push({
      tool_call_id: id,
      ordinal,
      source_event_id: `${id}:result`,
      turn_index: base.turn_index,
      output: tool.output,
      bytes:
        typeof item._ah_bytes === 'number'
          ? item._ah_bytes
          : Buffer.byteLength(tool.output),
      truncated: item._ah_truncated ? 1 : 0,
      status: status(item),
      exit_code: tool.exit,
      completed_at: iso(payload.completed_at_ms) ?? ts,
    })
    const context = JSON.stringify(tool.input)
    for (const f of findCloudFiles(`${context}\n${tool.output}`)) {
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
  return out
}
