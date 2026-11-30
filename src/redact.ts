/**
 * Redaction applied before anything leaves the machine. Two rule sets:
 * secrets are masked wherever they appear, and the output of commands that
 * query production data is replaced wholesale.
 */

export class RedactionTally {
  count = 0
  readonly kinds = new Set<string>()

  add(kind: string, n = 1): void {
    if (n <= 0) {
      return
    }
    this.count += n
    this.kinds.add(kind)
  }

  merge(other: RedactionTally): void {
    this.count += other.count
    for (const k of other.kinds) {
      this.kinds.add(k)
    }
  }
}

interface SecretRule {
  kind: string
  re: RegExp
  /** Group index holding the secret; 0 replaces the whole match. */
  group?: number
}

// Order matters: specific prefixes before generic ones.
const SECRET_RULES: SecretRule[] = [
  {
    kind: 'private_key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    kind: 'github_token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g,
  },
  { kind: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  {
    kind: 'openai_key',
    re: /\bsk-(?:proj-|svcacct-|admin-|or-v1-)?[A-Za-z0-9_-]{20,}/g,
  },
  { kind: 'slack_token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: 'stripe_key', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  {
    kind: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  {
    kind: 'neon_key',
    re: /\b(?:napi_|nak_live_|nsk_live_|npg_)[A-Za-z0-9_]{12,}/g,
  },
  { kind: 'npm_token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  {
    kind: 'api_token',
    re: /\b(?:pplx-[A-Za-z0-9]{32,}|lin_api_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|re_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,})/g,
  },
  {
    kind: 'auth_header',
    re: /(\b(?:Authorization|X-Api-Key|Api-Key)["']?\s*[:=]\s*["']?(?:Bearer\s+|Basic\s+|token\s+)?)([A-Za-z0-9._~+/=-]{12,})/gi,
    group: 2,
  },
  {
    kind: 'connection_password',
    re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"`]+:)([^\s@'"`]{3,})(@)/gi,
    group: 2,
  },
  {
    kind: 'env_secret',
    re: /(\b[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*["']?)((?![$<[{])[^\s"'`]{8,})/g,
    group: 2,
  },
]

const PLACEHOLDER = (kind: string) => `[redacted:${kind}]`

// Cheap pre-check so most strings skip the full rule set.
const MAYBE_SECRET =
  /PRIVATE KEY|AKIA|ASIA|gh[pousr]_|github_pat_|sk-|xox|_live_|_test_|AIza|eyJ|napi_|nak_live|nsk_live|npg_|npm_|pplx-|lin_api_|hf_|gsk_|xai-|re_|uthorization|pi-key|pi_key|:\/\/[^\s:@]+:[^\s@]+@|SECRET|TOKEN|PASSW|API_?KEY|ACCESS_KEY/i

export function redactSecrets(text: string, tally: RedactionTally): string {
  if (!text || !MAYBE_SECRET.test(text)) {
    return text
  }
  let out = text
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0
    out = out.replace(rule.re, (...args: unknown[]) => {
      const match = args[0] as string
      if (match.includes('[redacted:')) {
        return match
      }
      tally.add(rule.kind)
      if (!rule.group) {
        return PLACEHOLDER(rule.kind)
      }
      const groups = args.slice(1, -2) as string[]
      return groups
        .map((g, i) =>
          i + 1 === rule.group ? PLACEHOLDER(rule.kind) : (g ?? ''),
        )
        .join('')
    })
  }
  return out
}

/** Redact secrets in every string inside a JSON value. Returns a new value. */
export function redactDeep<T>(value: T, tally: RedactionTally): T {
  if (typeof value === 'string') {
    return redactSecrets(value, tally) as T
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactDeep(v, tally)) as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, tally)
    }
    return out as T
  }
  return value
}

const PRODUCTION_PATTERNS = [
  /\bPROD(?:UCTION)?_DATABASE_URL\b/,
  /\bDATABASE_URL_PROD(?:UCTION)?\b/,
]

/**
 * True when a shell command reads production data: it names a production
 * database URL, or contains one of `commands` (the config's
 * productionCommands, such as a query helper's name).
 */
export function isProductionDataCommand(
  command: string | undefined | null,
  commands: readonly string[] = [],
): boolean {
  if (!command) {
    return false
  }
  return (
    PRODUCTION_PATTERNS.some((re) => re.test(command)) ||
    commands.some((c) => command.includes(c))
  )
}

/**
 * Places a production query's output can be read back from later: files it
 * names or redirects into, and its background task's output file and id.
 */
export function productionMarkers(command: string, result: string): string[] {
  const out = new Set<string>()
  for (const m of command.matchAll(
    /(?:>>?|\btee\s+(?:-a\s+)?)\s*["']?([^\s"';&|]+)/g,
  )) {
    if (m[1] && m[1].length > 3 && !m[1].startsWith('/dev/')) {
      out.add(m[1])
    }
  }
  for (const m of result.matchAll(/Output is being written to:\s*(\S+)/g)) {
    if (m[1]) {
      out.add(m[1].replace(/[.,]$/, ''))
    }
  }
  for (const m of result.matchAll(
    /(?:with ID:\s*|"backgroundTaskId":")([A-Za-z0-9_-]{6,})/g,
  )) {
    if (m[1]) {
      out.add(m[1])
    }
  }
  return [...out]
}

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const PHONE = /(?<![\w-])\+?\d[\d ().-]{8,}\d(?![\w-])/g
const SQL_LITERAL = /(=|<>|!=|\b(?:i?like|in)\s*\(?)\s*'((?:[^'\\]|\\.|'')*)'/gi

/**
 * Production queries can name a person in the query itself, such as
 * `where email = 'x@y.com'`. Mask emails, phone numbers and the values
 * compared in SQL, keeping the query's shape.
 */
export function maskQueryLiterals(
  command: string,
  tally: RedactionTally,
): string {
  let n = 0
  const out = command
    .replace(SQL_LITERAL, (_m, op: string) => {
      n += 1
      return `${op} '[redacted]'`
    })
    .replace(EMAIL, () => {
      n += 1
      return '[redacted:email]'
    })
    .replace(PHONE, () => {
      n += 1
      return '[redacted:phone]'
    })
  tally.add('production_query_value', n)
  return out
}

export function productionPlaceholder(output: string): string {
  const lines = output ? output.split('\n').length : 0
  return `[redacted: production data, ${lines} lines]`
}
