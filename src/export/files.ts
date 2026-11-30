import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { GitCache } from '../git.js'
import type { RedactionTally } from '../redact.js'
import { redactSecrets } from '../redact.js'
import {
  ARTIFACT_EXTENSIONS,
  DOCUMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  SYNC_SETTINGS,
  isExcludedPath,
  isTextMime,
  mimeTypeFor,
} from '../settings.js'
import type { MirrorWriter } from './mirror.js'

export type FileAction =
  'read' | 'write' | 'edit' | 'create' | 'delete' | 'view' | 'mention'
export type DetectedBy =
  'tool_call' | 'mention' | 'folder_scan' | 'source_artifact'

export interface FileCandidate {
  path: string
  action: FileAction
  detectedBy: DetectedBy
  eventUuid?: string | null
  ts?: string | null
}

/** Synthetic record written into a segment for each file a conversation touched. */
export interface FileRecord {
  type: '_ah.file'
  role: 'artifact' | 'document' | 'image' | 'touched_file'
  action: FileAction
  detected_by: DetectedBy
  path: string
  relative_path: string | null
  project: string | null
  git_commit: string | null
  mime: string | null
  bytes: number | null
  mtime: string | null
  sha256: string | null
  stored_path: string | null
  extracted_path: string | null
  event_uuid: string | null
  ts: string | null
  note: string | null
}

const EXTENSIONS = [...ARTIFACT_EXTENSIONS, ...IMAGE_EXTENSIONS]
  .map((e) => e.slice(1))
  .join('|')
