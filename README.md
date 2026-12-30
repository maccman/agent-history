# Agent History

Keeps your coding agents' conversations from every Mac in one searchable
place. Each Mac exports its Claude Code, Codex and Antigravity sessions
(with subagents, tool calls and the files they produced), trimmed and
redacted, to its own folder in iCloud Drive. Every Mac builds a local SQLite
index from all the folders, with keyword and semantic search, and the
`agent-history` skill lets any agent search it. ChatGPT conversations come
in from its data export.

Nothing leaves your Macs except through your own iCloud Drive. There's no
server, account or API key, and embeddings for semantic search run locally.

See [docs/design.md](docs/design.md) for how it works and
[docs/research.md](docs/research.md) for each tool's on-disk format.

## Requirements

- macOS with iCloud Drive turned on
- Node 22.15+ (uses the built-in `node:sqlite` and zstd)
- pnpm 10+
- Optional: `uv` for semantic search (local MLX embeddings, Apple silicon),
  and `pdftotext` (poppler) to index the text of PDFs

## Install

On each Mac:

```sh
git clone https://github.com/maccman/agent-history.git ~/repos/agent-history
~/repos/agent-history/scripts/setup-mac.sh
```

The script checks the requirements, builds the CLI, runs a first sync and
then `install --yes`, which:

- runs `sync` once a day through launchd (09:00, or `--at HH:MM`)
- adds a Claude Code `Stop` hook that syncs a session as each turn ends
- links the skill into `~/.claude/skills`, `~/.agents/skills` and
  `~/.codex/skills` (whichever exist), replacing links to an older checkout

`node dist/cli.js install` without `--yes` only prints that plan, and
`uninstall --yes` undoes it. Each Mac gets its own folder in the mirror and
an index of every Mac's conversations.

The first sync reads your whole history, which can take several minutes.
Semantic search downloads EmbeddingGemma (under Google's Gemma terms) the
first time it runs.

## Commands

```sh
agent-history sync                       # export, index, embed
agent-history export [--source codex]    # this Mac's new conversations to iCloud
agent-history index [--rebuild]          # every Mac's exports into the local index
agent-history import-chatgpt export.zip  # a ChatGPT data export (Settings > Data controls)
agent-history embed                      # embed new chunks for semantic search
agent-history search sqlite fts5         # ranked conversations
agent-history search --semantic <query>  # by meaning and words together
agent-history search --events <query>    # matching messages and tool calls
agent-history search --exact <text>      # exact substring in what was written
agent-history show 412 --tools           # a conversation as Markdown
agent-history recent --project my-app    # latest conversations
agent-history files prices.csv           # files conversations touched or produced
agent-history links --kind cloud_file    # Google Docs, Sheets and Slides
agent-history status                     # paths and counts
```

Searches take `--source claude_code|codex|antigravity|chatgpt`,
`--project`, `--since 7d|2w|3m|<date>`, `-n` and `--json`. Queries need
every word; use `"phrases"`, `OR`, `-word` and `prefix*`. Without a global
install, run commands as `node dist/cli.js …` from the repo, or
`pnpm agent-history …` before building.

## What is and isn't kept

Kept: prompts, answers, reasoning, tool calls with a 4 KB + 1 KB output
preview, subagents, titles, pull requests and Google file links, and files
the agent generated or read (CSV, Excel, PDF, Word, PowerPoint, Markdown,
JSON, text; up to 10 MB; not git-tracked).

Not kept: images, the rest of long tool output, injected boilerplate,
secrets (API keys, tokens, private keys, passwords in connection strings),
and the output of commands that query production data.
[docs/design.md](docs/design.md) has the exact rules and their limits.

## Production data

If your agents query production databases, tell the export how to recognise
those commands. Create `config.json` at the top of the mirror
(`~/Library/Mobile Documents/com~apple~CloudDocs/AgentHistory/config.json`):

```json
{ "productionCommands": ["prod-db-query", "psql-prod"] }
```

A shell command that contains any of these, or names `PROD_DATABASE_URL`
or a similar variable, has its output replaced with a line count, and the
emails, phone numbers and values in its query masked. Files from that
conversation are recorded by path only. Every Mac reads the same file, and
an export with an unreadable config stops rather than run without it.
`agent-history status` shows what it read.

## Skill

Invoke the skill explicitly with `$agent-history` in Codex or `/agent-history`
in Claude Code. Asking about past work alone won't trigger it.

[`skills/agent-history`](skills/agent-history) is self-contained; `install`
links it. Its `scripts/agent-history.sh` runs the CLI from `PATH`, or from
the checkout the skill is linked from.

## Development

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm test
```

`pnpm test` builds first, because the install tests check the built CLI.
Tests build fake Claude Code, Codex and Antigravity sessions in a temp
folder and run the export and index end to end. Point a trial run anywhere
with `AGENT_HISTORY_MIRROR` and `AGENT_HISTORY_STATE_DIR`.

## License

[MIT](LICENSE)
