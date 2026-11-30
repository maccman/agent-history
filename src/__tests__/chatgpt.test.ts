import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runImportChatGPT } from '../commands/sync.js'
import { activeBranch, type ChatGPTConversation } from '../export/chatgpt.js'
import { openIndexReadOnly } from '../index/db.js'
import {
  searchConversations,
  searchEvents,
  transcriptRows,
} from '../index/search.js'
import { resolvePaths, type Paths } from '../paths.js'

let root: string
let paths: Paths
const SECRET = 'sk-proj-abcdefghijklmnopqrstuvwxyz012345'

function msg(
  id: string,
  role: string,
  parts: unknown[],
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    author: { role },
    create_time: 1795000000 + Number(id.replace(/\D/g, '') || 0),
    content: { content_type: 'text', parts },
    ...extra,
  }
}

function exportWith(updateTime: number): ChatGPTConversation[] {
  return [
    {
      conversation_id: 'chat-1',
      title: 'Kangaroo budget sheet',
      create_time: 1795000000,
      update_time: updateTime,
      default_model_slug: 'gpt-6',
      current_node: 'n6',
      mapping: {
        root: { id: 'root', parent: null, children: ['n1'], message: null },
        n1: {
          id: 'n1',
          parent: 'root',
          children: ['n2'],
          message: msg('n1', 'system', ['']) as never,
        },
        n2: {
          id: 'n2',
          parent: 'n1',
          children: ['n3old', 'n3'],
          message: msg('n2', 'user', ['Draft the kangaroo budget'], {
            metadata: {},
          }) as never,
        },
        // An edited reply that was abandoned: not on the current branch.
        n3old: {
          id: 'n3old',
          parent: 'n2',
          children: [],
          message: msg('n3old', 'assistant', [
            'first draft about wombats',
          ]) as never,
        },
        n3: {
          id: 'n3',
          parent: 'n2',
          children: ['n4'],
          message: {
            ...msg('n3', 'assistant', []),
            recipient: 'python',
            content: {
              content_type: 'code',
              text: 'import pandas as pd\nprint(42)',
            },
          } as never,
        },
        n4: {
          id: 'n4',
          parent: 'n3',
          children: ['n5'],
          message: {
            ...msg('n4', 'tool', []),
            author: { role: 'tool', name: 'python' },
            content: { content_type: 'execution_output', text: '42' },
          } as never,
        },
        n5: {
          id: 'n5',
          parent: 'n4',
          children: ['n6'],
          message: msg('n5', 'user', [
            {
              content_type: 'image_asset_pointer',
              asset_pointer: 'file-service://x',
            },
            `My key is ${SECRET}`,
          ]) as never,
        },
        n6: {
          id: 'n6',
          parent: 'n5',
          children: [],
          message: msg('n6', 'assistant', [
            'Budget done: https://docs.google.com/spreadsheets/d/1KangarooSheet9/edit',
          ]) as never,
        },
      },
    },
  ]
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-chatgpt-'))
  paths = resolvePaths({
    AGENT_HISTORY_HOME_DIR: root,
    AGENT_HISTORY_MIRROR: path.join(root, 'icloud', 'AgentHistory'),
    AGENT_HISTORY_STATE_DIR: path.join(root, 'state'),
  })
  fs.mkdirSync(path.dirname(paths.mirrorRoot), { recursive: true })
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('ChatGPT export import', () => {
  it('follows the current branch only', () => {
    expect(
      activeBranch(exportWith(1)[0] as ChatGPTConversation).map((m) => m.id),
    ).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n6'])
  })

  it('imports a conversation with its tool call, and keeps the secret out', () => {
    const file = path.join(root, 'conversations.json')
    fs.writeFileSync(file, JSON.stringify(exportWith(1795000100)))
    const r = runImportChatGPT(file, {}, paths)
    expect(r.imported).toBe(1)
    expect(r.index?.errors).toEqual([])

    const segments: string[] = []
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) {
          walk(p)
        } else if (p.endsWith('.zst')) {
          segments.push(
            zlib.zstdDecompressSync(fs.readFileSync(p)).toString('utf8'),
          )
        }
      }
    }
    walk(paths.mirrorRoot)
    expect(segments.join('\n')).not.toContain(SECRET)
    expect(segments.join('\n')).not.toContain('wombats')

    const db = openIndexReadOnly(paths.indexPath)
    try {
      const conv = searchConversations(db, 'kangaroo')[0]
      expect(conv?.title).toBe('Kangaroo budget sheet')
      expect(conv?.source).toBe('chatgpt')
      const rows = transcriptRows(db, Number(conv?.id), { tools: true })
      expect(
        rows.map((x) => `${String(x.kind)}:${String(x.tool_category ?? '')}`),
      ).toEqual([
        'user_message:',
        'tool_call:shell',
        'user_message:',
        'assistant_message:',
      ])
      expect(rows[1]?.tool_output).toBe('42')
      expect(String(rows[2]?.text)).toContain('[image omitted]')
      expect(searchEvents(db, 'wombats')).toEqual([])
      const links = db.prepare(`SELECT kind FROM links`).all()
      expect(links).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('skips unchanged conversations and re-imports changed ones', () => {
    const file = path.join(root, 'conversations.json')
    expect(runImportChatGPT(file, {}, paths).unchanged).toBe(1)
    fs.writeFileSync(file, JSON.stringify(exportWith(1795000200)))
    const r = runImportChatGPT(file, {}, paths)
    expect(r.imported).toBe(1)
    const db = openIndexReadOnly(paths.indexPath)
    try {
      // The new generation replaces the old one rather than doubling it.
      const n = db
        .prepare(`SELECT count(*) AS n FROM events WHERE kind = 'user_message'`)
        .get() as { n: number }
      expect(n.n).toBe(2)
    } finally {
      db.close()
    }
  })
})
