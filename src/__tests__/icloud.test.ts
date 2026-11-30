import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { requestICloudDownloads } from '../icloud.js'

describe('iCloud downloads', () => {
  it('does nothing outside iCloud Drive', () => {
    expect(requestICloudDownloads(os.tmpdir())).toBe(false)
  })
})
