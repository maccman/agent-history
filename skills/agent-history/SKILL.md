---
name: agent-history
description: Search and read past agent conversations (Claude Code, Codex and Antigravity sessions and their subagents from every Mac, plus imported ChatGPT chats) through the local agent-history index. Use when the user asks what was done or decided in an earlier session, wants to pull in a previous conversation, a file it produced, or a Google Sheet or PR it made, asks "when did we…", "find the chat where…", "what did we do in <repo> last week", or wants context from another computer's sessions.
---

# Agent History

Each Mac exports its Claude Code, Codex and Antigravity conversations,
trimmed and redacted, to iCloud Drive (`~/Library/Mobile Documents/com~apple~CloudDocs/AgentHistory`).
Every Mac keeps a local SQLite index of all machines' conversations at
`~/Library/Application Support/agent-history/index.sqlite`. This skill reads
that index. It never changes the mirror.

Run everything through `scripts/agent-history.sh` (it finds the CLI on PATH
or in the checkout this skill is linked from).

## Find a conversation

```bash
scripts/agent-history.sh search sqlite fts5              # ranked conversations
scripts/agent-history.sh search "object storage" s3 --since 2w
scripts/agent-history.sh search migration --project my-app --source claude_code
scripts/agent-history.sh search --events vercel deploy failed   # matching messages and tool calls
scripts/agent-history.sh search --events --dialogue stripe webhook
scripts/agent-history.sh search --exact ECONNREFUSED     # exact substring in what was written
scripts/agent-history.sh search --semantic how did we decide on the pricing tiers   # by meaning
scripts/agent-history.sh search quokka --source codex    # one tool: claude_code, codex, antigravity, chatgpt
scripts/agent-history.sh recent --project my-site -n 10
```

Queries: all words must match; use `"phrases"`, `OR`, `-word` and `prefix*`.
Use `--semantic` when the words used back then are unknown or a question is
phrased in full; it takes a second or two to load the local model. Use
plain search for names, ids and exact terms.
Every command takes `--json` for structured output. Results start with the
conversation's index id, such as `#412`.

## Read one

```bash
scripts/agent-history.sh show 412                 # prompts and answers
scripts/agent-history.sh show 412 --tools         # plus tool calls and output previews
scripts/agent-history.sh show 412 --turns 3-6 --tools --reasoning
```

`show` also lists the conversation's subagents (show them by their own id),
the files it touched, and its links. For a long conversation, find the turn
with `search --events` first, then read only those turns.

## Files and links

```bash
scripts/agent-history.sh files prices.csv               # files touched or produced
scripts/agent-history.sh files report --stored --copy-to /tmp/restored
scripts/agent-history.sh links --kind cloud_file budget   # Google Docs, Sheets, Slides
scripts/agent-history.sh links --kind pull_request my-app
```

Files the agent generated (CSV, Excel, PDF, Word, PowerPoint, Markdown,
JSON, text), PDFs and Office files it read, and the person's attachments are
stored, up to 10 MB each, unless git tracks them. Images and git-tracked
files are paths only. Google files are links, never copies.

## What isn't there

- Images, and tool output beyond a 4 KB + 1 KB preview, were never stored.
- Output of production-data queries shows as
  `[redacted: production data, N lines]`, and values in those queries as
  `[redacted]`. Don't try to recover them. Files from conversations that
  queried production data are paths only. `show` notes these conversations;
  treat their assistant text as possibly restating customer or personal data
  and don't repeat such details.
- Secrets show as `[redacted:<kind>]`.

If results look stale, refresh with `scripts/agent-history.sh index` (reads
other Macs' new exports, seconds) or `scripts/agent-history.sh sync` (also
exports this Mac first).

## Direct SQL

When the CLI can't answer, query the index read-only:

```bash
sqlite3 -readonly -cmd ".timeout 5000" "$HOME/Library/Application Support/agent-history/index.sqlite" \
  "select id, title, last_event_at from conversations order by last_event_at desc limit 5"
```

Tables: `conversations`, `events` (with `events_fts` and `dialogue_trigram`
full-text indexes), `file_refs`, `links`, `chunks`, `projects`, `machines`,
and the `turns` view.

## Answering

Cite conversation ids, titles and dates. Quote only the lines that matter;
don't paste whole transcripts back.
