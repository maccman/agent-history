import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

/**
 * Write a file so readers never see a partial copy: write in a local temp
 * folder, then rename into place. The temp folder must be on the same volume.
 */
export function writeFileAtomic(
  file: string,
  data: string | Buffer,
  tmpDir: string,
): void {
  ensureDir(tmpDir)
  ensureDir(path.dirname(file))
  const tmp = path.join(tmpDir, `${crypto.randomUUID()}.tmp`)
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export function statOrNull(file: string): fs.Stats | null {
  try {
    return fs.statSync(file)
  } catch {
    return null
  }
}

export function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/** Complete lines starting at `offset`, stopping at the last newline. */
export interface LineChunk {
  lines: Array<{ text: string; start: number; length: number }>
  /** Offset just past the last complete line read. */
  end: number
}

export function readCompleteLines(
  file: string,
  offset: number,
  maxBytes: number,
): LineChunk {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const want = Math.min(maxBytes, Math.max(0, size - offset))
    if (want <= 0) {
      return { lines: [], end: offset }
    }
    const buf = Buffer.alloc(want)
    let read = 0
    while (read < want) {
      const n = fs.readSync(fd, buf, read, want - read, offset + read)
      if (n === 0) {
        break
      }
      read += n
    }
    const lastNewline = buf.lastIndexOf(0x0a, read - 1)
    if (lastNewline < 0) {
      // One line longer than maxBytes: read on until its newline.
      if (offset + read >= size) {
        return { lines: [], end: offset }
      }
      return readCompleteLines(file, offset, maxBytes * 2)
    }
    const lines: LineChunk['lines'] = []
    let start = 0
    while (start <= lastNewline) {
      const nl = buf.indexOf(0x0a, start)
      const text = buf.subarray(start, nl).toString('utf8')
      lines.push({ text, start: offset + start, length: nl - start + 1 })
      start = nl + 1
    }
    return { lines, end: offset + lastNewline + 1 }
  } finally {
    fs.closeSync(fd)
  }
}

export function hashPrefix(file: string, bytes = 65536): string | null {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(bytes)
      const n = fs.readSync(fd, buf, 0, bytes, 0)
      return sha256(buf.subarray(0, n))
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}
