import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runExport } from '../commands/sync.js'
import { loadConfig } from '../config.js'
import { resolvePaths, type Paths } from '../paths.js'

let root: string
let paths: Paths

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-config-'))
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
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function writeConfig(text: string): void {
  fs.writeFileSync(paths.configPath, text)
}

describe('config', () => {
  it('lives at the top of the mirror unless AGENT_HISTORY_CONFIG says otherwise', () => {
    expect(paths.configPath).toBe(path.join(paths.mirrorRoot, 'config.json'))
    expect(
      resolvePaths({ AGENT_HISTORY_CONFIG: '/tmp/x.json' }).configPath,
    ).toBe('/tmp/x.json')
  })

  it('defaults to no production commands when there is no file', () => {
    expect(loadConfig(paths)).toEqual({ productionCommands: [] })
  })

  it('reads production commands', () => {
    writeConfig(JSON.stringify({ productionCommands: [' acme-prod-db '] }))
    expect(loadConfig(paths)).toEqual({ productionCommands: ['acme-prod-db'] })
  })

  it.each([
    ['not JSON', '{ productionCommands: [] }', /isn't valid JSON/],
    ['a list', '[]', /must hold a JSON object/],
    [
      'a misspelt setting',
      '{"productionCommand": ["x"]}',
      /unknown setting "productionCommand"/,
    ],
    [
      'a string instead of a list',
      '{"productionCommands": "x"}',
      /list of non-empty strings/,
    ],
    [
      'an empty entry',
      '{"productionCommands": ["x", " "]}',
      /list of non-empty strings/,
    ],
  ])('rejects %s', (_name, text, message) => {
    writeConfig(text)
    expect(() => loadConfig(paths)).toThrow(message)
  })

  it('stops the export before writing anything when the config is bad', () => {
    writeConfig('{"productionCommand": ["acme-prod-db"]}')
    expect(() => runExport({}, paths)).toThrow(/unknown setting/)
    expect(fs.readdirSync(paths.mirrorRoot)).toEqual(['config.json'])
  })
})
