import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runExport, runIndex } from '../commands/sync.js'
import { openIndexReadOnly } from '../index/db.js'
import {
  searchConversations,
  searchEvents,
  searchExact,
  searchFiles,
  searchLinks,
  transcriptRows,
} from '../index/search.js'
import { resolvePaths, type Paths } from '../paths.js'

let root: string
let paths: Paths
const PERSON = 'Jane Q Public, DOB 1985-01-01'
const SECRET = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123'

function line(rec: Record<string, unknown>): string {
  return JSON.stringify({ cwd: root, sessionId: 'x', ...rec }) + '\n'
}

function writeSession(id: string, lines: string[]): string {
  const dir = path.join(paths.claudeProjectsDir, '-tmp-project')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${id}.jsonl`)
  fs.writeFileSync(file, lines.join(''))
  return file
}

function readMirror(): string {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p)
      } else if (p.endsWith('.zst')) {
        out.push(zlib.zstdDecompressSync(fs.readFileSync(p)).toString('utf8'))
      } else {
        out.push(fs.readFileSync(p, 'utf8'))
      }
    }
  }
  walk(paths.mirrorRoot)
  return out.join('\n')
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-test-'))
  paths = resolvePaths({
    AGENT_HISTORY_HOME_DIR: root,
    AGENT_HISTORY_MIRROR: path.join(root, 'icloud', 'AgentHistory'),
    AGENT_HISTORY_STATE_DIR: path.join(root, 'state'),
    AGENT_HISTORY_CLAUDE_PROJECTS: path.join(root, 'claude', 'projects'),
    AGENT_HISTORY_CLAUDE_DESKTOP_SESSIONS: path.join(root, 'desktop'),
  })
  fs.mkdirSync(paths.mirrorRoot, { recursive: true })
  fs.writeFileSync(
    paths.configPath,
    JSON.stringify({ productionCommands: ['acme-prod-db'] }),
  )
  const now = Date.now()
  const ts = (s: number) => new Date(now - 3600_000 + s * 1000).toISOString()

  // Session 1 queries production data.
  writeSession('sess-prod', [
    line({
      type: 'user',
      uuid: 'u1',
      timestamp: ts(1),
      message: {
        role: 'user',
        content: 'How do we search ECONNREFUSED errors in migrate_up?',
      },
    }),
    line({
      type: 'attachment',
      uuid: 'at1',
      timestamp: ts(2),
      attachment: { type: 'skill_listing', content: 'contoso everything' },
    }),
    line({ type: 'api-request', id: 'r1', params: { messages: [PERSON] } }),
    line({
      type: 'assistant',
      uuid: 'a1',
      timestamp: ts(3),
      message: {
        id: 'm1',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: 'thinking', thinking: 'Use a trigram index.' }],
      },
    }),
    line({
      type: 'assistant',
      uuid: 'a2',
      timestamp: ts(4),
      message: {
        id: 'm1',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [
          {
            type: 'tool_use',
            id: 'toolu_prod',
            name: 'Bash',
            input: {
              command:
                'python3 ~/.codex/skills/acme-prod-db/scripts/query.py "select * from customers"',
            },
          },
        ],
      },
    }),
    line({
      type: 'user',
      uuid: 'u2',
      timestamp: ts(5),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_prod',
            content: `${PERSON}\nJohn Doe, DOB 1990-02-02`,
          },
        ],
      },
      toolUseResult: { stdout: PERSON, stderr: '' },
    }),
    line({
      type: 'assistant',
      uuid: 'a3',
      timestamp: ts(6),
      message: {
        id: 'm2',
        model: 'claude-opus-5-5',
        content: [
          {
            type: 'text',
            text: `Found the ECONNREFUSED cause. Key was ${SECRET}.`,
          },
        ],
      },
    }),
    line({
      type: 'user',
      uuid: 'u3',
      timestamp: ts(7),
      isMeta: true,
      message: {
        role: 'user',
        content: '<system-reminder>contoso reminder</system-reminder>',
      },
    }),
    line({
      type: 'user',
      uuid: 'u4',
      timestamp: ts(8),
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Here is a screenshot\n<system-reminder>embedded wallaby rules</system-reminder>',
          },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'iVBOR'.repeat(2000),
            },
          },
        ],
      },
    }),
    // A background production query, read back later through its output file.
    line({
      type: 'assistant',
      uuid: 'a5',
      timestamp: ts(8),
      message: {
        id: 'm3',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_bg',
            name: 'Bash',
            input: {
              command:
                'python3 ~/.codex/skills/acme-prod-db/scripts/query.py "select * from orders"',
              run_in_background: true,
            },
          },
        ],
      },
    }),
    line({
      type: 'user',
      uuid: 'u5',
      timestamp: ts(8),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_bg',
            content:
              'Command running in background with ID: bgtask123. Output is being written to: /private/tmp/t/tasks/bgtask123.output',
          },
        ],
      },
    }),
    line({
      type: 'assistant',
      uuid: 'a6',
      timestamp: ts(8),
      message: {
        id: 'm4',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_read',
            name: 'Read',
            input: { file_path: '/private/tmp/t/tasks/bgtask123.output' },
          },
        ],
      },
    }),
    line({
      type: 'user',
      uuid: 'u6',
      timestamp: ts(8),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_read',
            content: 'Mary Sample, DOB 1970-03-03, order 991',
          },
        ],
      },
    }),
    line({
      type: 'pr-link',
      prNumber: 7,
      prUrl: 'https://github.com/acme/app/pull/7',
      prRepository: 'acme/app',
      timestamp: ts(9),
    }),
    line({ type: 'custom-title', customTitle: 'ECONNREFUSED investigation' }),
  ])

  // Session 2 writes a CSV and makes a Google Sheet.
  const report = path.join(root, 'out', 'prices.csv')
  fs.mkdirSync(path.dirname(report), { recursive: true })
  fs.writeFileSync(report, 'item,price\nwidget,39\n')
  writeSession('sess-csv', [
    line({
      type: 'user',
      uuid: 'v1',
      timestamp: ts(10),
      message: { role: 'user', content: 'Make a Contoso price sheet' },
    }),
    line({
      type: 'assistant',
      uuid: 'b1',
      timestamp: ts(11),
      message: {
        id: 'n1',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_w',
            name: 'Write',
            input: { file_path: report, content: 'item,price\nwidget,39\n' },
          },
        ],
      },
    }),
    line({
      type: 'user',
      uuid: 'v2',
      timestamp: ts(12),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_w',
            content: 'File created',
          },
        ],
      },
    }),
    line({
      type: 'assistant',
      uuid: 'b2',
      timestamp: ts(13),
      message: {
        id: 'n2',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_g',
            name: 'Bash',
            input: { command: 'gws sheets spreadsheets create --title prices' },
          },
        ],
      },
    }),
    line({
      type: 'user',
      uuid: 'v3',
      timestamp: ts(14),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_g',
            content:
              'Created https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMn/edit',
          },
        ],
      },
    }),
    line({
      type: 'assistant',
      uuid: 'b3',
      timestamp: ts(15),
      message: {
        id: 'n3',
        content: [
          {
            type: 'text',
            text: 'Done: https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMn/edit#gid=0',
          },
        ],
      },
    }),
  ])
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('export and index', () => {
  it('exports both sessions and keeps redacted content out of the mirror', () => {
    const r = runExport({}, paths)
    expect(r.changed).toBe(2)
    const mirror = readMirror()
    expect(mirror).not.toContain('Jane Q Public')
    expect(mirror).not.toContain('John Doe')
    expect(mirror).not.toContain('Mary Sample')
    expect(mirror).not.toContain(SECRET)
    expect(mirror).not.toContain('iVBORiVBOR')
    expect(mirror).not.toContain('contoso everything')
    expect(mirror).not.toContain('"type":"api-request"')
    expect(mirror).toContain('[redacted: production data, 2 lines]')
    expect(mirror).toContain('widget,39')
  })

  it('indexes events, tool results, files and links', () => {
    const r = runIndex({}, paths)
    expect(r.errors).toEqual([])
    const db = openIndexReadOnly(paths.indexPath)
    try {
      const conv = db
        .prepare(
          `SELECT * FROM conversations WHERE source_conversation_id = 'sess-prod'`,
        )
        .get() as Record<string, unknown>
      expect(conv.title).toBe('ECONNREFUSED investigation')
      expect(conv.touches_production_data).toBe(1)
      const prod = db
        .prepare(
          `SELECT tool_status, tool_output FROM events WHERE tool_call_id = 'toolu_prod'`,
        )
        .get() as Record<string, unknown>
      expect(prod.tool_status).toBe('redacted')
      expect(String(prod.tool_output)).toContain('redacted: production data')
      const tokens = db
        .prepare(
          `SELECT sum(input_tokens) AS t FROM events WHERE conversation_id = ?`,
        )
        .get(Number(conv.id)) as { t: number }
      expect(tokens.t).toBe(10)

      const hits = searchConversations(db, 'ECONNREFUSED')
      expect(hits[0]?.title).toBe('ECONNREFUSED investigation')
      // Each hit's snippet must come from its own conversation.
      const either = searchConversations(db, 'ECONNREFUSED OR Contoso')
      expect(either).toHaveLength(2)
      expect(
        either.find((h) => h.title === 'ECONNREFUSED investigation')?.snippet,
      ).toContain('ECONNREFUSED')
      expect(
        either.find((h) => h.title !== 'ECONNREFUSED investigation')?.snippet,
      ).toContain('Contoso')
      expect(searchEvents(db, 'contoso reminder')).toEqual([])
      expect(searchEvents(db, 'wallaby')).toEqual([])
      expect(searchExact(db, 'migrate_up')).toHaveLength(1)

      const files = searchFiles(db, 'prices.csv')
      expect(files).toHaveLength(1)
      expect(files[0]?.role).toBe('artifact')
      expect(files[0]?.sha256).toBeTruthy()

      const links = searchLinks(db, {})
      expect(links.map((l) => l.kind).sort()).toEqual([
        'cloud_file',
        'pull_request',
      ])
      const sheet = links.find((l) => l.kind === 'cloud_file')
      expect(sheet?.relation).toBe('created')

      const rows = transcriptRows(db, Number(conv.id), { tools: true })
      expect(rows.map((x) => x.kind)).toEqual([
        'user_message',
        'tool_call',
        'assistant_message',
        'user_message',
        'tool_call',
        'tool_call',
      ])
      expect(rows.filter((x) => x.tool_status === 'redacted')).toHaveLength(3)
      expect(String(rows[3]?.text)).toContain('[image omitted]')
    } finally {
      db.close()
    }
  })

  it('adds nothing when run again', () => {
    const e = runExport({}, paths)
    const i = runIndex({}, paths)
    expect(e.lines).toBe(0)
    expect(i.segments).toBe(0)
  })

  it('picks up lines appended to a session', () => {
    const file = path.join(
      paths.claudeProjectsDir,
      '-tmp-project',
      'sess-csv.jsonl',
    )
    fs.appendFileSync(
      file,
      line({
        type: 'user',
        uuid: 'v9',
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'One more zebrafish question' },
      }),
    )
    const e = runExport({}, paths)
    expect(e.lines).toBe(1)
    runIndex({}, paths)
    const db = openIndexReadOnly(paths.indexPath)
    try {
      expect(searchConversations(db, 'zebrafish')).toHaveLength(1)
    } finally {
      db.close()
    }
  })
})
