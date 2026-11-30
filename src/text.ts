export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function headBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= max) {
    return text
  }
  return buf.subarray(0, max).toString('utf8').replace(/�+$/, '')
}

function tailBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= max) {
    return text
  }
  return buf
    .subarray(buf.length - max)
    .toString('utf8')
    .replace(/^�+/, '')
}

export interface Preview {
  text: string
  bytes: number
  truncated: boolean
}

/** First `head` and last `tail` bytes of a string, with a marker between. */
export function preview(text: string, head: number, tail: number): Preview {
  const bytes = byteLength(text)
  if (bytes <= head + tail) {
    return { text, bytes, truncated: false }
  }
  const omitted = bytes - head - tail
  return {
    text: `${headBytes(text, head)}\n…[${omitted} bytes omitted]…\n${tailBytes(text, tail)}`,
    bytes,
    truncated: true,
  }
}

/** Cut every string in a JSON value to `max` bytes. */
export function truncateStringsDeep<T>(
  value: T,
  max: number,
): { value: T; truncated: boolean } {
  let truncated = false
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (byteLength(v) > max) {
        truncated = true
        return `${headBytes(v, max)}…[truncated]`
      }
      return v
    }
    if (Array.isArray(v)) {
      return v.map(walk)
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = walk(x)
      }
      return out
    }
    return v
  }
  return { value: walk(value) as T, truncated }
}

/** Apply `preview` to every string in a JSON value that is over head + tail bytes. */
export function previewStringsDeep<T>(value: T, head: number, tail: number): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return preview(v, head, tail).text
    }
    if (Array.isArray(v)) {
      return v.map(walk)
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = walk(x)
      }
      return out
    }
    return v
  }
  return walk(value) as T
}

const BASE64_SAMPLE = /^[A-Za-z0-9+/=\r\n]+$/
const EMBEDDED_DATA_URI =
  /data:([a-z]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]{64,}/gi
/** 1,000 characters of the base64 alphabet with nothing else is never prose, code or a URL. */
const BASE64_RUN = /[A-Za-z0-9+/]{1000,}={0,2}/g
/** Fields that hold images or file contents under any name: Claude's, Codex's and MCP tools'. */
const BINARY_KEYS = new Set([
  'data',
  'base64',
  'b64_json',
  'b64_string',
  'image',
  'image_url',
  'payload',
  'result',
  'url',
])

function omittedMarker(chars: number): string {
  return `[omitted: ${Math.round((chars * 3) / 4 / 1024)} KB base64]`
}

/**
 * Replace embedded images and other large base64 payloads with a short
 * marker, and drop Claude's thinking signatures. Returns the number of
 * payloads removed.
 */
export function omitBinaryDeep(value: unknown): number {
  let removed = 0
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(walk)
      return
    }
    if (!v || typeof v !== 'object') {
      return
    }
    const obj = v as Record<string, unknown>
    for (const [k, x] of Object.entries(obj)) {
      if (typeof x !== 'string') {
        walk(x)
        continue
      }
      if (
        k === 'signature' &&
        x.length > 100 &&
        BASE64_SAMPLE.test(x.slice(0, 256))
      ) {
        // An opaque check on a thinking block; it says nothing and was
        // nearly half of one Mac's mirror.
        delete obj[k]
        continue
      }
      if (
        // Image fields are omitted from 100 characters; anything else only
        // when it is long and plainly base64.
        x.length > (k === 'data' || k === 'base64' ? 100 : 512) &&
        (/^data:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(x.slice(0, 80)) ||
          (BINARY_KEYS.has(k) && BASE64_SAMPLE.test(x.slice(0, 256))) ||
          (x.length > 1000 && BASE64_SAMPLE.test(x)))
      ) {
        obj[k] = omittedMarker(x.length)
        obj._ah_omitted = true
        removed += 1
        continue
      }
      let out = x
      if (x.length > 200 && x.includes(';base64,')) {
        // Data URIs inside longer text: HTML, Markdown, tool output.
        out = out.replace(EMBEDDED_DATA_URI, (_m, mime: string) => {
          removed += 1
          return `data:${mime};base64,[omitted]`
        })
      }
      if (out.length > 1000) {
        // Base64 printed inside other text: a screenshot from a browser
        // tool, a file fetched from Google Drive.
        out = out.replace(BASE64_RUN, (m) => {
          removed += 1
          return omittedMarker(m.length)
        })
      }
      if (out !== x) {
        obj[k] = out
      }
    }
  }
  walk(value)
  return removed
}

export function imagePlaceholder(
  mediaType: string | undefined,
  base64Length: number,
): string {
  const kb = Math.max(1, Math.round((base64Length * 3) / 4 / 1024))
  return `[image omitted: ${mediaType ?? 'image'}, ${kb} KB]`
}

export function capChars(
  text: string | null | undefined,
  max: number,
): string | null {
  if (text === null || text === undefined) {
    return null
  }
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function firstLine(text: string, max = 200): string {
  const line = text.split('\n', 1)[0] ?? ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/** Split text into pieces of at most `max` characters, preferring line breaks. */
export function splitChunks(text: string, max: number): string[] {
  if (text.length <= max) {
    return [text]
  }
  const out: string[] = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < max / 2) {
      cut = max
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest) {
    out.push(rest)
  }
  return out
}
