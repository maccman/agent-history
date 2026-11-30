import { describe, expect, it } from 'vitest'
import {
  RedactionTally,
  isProductionDataCommand,
  productionPlaceholder,
  redactDeep,
  redactSecrets,
} from '../redact.js'

describe('redactSecrets', () => {
  const cases: Array<[string, string]> = [
    ['key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123', 'anthropic_key'],
    ['OPENAI=sk-proj-abcdefghijklmnopqrstuvwx', 'openai_key'],
    ['token ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github_token'],
    ['AKIAABCDEFGHIJKLMNOP is the id', 'aws_access_key'],
    [
      'postgresql://neondb_owner:npg_secretpass99@ep-x.us-east-2.aws.neon.tech/neondb',
      'neon_key',
    ],
    [
      'postgres://app:hunter2hunter2@db.internal:5432/app',
      'connection_password',
    ],
    ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz', 'auth_header'],
    ['STRIPE_SECRET_KEY=whsec_abcdefghij123', 'env_secret'],
    [
      '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
      'private_key',
    ],
  ]
  for (const [input, kind] of cases) {
    it(`masks ${kind}`, () => {
      const tally = new RedactionTally()
      const out = redactSecrets(input, tally)
      expect(out).toContain('[redacted:')
      expect(tally.count).toBeGreaterThan(0)
      expect(tally.kinds.size).toBeGreaterThan(0)
    })
  }

  it('keeps the parts around a connection-string password', () => {
    const out = redactSecrets(
      'postgres://app:hunter2hunter2@db:5432/x',
      new RedactionTally(),
    )
    expect(out).toBe('postgres://app:[redacted:connection_password]@db:5432/x')
  })

  it('leaves ordinary text and variable references alone', () => {
    const tally = new RedactionTally()
    const text =
      'Run pnpm test, then export API_KEY=$API_KEY and read https://example.com/docs'
    expect(redactSecrets(text, tally)).toBe(text)
    expect(tally.count).toBe(0)
  })

  it('does not redact a placeholder twice', () => {
    const tally = new RedactionTally()
    const once = redactSecrets(
      'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123',
      tally,
    )
    redactSecrets(once, tally)
    expect(tally.count).toBe(1)
  })

  it('redacts inside nested JSON', () => {
    const tally = new RedactionTally()
    const out = redactDeep(
      { a: [{ b: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }] },
      tally,
    )
    expect(JSON.stringify(out)).not.toContain('ghp_')
    expect(tally.count).toBe(1)
  })
})

describe('production data', () => {
  it('recognises a configured query helper and production URLs', () => {
    const helper =
      'python3 ~/.codex/skills/acme-prod-db/scripts/query.py "select 1"'
    expect(isProductionDataCommand(helper, ['acme-prod-db'])).toBe(true)
    expect(isProductionDataCommand(helper)).toBe(false)
    expect(
      isProductionDataCommand('psql "$PRODUCTION_DATABASE_URL" -c "select 1"'),
    ).toBe(true)
    expect(isProductionDataCommand('psql "$DATABASE_URL" -c "select 1"')).toBe(
      false,
    )
  })

  it('replaces output with a line count only', () => {
    expect(productionPlaceholder('a\nb\nc')).toBe(
      '[redacted: production data, 3 lines]',
    )
  })
})
