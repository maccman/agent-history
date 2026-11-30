import { readJson, writeFileAtomic } from '../fsutil.js'
import type { Paths } from '../paths.js'

/** Export progress for one source file on this Mac. */
export interface FileState {
  source: string
  sourceConversationId: string
  size: number
  mtimeMs: number
  /** Bytes of the source file already exported. */
  offset: number
  /** Source lines already exported. */
  line: number
  /** Length of the prefix hashed into prefixSha, to detect a rewritten file. */
  prefixLen: number
  prefixSha: string | null
  /** Bumped when the source file is rewritten; the index drops older generations. */
  generation: number
  /** Tool calls whose output must be redacted when it arrives. */
  productionCalls: string[]
  /** Set once any command in this transcript queried production data. */
  productionSeen?: boolean
  /** Paths and task ids that production output was written to. */
  productionMarkers?: string[]
  firstTs: string | null
  lastTs: string | null
  /** Source file last read; Codex moves rollouts when it compresses or archives them. */
  path?: string
  /** Source-specific state kept between runs. */
  extra?: Record<string, unknown>
  /** Files already reported for this conversation: path to signature. */
  files: Record<string, string>
}

export interface ExportState {
  version: 1
  files: Record<string, FileState>
}

export function loadExportState(paths: Paths): ExportState {
  const state = readJson<ExportState>(paths.exportStatePath)
  return state?.version === 1 ? state : { version: 1, files: {} }
}

export function saveExportState(paths: Paths, state: ExportState): void {
  writeFileAtomic(paths.exportStatePath, JSON.stringify(state), paths.tmpDir)
}
