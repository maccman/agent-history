import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { normalizeCodexItem } from '../export/codex.js'
import { runExport, runIndex } from '../commands/sync.js'
import { openIndexReadOnly } from '../index/db.js'
import {
  searchConversations,
  searchFiles,
  searchLinks,
  transcriptRows,
} from '../index/search.js'
import { resolvePaths, type Paths } from '../paths.js'

let root: string
let paths: Paths
const THREAD = '01a22000-0000-7000-8000-000000000001'
const BRAIN = '5a1c0000-0000-4000-8000-000000000002'
const PERSON = 'Pat Example, DOB 1980-04-04'

function mirrorText(): string {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p)
      } else {
        out.push(
          p.endsWith('.zst')
            ? zlib.zstdDecompressSync(fs.readFileSync(p)).toString('utf8')
            : fs.readFileSync(p, 'utf8'),
        )
      }
    }
  }
  walk(paths.mirrorRoot)
  return out.join('\n')
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-sources-'))
  paths = resolvePaths({
    AGENT_HISTORY_HOME_DIR: root,
    AGENT_HISTORY_MIRROR: path.join(root, 'icloud', 'AgentHistory'),
    AGENT_HISTORY_STATE_DIR: path.join(root, 'state'),
    AGENT_HISTORY_CLAUDE_PROJECTS: path.join(root, 'claude', 'projects'),
    AGENT_HISTORY_CLAUDE_DESKTOP_SESSIONS: path.join(root, 'desktop'),
    AGENT_HISTORY_CODEX_DIR: path.join(root, 'codex'),
    AGENT_HISTORY_ANTIGRAVITY_DIR: path.join(root, 'antigravity'),
  })
  fs.mkdirSync(paths.mirrorRoot, { recursive: true })
  fs.writeFileSync(
    paths.configPath,
    JSON.stringify({ productionCommands: ['acme-prod-db'] }),
  )
  const t0 = Date.now() - 600_000
  const ts = (s: number) => new Date(t0 + s * 1000).toISOString()

  // Codex rollout in the PascalCase, snake_case shape Codex writes.
  const report = path.join(root, 'work', 'summary.md')
  fs.mkdirSync(path.dirname(report), { recursive: true })
  fs.writeFileSync(report, '# Summary\nAll good.\n')
  const item = (n: number, it: Record<string, unknown>) =>
    JSON.stringify({
      timestamp: ts(n),
      ordinal: n,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: THREAD,
        turn_id: 't1',
        item: it,
        started_at_ms: t0 + n * 1000,
        completed_at_ms: t0 + n * 1000 + 500,
      },
    })
  const lines = [
    JSON.stringify({
      timestamp: ts(0),
      ordinal: 0,
      type: 'session_meta',
      payload: {
        id: THREAD,
        cwd: path.join(root, 'work'),
        base_instructions: { text: 'x'.repeat(5000) },
      },
    }),
    JSON.stringify({
      timestamp: ts(1),
      ordinal: 1,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'duplicate of the item' }],
      },
    }),
    JSON.stringify({
      timestamp: ts(1),
      ordinal: 2,
      type: 'event_msg',
      payload: { type: 'token_count', info: {} },
    }),
    item(3, {
      type: 'UserMessage',
      id: 'u1',
      content: [{ type: 'text', text: 'Check the quokka orders' }],
    }),
    item(4, {
      type: 'CommandExecution',
      id: 'c1',
      command: [
        '/bin/zsh',
        '-lc',
        'python3 ~/.codex/skills/acme-prod-db/scripts/query.py "select * from orders where email = \'pat@example.com\'"',
      ],
      cwd: root,
      status: 'Completed',
      aggregated_output: PERSON,
      exit_code: 0,
      duration: { secs: 1, nanos: 0 },
    }),
    item(5, {
      type: 'FileChange',
      id: 'f1',
      changes: { [report]: { type: 'add', content: '# Summary' } },
      status: 'completed',
    }),
    item(6, {
      type: 'Extension',
      kind: 'web.search',
      id: 'w1',
      query: 'quokka facts',
      results: [{ title: 'Quokka', url: 'https://example.com/quokka' }],
    }),
    item(7, {
      type: 'Extension',
      kind: 'clock.sleep',
      id: 's1',
      durationMs: 1000,
    }),
    item(8, {
      type: 'AgentMessage',
      id: 'a1',
      content: [
        {
          type: 'Text',
          text: 'Done. Sheet: https://docs.google.com/spreadsheets/d/1QuokkaSheetId0/edit',
        },
      ],
    }),
  ]
  const dir = path.join(paths.codexDir, 'sessions', '2026', '11', '29')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `rollout-2026-11-29T10-00-00-${THREAD}.jsonl`),
    lines.join('\n') + '\n',
  )

  // Antigravity transcript and an artifact in its brain folder.
  const brain = path.join(paths.antigravityDir, 'brain', BRAIN)
  fs.mkdirSync(path.join(brain, '.system_generated', 'logs'), {
    recursive: true,
  })
  fs.writeFileSync(
    path.join(brain, 'implementation_plan.md'),
    '# Plan\nBuild the wombat page.\n',
  )
  const steps = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: ts(10),
      content: 'Build the wombat page',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(11),
      content: 'Reading first.',
      thinking: 'Plan the wombat layout',
      model: 'gemini-4-neon-high',
      input_tokens: 100,
      output_tokens: 20,
      tool_calls: [
        {
          name: 'read_file',
          args: { Path: path.join(root, 'work', 'summary.md') },
        },
        { name: 'run_command', args: { CommandLine: 'ls -la' } },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts(12),
      content: '# Summary\nAll good.',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'ERROR',
      created_at: ts(13),
      content: 'ls: permission denied',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(14),
      content: 'The wombat page is ready.',
    },
  ]
  fs.writeFileSync(
    path.join(brain, '.system_generated', 'logs', 'transcript_full.jsonl'),
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
  )
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('Codex', () => {
  it('normalises rollout items to one shape', () => {
    expect(
      normalizeCodexItem({
        type: 'CommandExecution',
        command: ['/bin/zsh', '-lc', 'pnpm test'],
        aggregated_output: 'ok',
        exit_code: 1,
      }),
    ).toMatchObject({
      type: 'commandExecution',
      command: 'pnpm test',
      aggregatedOutput: 'ok',
      exitCode: 1,
    })
    expect(
      normalizeCodexItem({ type: 'Extension', kind: 'clock.sleep' }),
    ).toBeNull()
    expect(
      normalizeCodexItem({
        type: 'FileChange',
        changes: { '/a.md': { type: 'add', content: 'x' } },
      }),
    ).toMatchObject({
      type: 'fileChange',
      changes: [{ path: '/a.md', kind: { type: 'add' } }],
    })
  })
})

