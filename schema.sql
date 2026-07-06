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

-- Per-user accounts (dashboard overhaul). Signup requires the invite code
-- (= APP_PASSWORD secret); passwords are stored as self-describing PBKDF2
-- strings so the iteration count can be raised later without breaking rows.
CREATE TABLE IF NOT EXISTS users (
  email      TEXT PRIMARY KEY,           -- lowercased, trimmed
  name       TEXT NOT NULL,
  pass       TEXT NOT NULL,              -- "pbkdf2$sha256$100000$<salt_b64url>$<hash_b64url>"
  role       TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL DEFAULT ''
);

-- Team projects/strategies. Same single-row blob pattern as `board`/`todos`.
CREATE TABLE IF NOT EXISTS projects (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO projects (id, data, updated_at) VALUES (1, '[]', '');
