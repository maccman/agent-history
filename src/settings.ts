import path from 'node:path'

/**
 * File and size rules for the sync. docs/design.md describes them; change
 * both together.
 */
export const SYNC_SETTINGS = {
  /** Tool output kept in events.tool_output: head and tail, in bytes. */
  toolOutputHeadBytes: 4096,
  toolOutputTailBytes: 1024,
  /** String fields in tool_input longer than this are cut. */
  toolInputStringMaxBytes: 8192,
  /** Largest file copied into the mirror. */
  fileMaxBytes: 10 * 1024 * 1024,
  /** Text blobs larger than this are stored zstd-compressed. */
  compressTextOverBytes: 64 * 1024,
  /** A file changed up to this long after a session's last event still counts. */
  scanGraceMs: 10 * 60 * 1000,
  firstUserMessageMaxChars: 2000,
  chunkMaxChars: 6000,
  extractedTextMaxChars: 200_000,
  /** Source bytes read per transaction. */
  batchMaxBytes: 24 * 1024 * 1024,
  redactionRulesVersion: '2026-11-29.1',
} as const

/** Files the agent generates that are uploaded (role 'artifact'). */
export const ARTIFACT_EXTENSIONS = new Set([
  '.csv',
  '.tsv',
  '.xlsx',
  '.xls',
  '.pdf',
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.md',
  '.markdown',
  '.json',
  '.txt',
])

/** Files uploaded when the agent only read them (role 'document'). */
export const DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
])

export const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.heic',
  '.bmp',
  '.tif',
  '.tiff',
  '.svg',
])

const MIME_TYPES: Record<string, string> = {
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

export function mimeTypeFor(filePath: string): string | null {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? null
}

export function isTextMime(mime: string | null): boolean {
  return (
    mime !== null && (mime.startsWith('text/') || mime === 'application/json')
  )
}

const EXCLUDED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'browser_sandbox',
])

const EXCLUDED_NAME = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /credentials?/i,
  /secrets?/i,
  /^\.(npmrc|netrc|pgpass)$/i,
]

// The agents' own storage: transcripts, saved tool output, file backups.
// Long tool output must never be picked up through the path it was saved to.
const AGENT_INTERNAL = [
  '/.claude/projects/',
  '/.claude/file-history/',
  '/.claude/shell-snapshots/',
  '/.claude/todos/',
  '/.claude/session-env/',
  '/tool-results/',
  '/.codex/sessions/',
  '/.codex/archived_sessions/',
  '/.codex/attachments/',
  '/.gemini/antigravity/conversations/',
  '/.system_generated/',
]

/** Paths the sync must never read, whatever references them. */
export function isExcludedPath(filePath: string): boolean {
  if (AGENT_INTERNAL.some((p) => filePath.includes(p))) {
    return true
  }
  const parts = filePath.split(path.sep)
  if (parts.some((p) => EXCLUDED_SEGMENTS.has(p))) {
    return true
  }
  if (
    parts.includes('.ssh') ||
    parts.includes('.aws') ||
    parts.includes('.gnupg')
  ) {
    return true
  }
  const name = path.basename(filePath)
  return EXCLUDED_NAME.some((re) => re.test(name))
}