describe('Codex and Antigravity export and index', () => {
  it('exports both sources without production data', () => {
    const r = runExport({}, paths)
    expect(r.bySource.codex?.changed).toBe(1)
    expect(r.bySource.antigravity?.changed).toBe(1)
    const text = mirrorText()
    expect(text).not.toContain('Pat Example')
    expect(text).not.toContain('pat@example.com')
    expect(text).not.toContain('duplicate of the item')
    expect(text).not.toContain('x'.repeat(100))
  })

  it('indexes Codex items as events, tool calls, files and links', () => {
    expect(runIndex({}, paths).errors).toEqual([])
    const db = openIndexReadOnly(paths.indexPath)
    try {
      const conv = db
        .prepare(`SELECT * FROM conversations WHERE source = 'codex'`)
        .get() as Record<string, unknown>
      expect(conv.touches_production_data).toBe(1)
      const rows = transcriptRows(db, Number(conv.id), { tools: true })
      expect(
        rows.map((r) => `${String(r.kind)}:${String(r.tool_category ?? '')}`),
      ).toEqual([
        'user_message:',
        'tool_call:shell',
        'tool_call:edit',
        'tool_call:web_search',
        'assistant_message:',
      ])
      expect(rows[1]?.tool_status).toBe('redacted')
      expect(String(rows[1]?.tool_summary)).toContain("'[redacted]'")
      expect(searchConversations(db, 'quokka')[0]?.id).toBe(conv.id)
      // The conversation queried production data, so its file is path only.
      const files = searchFiles(db, 'summary.md', { source: 'codex' })
      expect(files[0]?.sha256).toBeNull()
      expect(
        searchLinks(db, { kind: 'cloud_file', source: 'codex' }),
      ).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('pairs Antigravity results with their calls in order and stores its artifacts', () => {
    const db = openIndexReadOnly(paths.indexPath)
    try {
      const conv = db
        .prepare(`SELECT * FROM conversations WHERE source = 'antigravity'`)
        .get() as Record<string, unknown>
      const rows = transcriptRows(db, Number(conv.id), {
        tools: true,
        reasoning: true,
      })
      const calls = rows.filter((r) => r.kind === 'tool_call')
      expect(calls.map((c) => [c.tool_category, c.tool_status])).toEqual([
        ['read', 'completed'],
        ['shell', 'error'],
      ])
      expect(String(calls[1]?.tool_output)).toContain('permission denied')
      expect(rows.some((r) => r.kind === 'reasoning')).toBe(true)
      const plan = searchFiles(db, 'implementation_plan', {
        source: 'antigravity',
      })
      expect(plan[0]?.role).toBe('artifact')
      expect(plan[0]?.sha256).toBeTruthy()
      expect(searchConversations(db, 'wombat')[0]?.id).toBe(conv.id)
    } finally {
      db.close()
    }
  })

  it('does not re-export a Codex rollout after it is compressed', () => {
    const dir = path.join(paths.codexDir, 'sessions', '2026', '11', '29')
    const plain = path.join(dir, `rollout-2026-11-29T10-00-00-${THREAD}.jsonl`)
    fs.writeFileSync(
      `${plain}.zst`,
      zlib.zstdCompressSync(fs.readFileSync(plain)),
    )
    fs.rmSync(plain)
    const r = runExport({ source: 'codex' }, paths)
    expect(r.lines).toBe(0)
    expect(runIndex({}, paths).segments).toBe(0)
  })
})
