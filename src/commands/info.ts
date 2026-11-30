import { resolvePaths } from '../paths.js'

export function info(): void {
  const p = resolvePaths()
  console.log(`Agent History

Each Mac exports its Claude Code, Codex and Antigravity conversations,
trimmed and redacted, into its folder in iCloud Drive. Every Mac builds a
local SQLite index from all machines' folders, and the agent-history skill
searches that index.

  agent-history sync                  export this Mac, index every Mac, embed
  agent-history search <query>        ranked conversations
  agent-history search --semantic <q> by meaning and words together
  agent-history search --events <q>   matching messages and tool calls
  agent-history search --exact <s>    exact substring in what was written
  agent-history show <id>             a conversation as Markdown
  agent-history recent                latest conversations
  agent-history files <fragment>      files conversations touched or produced
  agent-history links [text]          PRs, artifacts, Google Docs and Sheets
  agent-history status                paths and counts
  agent-history import-chatgpt <zip>  a ChatGPT data export
  agent-history install [--yes]       daily sync, Claude Code hook, skill links

Mirror (iCloud):  ${p.mirrorRoot}
State and index:  ${p.stateDir}

If "Optimize Mac Storage" offloads mirror files, they download again when
read; a Mac that is offline indexes them on a later run.`)
}
