/**
 * The local search index. It is derived entirely from the mirror, so a
 * schema change bumps INDEX_VERSION and the index is rebuilt from scratch.
 */
export const INDEX_VERSION = 4

export const INDEX_DDL = `
PRAGMA journal_mode = DELETE;
PRAGMA foreign_keys = ON;

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE machines (
  id INTEGER PRIMARY KEY,
  machine_key TEXT NOT NULL UNIQUE,
  folder TEXT NOT NULL,
  hostname TEXT,
  os TEXT,
  updated_at TEXT
);

CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  remote TEXT
);

CREATE TABLE conversations (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  source_conversation_id TEXT NOT NULL,
  machine_id INTEGER REFERENCES machines(id),
  kind TEXT NOT NULL DEFAULT 'main',
  parent_source_conversation_id TEXT,
  parent_id INTEGER REFERENCES conversations(id),
  root_id INTEGER,
  depth INTEGER NOT NULL DEFAULT 0,
  spawned_by_tool_call_id TEXT,
  agent_type TEXT,
  agent_name TEXT,
  project_id INTEGER REFERENCES projects(id),
  cwd TEXT,
  git_branch TEXT,
  title TEXT,
  title_source TEXT,
  first_user_message TEXT,
  model TEXT,
  started_at TEXT,
  last_event_at TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  touches_production_data INTEGER NOT NULL DEFAULT 0,
  redaction_count INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 1,
  mirror_dir TEXT,
  source_path TEXT,
  parser_state TEXT,
  UNIQUE (source, source_conversation_id)
);
CREATE INDEX conversations_recent ON conversations(last_event_at DESC);
CREATE INDEX conversations_project ON conversations(project_id, last_event_at DESC);
CREATE INDEX conversations_parent ON conversations(parent_id);

CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  sub_index INTEGER NOT NULL DEFAULT 0,
  turn_index INTEGER,
  source_event_id TEXT NOT NULL,
  parent_source_event_id TEXT,
  occurred_at TEXT,
  completed_at TEXT,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  is_meta INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  text TEXT,
  tool_name TEXT,
  tool_category TEXT,
  tool_server TEXT,
  tool_call_id TEXT,
  tool_summary TEXT,
  tool_input TEXT,
  tool_output TEXT,
  tool_output_bytes INTEGER,
  tool_output_truncated INTEGER NOT NULL DEFAULT 0,
  tool_status TEXT,
  tool_exit_code INTEGER,
  api_message_id TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  UNIQUE (conversation_id, source_event_id)
);
CREATE INDEX events_position ON events(conversation_id, ordinal, sub_index);
CREATE INDEX events_turn ON events(conversation_id, turn_index);
CREATE INDEX events_tool_call ON events(conversation_id, tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX events_occurred ON events(occurred_at DESC);

CREATE TABLE file_refs (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  machine_folder TEXT NOT NULL,
  role TEXT NOT NULL,
  action TEXT,
  detected_by TEXT,
  path TEXT NOT NULL,
  relative_path TEXT,
  project TEXT,
  git_commit TEXT,
  mime TEXT,
  bytes INTEGER,
  mtime TEXT,
  sha256 TEXT,
  stored_path TEXT,
  extracted_text TEXT,
  event_source_id TEXT,
  occurred_at TEXT,
  note TEXT,
  UNIQUE (conversation_id, path)
);
CREATE INDEX file_refs_sha ON file_refs(sha256) WHERE sha256 IS NOT NULL;

CREATE TABLE links (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  relation TEXT,
  url TEXT NOT NULL,
  provider TEXT,
  external_id TEXT,
  file_type TEXT,
  repo TEXT,
  number INTEGER,
  title TEXT,
  occurred_at TEXT,
  UNIQUE (conversation_id, kind, url)
);
CREATE UNIQUE INDEX links_external ON links(conversation_id, provider, external_id) WHERE external_id IS NOT NULL;

-- Turn-sized passages for semantic search. embedding holds a normalised
-- Float32 vector from the local MLX model; NULL until \`agent-history embed\`.
CREATE TABLE chunks (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn_index INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_sha TEXT NOT NULL,
  embedding BLOB,
  model TEXT,
  UNIQUE (conversation_id, turn_index, chunk_index)
);
CREATE INDEX chunks_unembedded ON chunks(id) WHERE embedding IS NULL;

CREATE TABLE ingested_segments (
  path TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  records INTEGER NOT NULL,
  ingested_at TEXT NOT NULL
);

CREATE VIEW turns AS
SELECT conversation_id, turn_index,
       min(occurred_at) AS started_at,
       max(coalesce(completed_at, occurred_at)) AS ended_at,
       min(ordinal) AS first_ordinal,
       max(ordinal) AS last_ordinal,
       sum(kind = 'tool_call') AS tool_calls,
       sum(coalesce(output_tokens, 0)) AS output_tokens
  FROM events
 WHERE turn_index IS NOT NULL
 GROUP BY conversation_id, turn_index;

-- Keyword search with BM25 ranking. Injected context (is_meta) stays out.
CREATE VIRTUAL TABLE events_fts USING fts5(
  text, tool_summary, tool_output,
  content = 'events', content_rowid = 'id',
  tokenize = 'porter unicode61 remove_diacritics 2'
);

-- Substring search over what people and assistants wrote: identifiers,
-- error strings, paths.
CREATE VIRTUAL TABLE dialogue_trigram USING fts5(
  text, content = 'events', content_rowid = 'id', tokenize = 'trigram'
);

CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text, tool_summary, tool_output)
    SELECT new.id, new.text, new.tool_summary, new.tool_output WHERE new.is_meta = 0;
  INSERT INTO dialogue_trigram(rowid, text)
    SELECT new.id, new.text WHERE new.is_meta = 0 AND new.kind IN ('user_message', 'assistant_message');
END;
CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, tool_summary, tool_output)
    SELECT 'delete', old.id, old.text, old.tool_summary, old.tool_output WHERE old.is_meta = 0;
  INSERT INTO dialogue_trigram(dialogue_trigram, rowid, text)
    SELECT 'delete', old.id, old.text WHERE old.is_meta = 0 AND old.kind IN ('user_message', 'assistant_message');
END;
CREATE TRIGGER events_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, tool_summary, tool_output)
    SELECT 'delete', old.id, old.text, old.tool_summary, old.tool_output WHERE old.is_meta = 0;
  INSERT INTO dialogue_trigram(dialogue_trigram, rowid, text)
    SELECT 'delete', old.id, old.text WHERE old.is_meta = 0 AND old.kind IN ('user_message', 'assistant_message');
  INSERT INTO events_fts(rowid, text, tool_summary, tool_output)
    SELECT new.id, new.text, new.tool_summary, new.tool_output WHERE new.is_meta = 0;
  INSERT INTO dialogue_trigram(rowid, text)
    SELECT new.id, new.text WHERE new.is_meta = 0 AND new.kind IN ('user_message', 'assistant_message');
END;

CREATE VIRTUAL TABLE conversations_fts USING fts5(
  title, first_user_message,
  content = 'conversations', content_rowid = 'id',
  tokenize = 'porter unicode61 remove_diacritics 2'
);
CREATE TRIGGER conversations_ai AFTER INSERT ON conversations BEGIN
  INSERT INTO conversations_fts(rowid, title, first_user_message) VALUES (new.id, new.title, new.first_user_message);
END;
CREATE TRIGGER conversations_ad AFTER DELETE ON conversations BEGIN
  INSERT INTO conversations_fts(conversations_fts, rowid, title, first_user_message)
    VALUES ('delete', old.id, old.title, old.first_user_message);
END;
CREATE TRIGGER conversations_au AFTER UPDATE OF title, first_user_message ON conversations BEGIN
  INSERT INTO conversations_fts(conversations_fts, rowid, title, first_user_message)
    VALUES ('delete', old.id, old.title, old.first_user_message);
  INSERT INTO conversations_fts(rowid, title, first_user_message) VALUES (new.id, new.title, new.first_user_message);
END;

CREATE VIRTUAL TABLE files_fts USING fts5(
  path, extracted_text, content = 'file_refs', content_rowid = 'id', tokenize = 'trigram'
);
CREATE TRIGGER file_refs_ai AFTER INSERT ON file_refs BEGIN
  INSERT INTO files_fts(rowid, path, extracted_text) VALUES (new.id, new.path, new.extracted_text);
END;
CREATE TRIGGER file_refs_ad AFTER DELETE ON file_refs BEGIN
  INSERT INTO files_fts(files_fts, rowid, path, extracted_text) VALUES ('delete', old.id, old.path, old.extracted_text);
END;
CREATE TRIGGER file_refs_au AFTER UPDATE ON file_refs BEGIN
  INSERT INTO files_fts(files_fts, rowid, path, extracted_text) VALUES ('delete', old.id, old.path, old.extracted_text);
  INSERT INTO files_fts(rowid, path, extracted_text) VALUES (new.id, new.path, new.extracted_text);
END;
`
