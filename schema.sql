-- yourcrm — D1 schema
-- A single row holds the whole leads array as JSON (matches the board's API).
CREATE TABLE IF NOT EXISTS board (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO board (id, data, updated_at) VALUES (1, '[]', '');
