import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runExport, runIndex } from '../commands/sync.js'
import { openIndexReadOnly } from '../index/db.js'
import { searchConversations } from '../index/search.js'
import { resolvePaths, type Paths } from '../paths.js'

// What macOS does to ~/Library/Messages without Full Disk Access (EPERM),
// imitated with file permissions (EACCES).
let root: string
let paths: Paths
let pdf: string
let locked: string

const ts = (m: number) => new Date(Date.UTC(2026, 10, 2, 9, m)).toISOString()
const line = (o: unknown) => JSON.stringify(o) + '\n'

function session(file: string, word: string, extra = ''): void {
  fs.writeFileSync(
    file,
    line({
      type: 'user',
      uuid: `${word}-u1`,
      timestamp: ts(0),
      cwd: root,
      message: { role: 'user', content: `Summarise the ${word} paper` },
    }) + extra,
  )
}

function mirrorRecords(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p)
      } else if (p.endsWith('.jsonl.zst')) {
        for (const l of zlib
          .zstdDecompressSync(fs.readFileSync(p))
          .toString('utf8')
          .split('\n')) {
          if (l.trim()) {
            out.push(JSON.parse(l) as Record<string, unknown>)
          }
        }
      }
    }
  }
  walk(paths.mirrorRoot)
  return out
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-unreadable-'))
  paths = resolvePaths({
    AGENT_HISTORY_HOME_DIR: root,
    AGENT_HISTORY_MIRROR: path.join(root, 'icloud', 'AgentHistory'),
    AGENT_HISTORY_STATE_DIR: path.join(root, 'state'),
    AGENT_HISTORY_CLAUDE_PROJECTS: path.join(root, 'claude', 'projects'),
    AGENT_HISTORY_CLAUDE_DESKTOP_SESSIONS: path.join(root, 'desktop'),
    AGENT_HISTORY_CODEX_DIR: path.join(root, 'codex'),
    AGENT_HISTORY_ANTIGRAVITY_DIR: path.join(root, 'antigravity'),
  })
  fs.mkdirSync(path.join(root, 'icloud'), { recursive: true })
  const dir = path.join(paths.claudeProjectsDir, '-p')
  fs.mkdirSync(dir, { recursive: true })

  // A PDF the agent read from a folder this process may not open.
  const attachments = path.join(root, 'Messages', 'Attachments', 'ab')
  fs.mkdirSync(attachments, { recursive: true })
  pdf = path.join(attachments, 'report.pdf')
  fs.writeFileSync(pdf, '%PDF-1.4 test')
  fs.utimesSync(pdf, new Date('2025-01-01'), new Date('2025-01-01'))
  fs.chmodSync(pdf, 0o000)
  session(
    path.join(dir, 'reads-attachment.jsonl'),
    'walrus',
    line({
      type: 'assistant',
      uuid: 'a1',
      timestamp: ts(1),
      message: {
        id: 'm1',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_pdf',
            name: 'Read',
            input: { file_path: pdf },
          },
        ],
      },
    }) +
      line({
        type: 'user',
        uuid: 'u2',
        timestamp: ts(1),
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_pdf',
              content: 'Operation not permitted',
            },
          ],
        },
      }),
  )

  // A transcript this process can't read at all.
  locked = path.join(dir, 'locked.jsonl')
  session(locked, 'narwhal')
  fs.chmodSync(locked, 0o000)

  session(path.join(dir, 'ordinary.jsonl'), 'beluga')
})

afterAll(() => {
  for (const f of [pdf, locked]) {
    fs.chmodSync(f, 0o644)
  }
  fs.rmSync(root, { recursive: true, force: true })
})

describe('files and transcripts this Mac may not read', () => {
  it('records an unreadable file by path, and exports everything else', () => {
    const r = runExport({}, paths)
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain('locked.jsonl')

    const file = mirrorRecords().find(
      (x) => x.type === '_ah.file' && x.path === pdf,
    )
    expect(file?.note).toBe('unreadable')
    expect(file?.stored_path).toBeNull()

    expect(runIndex({}, paths).errors).toEqual([])
    const db = openIndexReadOnly(paths.indexPath)
    try {
      expect(searchConversations(db, 'walrus')).toHaveLength(1)
      expect(searchConversations(db, 'beluga')).toHaveLength(1)
      expect(searchConversations(db, 'narwhal')).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('exports the failed transcript once it can be read', () => {
    fs.chmodSync(locked, 0o644)
    const r = runExport({}, paths)
    expect(r.errors).toEqual([])
    runIndex({}, paths)
    const db = openIndexReadOnly(paths.indexPath)
    try {
      expect(searchConversations(db, 'narwhal')).toHaveLength(1)
    } finally {
      db.close()
    }
  })
})