const HAS_EXTENSION = new RegExp(`\\.(?:${EXTENSIONS})$`, 'i')
const DELIMITERS = /[\s"'`()<>|;&*?[\]{}=,]+/
// Quoted paths may contain spaces. Bounded so a long line can't blow up.
const QUOTED = /["'`]((?:~\/|\/)[^"'`\n]{1,512}?)["'`]/g

/**
 * Absolute paths to interesting files mentioned in text. Linear in the
 * length of the text: tokens are split first, then each is checked.
 */
export function extractPaths(text: string, home: string): string[] {
  if (!text || (!text.includes('/') && !text.includes('~'))) {
    return []
  }
  const found = new Set<string>()
  const consider = (token: string) => {
    const t = token.replace(/[.:)\]]+$/, (m) =>
      m.startsWith('.') && m.length === 1 ? '' : m.replace(/[:)\]]/g, ''),
    )
    if (t.length < 4 || t.length > 1024) {
      return
    }
    if (!(t.startsWith('/') || t.startsWith('~/')) || t.startsWith('//')) {
      return
    }
    if (!HAS_EXTENSION.test(t)) {
      return
    }
    found.add(t.startsWith('~/') ? path.join(home, t.slice(2)) : t)
  }
  for (const token of text.split(DELIMITERS)) {
    if (token.length >= 4) {
      consider(token)
    }
  }
  if (text.includes(' ')) {
    QUOTED.lastIndex = 0
    for (const m of text.matchAll(QUOTED)) {
      if (m[1]?.includes(' ')) {
        consider(m[1])
      }
    }
  }
  return [...found]
}

/** Files of an uploadable type changed inside a time window, under a folder only one session uses. */
export function scanFolder(
  dir: string,
  window: { start: number; end: number },
  maxDepth = 4,
  maxEntries = 2000,
  detectedBy: DetectedBy = 'folder_scan',
): FileCandidate[] {
  const out: FileCandidate[] = []
  let seen = 0
  const walk = (d: string, depth: number) => {
    if (depth > maxDepth || seen > maxEntries) {
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      seen += 1
      const p = path.join(d, e.name)
      if (isExcludedPath(p)) {
        continue
      }
      if (e.isDirectory()) {
        walk(p, depth + 1)
      } else if (
        e.isFile() &&
        ARTIFACT_EXTENSIONS.has(path.extname(e.name).toLowerCase())
      ) {
        const st = statQuietly(p)
        if (st && st.mtimeMs >= window.start && st.mtimeMs <= window.end) {
          out.push({
            path: p,
            action: 'create',
            detectedBy,
            ts: st.mtime.toISOString(),
          })
        }
      }
    }
  }
  walk(dir, 0)
  return out
}

/** Candidates for paths that changed inside the window and have an uploadable type. */
export function changedFiles(
  files: string[],
  window: { start: number; end: number },
): FileCandidate[] {
  const out: FileCandidate[] = []
  for (const p of files) {
    if (
      isExcludedPath(p) ||
      !ARTIFACT_EXTENSIONS.has(path.extname(p).toLowerCase())
    ) {
      continue
    }
    const st = statQuietly(p)
    if (
      st &&
      st.isFile() &&
      st.mtimeMs >= window.start &&
      st.mtimeMs <= window.end
    ) {
      out.push({
        path: p,
        action: 'create',
        detectedBy: 'folder_scan',
        ts: st.mtime.toISOString(),
      })
    }
  }
  return out
}

/** Stats for a path, or null if it's gone or macOS won't let us look. */
function statQuietly(p: string): fs.Stats | null {
  try {
    return fs.statSync(p, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

function extractText(file: string, ext: string): string | null {
  try {
    if (ext === '.pdf') {
      return execFileSync('pdftotext', ['-q', '-enc', 'UTF-8', file, '-'], {
        encoding: 'utf8',
        timeout: 20_000,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    }
    if (ext === '.docx' || ext === '.doc') {
      return execFileSync('textutil', ['-convert', 'txt', '-stdout', file], {
        encoding: 'utf8',
        timeout: 20_000,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    }
  } catch {
    return null
  }
  return null
}

const ACTION_RANK: Record<FileAction, number> = {
  delete: 6,
  write: 5,
  create: 5,
  edit: 4,
  read: 3,
  view: 2,
  mention: 1,
}

/**
 * Decides, for each file a conversation touched, whether to copy it into the
 * mirror or record only its path. See "Files" in docs/design.md.
 */
export class FileResolver {
  constructor(
    private readonly git: GitCache,
    private readonly mirror: MirrorWriter,
  ) {}

  /**
   * @param productionConversation The conversation queried production data;
   *   its files are recorded by path only, since they may hold that data.
   */
  resolve(
    candidates: FileCandidate[],
    window: { start: number; end: number },
    reported: Record<string, string>,
    tally: RedactionTally,
    productionConversation = false,
  ): FileRecord[] {
    const best = new Map<string, FileCandidate>()
    for (const c of candidates) {
      if (!path.isAbsolute(c.path) || isExcludedPath(c.path)) {
        continue
      }
      const prev = best.get(c.path)
      if (!prev || ACTION_RANK[c.action] > ACTION_RANK[prev.action]) {
        best.set(c.path, c)
      }
    }
    const out: FileRecord[] = []
    for (const c of best.values()) {
      const rec = this.resolveOne(c, window, tally, productionConversation)
      if (!rec) {
        continue
      }
      const signature = `${rec.role}:${rec.mtime ?? ''}:${rec.bytes ?? ''}:${rec.git_commit ?? ''}`
      if (reported[c.path] === signature) {
        continue
      }
      reported[c.path] = signature
      out.push(rec)
    }
    return out
  }

  private resolveOne(
    c: FileCandidate,
    window: { start: number; end: number },
    tally: RedactionTally,
    productionConversation: boolean,
  ): FileRecord | null {
    const ext = path.extname(c.path).toLowerCase()
    const mime = mimeTypeFor(c.path)
    const base: FileRecord = {
      type: '_ah.file',
      role: 'touched_file',
      action: c.action,
      detected_by: c.detectedBy,
      path: c.path,
      relative_path: null,
      project: null,
      git_commit: null,
      mime,
      bytes: null,
      mtime: null,
      sha256: null,
      stored_path: null,
      extracted_path: null,
      event_uuid: c.eventUuid ?? null,
      ts: c.ts ?? null,
      note: null,
    }
    const exists = fs.existsSync(c.path)
    if (IMAGE_EXTENSIONS.has(ext)) {
      // A mentioned image path that doesn't exist is usually a URL path.
      return exists || c.detectedBy !== 'mention'
        ? { ...base, role: 'image' }
        : null
    }

    let st: fs.Stats
    try {
      st = fs.statSync(c.path)
    } catch {
      // Gone already, or never existed. A mention of a missing file is noise.
      return c.detectedBy === 'mention' ? null : { ...base, note: 'missing' }
    }
    if (!st.isFile()) {
      return null
    }
    base.bytes = st.size
    base.mtime = st.mtime.toISOString()

    const { tracked, repo } = this.git.isTracked(c.path)
    if (repo) {
      base.project = repo.slug
      base.relative_path = path.relative(repo.root, c.path)
    }
    if (tracked) {
      return { ...base, git_commit: repo?.head ?? null }
    }

    const changedInSession =
      c.action === 'write' ||
      c.action === 'edit' ||
      c.action === 'create' ||
      (st.mtimeMs >= window.start && st.mtimeMs <= window.end)
    const isArtifact = ARTIFACT_EXTENSIONS.has(ext) && changedInSession
    const isDocument = DOCUMENT_EXTENSIONS.has(ext) && !changedInSession
    if (!isArtifact && !isDocument) {
      // Mentions of files that existed before the session and aren't
      // documents are context, not output; skip them.
      return c.detectedBy === 'mention' ? null : base
    }
    if (st.size > SYNC_SETTINGS.fileMaxBytes) {
      return { ...base, note: 'too_large' }
    }
    if (productionConversation) {
      return { ...base, note: 'production_conversation' }
    }

    let bytes: Buffer
    try {
      bytes = fs.readFileSync(c.path)
    } catch {
      // macOS privacy protection (Messages, Mail and similar folders without
      // Full Disk Access) or file permissions. Keep the path.
      return { ...base, note: 'unreadable' }
    }
    let extracted: string | null = null
    if (isTextMime(mime)) {
      // Stored redacted; the index reads the text straight from the copy.
      bytes = Buffer.from(redactSecrets(bytes.toString('utf8'), tally), 'utf8')
    } else {
      const raw = extractText(c.path, ext)
      extracted = raw
        ? redactSecrets(raw, tally).slice(
            0,
            SYNC_SETTINGS.extractedTextMaxChars,
          )
        : null
    }
    const stored = this.mirror.storeFile(bytes, ext, extracted)
    return {
      ...base,
      role: isArtifact ? 'artifact' : 'document',
      sha256: stored.sha256,
      stored_path: stored.storedPath,
      extracted_path: stored.extractedPath,
    }
  }
}
