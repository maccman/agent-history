import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export interface RepoInfo {
  root: string
  /** Normalised remote, e.g. github.com/owner/repo. Null without a remote. */
  remote: string | null
  /** owner/repo, or the folder name when there is no remote. */
  slug: string
  isWorktree: boolean
  worktreeName: string | null
  head: string | null
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).trim()
  } catch {
    return null
  }
}

export function normalizeRemote(url: string): string | null {
  const trimmed = url
    .trim()
    .replace(/\.git$/, '')
    .replace(/\/$/, '')
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(trimmed)
  if (scp) {
    return `${scp[1]}/${scp[2]}`.toLowerCase()
  }
  try {
    const u = new URL(trimmed)
    return `${u.hostname}${u.pathname}`.toLowerCase()
  } catch {
    return null
  }
}

const WORKTREE_MARKERS = [
  `${path.sep}.claude${path.sep}worktrees${path.sep}`,
  `${path.sep}.codex${path.sep}worktrees${path.sep}`,
]

/** The checkout a session worktree belongs to, from its path alone. */
export function worktreeParent(
  dir: string,
): { parent: string; name: string } | null {
  for (const marker of WORKTREE_MARKERS) {
    const i = dir.indexOf(marker)
    if (i >= 0) {
      const name = dir.slice(i + marker.length).split(path.sep)[0] ?? ''
      return { parent: dir.slice(0, i), name }
    }
  }
  return null
}

/** How long a remembered repository lookup is trusted. */
const REPO_CACHE_MS = 24 * 60 * 60 * 1000

export class GitCache {
  private repos = new Map<string, RepoInfo | null>()
  private tracked = new Map<string, Set<string>>()
  private untracked = new Map<string, string[]>()
  private persisted: Record<string, { info: RepoInfo | null; at: number }> = {}

  /**
   * @param cacheFile Where repository lookups are remembered between runs, so
   *   a sync where nothing changed doesn't start a git process per folder.
   */
  constructor(private readonly cacheFile?: string) {
    if (cacheFile) {
      try {
        this.persisted = JSON.parse(
          fs.readFileSync(cacheFile, 'utf8'),
        ) as typeof this.persisted
      } catch {
        this.persisted = {}
      }
    }
  }

  save(): void {
    if (!this.cacheFile) {
      return
    }
    const now = Date.now()
    for (const [dir, info] of this.repos) {
      if (
        !this.persisted[dir] ||
        now - (this.persisted[dir]?.at ?? 0) > REPO_CACHE_MS
      ) {
        this.persisted[dir] = { info, at: now }
      }
    }
    fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true })
    fs.writeFileSync(this.cacheFile, JSON.stringify(this.persisted))
  }

  /** Repository for a working directory, following deleted worktrees back to their checkout. */
  repoFor(dir: string | null | undefined): RepoInfo | null {
    if (!dir) {
      return null
    }
    if (this.repos.has(dir)) {
      return this.repos.get(dir) ?? null
    }
    const remembered = this.persisted[dir]
    if (remembered && Date.now() - remembered.at < REPO_CACHE_MS) {
      this.repos.set(dir, remembered.info)
      return remembered.info
    }
    const info = this.resolve(dir)
    this.repos.set(dir, info)
    return info
  }

  private resolve(dir: string): RepoInfo | null {
    const wt = worktreeParent(dir)
    const probe = fs.existsSync(dir)
      ? dir
      : wt && fs.existsSync(wt.parent)
        ? wt.parent
        : null
    if (!probe) {
      return null
    }
    const root = git(probe, ['rev-parse', '--show-toplevel'])
    if (!root) {
      return null
    }
    const gitDir = git(probe, ['rev-parse', '--absolute-git-dir'])
    const commonDir = git(probe, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ])
    const remoteUrl = git(probe, ['remote', 'get-url', 'origin'])
    const remote = remoteUrl ? normalizeRemote(remoteUrl) : null
    const slug = remote
      ? remote.split('/').slice(1).join('/')
      : path.basename(root)
    const isWorktree =
      Boolean(wt) ||
      (gitDir !== null && commonDir !== null && gitDir !== commonDir)
    return {
      root: fs.existsSync(dir) ? root : wt ? dir : root,
      remote,
      slug,
      isWorktree,
      worktreeName: wt?.name ?? null,
      head: git(probe, ['rev-parse', 'HEAD']),
    }
  }

  /** Whether git tracks this file. False for anything outside a repository. */
  isTracked(file: string): { tracked: boolean; repo: RepoInfo | null } {
    const repo = this.repoFor(path.dirname(file))
    if (!repo || !fs.existsSync(repo.root)) {
      return { tracked: false, repo }
    }
    let set = this.tracked.get(repo.root)
    if (!set) {
      const out = git(repo.root, ['ls-files', '-z'])
      set = new Set(
        (out ?? '')
          .split('\0')
          .filter(Boolean)
          .map((p) => path.join(repo.root, p)),
      )
      this.tracked.set(repo.root, set)
    }
    return { tracked: set.has(file), repo }
  }

  /** Untracked, not-ignored files in a repository. */
  untrackedFiles(root: string): string[] {
    const cached = this.untracked.get(root)
    if (cached) {
      return cached
    }
    const out = git(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    const files = (out ?? '')
      .split('\0')
      .filter(Boolean)
      .map((p) => path.join(root, p))
    this.untracked.set(root, files)
    return files
  }
}
