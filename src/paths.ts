import os from 'node:os'
import path from 'node:path'

/**
 * Where everything lives. The mirror is in iCloud Drive and shared by every
 * Mac; state and the search index are local to each Mac and never synced.
 * Each path can be overridden with an environment variable (tests use this).
 */
export interface Paths {
  home: string
  /** iCloud Drive folder holding every machine's exported conversations. */
  mirrorRoot: string
  /** Local, per-Mac folder for export state and the search index. */
  stateDir: string
  /** Settings shared by every Mac (see config.ts). */
  configPath: string
  indexPath: string
  exportStatePath: string
  machineIdPath: string
  tmpDir: string
  claudeProjectsDir: string
  claudeDesktopSessionsDir: string
  codexDir: string
  antigravityDir: string
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = env.AGENT_HISTORY_HOME_DIR || os.homedir()
  const mirrorRoot =
    env.AGENT_HISTORY_MIRROR ||
    path.join(
      home,
      'Library',
      'Mobile Documents',
      'com~apple~CloudDocs',
      'AgentHistory',
    )
  const stateDir =
    env.AGENT_HISTORY_STATE_DIR ||
    path.join(home, 'Library', 'Application Support', 'agent-history')
  return {
    home,
    mirrorRoot,
    stateDir,
    configPath:
      env.AGENT_HISTORY_CONFIG || path.join(mirrorRoot, 'config.json'),
    indexPath: env.AGENT_HISTORY_INDEX || path.join(stateDir, 'index.sqlite'),
    exportStatePath: path.join(stateDir, 'export-state.json'),
    machineIdPath: path.join(stateDir, 'machine.json'),
    tmpDir: path.join(stateDir, 'tmp'),
    claudeProjectsDir:
      env.AGENT_HISTORY_CLAUDE_PROJECTS ||
      path.join(home, '.claude', 'projects'),
    claudeDesktopSessionsDir:
      env.AGENT_HISTORY_CLAUDE_DESKTOP_SESSIONS ||
      path.join(
        home,
        'Library',
        'Application Support',
        'Claude',
        'claude-code-sessions',
      ),
    codexDir: env.AGENT_HISTORY_CODEX_DIR || path.join(home, '.codex'),
    antigravityDir:
      env.AGENT_HISTORY_ANTIGRAVITY_DIR ||
      path.join(home, '.gemini', 'antigravity'),
  }
}
