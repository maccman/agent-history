import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson } from '../fsutil.js'
import { resolvePaths, type Paths } from '../paths.js'

const LABEL = 'com.agent-history.sync'
const HOOK_MARKER = 'agent-history'

interface Targets {
  node: string
  cli: string
  repo: string
  plist: string
  claudeSettings: string
  skillLinks: string[]
  log: string
}

function targets(paths: Paths): Targets {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const repo = path.resolve(here, '..', '..')
  return {
    node: process.execPath,
    cli: path.join(repo, 'dist', 'cli.js'),
    repo,
    plist: path.join(paths.home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
    claudeSettings: path.join(paths.home, '.claude', 'settings.json'),
    skillLinks: [
      path.join(paths.home, '.claude', 'skills', 'agent-history'),
      path.join(paths.home, '.agents', 'skills', 'agent-history'),
      path.join(paths.home, '.codex', 'skills', 'agent-history'),
    ].filter((p) => fs.existsSync(path.dirname(p))),
    log: path.join(paths.stateDir, 'sync.log'),
  }
}

function plistXml(t: Targets, at: { hour: number; minute: number }): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const pathEnv = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].join(':')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(t.node)}</string>
    <string>--no-warnings</string>
    <string>${esc(t.cli)}</string>
    <string>sync</string>
    <string>--quiet</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>${at.hour}</integer><key>Minute</key><integer>${at.minute}</integer></dict>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${pathEnv}</string></dict>
  <key>StandardOutPath</key><string>${esc(t.log)}</string>
  <key>StandardErrorPath</key><string>${esc(t.log)}</string>
</dict>
</plist>
`
}

function hookCommand(t: Targets): string {
  // The trailing comment is how install and uninstall find this hook, wherever
  // the repo is checked out. Claude Code runs hook commands in a shell.
  return `"${t.node}" --no-warnings "${t.cli}" hook # ${HOOK_MARKER}`
}

type Settings = {
  hooks?: Record<
    string,
    Array<{
      matcher?: string
      hooks?: Array<{ type?: string; command?: string; timeout?: number }>
    }>
  >
} & Record<string, unknown>

/**
 * Settings with exactly one agent-history Stop hook, running `command`. An
 * older hook, such as one from a checkout that has since moved, is replaced.
 */
function withHook(settings: Settings, command: string): Settings {
  const next = withoutHook(settings)
  next.hooks = next.hooks ?? {}
  const stop = (next.hooks.Stop = next.hooks.Stop ?? [])
  stop.push({ hooks: [{ type: 'command', command, timeout: 10 }] })
  return next
}

function withoutHook(settings: Settings): Settings {
  const next: Settings = JSON.parse(JSON.stringify(settings)) as Settings
  if (next.hooks?.Stop) {
    next.hooks.Stop = next.hooks.Stop.map((g) => ({
      ...g,
      hooks: (g.hooks ?? []).filter((h) => !h.command?.includes(HOOK_MARKER)),
    })).filter((g) => (g.hooks ?? []).length > 0)
    if (next.hooks.Stop.length === 0) {
      delete next.hooks.Stop
    }
    if (Object.keys(next.hooks).length === 0) {
      delete next.hooks
    }
  }
  return next
}

function launchctl(args: string[]): void {
  if (process.env.AGENT_HISTORY_SKIP_LAUNCHCTL === '1') {
    return
  }
  try {
    execFileSync('launchctl', args, { stdio: 'ignore' })
  } catch {
    // bootout of a job that isn't loaded fails; that's fine
  }
}

/** "09:00" as hour and minute. */
export function parseTime(value: string | undefined): {
  hour: number
  minute: number
} {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value ?? '09:00')
  const hour = Number(m?.[1])
  const minute = Number(m?.[2])
  if (!m || hour > 23 || minute > 59) {
    throw new Error(`--at takes a time like 09:00, not "${value}".`)
  }
  return { hour, minute }
}

