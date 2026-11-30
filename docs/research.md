# Source formats on disk

How each tool stores its conversations, as found on a Mac in November 2026.
These formats are undocumented and change between versions; the exporters
were built against Claude Code 2.1.330, Codex Desktop and Antigravity as of
that month.

## Claude Code

### Where it lives

| Path                                                                            | What it holds                                                                                                                 |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `~/.claude/projects/<cwd-with-dashes>/<sessionId>.jsonl`                        | Main transcript, one JSON record per line, append-only                                                                        |
| `.../<sessionId>/subagents/agent-<id>.jsonl`                                    | Subagent transcript                                                                                                           |
| `.../<sessionId>/subagents/agent-<id>.meta.json`                                | Subagent type, description, spawning `toolUseId`, model, depth                                                                |
| `.../<sessionId>/tool-results/`                                                 | Tool output too large to inline, plus screenshots and PDFs                                                                    |
| `.../<sessionId>/custom-title.json`                                             | Title set by the user                                                                                                         |
| `~/Library/Application Support/Claude/claude-code-sessions/*/*/local_<id>.json` | Desktop app session record: `cliSessionId`, `title`, `titleSource`, `isArchived`, branch, worktree, model, effort, timestamps |
| `~/.claude/file-history/`                                                       | Backups of files the agent edited                                                                                             |
| `~/.claude/history.jsonl`                                                       | Prompt history (prompt text, project, sessionId)                                                                              |

The project folder name is the cwd with `/` replaced by `-`, so worktrees
under `.claude/worktrees/` get their own folder. The real cwd is on every
record.

### What the bytes are

Most of a transcript is not the conversation. Shares of the bytes in one
Mac's transcripts:

| Content                                                             | Share of bytes |
| ------------------------------------------------------------------- | -------------- |
| User prompts                                                        | 0.6%           |
| Assistant text                                                      | 0.2%           |
| Thinking text                                                       | 0.1%           |
| Tool inputs                                                         | 1.8%           |
| Tool output text                                                    | 5.6%           |
| Base64 images inline in records                                     | 14%            |
| `api-request`, `api-request-blob`, `api-request-shape` records      | 27%            |
| `attachment` records (system reminders, tool listings, environment) | 17%            |

The dialogue a person would read is about 1% of the bytes, and tool calls
add about 7%. The rest is JSON structure and metadata.

### Record model

Records link into a tree through `uuid` and `parentUuid`. A rewind or edit
creates a branch, and `last-prompt` records carry the current `leafUuid`.
`promptId` groups the records caused by one human prompt.

| Record `type`                                                                                                         | Use                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assistant`                                                                                                           | One record per content block. Blocks of one API response share `message.id` and `requestId`, and every block repeats the response's `usage`, so tokens must be counted once per `message.id` |
| `user`                                                                                                                | Human prompts, tool results (`toolUseResult` holds structured output: stdout, stderr, diffs, file paths) and injected meta (`isMeta`, `isCompactSummary`)                                    |
| `attachment`                                                                                                          | Injected context: deferred tool lists, environment, reminders, edited-file notices, queued commands                                                                                          |
| `system`                                                                                                              | Hook summaries, API errors, `compact_boundary` markers                                                                                                                                       |
| `custom-title`, `agent-name`, `last-prompt`, `mode`, `permission-mode`, `worktree-state`, `relocated`, `derived-from` | Session metadata                                                                                                                                                                             |
| `pr-link`                                                                                                             | `prNumber`, `prUrl`, `prRepository`                                                                                                                                                          |
| `cost-state`                                                                                                          | Total cost in USD, durations, lines added and removed, per-model usage                                                                                                                       |
| `file-history-snapshot`, `file-history-delta`                                                                         | Pointers into `~/.claude/file-history`                                                                                                                                                       |
| `api-request*`                                                                                                        | Internal request bookkeeping that duplicates the transcript                                                                                                                                  |

Content blocks in `user` and `assistant` records are `tool_use`,
`tool_result`, `thinking`, `text`, plain-string prompts and `image`, and
tool results can hold images too. Thinking blocks are mostly empty or
signature-only. Records written by the desktop app have
`entrypoint: claude-desktop`.

### Retention

Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30).
Since v2.1.248 it keeps sessions started or last continued in Claude Desktop at
any age, unless `desktopSessionCleanupPeriodDays` is set. Sessions run only
in the CLI still expire after 30 days, so they need exporting within that
window.

## Codex

### Where it lives

| Path                                                                | What it holds                                                                                                                    |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`        | Active rollout, one record per line                                                                                              |
| `~/.codex/sessions/.../*.jsonl.zst`                                 | Finished rollouts, zstd-compressed                                                                                               |
| `~/.codex/archived_sessions/`                                       | Archived rollouts                                                                                                                |
| `~/.codex/state_5.sqlite` (`threads`)                               | Title, archived flag, git sha, branch and origin, model, effort, agent nickname and path, `thread_source`, project, pinned state |
| `~/.codex/thread_history_1.sqlite` (`thread_items`, `thread_turns`) | A projection of the rollouts into turns and normalised items                                                                     |
| `~/.codex/generated_images/`                                        | Image generation output                                                                                                          |
| `~/.codex/attachments/`                                             | Pasted text attachments                                                                                                          |

