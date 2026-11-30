import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { _test, installCommand, uninstallCommand } from '../commands/install.js'
import { resolvePaths, type Paths } from '../paths.js'

let home: string
let paths: Paths

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-history-install-'))
  process.env.AGENT_HISTORY_SKIP_LAUNCHCTL = '1'
  paths = resolvePaths({
    AGENT_HISTORY_HOME_DIR: home,
    AGENT_HISTORY_STATE_DIR: path.join(home, 'state'),
  })
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true })
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({
      theme: 'dark',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
    }),
  )
})

afterAll(() => {
  delete process.env.AGENT_HISTORY_SKIP_LAUNCHCTL
  fs.rmSync(home, { recursive: true, force: true })
})

describe('hook settings', () => {
  it('adds the hook once and keeps other settings and hooks', () => {
    const once = _test.withHook(
      {
        theme: 'dark',
        hooks: { Stop: [{ hooks: [{ command: 'say done' }] }] },
      },
      'node cli.js hook # agent-history',
    )
    const twice = _test.withHook(once, 'node cli.js hook # agent-history')
    expect(twice.theme).toBe('dark')
    expect(twice.hooks?.Stop).toHaveLength(2)
    const moved = _test.withHook(twice, 'node /new/cli.js hook # agent-history')
    expect(moved.hooks?.Stop).toHaveLength(2)
    expect(JSON.stringify(moved)).not.toContain('node cli.js')
    expect(JSON.stringify(moved)).toContain('/new/cli.js')
    const removed = _test.withoutHook(twice)
    expect(removed.hooks?.Stop).toEqual([{ hooks: [{ command: 'say done' }] }])
  })
})

describe('install and uninstall', () => {
  it('moves an older hook and skill link to this checkout', () => {
    const settingsFile = path.join(home, '.claude', 'settings.json')
    const before = fs.readFileSync(settingsFile, 'utf8')
    const link = path.join(home, '.agents', 'skills', 'agent-history')
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node /old/agent-history-db/dist/cli.js hook',
                },
              ],
            },
          ],
        },
      }),
    )
    fs.symlinkSync('/old/agent-history-db/skills/agent-history', link)

    installCommand({ yes: true }, paths)
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> }
    }
    const commands = settings.hooks.Stop.flatMap((g) =>
      g.hooks.map((h) => h.command),
    )
    expect(commands).toHaveLength(1)
    expect(commands[0]).toContain('# agent-history')
    expect(commands[0]).not.toContain('/old/')
    expect(fs.readlinkSync(link)).not.toContain('/old/')
    expect(fs.readlinkSync(link)).toMatch(/skills\/agent-history$/)

    uninstallCommand({ yes: true }, paths)
    fs.writeFileSync(settingsFile, before)
  })

  it('only previews without --yes', () => {
    installCommand({}, paths)
    expect(
      fs.existsSync(
        path.join(
          home,
          'Library',
          'LaunchAgents',
          'com.agent-history.sync.plist',
        ),
      ),
    ).toBe(false)
  })

  it('writes the schedule, hook and skill link, and removes them again', () => {
    installCommand({ yes: true }, paths)
    const plist = fs.readFileSync(
      path.join(
        home,
        'Library',
        'LaunchAgents',
        'com.agent-history.sync.plist',
      ),
      'utf8',
    )
    expect(plist).toContain('<key>StartCalendarInterval</key>')
    expect(plist).toContain('<key>Hour</key><integer>9</integer>')
    expect(plist).toContain('<string>sync</string>')
    const settings = JSON.parse(
      fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'),
    )
    expect(settings.theme).toBe('dark')
    expect(JSON.stringify(settings.hooks.Stop)).toContain('agent-history')
    expect(JSON.stringify(settings.hooks.Stop)).toContain('say done')
    expect(
      fs.existsSync(
        path.join(home, '.claude', 'settings.json.bak-agent-history'),
      ),
    ).toBe(true)
    expect(
      fs
        .lstatSync(path.join(home, '.agents', 'skills', 'agent-history'))
        .isSymbolicLink(),
    ).toBe(true)

    uninstallCommand({ yes: true }, paths)
    const after = JSON.parse(
      fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'),
    )
    expect(JSON.stringify(after)).not.toContain('agent-history')
    expect(JSON.stringify(after)).toContain('say done')
    expect(
      fs.existsSync(path.join(home, '.agents', 'skills', 'agent-history')),
    ).toBe(false)
    expect(
      fs.existsSync(
        path.join(
          home,
          'Library',
          'LaunchAgents',
          'com.agent-history.sync.plist',
        ),
      ),
    ).toBe(false)
  })
})
