import { spawn } from 'node:child_process'
import fs from 'node:fs'

const BRCTL = '/usr/bin/brctl'

/**
 * Ask iCloud to download every file under `dir` that's still only in the
 * cloud, in the background.
 *
 * With Optimize Mac Storage on, iCloud leaves another Mac's new files in the
 * cloud until something reads them, and each read then waits for its own
 * download: about 2 files a second. Requesting them all first, 16 requests
 * at a time, brings them down about 8 times faster. A read of a file that
 * hasn't arrived yet still waits for it.
 *
 * Returns false where there's nothing to do: not macOS, or `dir` isn't in
 * iCloud Drive (as in tests).
 */
export function requestICloudDownloads(dir: string): boolean {
  if (
    process.platform !== 'darwin' ||
    !dir.includes('/Library/Mobile Documents/') ||
    !fs.existsSync(BRCTL) ||
    !fs.existsSync(dir)
  ) {
    return false
  }
  const child = spawn(
    '/bin/sh',
    [
      '-c',
      `find "$1" -type f -flags +dataless -print0 | xargs -0 -n 20 -P 16 ${BRCTL} download`,
      'sh',
      dir,
    ],
    { detached: true, stdio: 'ignore' },
  )
  child.on('error', () => {})
  child.unref()
  return true
}