The SQLite files are open in WAL mode while Codex runs. Read them with
`file:<path>?immutable=1`.

The `threads` table covers threads from Codex Desktop, guardian review
threads, subagent threads, `codex exec` runs and TUI threads;
`thread_source` tells them apart.

### Record model

Each line is `{timestamp, ordinal, type, payload}`. `ordinal` is a stable
position in the rollout.

| `type` / `payload.type`                                   | Use                                                                                                                                                                           |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event_msg/item_completed`                                | The cleanest source: a normalised `item` with `thread_id`, `turn_id`, start and end times                                                                                     |
| `response_item/*`                                         | Raw model I/O: `message`, `reasoning` (mostly `encrypted_content`, readable `summary`), `function_call`, `custom_tool_call` and their outputs, `agent_message` between agents |
| `token_usage_record`                                      | Per-response usage plus turn and thread totals                                                                                                                                |
| `event_msg/task_started`, `task_complete`, `turn_aborted` | Turn boundaries, durations, time to first token                                                                                                                               |
| `turn_context`                                            | cwd, model, effort, sandbox and approval policy per turn                                                                                                                      |
| `session_meta`                                            | Thread id, `forked_from_id`, `parent_thread_id`, agent nickname and path, originator, CLI version                                                                             |
| `compacted`                                               | Context compaction with replacement history                                                                                                                                   |

Item types in `thread_items`, most common first: commandExecution,
reasoning, webSearch, agentMessage, mcpToolCall, userMessage, imageView,
subAgentActivity, fileChange, imageGeneration, collabAgentToolCall, sleep,
contextCompaction, dynamicToolCall. A `commandExecution` already pairs the
command with its `aggregatedOutput` and `exitCode`, and a `fileChange`
carries the diff.

The rollout files write the same items in a different shape: PascalCase
types (`CommandExecution`, `AgentMessage`, `UserMessage`, `Reasoning`,
`McpToolCall`, `FileChange`) with snake_case fields (`aggregated_output`,
`exit_code`, `summary_text`), a command as an argv array
(`["/bin/zsh", "-lc", "…"]`), file changes as an object keyed by path, and
web search, image generation and sleeps as `Extension` items with a `kind`
(`web.search`, `image_gen.generation`, `clock.sleep`). Every rollout from
August 2026 onwards carries these `item_completed` records. The exporter
normalises both shapes to the camelCase one.

## Antigravity

### Where it lives

| Path                                                                            | What it holds                                                                                                                      |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `~/.gemini/antigravity/conversations/<id>.db`                                   | One SQLite file per conversation; `steps` rows hold protobuf blobs                                                                 |
| `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl` | The same steps as JSON, untruncated                                                                                                |
| `.../logs/transcript.jsonl`                                                     | The same steps with long fields truncated                                                                                          |
| `~/.gemini/antigravity/brain/<id>/`                                             | Artifacts: Markdown reports, renders, browser screenshots, scratch files                                                           |
| `~/.gemini/antigravity/conversation_summaries.db`                               | Title, preview, workspace URIs, project, agent name, parent conversation, nesting depth, status, plus Antigravity's own FTS5 index |

### Record model

Each step is `{step_index, source, type, status, created_at, content,
thinking, tool_calls, media, model, input_tokens, output_tokens,
cache_read_tokens}`.

| `source` / `type`                                          | Use                                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------------------- |
| `USER_EXPLICIT` / `USER_INPUT`                             | Human prompts                                                          |
| `MODEL` / `PLANNER_RESPONSE`                               | Assistant text, thinking and `tool_calls` (`name`, `args`, no call id) |
| `MODEL` / `GENERIC`                                        | Tool results, which follow their planner step in order                 |
| `SYSTEM` / `SYSTEM_MESSAGE`, `CHECKPOINT`, `ERROR_MESSAGE` | System context and errors                                              |

Tools seen most: read_file, run_command, edit_file, read_board, swarm_wait,
update_focus, search_web, write_file, post_message, webview_browser,
call_mcp_tool, invoke_subagent. `media` items are `{mime_type, uri}` pointing
at files in the brain folder.

Use the JSON transcripts. The `.db` steps are protobuf without a published
schema.

## Files agents generate

CSV, PDF and Office files in Claude Code's history were almost all made by
shell commands (Python scripts, pandoc, exports and downloads), not by the
file-write tool. So a sync that only follows file-write tools would miss
nearly all of them.

They are also short-lived. Most that could be traced were in session
scratchpads or `~/Downloads`, and almost none still existed: the
scratchpad is cleared on reboot.

Google Docs and Sheets show up only as URLs and `gws` calls in tool calls.
Their content lives in Drive.

## ChatGPT

Nothing is stored locally. `import-chatgpt` reads the official data export:
`conversations.json`, a message tree per conversation, plus uploaded files.
These chats have no project.

## Postgres (considered, not used)

The first design put everything in a hosted Postgres database (Neon) with
object storage. It was dropped for iCloud Drive plus a local SQLite index on
each Mac (see [design.md](design.md)), which keeps conversations in the
user's own iCloud account and needs no server or credentials. Two facts
from that research still matter if a hosted index comes back: `pg_search`
is not available to Neon projects created after 2026-03-19, and Lakebase
Search (`lakebase_text` for BM25, `lakebase_vector` for ANN) replaces it on
Postgres 16+.

## What this means for the design

- The three sources share one shape: a session with turns, and inside each
  turn user prompts, assistant text, reasoning and tool calls. One `events`
  table covers all of them.
- Subagents are separate files in all three tools and point back at a parent,
  so they are conversations with a parent, not events.
- Tool calls should be one row holding input and output. Codex already stores
  them that way; Claude Code needs the `tool_result` merged into its
  `tool_use`; Antigravity needs pairing by order.
- Searchable dialogue is small (tens of MB per month), so keyword search over
  it stays fast. Tool output is larger: a 4 KB + 1 KB preview keeps about
  60% of its bytes and leaves 88% of outputs whole.
- Inline images are 14% of Claude Code's bytes, and image files beside the
  transcripts can come to gigabytes. They aren't copied; events keep a
  placeholder and `file_refs` keeps the path.
- Besides images, the files worth keeping are small: a few MB of text the
  agents wrote, and tens of MB of PDF and Office documents they read.
- Generated files have to be found by looking in the session's folders and
  at the paths it names, and copied soon after they appear.
- Positions in the source (line number, Codex `ordinal`, Antigravity
  `step_index`) are stable and make re-syncs idempotent.
- Claude Code's `api-request*` records are 27% of its bytes and repeat the
  transcript, so the mirror leaves them out.