export function installCommand(
  o: { yes?: boolean; at?: string },
  paths = resolvePaths(),
): void {
  const t = targets(paths)
  const at = parseTime(o.at)
  const atText = `${String(at.hour).padStart(2, '0')}:${String(at.minute).padStart(2, '0')}`
  if (!fs.existsSync(t.cli)) {
    throw new Error(`Build first: ${t.cli} is missing. Run pnpm build.`)
  }
  const settings = readJson<Settings>(t.claudeSettings) ?? {}
  const steps = [
    `write ${t.plist} (runs "agent-history sync" daily at ${atText}, at login, and on wake if ${atText} was missed; log: ${t.log})`,
    `load it with launchctl`,
    `add a Stop hook to ${t.claudeSettings} that syncs a Claude Code session when each turn ends (backup: settings.json.bak-agent-history)`,
    ...t.skillLinks.map(
      (l) => `link ${l} -> ${path.join(t.repo, 'skills', 'agent-history')}`,
    ),
  ]
  if (!o.yes) {
    console.log('Would:')
    for (const s of steps) {
      console.log(`  - ${s}`)
    }
    console.log('Run again with --yes to apply.')
    return
  }
  fs.mkdirSync(path.dirname(t.plist), { recursive: true })
  fs.mkdirSync(paths.stateDir, { recursive: true })
  fs.writeFileSync(t.plist, plistXml(t, at))
  const domain = `gui/${os.userInfo().uid}`
  launchctl(['bootout', `${domain}/${LABEL}`])
  if (process.env.AGENT_HISTORY_SKIP_LAUNCHCTL !== '1') {
    execFileSync('launchctl', ['bootstrap', domain, t.plist])
  }

  if (fs.existsSync(t.claudeSettings)) {
    fs.copyFileSync(t.claudeSettings, `${t.claudeSettings}.bak-agent-history`)
  }
  fs.mkdirSync(path.dirname(t.claudeSettings), { recursive: true })
  fs.writeFileSync(
    t.claudeSettings,
    JSON.stringify(withHook(settings, hookCommand(t)), null, 2) + '\n',
  )

  const skill = path.join(t.repo, 'skills', 'agent-history')
  for (const link of t.skillLinks) {
    linkSkill(link, skill)
  }
  for (const s of steps) {
    console.log(`done: ${s}`)
  }
}

/**
 * Point `link` at this checkout's skill. A link to another checkout is
 * replaced; a real folder there is left alone.
 */
function linkSkill(link: string, skill: string): void {
  let st: fs.Stats | null = null
  try {
    st = fs.lstatSync(link)
  } catch {
    // not there yet
  }
  if (st && !st.isSymbolicLink()) {
    console.error(`left ${link} alone: it's a folder, not a link`)
    return
  }
  if (st) {
    if (fs.readlinkSync(link) === skill) {
      return
    }
    fs.unlinkSync(link)
  }
  fs.symlinkSync(skill, link)
}

export function uninstallCommand(
  o: { yes?: boolean },
  paths = resolvePaths(),
): void {
  const t = targets(paths)
  const steps = [
    `unload and remove ${t.plist}`,
    `remove the agent-history Stop hook from ${t.claudeSettings}`,
    ...t.skillLinks.map((l) => `remove the link ${l}`),
  ]
  if (!o.yes) {
    console.log('Would:')
    for (const s of steps) {
      console.log(`  - ${s}`)
    }
    console.log(
      'Run again with --yes to apply. The mirror and index are left alone.',
    )
    return
  }
  launchctl(['bootout', `gui/${os.userInfo().uid}/${LABEL}`])
  fs.rmSync(t.plist, { force: true })
  const settings = readJson<Settings>(t.claudeSettings)
  if (settings) {
    fs.writeFileSync(
      t.claudeSettings,
      JSON.stringify(withoutHook(settings), null, 2) + '\n',
    )
  }
  for (const link of t.skillLinks) {
    try {
      if (fs.lstatSync(link).isSymbolicLink()) {
        fs.unlinkSync(link)
      }
    } catch {
      // not there
    }
  }
  for (const s of steps) {
    console.log(`done: ${s}`)
  }
}

/**
 * Claude Code Stop hook: read the session id from stdin, start a background
 * sync of that session, and return at once so the turn isn't held up.
 */
export async function runHook(): Promise<void> {
  let input = ''
  for await (const chunk of process.stdin) {
    input += String(chunk)
  }
  let sessionId: string | null
  try {
    sessionId =
      (JSON.parse(input) as { session_id?: string }).session_id ?? null
  } catch {
    sessionId = null
  }
  const cli = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'cli.js',
  )
  const args = [
    '--no-warnings',
    cli,
    'sync',
    '--quiet',
    '--no-embed',
    ...(sessionId ? ['--session', sessionId] : []),
  ]
  const stateDir = resolvePaths().stateDir
  fs.mkdirSync(stateDir, { recursive: true })
  const log = fs.openSync(path.join(stateDir, 'sync.log'), 'a')
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', log, log],
  })
  child.unref()
}

export const _test = { withHook, withoutHook, plistXml }
