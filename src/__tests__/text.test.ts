import { describe, expect, it } from 'vitest'
import { extractPaths } from '../export/files.js'
import { anyTermQuery, toFtsQuery } from '../index/search.js'
import { findCloudFiles, linkRelation, describeTool } from '../index/tools.js'
import { omitBinaryDeep, preview, splitChunks } from '../text.js'

describe('preview', () => {
  it('keeps short text whole', () => {
    expect(preview('hello', 10, 5)).toEqual({
      text: 'hello',
      bytes: 5,
      truncated: false,
    })
  })

  it('keeps head and tail of long text and says how much was cut', () => {
    const p = preview('a'.repeat(100) + 'b'.repeat(100), 10, 5)
    expect(p.truncated).toBe(true)
    expect(p.bytes).toBe(200)
    expect(p.text.startsWith('a'.repeat(10))).toBe(true)
    expect(p.text.endsWith('b'.repeat(5))).toBe(true)
    expect(p.text).toContain('185 bytes omitted')
  })

  it('never splits a multi-byte character', () => {
    const p = preview('é'.repeat(50), 9, 3)
    expect(p.text).not.toContain('�')
  })
})

describe('omitBinaryDeep', () => {
  it('omits images under any field name, as MCP tools return them', () => {
    const rec = {
      structuredContent: {
        images: [{ payload: 'iVBORw0KGgo' + 'Ab9+/'.repeat(300) }],
      },
      b64_string: 'JVBERi0xLjQK' + 'Zm9vYmFy'.repeat(200),
    }
    expect(omitBinaryDeep(rec)).toBe(2)
    expect(JSON.stringify(rec)).not.toContain('Ab9+/Ab9+/')
    expect(JSON.stringify(rec)).not.toContain('Zm9vYmFy')
  })

  it('cuts long base64 printed inside text and keeps the words', () => {
    const rec = {
      text: `screenshot follows ${'QUJD'.repeat(600)} done`,
    }
    expect(omitBinaryDeep(rec)).toBe(1)
    expect(rec.text).toMatch(
      /^screenshot follows \[omitted: \d+ KB base64\] done$/,
    )
  })

  it('drops thinking signatures and keeps the thinking', () => {
    const block: Record<string, unknown> = {
      type: 'thinking',
      thinking: 'Check the release notes first.',
      signature: 'EqQBCkYIBxgCKkA' + 'x7Yz'.repeat(500),
    }
    omitBinaryDeep(block)
    expect(block).toEqual({
      type: 'thinking',
      thinking: 'Check the release notes first.',
    })
  })

  it('leaves long code, paths and URLs alone', () => {
    const code = 'const x = [' + '1, 2, 3, '.repeat(400) + ']'
    const url =
      'https://example.com/' + 'segment-with_dashes/'.repeat(80) + '?q=1'
    const rec = { code, url, signature: 'fn(a: string): void' }
    expect(omitBinaryDeep(rec)).toBe(0)
    expect(rec).toEqual({ code, url, signature: 'fn(a: string): void' })
  })

  it('replaces base64 image data and keeps the rest', () => {
    const rec = {
      content: [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: 'A'.repeat(4000),
          },
        },
        { type: 'text', text: 'hi' },
      ],
    }
    expect(omitBinaryDeep(rec)).toBe(1)
    expect(JSON.stringify(rec)).not.toContain('AAAA')
    expect(JSON.stringify(rec)).toContain('"text":"hi"')
  })

  it('replaces data URIs embedded in longer text', () => {
    const rec = {
      html: `<img src="data:image/png;base64,${'iVBOR'.repeat(100)}"> and text`,
    }
    expect(omitBinaryDeep(rec)).toBe(1)
    expect(rec.html).toBe(
      '<img src="data:image/png;base64,[omitted]"> and text',
    )
  })

  it('omits small images too', () => {
    const rec = {
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'iVBORw0KGgo' + 'A'.repeat(300),
      },
    }
    expect(omitBinaryDeep(rec)).toBe(1)
  })

  it('leaves long prose alone', () => {
    const rec = { data: 'word '.repeat(500) }
    expect(omitBinaryDeep(rec)).toBe(0)
  })
})

describe('extractPaths', () => {
  it('finds absolute and home paths with interesting extensions', () => {
    const found = extractPaths(
      'Saved /tmp/out/report.pdf. Also ~/Downloads/x.csv and "/Users/a/My Docs/plan.md"',
      '/Users/a',
    )
    expect(found).toEqual(
      expect.arrayContaining([
        '/tmp/out/report.pdf',
        '/Users/a/Downloads/x.csv',
        '/Users/a/My Docs/plan.md',
      ]),
    )
  })

  it('ignores URLs and unrelated extensions', () => {
    expect(
      extractPaths(
        'see https://x.com/a.pdf and /usr/lib/libfoo.so',
        '/Users/a',
      ),
    ).toEqual([])
  })

  it('stays fast on pathological input', () => {
    const t = Date.now()
    extractPaths('a/'.repeat(300_000), '/Users/a')
    expect(Date.now() - t).toBeLessThan(500)
  })
})

describe('toFtsQuery', () => {
  it('quotes every term so punctuation is safe', () => {
    expect(toFtsQuery('src/cli.ts foo()')).toBe('"src/cli.ts" "foo()"')
  })

  it('supports phrases, OR, exclusion and prefixes', () => {
    expect(
      toFtsQuery('"object storage" neon OR lakebase -pgsearch migrat*'),
    ).toBe('"object storage" "neon" OR "lakebase" NOT "pgsearch" "migrat"*')
  })

  it('turns a question into any-term keywords for hybrid search', () => {
    expect(
      anyTermQuery('How did we decide what to charge for team plans?'),
    ).toBe('decide OR charge OR team OR plans')
  })

  it('drops a leading exclusion it cannot express', () => {
    expect(toFtsQuery('-foo bar')).toBe('"bar"')
  })
})

describe('tools and links', () => {
  it('summarises common tools', () => {
    expect(describeTool('Bash', { command: 'pnpm test\nmore' })).toEqual({
      category: 'shell',
      server: null,
      summary: 'pnpm test',
    })
    expect(
      describeTool('mcp__claude-in-chrome__navigate', { url: 'https://a.com' })
        .category,
    ).toBe('browser')
    expect(describeTool('mcp__acme__listThings', {}).server).toBe('acme')
  })

  it('finds Google files once per file id', () => {
    const links = findCloudFiles(
      'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKl/edit and https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKl/edit#gid=0',
    )
    expect(links).toHaveLength(1)
    expect(links[0]?.fileType).toBe('spreadsheet')
    expect(linkRelation('gws sheets spreadsheets create')).toBe('created')
  })

  it('splits long text on line breaks', () => {
    const chunks = splitChunks(`${'a'.repeat(60)}\n${'b'.repeat(60)}`, 80)
    expect(chunks).toEqual(['a'.repeat(60), 'b'.repeat(60)])
  })
})
