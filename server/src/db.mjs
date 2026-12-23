import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SETTINGS_DDL } from './passwords.mjs';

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
  -- The project's name (the git repository or folder, never its path).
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

export function openDatabase(file = process.env.TT_DB ?? './data/tokentally.db') {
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
  // Version 4 (TokenTally): the desktop agent, PC health, admin controls,
  // dashboard logins and a richer audit log.
  if (version < 4) {
    db.exec('BEGIN');
    try {
      // A database from an early predecessor build can lack base tables.
      db.exec(SCHEMA);
      addColumns(db, 'devices', {
        client_kind: "TEXT NOT NULL DEFAULT 'extension'",
        agent_version: 'TEXT',
        hook_status: 'TEXT',
        hook_status_at: 'TEXT',
        logged_in: 'INTEGER',
        last_collected_at: 'TEXT',
        dropped_events: 'INTEGER',
        paused_reported: 'INTEGER',
      });
      addColumns(db, 'audit', { target: 'TEXT', result: 'TEXT' });
      db.exec(V4_DDL);
      indexIfPossible(db, 'idx_devices_token', 'devices', 'token_hash');
      indexIfPossible(db, 'idx_slots_session', 'usage_slots', 'session_id');
      db.exec('PRAGMA user_version = 4');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  // Version 5: git branches are no longer kept; any recorded before are
  // wiped. (Until 0.1.4 this wiped project names too, which are kept again,
  // so an old ClaudeWatch database imported or merged now keeps them.)
  if (version < 5) {
    // A hand-made old database can lack the column.
    const have = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
    const clear = ['git_branch'].filter((c) => have.has(c));
    db.exec('BEGIN');
    try {
      if (clear.length) {
        db.exec(`UPDATE sessions SET ${clear.map((c) => `${c} = NULL`).join(', ')}
                  WHERE ${clear.map((c) => `${c} IS NOT NULL`).join(' OR ')}`);
      }
      db.exec('DROP INDEX IF EXISTS idx_sessions_workspace');
      db.exec('PRAGMA user_version = 5');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  // Version 6: dashboard passwords (scrypt hashes) and other server settings.
  if (version < 6) {
    db.exec(SETTINGS_DDL);
    db.exec('PRAGMA user_version = 6');
  }
  // Version 7: chats an admin deleted (npm run delete-chats), so neither a
  // later merge nor a PC can add them back.
  if (version < 7) {
    db.exec(DELETED_DDL);
    db.exec('PRAGMA user_version = 7');
  }
  // Version 8: project names an admin gave chats (npm run rename-project),
  // which win over the name a PC or a merge sends.
  if (version < 8) {
    db.exec(RENAMED_DDL);
    db.exec('PRAGMA user_version = 8');
  }
}

const RENAMED_DDL = `
CREATE TABLE IF NOT EXISTS renamed_projects (
  session_id   TEXT PRIMARY KEY,
  project      TEXT NOT NULL,
  renamed_at   TEXT NOT NULL
);`;

/** The project name a chat should have: the admin's, when they renamed it, else `incoming`. */
export function projectFor(db, sessionId, incoming) {
  const renamed = sessionId && db.prepare('SELECT project FROM renamed_projects WHERE session_id = ?').get(sessionId);
  return renamed ? renamed.project : incoming;
}

const DELETED_DDL = `
CREATE TABLE IF NOT EXISTS deleted_sessions (
  session_id   TEXT PRIMARY KEY,
  deleted_at   TEXT NOT NULL,
  developer    TEXT,
  project      TEXT
);`;

/** Whether an admin deleted this chat. */
export function isDeletedSession(db, sessionId) {
  return Boolean(sessionId && db.prepare('SELECT 1 FROM deleted_sessions WHERE session_id = ?').get(sessionId));
}

/** Adds the columns a table lacks, so a migration can be re-run safely. */
function addColumns(db, table, columns) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [name, type] of Object.entries(columns)) {
    if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

/** Creates an index unless the table lacks the column (a hand-made old database). */
function indexIfPossible(db, name, table, column) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (columns.includes(column)) {
    db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${column})`);
  }
}

const V4_DDL = `
-- Pause applies to a developer, so to every PC they use. The key is the
-- developer name trimmed and lower-cased, the same way the dashboard groups.
CREATE TABLE IF NOT EXISTS developer_policy (
  developer_key   TEXT PRIMARY KEY,
  developer_name  TEXT NOT NULL,
  paused          INTEGER NOT NULL DEFAULT 0,
  message         TEXT NOT NULL DEFAULT '',
  updated_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL
);

-- One-shot instructions for a PC (log out). Each runs at most once.
CREATE TABLE IF NOT EXISTS device_commands (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id     TEXT NOT NULL,
  kind          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  delivered_at  TEXT,
  completed_at  TEXT,
  ok            INTEGER,
  detail        TEXT,
  audit_id      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_commands_device ON device_commands (device_id, completed_at);

-- Dashboard logins. Only a SHA-256 of the cookie value is stored.
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash     TEXT PRIMARY KEY,
  role           TEXT NOT NULL,
  csrf_token     TEXT NOT NULL,
  developer_key  TEXT,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL
);

-- One-time links that open a developer's own view from the tray.
CREATE TABLE IF NOT EXISTS self_links (
  token_hash     TEXT PRIMARY KEY,
  developer_key  TEXT NOT NULL,
  expires_at     TEXT NOT NULL
);`;

/** Brings any database up to the current schema (also used by the importer). */
export function initialise(db) {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export const SCHEMA_VERSION = 8;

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

/**
 * Records an action in the audit log and returns its row id.
 * `target` names what was acted on (a PC or developer), `result` is
 * ok | failed | pending (a command the PC has not answered yet).
 */
export function audit(
  db,
  actor,
  action,
  deviceId = null,
  detail = '',
  { target = null, result = 'ok' } = {},
) {
  const row = db
    .prepare(
      'INSERT INTO audit (at, actor, action, device_id, detail, target, result) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(new Date().toISOString(), actor, action, deviceId, String(detail ?? ''), target, result);
  return Number(row.lastInsertRowid);
}

/** The key developer-level settings are stored under. */
export function developerKey(name) {
  return String(name ?? '').trim().toLowerCase();
}
