import { describe, expect, it } from 'vitest'
import { buildProgram } from '../cli.js'

describe('buildProgram', () => {
  it('exposes the sync and search commands', () => {
    const names = buildProgram().commands.map((c) => c.name())
    expect(names).toEqual(
      expect.arrayContaining([
        'sync',
        'export',
        'index',
        'search',
        'show',
        'recent',
        'files',
        'links',
        'status',
        'info',
      ]),
    )
  })

  it('emits help text that mentions the binary name', () => {
    const help = buildProgram().helpInformation()
    expect(help).toContain('agent-history')
    expect(help).toContain('search')
  })
})
