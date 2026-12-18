import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openTestDatabase } from '../src/db.mjs';
import { applyEvent } from '../src/ingest.mjs';
import { projectsCsv, projectsReport } from '../src/projects.mjs';
import { periodUsage, rowModel } from '../src/queries.mjs';
import { importDatabase } from '../scripts/import.mjs';
import { backupIfDue, pruneBackups } from '../src/backup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADA = '44444444-4444-4444-8444-444444444444';
const BOB = '55555555-5555-4555-8555-555555555555';
const T = (h, m = 0, d = 17) => new Date(Date.UTC(2026, 10, d, h, m)).toISOString();

function device(db, id, name, developer) {
  db.prepare(
    `INSERT INTO devices (device_id, device_name, developer_name, hostname, status, first_seen_at, client_kind)
     VALUES (?, ?, ?, ?, 'approved', ?, 'agent')`,
  ).run(id, name, developer, name, T(0));
}

let n = 0;
function slots(db, deviceId, sessionId, project, list, extra = {}) {
  return applyEvent(
    db,
    deviceId,
    {
      eventId: `ev-${(n += 1)}`,
      kind: 'usage.slots',
      payload: { sessionId, project, gitBranch: 'main', slots: list, ...extra },
    },
    T(23, 0, 30),
  );
}
const slot = (start, input, output, messages, models = { 'claude-opus-5-5': messages }) => ({
  start,
  lastAt: start,
  totals: { inputTokens: input, outputTokens: output, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
  messages,
  models,
});

describe('projects report', () => {
  let db;
  beforeEach(() => {
    db = openTestDatabase();
    device(db, ADA, 'ada-pc', 'Ada');
    device(db, BOB, 'bob-pc', 'Bob');
  });

  test('groups developer → project → chat and sums each level', () => {
    slots(db, ADA, 'a1', 'billing', [slot(T(9), 10, 100, 2), slot(T(9, 15), 5, 50, 1)]);
    slots(db, ADA, 'a2', 'billing', [slot(T(10), 1, 10, 1)]);
    slots(db, ADA, 'a3', 'website', [slot(T(11), 2, 20, 1)]);
    slots(db, BOB, 'b1', 'billing', [slot(T(9), 100, 1000, 4)]);

    const report = projectsReport(db, {});
    assert.deepEqual(report.developers.map((d) => d.developer), ['Bob', 'Ada']);
    const ada = report.developers[1];
    assert.equal(ada.tokens, 10 + 100 + 5 + 50 + 1 + 10 + 2 + 20);
    assert.equal(ada.replies, 5);
    assert.deepEqual(ada.projects.map((p) => p.project), ['billing', 'website']);
    const billing = ada.projects[0];
    assert.equal(billing.chats.length, 2);
    assert.equal(billing.chats[0].sessionId, 'a1');
    assert.equal(billing.chats[0].firstAt, T(9));
    assert.equal(billing.chats[0].lastAt, T(9, 15));
    assert.deepEqual(billing.models, { 'claude-opus-5-5': 4 });
    assert.equal(report.total.tokens, ada.tokens + 1100);
  });

  test('a chat with no replies and no tokens is hidden, and so are its empty parents', () => {
    slots(db, ADA, 'a1', 'billing', [slot(T(9), 10, 100, 2)]);
    slots(db, ADA, 'empty', 'billing', [slot(T(9), 0, 0, 0, {})]);
    slots(db, BOB, 'b-empty', 'scratch', [slot(T(9), 0, 0, 0, {})]);
    const report = projectsReport(db, {});
    assert.deepEqual(report.developers.map((d) => d.developer), ['Ada'], 'Bob has nothing visible');
    assert.deepEqual(report.developers[0].projects[0].chats.map((c) => c.sessionId), ['a1']);
  });

  test('a chat with replies but zero tokens is still shown', () => {
    slots(db, ADA, 'a1', 'billing', [slot(T(9), 0, 0, 1)]);
    assert.equal(projectsReport(db, {}).developers.length, 1);
  });

  test('the range counts only usage inside it, not the whole chat', () => {
    slots(db, ADA, 'a1', 'billing', [slot(T(9, 0, 17), 10, 100, 2), slot(T(9, 0, 18), 1, 1, 1)]);
    const day18 = projectsReport(db, { from: T(0, 0, 18), to: T(0, 0, 19) });
    assert.equal(day18.total.tokens, 2);
    const nothing = projectsReport(db, { from: T(0, 0, 20), to: T(0, 0, 21) });
    assert.equal(nothing.developers.length, 0);
  });

  test('the developer filter ignores case and spacing', () => {
    slots(db, ADA, 'a1', 'billing', [slot(T(9), 10, 100, 2)]);
    slots(db, BOB, 'b1', 'billing', [slot(T(9), 1, 1, 1)]);
    assert.deepEqual(
      projectsReport(db, { developer: '  ada ' }).developers.map((d) => d.developer),
      ['Ada'],
    );
  });

  test('CSV has one line per chat and neutralises spreadsheet formulas', () => {
    slots(db, ADA, 'a1', '=HYPERLINK("x")', [slot(T(9), 10, 100, 2)]);
    const csv = projectsCsv(projectsReport(db, {}));
    const lines = csv.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^Ada,"'=HYPERLINK\(""x""\)",/);
  });
});

