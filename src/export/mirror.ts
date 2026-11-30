import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { ensureDir, sha256, writeFileAtomic } from '../fsutil.js'
import type { MachineInfo } from '../machine.js'

export const SEGMENT_FORMAT = 1

/** Directory-safe key for a source conversation id ("a/b" becomes "a__b"). */
export function conversationKey(sourceConversationId: string): string {
  return sourceConversationId
    .replace(/\//g, '__')
    .replace(/[^A-Za-z0-9._-]/g, '_')
}

export interface SegmentHeader {
  type: '_ah.segment'
  format: number
  source: string
  source_conversation_id: string
  file_kind: string
  generation: number
  start_line: number
  end_line: number
  start_byte: number
  end_byte: number
  exported_at: string
  skipped: Record<string, number>
  redactions: number
}

export interface MirrorStats {
  segments: number
  segmentBytes: number
  files: number
  fileBytes: number
  metaWrites: number
}

/**
 * Writes one machine's folder in the mirror. Segments and stored files are
 * immutable once written, so iCloud never has to merge or re-upload them;
 * only small meta.json files are ever rewritten, and only by this machine.
 */
export class MirrorWriter {
  readonly stats: MirrorStats = {
    segments: 0,
    segmentBytes: 0,
    files: 0,
    fileBytes: 0,
    metaWrites: 0,
  }

  constructor(
    readonly machineDir: string,
    private readonly tmpDir: string,
    private readonly dryRun = false,
  ) {}

  writeMachine(info: MachineInfo): void {
    if (this.dryRun) {
      return
    }
    writeFileAtomic(
      path.join(this.machineDir, 'machine.json'),
      JSON.stringify(info, null, 2),
      this.tmpDir,
    )
  }

  conversationDir(source: string, sourceConversationId: string): string {
    return path.join(
      this.machineDir,
      source,
      conversationKey(sourceConversationId),
    )
  }

  writeSegment(header: SegmentHeader, records: unknown[]): string {
    const dir = path.join(
      this.conversationDir(header.source, header.source_conversation_id),
      `g${header.generation}`,
    )
    // Start line first so names sort in order; the time suffix keeps a
    // files-only segment at the same line from replacing an earlier one.
    const name = `${String(header.start_line).padStart(10, '0')}-${String(header.end_line).padStart(10, '0')}-${Date.parse(header.exported_at)}.jsonl.zst`
    const body =
      [header, ...records].map((r) => JSON.stringify(r)).join('\n') + '\n'
    const compressed = zlib.zstdCompressSync(Buffer.from(body, 'utf8'), {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 },
    })
    this.stats.segments += 1
    this.stats.segmentBytes += compressed.length
    const file = path.join(dir, name)
    if (!this.dryRun) {
      writeFileAtomic(file, compressed, this.tmpDir)
    }
    return file
  }

  /** Rewrites meta.json only when its content changed. */
  writeMeta(
    source: string,
    sourceConversationId: string,
    meta: Record<string, unknown>,
  ): boolean {
    const file = path.join(
      this.conversationDir(source, sourceConversationId),
      'meta.json',
    )
    const body = JSON.stringify(meta, null, 2)
    try {
      if (fs.readFileSync(file, 'utf8') === body) {
        return false
      }
    } catch {
      // first write
    }
    this.stats.metaWrites += 1
    if (!this.dryRun) {
      writeFileAtomic(file, body, this.tmpDir)
    }
    return true
  }

  /** Content-addressed copy of a file; returns its hash and mirror-relative path. */
  storeFile(
    bytes: Buffer,
    ext: string,
    extractedText: string | null,
  ): { sha256: string; storedPath: string; extractedPath: string | null } {
    const hash = sha256(bytes)
    const rel = path.join(
      'files',
      hash.slice(0, 2),
      `${hash}${ext.toLowerCase()}`,
    )
    const file = path.join(this.machineDir, rel)
    let extractedRel: string | null = null
    if (!fs.existsSync(file)) {
      this.stats.files += 1
      this.stats.fileBytes += bytes.length
      if (!this.dryRun) {
        writeFileAtomic(file, bytes, this.tmpDir)
      }
    }
    if (extractedText) {
      extractedRel = path.join(
        'files',
        hash.slice(0, 2),
        `${hash}.extracted.txt`,
      )
      const textFile = path.join(this.machineDir, extractedRel)
      if (!this.dryRun && !fs.existsSync(textFile)) {
        ensureDir(path.dirname(textFile))
        writeFileAtomic(textFile, extractedText, this.tmpDir)
      }
    }
    return { sha256: hash, storedPath: rel, extractedPath: extractedRel }
  }
}
