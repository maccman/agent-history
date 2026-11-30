# Design

Each Mac exports its own agent conversations (Claude Code, Codex and
Antigravity, plus ChatGPT from its data export) into its own folder in iCloud
Drive. Every Mac reads all the
folders and keeps a local SQLite index that the `agent-history` skill
searches. iCloud only ever carries files that are written once and never
changed, plus one small `meta.json` per conversation that only its own Mac
rewrites, so it never has to merge anything.

[research.md](research.md) records the source formats this is built from.

## Layout

```
~/Library/Mobile Documents/com~apple~CloudDocs/AgentHistory/   (iCloud Drive)
  config.json                                settings every Mac shares (see Config)
  README.md                                  what the folder is and how to add a Mac
  machines/<host>-<id>/
    machine.json
    <source>/<conversation id>/              claude_code, codex, antigravity, chatgpt
      meta.json                              title, project, parent, archive state
      g<generation>/<start>-<end>-<ms>.jsonl.zst   immutable segments
    claude_code/<session id>__<agent id>/    Claude subagents
    files/<aa>/<sha256>.<ext>                copied files, by content hash
    files/<aa>/<sha256>.extracted.txt        text pulled from PDFs and Word files

~/Library/Application Support/agent-history/   (local, never synced)
  machine.json          this Mac's id and folder name
  export-state.json     how far each source has been exported
  git-cache.json        remembered repository lookups (refreshed daily)
  index.sqlite          the search index
  sync.log              output of scheduled and hook-triggered syncs
```

Paths can be overridden with `AGENT_HISTORY_MIRROR`,
`AGENT_HISTORY_CONFIG`, `AGENT_HISTORY_STATE_DIR`, `AGENT_HISTORY_INDEX`, and per source
`AGENT_HISTORY_CLAUDE_PROJECTS`, `AGENT_HISTORY_CODEX_DIR` and
`AGENT_HISTORY_ANTIGRAVITY_DIR`.

## Export

`agent-history export` reads each source from where the last run stopped and
writes the new records as one zstd segment.

| Source      | Reads                                                                             | Resumes by                                                                              | Metadata from                                                                  |
| ----------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Claude Code | `~/.claude/projects/*/<session>.jsonl` and `<session>/subagents/agent-*.jsonl`    | byte offset per file                                                                    | Claude Desktop's session records (titles, archive state), subagent `meta.json` |
| Codex       | `~/.codex/sessions` and `archived_sessions` rollouts, `.jsonl` or `.jsonl.zst`    | line count per thread, so a rollout that is compressed or archived isn't exported twice | a copy of `state_5.sqlite` (titles, archive state, subagent parents)           |
| Antigravity | `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl`   | byte offset per file                                                                    | a copy of `conversation_summaries.db` (titles, workspace, parents)             |
| ChatGPT     | `conversations.json` from a data export, via `agent-history import-chatgpt <zip>` | update time per conversation; a changed one is written again as a new generation        | the export (title, model, archive state)                                       |

ChatGPT conversations are trees: an edited message starts a branch. Only the
branch the conversation currently shows is imported. Code interpreter,
browsing and image generation become tool calls; images become placeholders;
the same redaction applies. Conversations have no project. ChatGPT keeps no
local history on a Mac, so it isn't part of `sync`: request an export in
ChatGPT and import the zip when it arrives.

If the start of a source file changes, it was rewritten: the generation
number goes up, the file is exported again from the start, and the index
drops the older generation.

Each exported record is the source record, trimmed and redacted:

- Left out: Claude's `api-request` records (27% of its bytes, a copy of the
  transcript), injected boilerplate attachments such as tool and skill
  lists, Codex `response_item` records (the same content as its items),
  token counts and world state. Each segment's header counts what was left
  out.
- Codex items are normalised from its two shapes (camelCase in its SQLite
  projection, PascalCase with snake_case fields in rollouts) into one.