describe('usage slots from the agent', () => {
  let db;
  beforeEach(() => {
    db = openTestDatabase();
    device(db, ADA, 'ada-pc', 'Ada');
  });

  test('model counts are stored and read back, and placeholders are dropped', () => {
    slots(db, ADA, 'a1', 'p', [slot(T(9), 1, 1, 3, { 'claude-opus-5-5': 2, '<synthetic>': 1 })]);
    const row = db.prepare('SELECT models FROM usage_slots').get();
    assert.deepEqual(JSON.parse(row.models), { 'claude-opus-5-5': 2 });
    assert.equal(rowModel(row.models), 'claude-opus-5-5');
    assert.equal(rowModel('["claude-opus-5","claude-haiku-5-5"]'), 'mixed');
  });

  test('a slot off a 15-minute boundary or with impossible tokens is ignored', () => {
    slots(db, ADA, 'a1', 'p', [
      slot(T(9, 7), 1, 1, 1),
      slot(T(9, 15), -5, 1, 1),
      slot(T(9, 30), 1.5, 1, 1),
      slot(T(9, 45), 2, 2, 1),
    ]);
    assert.deepEqual(
      db.prepare('SELECT start FROM usage_slots').all().map((r) => r.start),
      [T(9, 45)],
    );
  });

  test('the project folder name is stored on the session', () => {
    slots(db, ADA, 'a1', 'billing', [slot(T(9), 1, 1, 1)]);
    assert.equal(db.prepare('SELECT workspace FROM sessions').get().workspace, 'billing');
  });

  test('week figures use the agent slots', () => {
    slots(db, ADA, 'a1', 'p', [slot(T(9), 10, 100, 2)]);
    const week = Array.from({ length: 8 }, (_, i) => new Date(Date.UTC(2026, 10, 17 + i)).toISOString());
    assert.equal(periodUsage(db, week).total, 110);
    assert.equal(periodUsage(db, week, { developer: 'ADA' }).total, 110);
    assert.equal(periodUsage(db, week, { developer: 'bob' }).total, null);
  });
});

describe('session activity', () => {
  let db;
  beforeEach(() => {
    db = openTestDatabase();
    device(db, ADA, 'ada-pc', 'Ada');
  });

  const activity = (state, at, id = `act-${(n += 1)}`) =>
    applyEvent(db, ADA, { eventId: id, kind: 'session.activity', payload: { sessionId: 'a1', state, at } }, T(23));

  test('changes only the state, never the tokens', () => {
    slots(db, ADA, 'a1', 'p', [slot(T(9), 10, 100, 2)]);
    activity('working', T(9, 1));
    activity('ended', T(10));
    const row = db.prepare('SELECT state, output_tokens, message_count FROM sessions').get();
    assert.equal(row.state, 'ended');
    assert.equal(row.output_tokens, 100);
    assert.equal(row.message_count, 2);
  });

  test('a late, older report does not undo a newer state', () => {
    activity('working', T(10));
    activity('idle', T(9));
    assert.equal(db.prepare('SELECT state FROM sessions').get().state, 'active');
  });

  test('an unknown state is rejected', () => {
    assert.equal(activity('sleeping', T(9)), 'rejected');
  });
});

describe('importing a predecessor database', () => {
  test('a real v3 database is copied, upgraded to v4 and keeps its usage', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-import-'));
    const source = path.join(dir, 'claudewatch.db');
    fs.copyFileSync(path.join(HERE, 'fixtures', 'claudewatch-v3.db'), source);
    const before = fs.readFileSync(source);
    const target = path.join(dir, 'out', 'tokentally.db');

    const result = importDatabase(source, target);
    assert.equal(result.fromVersion, 3);
    assert.equal(result.toVersion, 4);
    assert.equal(result.counts.devices, 1);
    assert.ok(fs.readFileSync(source).equals(before), 'the source file is untouched');

    const db = new DatabaseSync(target);
    const pc = db.prepare('SELECT client_kind, developer_name FROM devices').get();
    assert.equal(pc.client_kind, 'extension');
    const report = projectsReport(db, {});
    assert.equal(report.developers[0].developer, 'Ada');
    // chat-a from slots (10+100+50+1000 + 5+40+0+2000) and chat-old from the ledger (77).
    assert.equal(report.total.tokens, 3205 + 77);
    db.close();

    assert.throws(() => importDatabase(source, target), /already holds 1 PC/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a file that is not a predecessor database is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-import-'));
    const bogus = path.join(dir, 'other.db');
    new DatabaseSync(bogus).exec('CREATE TABLE x (y)');
    assert.throws(() => importDatabase(bogus, path.join(dir, 't.db')), /not a ClaudeWatch or TokenTally database/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('backups', () => {
  test('one backup a day, and old ones are pruned', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-backup-'));
    const file = path.join(dir, 'live.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1)');
    const now = new Date(2026, 11, 18, 9);
    const written = backupIfDue(db, path.join(dir, 'b'), now);
    assert.ok(written.endsWith('tokentally-2026-12-18.db'));
    assert.equal(backupIfDue(db, path.join(dir, 'b'), now), null, 'not twice a day');
    const copy = new DatabaseSync(written, { readOnly: true });
    assert.equal(copy.prepare('SELECT x FROM t').get().x, 1);
    copy.close();

    fs.writeFileSync(path.join(dir, 'b', 'tokentally-2026-10-01.db'), '');
    fs.writeFileSync(path.join(dir, 'b', 'unrelated.db'), '');
    assert.deepEqual(pruneBackups(path.join(dir, 'b'), 30, now), ['tokentally-2026-10-01.db']);
    assert.ok(fs.existsSync(path.join(dir, 'b', 'unrelated.db')));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
