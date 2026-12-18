import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * SQLite storage, using Node's built-in `node:sqlite`.
 *
 * Built-in rather than `better-sqlite3` so the server has zero runtime
 * dependencies and needs no native build toolchain on the office PC that hosts
 * it. The cost is a Node 22.5+ requirement.
 *
 * Token columns are deliberately nullable: a NULL means Claude Code never
 * reported that metric, which must stay distinguishable from a reported zero.
 */

const SLOTS_DDL = `
-- Exact usage per session per 15-minute slot, worked out on the PC from the
-- time of each reply in Claude Code's own transcript. Each report replaces the
-- slot's previous figures, so resending is harmless and history the server
-- missed or misdated is repaired by sending it again. A session with slots is
-- counted from its slots; usage_ledger remains for older extensions.
CREATE TABLE IF NOT EXISTS usage_slots (
  session_id              TEXT NOT NULL,
  device_id               TEXT NOT NULL,
  start                   TEXT NOT NULL,
  last_at                 TEXT NOT NULL,
  input_tokens            INTEGER,
  output_tokens           INTEGER,
  cache_creation_tokens   INTEGER,
  cache_read_tokens       INTEGER,
  thinking_tokens         INTEGER,
  messages                INTEGER NOT NULL DEFAULT 0,
  models                  TEXT,
  updated_at              TEXT NOT NULL,
  PRIMARY KEY (session_id, start)
);

CREATE INDEX IF NOT EXISTS idx_slots_start ON usage_slots (start);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  device_id            TEXT PRIMARY KEY,
  device_name          TEXT NOT NULL,
  developer_name       TEXT NOT NULL DEFAULT '',
  employee_id          TEXT NOT NULL DEFAULT '',
  description          TEXT NOT NULL DEFAULT '',
  hostname             TEXT NOT NULL DEFAULT '',
  platform             TEXT NOT NULL DEFAULT '',
  os_release           TEXT NOT NULL DEFAULT '',
  arch                 TEXT NOT NULL DEFAULT '',
  extension_version    TEXT NOT NULL DEFAULT '',
  vscode_version       TEXT NOT NULL DEFAULT '',
  claude_code_version  TEXT,
  status               TEXT NOT NULL DEFAULT 'pending',
  -- Only a SHA-256 of the device token is kept, never the token itself.
  token_hash           TEXT,
  first_seen_at        TEXT NOT NULL,
  last_registered_at   TEXT,
  last_heartbeat_at    TEXT,
  last_event_at        TEXT,
  monitoring           INTEGER,
  active_sessions      INTEGER,
  queued_events        INTEGER,
  note                 TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id              TEXT PRIMARY KEY,
  device_id               TEXT NOT NULL,
  started_at              TEXT,
  ended_at                TEXT,
  end_reason              TEXT,
  state                   TEXT NOT NULL DEFAULT 'active',
  workspace               TEXT,
  git_branch              TEXT,
  claude_code_version     TEXT,
  duration_ms             INTEGER,
  prompt_count            INTEGER NOT NULL DEFAULT 0,
  message_count           INTEGER NOT NULL DEFAULT 0,
  tool_count              INTEGER NOT NULL DEFAULT 0,
  models                  TEXT NOT NULL DEFAULT '[]',
  input_tokens            INTEGER,
  output_tokens           INTEGER,
  cache_creation_tokens   INTEGER,
  cache_read_tokens       INTEGER,
  thinking_tokens         INTEGER,
  cost_usd                REAL,
  tokens_available        INTEGER NOT NULL DEFAULT 0,
  recovered               INTEGER NOT NULL DEFAULT 0,
  -- Set once session.end has been applied. Guards against a late usage.delta
  -- being added on top of authoritative cumulative totals.
  finalized               INTEGER NOT NULL DEFAULT 0,
  first_seen_at           TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  FOREIGN KEY (device_id) REFERENCES devices (device_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions (device_id);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions (started_at);

-- Idempotency ledger. The extension derives a content-addressed eventId, so
-- re-delivery after a crash or partial failure collapses to one row here.
CREATE TABLE IF NOT EXISTS events (
  event_id     TEXT PRIMARY KEY,
  device_id    TEXT NOT NULL,
  kind         TEXT NOT NULL,
  created_at   TEXT,
  received_at  TEXT NOT NULL,
  session_id   TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_device ON events (device_id);

-- When usage happened. Session rows hold running totals, which say nothing
-- about WHICH DAY the tokens were used: a session started on Monday and
-- resumed on Wednesday would otherwise put all of its usage on Monday. Every
-- change to a session's totals is also written here with the time it was
-- observed, so day-by-day figures are sums over this table. For any session,
-- the rows here always add up to the totals on its session row.
CREATE TABLE IF NOT EXISTS usage_ledger (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id              TEXT NOT NULL,
  device_id               TEXT NOT NULL,
  at                      TEXT NOT NULL,
  input_tokens            INTEGER,
  output_tokens           INTEGER,
  cache_creation_tokens   INTEGER,
  cache_read_tokens       INTEGER,
  thinking_tokens         INTEGER,
  messages                INTEGER NOT NULL DEFAULT 0,
  -- JSON array of the models behind this change, when known.
  models                  TEXT
);

CREATE INDEX IF NOT EXISTS idx_ledger_at ON usage_ledger (at);
CREATE INDEX IF NOT EXISTS idx_ledger_session ON usage_ledger (session_id);

${SLOTS_DDL}

CREATE TABLE IF NOT EXISTS audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  device_id   TEXT,
  detail      TEXT NOT NULL DEFAULT ''
);
`;