- Images and other base64 payloads become short `[omitted]` markers: under
  any field name (Claude's, Codex's and MCP tools'), any string that is
  wholly base64 and over 1,000 characters, base64 runs of 1,000 characters
  or more inside other text, and data URIs inside text. Claude's thinking
  signatures, opaque base64 checks that were nearly half of one Mac's
  mirror, are dropped.
- Tool output is cut to its first 4 KB and last 1 KB, with the original
  size kept. Tool input strings are cut at 8 KB; attachments at 2 KB + 512 B.
- Every record gets `_ah.line`, its line number in the source, which makes
  re-indexing idempotent.

Segments also carry `_ah.file` records for the files the conversation
touched (see Files).

## Redaction

Applied before anything is written to the mirror, the same way for all three
sources.

- **Production data.** A shell command that names a production database
  URL variable (`PROD_DATABASE_URL`, `PRODUCTION_DATABASE_URL`,
  `DATABASE_URL_PROD`) or contains any of the config's `productionCommands`
  has its output replaced with
  `[redacted: production data, N lines]`, and the emails, phone numbers and
  compared values in the query itself masked. The paths that command writes
  to (redirects, `tee`, files it names) and its background task's output
  file and id are remembered for the rest of the session; any later shell,
  read, search or MCP call that touches one is redacted the same way. Files
  from a conversation that queried production data are recorded by path
  only.
- **Secrets** anywhere are replaced with `[redacted:<kind>]`: private keys,
  AWS, GitHub, Anthropic, OpenAI, Slack, Stripe, Google, Neon, npm and other
  prefixed tokens, JWTs, `Authorization` headers, passwords in connection
  strings, and `*_SECRET`, `*_TOKEN`, `*_PASSWORD` and `*_API_KEY`
  assignments.

Limits: an assistant restating production data in its own words isn't
caught; a production query run any other way (a database GUI, a script whose
name isn't in the config) isn't recognised; PDFs and Office files are copied
as they are (only their extracted text is redacted). Redaction lowers the
risk of what reaches iCloud; it doesn't make the mirror safe to share.

## Config

Settings every Mac shares live in `config.json` at the top of the mirror
(`AGENT_HISTORY_CONFIG` points somewhere else). There is one setting:

```json
{ "productionCommands": ["prod-db-query", "psql-prod"] }
```

`productionCommands` lists text that marks a shell command as reading
production data, such as the name of a query helper. A command matches if
it contains any entry. Without the file, only commands that name a
production database URL variable count.

Because the file is in iCloud Drive, every Mac uses the same list. If it
can't be read or parsed, or has a setting the export doesn't know, the
export stops before writing anything, so a typo can't switch redaction off.
`agent-history status` shows the file's path and the commands it read.

## Files

For each file a conversation touched, the export decides between copying it
into the mirror and recording its path:

| Case                                                                                                                | Role           | Copied                       |
| ------------------------------------------------------------------------------------------------------------------- | -------------- | ---------------------------- |
| CSV, TSV, Excel, PDF, Word, PowerPoint, Markdown, JSON or text the agent created or changed, that git doesn't track | `artifact`     | yes, up to 10 MB             |
| PDF or Office file the agent read                                                                                   | `document`     | yes, up to 10 MB             |
| Any image                                                                                                           | `image`        | no                           |
| A file git tracks                                                                                                   | `touched_file` | no; path, project and commit |
| Anything else, larger than 10 MB, unreadable, or from a production-data conversation                                | `touched_file` | no                           |

Files are found from file-tool arguments (Claude `Write`/`Edit`/`Read`,
Codex file changes, Antigravity `write_file`/`edit_file`/`read_file`), from
absolute paths named in commands, output and messages, and by scanning
folders only that session used: its scratchpad and its own Claude worktree
(for files changed between its first event and 10 minutes after its last),
and Antigravity's brain folder. Shared folders such as Downloads are never
scanned by time. The export never reads `.env*`, private keys, credential
files, `node_modules`, `.git`, build output, or the agents' own storage
(`~/.claude/projects`, saved tool output, `~/.codex` sessions,
Antigravity's `.system_generated`).

A file the export can't read is recorded by path with the note
`unreadable`. On macOS that's usually a privacy-protected folder, such as
`~/Library/Messages` or `~/Library/Mail`, which Terminal and launchd jobs
can't open without Full Disk Access. If a whole transcript fails to export,
the export reports it as an error, carries on with the others, and tries
that transcript again on the next run.

Text files are copied with secrets redacted. Google Docs, Sheets and Slides
are recorded as links, not copies.

## Index

`agent-history index` reads every machine's folder and adds segments it
hasn't seen. Tables:

| Table               | One row per                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `machines`          | Mac in the mirror                                                                                              |
| `projects`          | repository, by normalised git remote                                                                           |
| `conversations`     | session, thread or subagent run, with title, project, parent, dates, cost and a `touches_production_data` flag |
| `events`            | prompt, answer, reasoning block or tool call (call and result in one row)                                      |
| `file_refs`         | file a conversation touched, with role, how it was found, and where its copy is                                |
| `links`             | pull request, published artifact or Google file                                                                |
| `chunks`            | turn-sized passage with its embedding, for semantic search                                                     |
| `ingested_segments` | segment already read                                                                                           |

`turns` is a view over `events`. Full-text indexes: `events_fts` (BM25 over
text, tool summaries and output previews, porter stemming),
`dialogue_trigram` (exact substrings in what people and assistants wrote),
`conversations_fts` (titles and first prompts) and `files_fts` (paths and
extracted text). Injected context is kept in `events` with `is_meta = 1`
but left out of the search indexes, and system reminders appended to a
prompt are stripped from it.

Tool results are joined to their calls: by id for Claude Code, in the same
item for Codex, and in order for Antigravity, whose results always follow
the step that made the calls.

The index is derived data. When `INDEX_VERSION` changes, it is deleted and
rebuilt from the mirror. It uses a rollback journal rather than WAL, so
read-only openers (the CLI and `sqlite3 -readonly`) always work and wait
briefly while a sync commits.

## Semantic search

Each turn (prompt, answers and tool summaries) becomes one or more chunks of
up to 1,800 characters, plus one chunk per conversation for its title and
first prompt. `agent-history embed`, which `sync` runs when there are new
chunks, embeds them with `mlx-community/embeddinggemma-300m-4bit` through
`uv`, so no text leaves the Mac. The model is downloaded from Hugging Face
on first use and is covered by Google's Gemma terms. It runs from uv's cache offline first and only goes online on a Mac
that has never run it.

`search --semantic` embeds the query, scores every chunk by cosine
similarity (a few thousand vectors, so no ANN index is needed), and merges
the best chunk per conversation with a BM25 search over the query's
meaningful words using Reciprocal Rank Fusion.

## Running automatically

`agent-history install --yes`:

- writes `~/Library/LaunchAgents/com.agent-history.sync.plist`, which runs
  `agent-history sync --quiet` at login and once a day (09:00 by default,
  `--at HH:MM` to change; a missed run happens when the Mac wakes), logging to
  `sync.log`
- adds a `Stop` hook to `~/.claude/settings.json` (after backing it up)
  that runs `agent-history hook`. The hook reads the session id from stdin,
  starts a background sync of that session and returns in about 50 ms, so
  Claude Code scratchpad files are copied before a reboot clears them.
- links the skill into `~/.claude/skills`, `~/.agents/skills` and
  `~/.codex/skills` (whichever exist), replacing links to an older checkout

`agent-history install` without `--yes` only prints the plan;
`agent-history uninstall --yes` removes all three and leaves the mirror and
index alone. A lock file keeps the schedule, the hook and manual `export`,
`index`, `embed` and `import-chatgpt` runs from writing at the same time; a
manual command refuses to start while a sync holds it. If two exports do
race, they write the same lines twice under different timestamps. The index
remembers the first line it hasn't read for each conversation and skips
lines below it, so a repeated segment adds nothing.

## Another Mac

```sh
git clone https://github.com/maccman/agent-history.git ~/repos/agent-history
~/repos/agent-history/scripts/setup-mac.sh
```

The script checks for macOS, iCloud Drive, Node 22.15+, pnpm and git, warns
if `uv` or `pdftotext` is missing, builds the CLI, syncs and runs
`install --yes`. The Mac gets its own folder under `machines/`, and its index
includes every Mac's conversations once iCloud has delivered them. The
export also keeps a `README.md` at the top of the mirror saying what the
folder is and how to add a Mac.

The first sync on each Mac after another Mac joins is slow: it downloads,
indexes and embeds that Mac's whole history, which for a few thousand
conversations is several hundred MB. Later syncs only read new segments.

The same session can exist on two Macs, for example when `~/.claude` was
copied to a new Mac. Each conversation
has one owning Mac, whichever has the latest copy; other copies are skipped.
If another Mac continues the session, its copy becomes the latest, it takes
over, and the conversation is read again from its copy.

Tests run two simulated Macs against one mirror: each writes only to its own
folder, each index holds both Macs' conversations, each picks up the
other's new work on its next run, and a session on both Macs appears once,
owned by the Mac with the newer copy.

## Performance

On one Mac, the first full sync of all three sources (about 900
conversations):

| Step                              | Result                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------- |
| First sync (export, index, embed) | 4 min 22 s                                                                              |
| Mirror in iCloud                  | 194 MB: 125 MB of segments, 63 MB of copied files                                       |
| Local index                       | 513 MB: 103,537 events, 14,138 embedded chunks                                          |
| Sync with nothing new             | about 2 s in the foreground; slower under launchd, which runs it at background priority |
| Keyword search                    | under 30 ms per query; about 50 ms through the CLI                                      |
| Semantic search                   | about 1.3 s through the CLI, mostly loading the model                                   |
| Hook                              | returns in about 50 ms                                                                  |

After the export, no secret pattern from the list
under Redaction was left in the mirror or in a stored text file. A later
audit found images the first check missed, base64 under field names the
export didn't know; the export now cuts those too.

`node scripts/audit-mirror.mjs <machine-folder>` audits one Mac's folder:
what it holds by source, and any secret pattern, image, base64 run or
unredacted production output left in it. It checks decoded strings, as the
export does; in a raw JSON line a newline reads as `\n`, which makes the
rules see tokens that aren't there.

## Keeping iCloud happy

- "Optimize Mac Storage" can stay on. macOS may then offload older segments
  and copied files; reading one downloads it again on demand (about a second
  for a segment, measured with `brctl evict`). A Mac that is offline at that
  moment marks the segment pending and indexes it on a later run.
- iCloud doesn't download another Mac's new files until something reads
  them, and each read then waits for its own download: about 2 files a
  second. Before indexing, `index` asks iCloud for every file under
  `machines/` that is still only in the cloud
  (`find -flags +dataless | xargs -P 16 brctl download`), which brought a
  second Mac's files down about 8 times faster.
- The index and state stay outside iCloud: SQLite files must not be synced.
- Each Mac writes only to its own folder, so there are no conflict copies.
