import { firstLine } from '../text.js'

export interface ToolDescription {
  category: string
  server: string | null
  summary: string
}

const BROWSER_SERVERS = /browser|chrome|playwright|puppeteer|computer-use/i

function str(v: unknown): string {
  return typeof v === 'string'
    ? v
    : v === undefined || v === null
      ? ''
      : JSON.stringify(v)
}

/**
 * A shared category and a one-line summary for a tool call, so calls from
 * different agents read and search the same way.
 */
export function describeTool(
  name: string,
  input: Record<string, unknown>,
): ToolDescription {
  const path = str(
    input.file_path ?? input.notebook_path ?? input.path ?? input.Path,
  )
  if (name === 'call_mcp_tool') {
    const server = str(input.ServerName)
    return {
      category: BROWSER_SERVERS.test(server) ? 'browser' : 'mcp',
      server,
      summary: firstLine(`${server}.${str(input.ToolName)}`),
    }
  }
  if (name.startsWith('mcp__')) {
    const [, server = '', ...rest] = name.split('__')
    const tool = rest.join('__')
    const hint = str(
      input.url ?? input.query ?? input.action ?? input.text ?? '',
    )
    return {
      category: BROWSER_SERVERS.test(server) ? 'browser' : 'mcp',
      server,
      summary: firstLine(`${server}.${tool}${hint ? ` ${hint}` : ''}`),
    }
  }
  switch (name) {
    case 'Bash':
    case 'run_command':
    case 'shell':
      return {
        category: 'shell',
        server: null,
        summary: firstLine(
          str(input.command ?? input.cmd ?? input.CommandLine),
        ),
      }
    case 'Read':
    case 'read_file':
      return { category: 'read', server: null, summary: `read ${path}` }
    case 'Write':
    case 'write_file':
      return { category: 'write', server: null, summary: `write ${path}` }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
    case 'edit_file':
      return { category: 'edit', server: null, summary: `edit ${path}` }
    case 'Grep':
    case 'Glob':
      return {
        category: 'search',
        server: null,
        summary: firstLine(
          `${name.toLowerCase()} ${str(input.pattern)}${input.path ? ` in ${str(input.path)}` : ''}`,
        ),
      }
    case 'WebSearch':
    case 'search_web':
      return {
        category: 'web_search',
        server: null,
        summary: firstLine(`search: ${str(input.query)}`),
      }
    case 'WebFetch':
      return {
        category: 'web_fetch',
        server: null,
        summary: firstLine(`fetch ${str(input.url)}`),
      }
    case 'Task':
    case 'Agent':
    case 'invoke_subagent':
      return {
        category: 'subagent',
        server: null,
        summary: firstLine(
          `${str(input.subagent_type ?? input.TypeName ?? 'agent')}: ${str(input.description ?? input.prompt ?? input.Prompt)}`,
        ),
      }
    case 'generate_image':
      return {
        category: 'image_generation',
        server: null,
        summary: firstLine(`image: ${str(input.Prompt)}`),
      }
    case 'webview_browser':
      return {
        category: 'browser',
        server: null,
        summary: firstLine(`browser: ${str(input.intention)}`),
      }
    case 'swarm':
    case 'swarm_wait':
    case 'manage_subagents':
    case 'send_message':
    case 'post_message':
      return {
        category: 'subagent',
        server: null,
        summary: firstLine(
          `${name} ${str(input.Prompt ?? input.Message ?? input.message ?? '')}`,
        ),
      }
    case 'Skill':
      return {
        category: 'skill',
        server: null,
        summary: firstLine(`skill ${str(input.skill)}`),
      }
    case 'TodoWrite':
    case 'EnterPlanMode':
    case 'ExitPlanMode':
      return { category: 'plan', server: null, summary: name }
    case 'AskUserQuestion':
      return { category: 'ask_user', server: null, summary: 'asked the user' }
    default:
      return { category: 'other', server: null, summary: firstLine(name) }
  }
}

const GOOGLE_FILE =
  /https:\/\/(?:docs\.google\.com\/(spreadsheets|document|presentation|forms)\/d\/|drive\.google\.com\/(?:file\/d\/|open\?id=|drive\/folders\/))([A-Za-z0-9_-]{10,})/g

const FILE_TYPES: Record<string, string> = {
  spreadsheets: 'spreadsheet',
  document: 'document',
  presentation: 'presentation',
  forms: 'form',
}

export interface CloudFileLink {
  url: string
  externalId: string
  fileType: string
}

/** Google Docs, Sheets, Slides and Drive files mentioned in text. */
export function findCloudFiles(
  text: string | null | undefined,
): CloudFileLink[] {
  if (!text || !text.includes('google.com')) {
    return []
  }
  const out = new Map<string, CloudFileLink>()
  GOOGLE_FILE.lastIndex = 0
  for (const m of text.matchAll(GOOGLE_FILE)) {
    const id = m[2]
    if (!id) {
      continue
    }
    out.set(id, {
      url: m[0],
      externalId: id,
      fileType: FILE_TYPES[m[1] ?? ''] ?? 'file',
    })
  }
  return [...out.values()]
}

/** created, edited or used, judged from the command or tool that produced the link. */
export function linkRelation(context: string): 'created' | 'edited' | 'used' {
  const text = context.replace(/https?:\/\/\S+/g, ' ')
  if (
    /\b(creat(e|ed|es|ing)|new|cop(y|ied)|upload(ed)?|insert(ed)?)\b/i.test(
      text,
    )
  ) {
    return 'created'
  }
  if (
    /\b(updat(e|ed)|append(ed)?|batchUpdate|writ(e|ten)|edit(ed)?|values)\b/i.test(
      text,
    )
  ) {
    return 'edited'
  }
  return 'used'
}
