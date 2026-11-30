import fs from 'node:fs'
import type { Paths } from './paths.js'

/**
 * Settings every Mac shares, read from config.json at the top of the mirror
 * (or AGENT_HISTORY_CONFIG). A missing file means the defaults. A file that
 * can't be read or parsed, or that has an unknown setting, stops the export,
 * so a typo can't quietly turn redaction off.
 */
export interface Config {
  /**
   * Text that marks a shell command as reading production data, such as the
   * name of a query helper. A matching command's output is replaced and the
   * values in its query masked, as for a command that names
   * PROD_DATABASE_URL.
   */
  productionCommands: string[]
}

const KNOWN_SETTINGS = ['productionCommands']

export function loadConfig(paths: Paths): Config {
  const file = paths.configPath
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { productionCommands: [] }
    }
    throw new Error(`Can't read ${file}: ${messageOf(err)}`, { cause: err })
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new Error(`${file} isn't valid JSON: ${messageOf(err)}`, {
      cause: err,
    })
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${file} must hold a JSON object.`)
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_SETTINGS.includes(key)) {
      throw new Error(
        `${file} has an unknown setting "${key}". Known settings: ${KNOWN_SETTINGS.join(', ')}.`,
      )
    }
  }
  const list = (raw as { productionCommands?: unknown }).productionCommands
  if (list === undefined) {
    return { productionCommands: [] }
  }
  if (
    !Array.isArray(list) ||
    list.some((s) => typeof s !== 'string' || !s.trim())
  ) {
    throw new Error(
      `${file}: productionCommands must be a list of non-empty strings.`,
    )
  }
  return { productionCommands: (list as string[]).map((s) => s.trim()) }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
