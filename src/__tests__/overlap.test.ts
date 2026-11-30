import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runExport, runIndex, withSyncLock } from '../commands/sync.js'
import { openIndexReadOnly } from '../index/db.js'
import { resolvePaths, type Paths } from '../paths.js'

let root: string
let paths: Paths
let transcript: string

function prompt(n: number): string {
  return (
    JSON.stringify({
      type: 'user',
      uuid: `u${n}`,
      timestamp: new Date(Date.UTC(2026, 10, 1, 9, n)).toISOString(),
      cwd: root,
      message: { role: 'user', content: `Prompt number ${n} about otters` },
    }) + '\n'
  )
}

function segments(): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p)
      } else if (p.endsWith('.jsonl.zst') && p.includes('race-session')) {
        out.push(p)
      }
    }
  }
  walk(paths.mirrorRoot)
  return out.sort()
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-overlap-'))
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
  transcript = path.join(dir, 'race-session.jsonl')
  fs.writeFileSync(transcript, prompt(0) + prompt(1))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('two exports racing', () => {
  it('a repeated segment adds no turns twice', () => {
    runExport({}, paths)
    // What a second export with the same starting state leaves behind: the
    // same lines again under a later timestamp.
    const [first] = segments()
    const copy = String(first).replace(
      /-(\d+)\.jsonl\.zst$/,
      (_m, ms: string) => `-${Number(ms) + 1}.jsonl.zst`,
    )
    fs.copyFileSync(String(first), copy)
    fs.appendFileSync(transcript, prompt(2))
    runExport({}, paths)
    expect(segments()).toHaveLength(3)

    expect(runIndex({}, paths).errors).toEqual([])
    const db = openIndexReadOnly(paths.indexPath)
    try {
      const turns = db
        .prepare(
          `SELECT turn_index FROM events WHERE kind = 'user_message' ORDER BY ordinal`,
        )
        .all()
        .map((r) => (r as { turn_index: number }).turn_index)
      expect(turns).toEqual([0, 1, 2])
    } finally {
      db.close()
    }
  })

  it('a manual command refuses to run while a sync holds the lock', async () => {
    let inner: unknown
    await withSyncLock(async () => {
      inner = await withSyncLock(() => 'ran', paths).catch(
        (e: Error) => e.message,
      )
    }, paths)
    expect(String(inner)).toContain('Another sync is running')
    // The lock is released afterwards.
    expect(await withSyncLock(() => 'ran', paths)).toBe('ran')
  })
})
