-- yourcrm — D1 schema
-- A single row holds the whole leads array as JSON (matches the board's API).
CREATE TABLE IF NOT EXISTS board (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO board (id, data, updated_at) VALUES (1, '[]', '');

-- Shared team to-do list. Same single-row blob pattern as `board` (the whole
-- todos array lives in one row). A separate table is required because `board`
-- is pinned to id = 1 by its CHECK constraint.
CREATE TABLE IF NOT EXISTS todos (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO todos (id, data, updated_at) VALUES (1, '[]', '');
