export const SCHEMA_VERSION = 3;

export const PRAGMAS_SQL = `
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 3000;
`;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS labels (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  color       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS project_fields (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  data_type    TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS project_views (
  id                     TEXT PRIMARY KEY,
  number                 INTEGER NOT NULL,
  name                   TEXT NOT NULL,
  layout                 TEXT NOT NULL,
  filter                 TEXT NOT NULL DEFAULT '',
  visible_field_ids_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS items (
  local_id             TEXT PRIMARY KEY,
  project_item_id      TEXT UNIQUE,
  full_database_id     TEXT,
  issue_id             TEXT UNIQUE,
  issue_number         INTEGER UNIQUE,
  item_type            TEXT NOT NULL DEFAULT 'ISSUE',
  state                TEXT NOT NULL DEFAULT 'OPEN',
  is_archived          INTEGER NOT NULL DEFAULT 0,

  title                TEXT NOT NULL,
  body                 TEXT NOT NULL DEFAULT '',
  url                  TEXT NOT NULL DEFAULT '',
  labels_json          TEXT NOT NULL DEFAULT '[]',
  labels_text          TEXT NOT NULL DEFAULT '',
  fields_json          TEXT NOT NULL DEFAULT '{}',
  fields_text          TEXT NOT NULL DEFAULT '',

  remote_updated_at    TEXT NOT NULL DEFAULT '',
  local_updated_at     TEXT NOT NULL,
  base_snapshot_json   TEXT,
  dirty_fields_json    TEXT NOT NULL DEFAULT '[]',
  conflict_remote_json TEXT,
  sync_status          TEXT NOT NULL DEFAULT 'synced',
  sync_error           TEXT NOT NULL DEFAULT '',
  comments_count       INTEGER NOT NULL DEFAULT 0,
  comments_fetched_at  TEXT NOT NULL DEFAULT '',
  is_locked            INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_items_sync ON items(sync_status) WHERE sync_status != 'synced';
CREATE INDEX IF NOT EXISTS idx_items_updated ON items(remote_updated_at DESC, local_updated_at DESC);

CREATE TABLE IF NOT EXISTS item_comments (
  local_id          TEXT PRIMARY KEY,
  item_local_id     TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  remote_comment_id TEXT UNIQUE,
  author_login      TEXT NOT NULL DEFAULT '',
  body              TEXT NOT NULL,
  url               TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL,
  is_minimized      INTEGER NOT NULL DEFAULT 0,
  sync_status       TEXT NOT NULL DEFAULT 'synced',
  sync_error        TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_item_comments_item ON item_comments(item_local_id, created_at ASC);

CREATE TABLE IF NOT EXISTS item_links (
  source_local_id     TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  target_issue_number INTEGER NOT NULL DEFAULT 0,
  target_local_id     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source_local_id, target_issue_number, target_local_id)
);
CREATE INDEX IF NOT EXISTS idx_item_links_target_num ON item_links(target_issue_number);
CREATE INDEX IF NOT EXISTS idx_item_links_target_local ON item_links(target_local_id);

CREATE TABLE IF NOT EXISTS item_urls (
  item_local_id  TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  normalized_url TEXT NOT NULL,
  PRIMARY KEY (item_local_id, normalized_url)
);
CREATE INDEX IF NOT EXISTS idx_item_urls_url ON item_urls(normalized_url);

CREATE TABLE IF NOT EXISTS outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  op_type         TEXT NOT NULL,
  entity_local_id TEXT NOT NULL,
  depends_on_id   INTEGER REFERENCES outbox(id) ON DELETE SET NULL,
  step            TEXT NOT NULL DEFAULT 'INIT',
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT,
  last_error      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_ready ON outbox(status, id);
CREATE INDEX IF NOT EXISTS idx_outbox_entity ON outbox(entity_local_id, op_type, status);
CREATE INDEX IF NOT EXISTS idx_outbox_depends ON outbox(depends_on_id);

CREATE TABLE IF NOT EXISTS media_assets (
  asset_id     TEXT PRIMARY KEY,
  filename     TEXT NOT NULL,
  repo_path    TEXT NOT NULL UNIQUE,
  mime_type    TEXT NOT NULL,
  byte_size    INTEGER NOT NULL,
  opfs_path    TEXT NOT NULL,
  remote_url   TEXT NOT NULL DEFAULT '',
  upload_state TEXT NOT NULL DEFAULT 'local_only',
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_filename ON media_assets(filename);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title,
  body,
  labels_text,
  fields_text,
  content='items',
  content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2',
  prefix='2 3'
);

CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, body, labels_text, fields_text)
  VALUES (new.rowid, new.title, new.body, new.labels_text, new.fields_text);
END;

CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, labels_text, fields_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.labels_text, old.fields_text);
END;

DROP TRIGGER IF EXISTS items_au;
CREATE TRIGGER items_au AFTER UPDATE OF title, body, labels_text, fields_text ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, labels_text, fields_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.labels_text, old.fields_text);
  INSERT INTO items_fts(rowid, title, body, labels_text, fields_text)
  VALUES (new.rowid, new.title, new.body, new.labels_text, new.fields_text);
END;
`;