let database;

export function openDatabase(file = process.env.CLAUDEWATCH_DB ?? './data/claudewatch.db') {
  if (database) return database;
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  database = new DatabaseSync(file);
  // WAL keeps readers (the dashboard) from blocking writers (ingest).
  if (file !== ':memory:') database.exec('PRAGMA journal_mode = WAL');
  database.exec('PRAGMA foreign_keys = ON');
  database.exec(SCHEMA);
  migrate(database);
  return database;
}

/**
 * One-off upgrades for databases created by an earlier version.
 *
 * Version 1 introduced the usage ledger. Sessions recorded before it have no
 * ledger rows, so each gets one row holding its whole total, dated when the
 * session started: the best information that exists for them.
 */
function migrate(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version < 1) {
    db.exec('BEGIN');
    try {
      db.exec(`
        INSERT INTO usage_ledger (session_id, device_id, at, input_tokens, output_tokens,
                                  cache_creation_tokens, cache_read_tokens, thinking_tokens, messages)
        SELECT session_id, device_id, COALESCE(started_at, first_seen_at), input_tokens, output_tokens,
               cache_creation_tokens, cache_read_tokens, thinking_tokens, message_count
          FROM sessions
         WHERE session_id NOT IN (SELECT DISTINCT session_id FROM usage_ledger)`);
      db.exec('PRAGMA user_version = 1');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  // Version 2 records which models each ledger row came from. A database made
  // at version 1 has the table without the column.
  if (version < 2) {
    const columns = db.prepare('PRAGMA table_info(usage_ledger)').all();
    if (!columns.some((c) => c.name === 'models')) {
      db.exec('ALTER TABLE usage_ledger ADD COLUMN models TEXT');
    }
    db.exec('PRAGMA user_version = 2');
  }
  // Version 3: one place to read usage from. A session's slots, when it has
  // any, replace its ledger rows entirely.
  if (version < 3) {
    db.exec(SLOTS_DDL);
    db.exec(`
      DROP VIEW IF EXISTS usage_rows;
      CREATE VIEW usage_rows AS
        SELECT session_id, device_id, start AS at, last_at, input_tokens, output_tokens,
               cache_creation_tokens, cache_read_tokens, thinking_tokens, messages, models
          FROM usage_slots
        UNION ALL
        SELECT session_id, device_id, at, at AS last_at, input_tokens, output_tokens,
               cache_creation_tokens, cache_read_tokens, thinking_tokens, messages, models
          FROM usage_ledger
         WHERE session_id NOT IN (SELECT session_id FROM usage_slots);
      PRAGMA user_version = 3;`);
  }
}

/** Test helper: a throwaway in-memory database. */
export function openTestDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export { migrate };

export function closeDatabase() {
  if (database) {
    database.close();
    database = undefined;
  }
}

export function audit(db, actor, action, deviceId = null, detail = '') {
  db.prepare('INSERT INTO audit (at, actor, action, device_id, detail) VALUES (?, ?, ?, ?, ?)').run(
    new Date().toISOString(),
    actor,
    action,
    deviceId,
    detail,
  );
}
