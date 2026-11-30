#!/usr/bin/env node
// Audit one Mac's folder in the iCloud mirror: what it holds by source, and
// whether anything got through that the export should have kept out (secrets,
// images, production-data output). Read-only.
//
//   node scripts/audit-mirror.mjs <machine-folder-name> [--since ISO-time]
//
// Run `pnpm build` first; it reuses the export's own redaction rules and the
// mirror's config.json (AGENT_HISTORY_MIRROR and AGENT_HISTORY_CONFIG apply).
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { loadConfig } from '../dist/config.js'
import { resolvePaths } from '../dist/paths.js'
import {
  RedactionTally,
  isProductionDataCommand,
  redactSecrets,
} from '../dist/redact.js'

const args = process.argv.slice(2)
const folder = args.find((a) => !a.startsWith('--'))
const sinceArg = args.includes('--since')
  ? args[args.indexOf('--since') + 1]
  : null
const since = sinceArg ? Date.parse(sinceArg) : 0
if (!folder) {
  console.error(
    'usage: node scripts/audit-mirror.mjs <machine-folder> [--since ISO]',
  )
  process.exit(2)
}
const paths = resolvePaths()
const { productionCommands } = loadConfig(paths)
const root = path.join(paths.mirrorRoot, 'machines', folder)

const IMAGE = /data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{200,}/
const BASE64_RUN = /[A-Za-z0-9+/]{1000,}={0,2}/

const out = {
  sources: {},
  segments: 0,
  unreadableSegments: [],
  records: 0,
  secretHits: [],
  imageHits: [],
  thinkingSignatures: 0,
  productionCalls: 0,
  productionRedacted: 0,
  productionLeaks: [],
  files: {},
  notes: {},
  storedFiles: 0,
  storedSecretHits: [],
}

function walk(dir, fn) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      walk(p, fn)
    } else {
      fn(p)
    }
  }
}

/** Every object in a record, depth first. */
function* objects(v) {
  if (v && typeof v === 'object') {
    yield v
    for (const x of Array.isArray(v) ? v : Object.values(v)) {
      yield* objects(x)
    }
  }
}

function commandOf(o) {
  const input = o.input ?? o.arguments ?? o.params ?? null
  const fromInput =
    input && typeof input === 'object'
      ? (input.command ?? input.cmd ?? input.CommandLine ?? null)
      : typeof input === 'string'
        ? input
        : null
  const c = fromInput ?? o.command ?? o.cmd ?? null
  return Array.isArray(c) ? c.join(' ') : typeof c === 'string' ? c : null
}

walk(root, (p) => {
  const rel = path.relative(root, p)
  const source = rel.split(path.sep)[0]
  if (source === 'files') {
    if (!p.endsWith('.txt') && !/\.(md|csv|tsv|json|txt)$/.test(p)) {
      out.storedFiles += 1
      return
    }
    out.storedFiles += 1
    const t = new RedactionTally()
    redactSecrets(fs.readFileSync(p, 'utf8'), t)
    if (t.count) {
      out.storedSecretHits.push(rel)
    }
    return
  }
  if (!p.endsWith('.jsonl.zst')) {
    return
  }
  if (since && fs.statSync(p).mtimeMs < since) {
    return
  }
  out.segments += 1
  const s = (out.sources[source] ??= {
    conversations: new Set(),
    segments: 0,
    records: 0,
  })
  s.segments += 1
  s.conversations.add(rel.split(path.sep)[1])
  let text
  try {
    text = zlib.zstdDecompressSync(fs.readFileSync(p)).toString('utf8')
  } catch (err) {
    out.unreadableSegments.push(`${rel}: ${err.message}`)
    return
  }
  const prodIds = new Set()
  const results = []
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue
    }
    const rec = JSON.parse(line)
    out.records += 1
    s.records += 1
    if (rec.type === '_ah.file') {
      out.files[rec.role] = (out.files[rec.role] ?? 0) + 1
      if (rec.note) {
        out.notes[rec.note] = (out.notes[rec.note] ?? 0) + 1
      }
      continue
    }
    // Check decoded strings, as the export does: in the raw JSON line a
    // newline is "\\n", which makes the rules see tokens that aren't there.
    for (const o of objects(rec)) {
      for (const [k, v] of Object.entries(o)) {
        if (typeof v !== 'string') {
          continue
        }
        if (k === 'signature' && v.length > 100) {
          out.thinkingSignatures += 1
          continue
        }
        const t = new RedactionTally()
        redactSecrets(v, t)
        if (t.count) {
          out.secretHits.push(rel)
        }
        if (IMAGE.test(v) || BASE64_RUN.test(v)) {
          out.imageHits.push(`${rel} ${k}`)
        }
      }
    }
    for (const o of objects(rec)) {
      const cmd = commandOf(o)
      const id = o.id ?? o.call_id ?? o.callId ?? o.tool_use_id ?? null
      if (cmd && id && isProductionDataCommand(cmd, productionCommands)) {
        prodIds.add(String(id))
        out.productionCalls += 1
      }
      const resultFor = o.tool_use_id ?? o.call_id ?? o.callId ?? null
      if (resultFor && (o.content !== undefined || o.output !== undefined)) {
        results.push({ id: String(resultFor), o })
      }
    }
  }
  for (const { id, o } of results) {
    if (!prodIds.has(id)) {
      continue
    }
    const body = JSON.stringify(o.content ?? o.output ?? '')
    if (body.includes('production_data') || body.includes('[redacted')) {
      out.productionRedacted += 1
    } else if (body.length > 80) {
      out.productionLeaks.push(`${rel} ${id}`)
    }
  }
})

for (const s of Object.values(out.sources)) {
  s.conversations = s.conversations.size
}
out.secretHits = [...new Set(out.secretHits)]
out.imageHits = [...new Set(out.imageHits)]
console.log(JSON.stringify(out, null, 2))
