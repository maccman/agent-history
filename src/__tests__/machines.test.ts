import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runExport, runIndex } from '../commands/sync.js'
import { openIndexReadOnly } from '../index/db.js'
import { recentConversations, searchConversations } from '../index/search.js'
import { resolvePaths, type Paths } from '../paths.js'

let root: string
let laptop: Paths
let desktop: Paths

/** One simulated Mac: its own home, state and Claude Code history, sharing the mirror. */
function mac(name: string, word: string): Paths {
  const home = path.join(root, name)
  const paths = resolvePaths({
    AGENT_HISTORY_HOME_DIR: home,
    AGENT_HISTORY_MIRROR: path.join(root, 'icloud', 'AgentHistory'),
    AGENT_HISTORY_STATE_DIR: path.join(home, 'state'),
    AGENT_HISTORY_CLAUDE_PROJECTS: path.join(home, 'claude', 'projects'),
    AGENT_HISTORY_CLAUDE_DESKTOP_SESSIONS: path.join(home, 'desktop'),
    AGENT_HISTORY_CODEX_DIR: path.join(home, 'codex'),
    AGENT_HISTORY_ANTIGRAVITY_DIR: path.join(home, 'antigravity'),
  })
  const dir = path.join(paths.claudeProjectsDir, '-p')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${name}-session.jsonl`),
    JSON.stringify({
      type: 'user',
      uuid: `${name}-u1`,
      timestamp: new Date().toISOString(),
      cwd: home,
      message: { role: 'user', content: `Plan the ${word} migration` },
    }) + '\n',
  )
  return paths
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-machines-'))
  fs.mkdirSync(path.join(root, 'icloud'), { recursive: true })
  laptop = mac('laptop', 'pelican')
  desktop = mac('desktop', 'heron')
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('two Macs sharing one mirror', () => {
  it('each Mac writes only to its own folder', () => {
    runExport({}, laptop)
    runExport({}, desktop)
    const folders = fs.readdirSync(
      path.join(root, 'icloud', 'AgentHistory', 'machines'),
    )
    expect(folders).toHaveLength(2)
    expect(new Set(folders).size).toBe(2)
  })

  it("each Mac's index holds both Macs' conversations", () => {
    for (const paths of [laptop, desktop]) {
      expect(runIndex({}, paths).errors).toEqual([])
      const db = openIndexReadOnly(paths.indexPath)
      try {
        expect(recentConversations(db)).toHaveLength(2)
        expect(searchConversations(db, 'pelican')).toHaveLength(1)
        expect(searchConversations(db, 'heron')).toHaveLength(1)
        const machines = db
          .prepare('SELECT count(*) AS n FROM machines')
          .get() as { n: number }
        expect(machines.n).toBe(2)
      } finally {
        db.close()
      }
    }
  })

  it('picks up the other Mac’s later work on the next index', () => {
    const file = path.join(
      desktop.claudeProjectsDir,
      '-p',
      'desktop-session.jsonl',
    )
    fs.appendFileSync(
      file,
      JSON.stringify({
        type: 'user',
        uuid: 'desktop-u2',
        timestamp: new Date().toISOString(),
        cwd: desktop.home,
        message: { role: 'user', content: 'Also the cormorant cutover' },
      }) + '\n',
    )
    runExport({}, desktop)
    expect(runIndex({}, laptop).segments).toBe(1)
    const db = openIndexReadOnly(laptop.indexPath)
    try {
      expect(searchConversations(db, 'cormorant')).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('keeps one copy of a session that exists on both Macs, owned by the newer one', () => {
    const line = (uuid: string, text: string, ts: string) =>
      JSON.stringify({
        type: 'user',
        uuid,
        timestamp: ts,
        cwd: '/tmp',
        message: { role: 'user', content: text },
      }) + '\n'
    const copy = line('s-u1', 'Shared ibis question', '2026-11-01T10:00:00Z')
    for (const paths of [laptop, desktop]) {
      fs.writeFileSync(
        path.join(paths.claudeProjectsDir, '-p', 'shared-session.jsonl'),
        copy,
      )
      runExport({}, paths)
    }
    runIndex({}, laptop)
    const turns = (db: ReturnType<typeof openIndexReadOnly>) =>
      db
        .prepare(
          `SELECT e.turn_index, e.text, m.folder FROM events e JOIN conversations c ON c.id = e.conversation_id
             JOIN machines m ON m.id = c.machine_id
            WHERE c.source_conversation_id = 'shared-session' ORDER BY e.ordinal`,
        )
        .all() as Array<{ turn_index: number; text: string; folder: string }>
    let db = openIndexReadOnly(laptop.indexPath)
    try {
      expect(turns(db).map((r) => [r.turn_index, r.text])).toEqual([
        [0, 'Shared ibis question'],
      ])
    } finally {
      db.close()
    }
    // The desktop continues the session, so its copy becomes the newer one.
    fs.appendFileSync(
      path.join(desktop.claudeProjectsDir, '-p', 'shared-session.jsonl'),
      line('s-u2', 'Follow-up spoonbill question', '2026-11-02T10:00:00Z'),
    )
    runExport({}, desktop)
    runIndex({}, laptop)
    db = openIndexReadOnly(laptop.indexPath)
    try {
      const rows = turns(db)
      expect(rows.map((r) => [r.turn_index, r.text])).toEqual([
        [0, 'Shared ibis question'],
        [1, 'Follow-up spoonbill question'],
      ])
      expect(new Set(rows.map((r) => r.folder)).size).toBe(1)
      const desktopFolder = (
        JSON.parse(fs.readFileSync(desktop.machineIdPath, 'utf8')) as {
          folder: string
        }
      ).folder
      expect(rows[0]?.folder).toBe(desktopFolder)
    } finally {
      db.close()
    }
  })
})
