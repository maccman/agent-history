import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureDir } from '../fsutil.js'
import { INDEX_DDL, INDEX_VERSION } from './schema.js'

function removeIndexFiles(file: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${file}${suffix}`, { force: true })
  }
}

/**
 * Open the local index, creating it, or rebuilding it from scratch when it
 * was built by a different schema version.
 */
export function openIndex(
  file: string,
  opts: { rebuild?: boolean } = {},
): { db: DatabaseSync; created: boolean } {
  ensureDir(path.dirname(file))
  if (opts.rebuild) {
    removeIndexFiles(file)
  }
  if (fs.existsSync(file)) {
    const db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout = 10000')
    let version: string | undefined
    try {
      version = (
        db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
          { value?: string } | undefined
      )?.value
    } catch {
      version = undefined
    }
    if (version === String(INDEX_VERSION)) {
      // A rollback journal, not WAL: read-only openers (the CLI, sqlite3
      // -readonly in the skill) then always work, waiting briefly while a
      // sync commits. Indexes built before this switch convert here.
      db.exec('PRAGMA journal_mode = DELETE')
      return { db, created: false }
    }
    db.close()
    removeIndexFiles(file)
  }
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout = 10000')
  db.exec(INDEX_DDL)
  db.prepare("INSERT INTO meta (key, value) VALUES ('version', ?)").run(
    String(INDEX_VERSION),
  )
  return { db, created: true }
}

export function openIndexReadOnly(file: string): DatabaseSync {
  if (!fs.existsSync(file)) {
    throw new Error(`No index at ${file}. Run "agent-history sync" first.`)
  }
  // A sync closing the index at the same moment can briefly make a
  // read-only open fail while it tidies up the write-ahead log; retry.
  for (let attempt = 0; ; attempt++) {
    try {
      const db = new DatabaseSync(file, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 10000')
      db.prepare('SELECT 1 FROM meta LIMIT 1').get()
      return db
    } catch (err) {
      if (attempt >= 4) {
        throw err
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
    }
  }
}
