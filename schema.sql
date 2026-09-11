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

-- Team chat (Halls -> Rooms -> Messages). Unlike the blob tables above, chat is
-- modelled relationally: messages grow without bound and arrive concurrently, so
-- each message is its own INSERTed row (a single-row JSON blob would clobber
-- concurrent messages and bloat). Halls/rooms/membership are relational too, for
-- clean SQL access-control. All ids are uid()-style strings; timestamps are ISO
-- strings (they sort lexicographically, so unread uses a plain `>` comparison).
CREATE TABLE IF NOT EXISTS chat_halls (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '',
  created_by TEXT
);

CREATE TABLE IF NOT EXISTS chat_rooms (
  id          TEXT PRIMARY KEY,
  hall_id     TEXT NOT NULL,
  name        TEXT NOT NULL,
  is_private  INTEGER NOT NULL DEFAULT 0,   -- 0 = open to all, 1 = members only
  linked_type TEXT,                         -- optional: 'lead' | 'project'
  linked_id   TEXT,                         -- optional: id of the linked record
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT '',
  created_by  TEXT
);
CREATE INDEX IF NOT EXISTS idx_rooms_hall ON chat_rooms (hall_id);

-- Membership for private rooms (open rooms ignore this table).
CREATE TABLE IF NOT EXISTS chat_room_members (
  room_id TEXT NOT NULL,
  email   TEXT NOT NULL,                    -- lowercased, matches users.email
  PRIMARY KEY (room_id, email)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id           TEXT PRIMARY KEY,
  room_id      TEXT NOT NULL,
  author_email TEXT NOT NULL,
  author_name  TEXT,                        -- snapshot; client prefers live members map
  body         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  mentions     TEXT                         -- optional JSON array of mentioned names
);
CREATE INDEX IF NOT EXISTS idx_msg_room ON chat_messages (room_id, created_at);

-- Per-user last-read marker per room, for unread counts.
CREATE TABLE IF NOT EXISTS chat_reads (
  email        TEXT NOT NULL,
  room_id      TEXT NOT NULL,
  last_read_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (email, room_id)
);

-- Key/value configuration for the daily report and the Google integration.
-- Holds the Google refresh token, the shared calendar id, the report settings
-- blob, and the "already sent today" marker that keeps a repeated cron firing
-- from mailing management twice. Secrets that never change (the OAuth client id
-- and secret) stay in Worker secrets, not here.
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);
