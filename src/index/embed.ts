import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import readline from 'node:readline'
import type { DatabaseSync } from 'node:sqlite'

/** A local model, so no text leaves the Mac. */
export const EMBEDDING_MODEL = 'mlx-community/embeddinggemma-300m-4bit'
export const EMBEDDING_DIMS = 768

const WORKER = `
import json, sys
from mlx_embeddings import load
import mlx.core as mx
model, tokenizer = load(sys.argv[1])
sys.stdout.write(json.dumps({"ready": True}) + "\\n"); sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        texts = json.loads(line)["texts"]
        out = []
        for i in range(0, len(texts), 16):
            enc = tokenizer(texts[i:i + 16], padding=True, truncation=True, max_length=1024, return_tensors="mlx")
            emb = model(enc["input_ids"], enc["attention_mask"]).text_embeds
            mx.eval(emb)
            out.extend(emb.tolist())
        sys.stdout.write(json.dumps({"embeddings": out}) + "\\n")
    except Exception as exc:
        sys.stdout.write(json.dumps({"error": str(exc)}) + "\\n")
    sys.stdout.flush()
`

function uvArgs(offlineOnly: boolean): string[] {
  const offline = offlineOnly ? ['--offline'] : []
  return [
    'run',
    '--quiet',
    ...offline,
    '--no-project',
    '--python',
    '3.12',
    '--with',
    'mlx-embeddings',
    '--with',
    'mlx',
    '--with',
    'mlx-lm',
    'python',
    '-c',
    WORKER,
    EMBEDDING_MODEL,
  ]
}

export function embeddingsAvailable(): boolean {
  return spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0
}

/** A long-lived MLX process: the model loads once, then embeds batches on request. */
export class Embedder {
  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly lines: AsyncIterator<string>,
  ) {}

  /**
   * Start the model from uv's cache without touching the network; only if
   * that fails (a Mac that has never run it) let uv fetch what it needs,
   * unless AGENT_HISTORY_OFFLINE=1.
   */
  static async start(): Promise<Embedder> {
    try {
      return await Embedder.launch(true)
    } catch (err) {
      if (process.env.AGENT_HISTORY_OFFLINE === '1') {
        throw err
      }
      return Embedder.launch(false)
    }
  }

  private static async launch(offline: boolean): Promise<Embedder> {
    const child = spawn('uv', uvArgs(offline), {
      env: {
        ...process.env,
        HF_HUB_DISABLE_PROGRESS_BARS: '1',
        ...(offline ? { HF_HUB_OFFLINE: '1' } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000)
    })
    const lines = readline
      .createInterface({ input: child.stdout })
      [Symbol.asyncIterator]()
    const first = await lines.next()
    if (first.done || !String(first.value).includes('ready')) {
      child.kill()
      throw new Error(
        `Couldn't start the embedding model. ${stderr.trim().split('\n').slice(-3).join(' ')}`,
      )
    }
    return new Embedder(child, lines)
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    this.child.stdin.write(JSON.stringify({ texts }) + '\n')
    const next = await this.lines.next()
    if (next.done) {
      throw new Error('The embedding model stopped.')
    }
    const msg = JSON.parse(String(next.value)) as {
      embeddings?: number[][]
      error?: string
    }
    if (msg.error || !msg.embeddings) {
      throw new Error(`Embedding failed: ${msg.error ?? 'no output'}`)
    }
    return msg.embeddings.map((v) => normalize(Float32Array.from(v)))
  }

  close(): void {
    this.child.stdin.end()
    this.child.kill()
  }
}

/** EmbeddingGemma's retrieval prompts for stored passages and for queries. */
export function documentText(content: string): string {
  return `title: none | text: ${content}`
}

export function queryText(query: string): string {
  return `task: search result | query: ${query}`
}

export function normalize(v: Float32Array): Float32Array {
  let n = 0
  for (const x of v) {
    n += x * x
  }
  n = Math.sqrt(n) || 1
  for (let i = 0; i < v.length; i++) {
    v[i] = (v[i] ?? 0) / n
  }
  return v
}

export function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
}

export function fromBlob(b: Uint8Array): Float32Array {
  const copy = new Uint8Array(b)
  return new Float32Array(copy.buffer, 0, copy.byteLength / 4)
}

/** Embed every chunk that has no embedding yet. Returns how many were embedded. */
export async function embedPending(
  db: DatabaseSync,
  opts: { limit?: number; log?: (line: string) => void } = {},
): Promise<number> {
  const pending = db
    .prepare(
      'SELECT id, content FROM chunks WHERE embedding IS NULL ORDER BY id LIMIT ?',
    )
    .all(opts.limit ?? 1_000_000) as Array<{ id: number; content: string }>
  if (pending.length === 0) {
    return 0
  }
  const embedder = await Embedder.start()
  const save = db.prepare(
    'UPDATE chunks SET embedding = ?, model = ? WHERE id = ?',
  )
  let done = 0
  try {
    for (let i = 0; i < pending.length; i += 64) {
      const batch = pending.slice(i, i + 64)
      const vectors = await embedder.embed(
        batch.map((b) => documentText(b.content)),
      )
      db.exec('BEGIN')
      batch.forEach((b, j) => {
        const v = vectors[j]
        if (v) {
          save.run(toBlob(v), EMBEDDING_MODEL, b.id)
        }
      })
      db.exec('COMMIT')
      done += batch.length
      if (done % 640 === 0) {
        opts.log?.(`embedded ${done} of ${pending.length} chunks`)
      }
    }
  } finally {
    embedder.close()
  }
  return done
}
