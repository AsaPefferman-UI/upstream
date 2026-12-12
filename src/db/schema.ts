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
  name         TEXT NOT NULL UNIQUE,
  data_type    TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS project_views (
  id     TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  name   TEXT NOT NULL,
  layout TEXT NOT NULL,
  filter TEXT NOT NULL DEFAULT ''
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
  status               TEXT NOT NULL DEFAULT 'Reference',
  size                 TEXT NOT NULL DEFAULT '',
  domains_json         TEXT NOT NULL DEFAULT '[]',
  domains_text         TEXT NOT NULL DEFAULT '',
  mission              INTEGER,
  creative             INTEGER,
  doi                  TEXT NOT NULL DEFAULT '',
  published_on         TEXT NOT NULL DEFAULT '',
  link                 TEXT NOT NULL DEFAULT '',
  labels_json          TEXT NOT NULL DEFAULT '[]',
  labels_text          TEXT NOT NULL DEFAULT '',

  remote_updated_at    TEXT NOT NULL DEFAULT '',
  local_updated_at     TEXT NOT NULL,
  base_snapshot_json   TEXT,
  dirty_fields_json    TEXT NOT NULL DEFAULT '[]',
  conflict_remote_json TEXT,
  sync_status          TEXT NOT NULL DEFAULT 'synced',
  sync_error           TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
CREATE INDEX IF NOT EXISTS idx_items_sync ON items(sync_status) WHERE sync_status != 'synced';
CREATE INDEX IF NOT EXISTS idx_items_link ON items(link) WHERE link != '';
CREATE INDEX IF NOT EXISTS idx_items_doi ON items(doi) WHERE doi != '';
CREATE INDEX IF NOT EXISTS idx_items_updated ON items(remote_updated_at DESC, local_updated_at DESC);

CREATE TABLE IF NOT EXISTS item_labels (
  item_local_id TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  label_name    TEXT NOT NULL,
  PRIMARY KEY (item_local_id, label_name)
);
CREATE INDEX IF NOT EXISTS idx_item_labels_name ON item_labels(label_name);

CREATE TABLE IF NOT EXISTS item_links (
  source_local_id     TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  target_issue_number INTEGER NOT NULL DEFAULT 0,
  target_local_id     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source_local_id, target_issue_number, target_local_id)
);
CREATE INDEX IF NOT EXISTS idx_item_links_target_num ON item_links(target_issue_number);
CREATE INDEX IF NOT EXISTS idx_item_links_target_local ON item_links(target_local_id);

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

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title,
  body,
  link,
  doi,
  labels_text,
  domains_text,
  content='items',
  content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2',
  prefix='2 3'
);

CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, body, link, doi, labels_text, domains_text)
  VALUES (new.rowid, new.title, new.body, new.link, new.doi, new.labels_text, new.domains_text);
END;

CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, link, doi, labels_text, domains_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.link, old.doi, old.labels_text, old.domains_text);
END;

CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, link, doi, labels_text, domains_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.link, old.doi, old.labels_text, old.domains_text);
  INSERT INTO items_fts(rowid, title, body, link, doi, labels_text, domains_text)
  VALUES (new.rowid, new.title, new.body, new.link, new.doi, new.labels_text, new.domains_text);
END;
`;

export const PRAGMAS_SQL = `
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 3000;
`;
