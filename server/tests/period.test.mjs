import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openTestDatabase, SCHEMA_VERSION } from '../src/db.mjs';
import { applyEvent } from '../src/ingest.mjs';
import {
  defaultWeekBounds,
  liveSessions,
  parseBounds,
  periodUsage,
  rowModel,
  usageByProject,
} from '../src/queries.mjs';

const ADA = '44444444-4444-4444-8444-444444444444';
const BOB = '55555555-5555-4555-8555-555555555555';

/** Eight midnights (UTC) from Tuesday 17 November 2026. */
const WEEK = Array.from({ length: 8 }, (_, i) =>
  new Date(Date.UTC(2026, 10, 17 + i)).toISOString(),
);
const day = (i, hour = 10, minute = 0) =>
  new Date(Date.UTC(2026, 10, 17 + i, hour, minute)).toISOString();

function addDevice(db, id, name, developer, heartbeat = null) {
  db.prepare(
    `INSERT INTO devices (device_id, device_name, developer_name, status, first_seen_at, last_heartbeat_at)
     VALUES (?, ?, ?, 'approved', ?, ?)`,
  ).run(id, name, developer, WEEK[0], heartbeat);
}

let seq = 0;
const send = (db, device, kind, createdAt, payload) =>
  applyEvent(db, device, { eventId: `e${(seq += 1)}`, kind, createdAt, payload }, createdAt);

describe('day-by-day usage', () => {
  let db;
  beforeEach(() => {
    db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada');
    addDevice(db, BOB, 'bob-pc', 'Bob');
  });

  test('usage counts on the day it happened, not the day the session started', () => {
    send(db, ADA, 'session.start', day(0), { sessionId: 's1', startedAt: day(0) });
    send(db, ADA, 'usage.delta', day(0), {
      sessionId: 's1',
      totals: { inputTokens: 100, outputTokens: 50 },
      messageCount: 2,
    });
    // The same session, resumed two days later.
    send(db, ADA, 'usage.delta', day(2), {
      sessionId: 's1',
      totals: { inputTokens: 300 },
      messageCount: 1,
    });

    const week = periodUsage(db, WEEK);
    const ada = week.developers.find((p) => p.developer === 'Ada');
    assert.equal(ada.days[0].tokens, 150);
    assert.equal(ada.days[1].tokens, null);
    assert.equal(ada.days[2].tokens, 300);
    assert.equal(ada.total, 450);
    assert.equal(ada.messages, 3);
    assert.equal(ada.sessionCount, 1);
    assert.equal(week.total, 450);
  });

  test('session.end adds only what the deltas had not already counted', () => {
    send(db, ADA, 'session.start', day(1), { sessionId: 's1', startedAt: day(1) });
    send(db, ADA, 'usage.delta', day(1), {
      sessionId: 's1',
      totals: { outputTokens: 100 },
      messageCount: 4,
    });
    send(db, ADA, 'session.end', day(3), {
      sessionId: 's1',
      state: 'ended',
      totals: { outputTokens: 130 },
      messageCount: 5,
      tokensAvailable: true,
    });

    const ada = periodUsage(db, WEEK).developers[0];
    assert.equal(ada.days[1].tokens, 100);
    assert.equal(ada.days[3].tokens, 30, 'only the difference lands on the end day');
    assert.equal(ada.total, 130, 'the week agrees with the session total');
    assert.equal(ada.messages, 5);
  });

  test('a duplicate event is not counted twice', () => {
    const event = {
      eventId: 'same',
      kind: 'usage.delta',
      createdAt: day(0),
      payload: { sessionId: 's1', totals: { inputTokens: 10 } },
    };
    applyEvent(db, ADA, event, day(0));
    applyEvent(db, ADA, event, day(0));
    assert.equal(periodUsage(db, WEEK).total, 10);
  });

  test('developers are sorted by their week total, and usage outside the week is left out', () => {
    send(db, ADA, 'usage.delta', day(0), { sessionId: 'a', totals: { inputTokens: 10 } });
    send(db, BOB, 'usage.delta', day(4), { sessionId: 'b', totals: { inputTokens: 99 } });
    send(db, BOB, 'usage.delta', day(9), { sessionId: 'b', totals: { inputTokens: 1000 } });

    const week = periodUsage(db, WEEK);
    assert.deepEqual(
      week.developers.map((p) => [p.developer, p.total]),
      [
        ['Bob', 99],
        ['Ada', 10],
      ],
    );
    assert.equal(week.team[4].tokens, 99);
  });

  test('an event stamped in the future counts when it was received', () => {
    const received = day(1);
    applyEvent(
      db,
      ADA,
      {
        eventId: 'future',
        kind: 'usage.delta',
        createdAt: day(5),
        payload: { sessionId: 's', totals: { inputTokens: 7 } },
      },
      received,
    );
    assert.equal(periodUsage(db, WEEK).team[1].tokens, 7);
  });
});

describe('upgrading an existing database', () => {
  test('sessions recorded before the ledger existed are counted on their start day', () => {
    // A database as an earlier version left it: sessions, an empty ledger.
    const db = new DatabaseSync(':memory:');
    db.exec(
      `CREATE TABLE devices (device_id TEXT PRIMARY KEY, device_name TEXT, developer_name TEXT,
         status TEXT, first_seen_at TEXT, last_heartbeat_at TEXT);
       CREATE TABLE sessions (session_id TEXT PRIMARY KEY, device_id TEXT, started_at TEXT,
         first_seen_at TEXT, state TEXT, input_tokens INTEGER, output_tokens INTEGER,
         cache_creation_tokens INTEGER, cache_read_tokens INTEGER, thinking_tokens INTEGER,
         message_count INTEGER);
       CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
         device_id TEXT NOT NULL, at TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
         cache_creation_tokens INTEGER, cache_read_tokens INTEGER, thinking_tokens INTEGER,
         messages INTEGER NOT NULL DEFAULT 0);`,
    );
    db.prepare(`INSERT INTO devices VALUES (?, 'ada-pc', 'Ada', 'approved', ?, NULL)`).run(
      ADA,
      WEEK[0],
    );
    db.prepare(
      `INSERT INTO sessions VALUES ('old', ?, ?, ?, 'ended', 40, 2, NULL, 1000, NULL, 3)`,
    ).run(ADA, day(2), day(2));

    migrate(db);
    migrate(db); // Running again must not add the session a second time.

    const week = periodUsage(db, WEEK);
    assert.equal(week.team[2].tokens, 1042);
    assert.equal(week.total, 1042);
    assert.equal(week.messages, 3);
  });

  test('git branches recorded before are wiped; project names are kept', () => {
    const db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada', WEEK[0]);
    db.prepare(
      `INSERT INTO sessions (session_id, device_id, state, workspace, git_branch, first_seen_at, updated_at)
       VALUES ('s', ?, 'ended', 'secret-client', 'feature/x', ?, ?)`,
    ).run(ADA, day(1), day(1));
    db.exec('CREATE INDEX idx_sessions_workspace ON sessions (workspace); PRAGMA user_version = 4');

    migrate(db);

    const row = db.prepare('SELECT workspace, git_branch FROM sessions').get();
    assert.deepEqual({ ...row }, { workspace: 'secret-client', git_branch: null });
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const index = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_sessions_workspace'").get();
    assert.equal(index, undefined);
  });
});

describe('live sessions', () => {
  test('only sessions on PCs that are still reporting count as live', () => {
    const db = openTestDatabase();
    const now = Date.now();
    addDevice(db, ADA, 'ada-pc', 'Ada', new Date(now - 60_000).toISOString());
    addDevice(db, BOB, 'bob-pc', 'Bob', new Date(now - 3 * 3600_000).toISOString());
    const old = new Date(now - 3 * 3600_000).toISOString();
    send(db, ADA, 'session.start', old, { sessionId: 'ada', startedAt: old, workspace: 'shop' });
    send(db, BOB, 'session.start', old, { sessionId: 'bob', startedAt: old, workspace: 'blog' });
    // A session record is only touched when something happens; age the rows.
    db.prepare('UPDATE sessions SET updated_at = ?').run(old);

    const live = liveSessions(db, now);
    assert.deepEqual(
      live.map((s) => [s.developerName, s.sessionId]),
      [['Ada', 'ada']],
    );
  });
});

describe('week boundaries', () => {
  test('the default week starts on the most recent Tuesday at local midnight', () => {
    // Sunday 22 November 2026, local time.
    const bounds = defaultWeekBounds(2, new Date(2026, 10, 22, 15, 30));
    const start = new Date(bounds[0]);
    assert.equal(start.getDay(), 2);
    assert.equal(start.getDate(), 17);
    assert.equal(start.getHours(), 0);
    assert.equal(bounds.length, 8);
    assert.equal(new Date(bounds[7]).getDay(), 2);
  });

  test('on a Tuesday the week starts that same day', () => {
    const bounds = defaultWeekBounds(2, new Date(2026, 10, 24, 9));
    assert.equal(new Date(bounds[0]).getDate(), 24);
  });

  test('browser-supplied boundaries are validated', () => {
    assert.deepEqual(parseBounds(WEEK.join(',')), WEEK);
    assert.equal(parseBounds(''), null);
    assert.equal(parseBounds(WEEK[0]), null, 'one boundary is not a period');
    assert.equal(parseBounds([WEEK[1], WEEK[0]].join(',')), null, 'must increase');
    assert.equal(parseBounds('not-a-date,also-not'), null);
    assert.equal(parseBounds(Array(40).fill(WEEK[0]).join(',')), null);
  });
});

describe('live sessions show today only', () => {
  test('a chat reopened today counts only today’s usage and models', () => {
    const db = openTestDatabase();
    const now = Date.parse(day(3, 12));
    const todayStart = day(3, 0);
    addDevice(db, ADA, 'ada-pc', 'Ada', new Date(now - 30_000).toISOString());

    // Friday: a long chat on one model.
    send(db, ADA, 'session.start', day(0), { sessionId: 'chat', startedAt: day(0) });
    send(db, ADA, 'usage.delta', day(0), {
      sessionId: 'chat',
      totals: { inputTokens: 1_000_000 },
      messageCount: 280,
      models: ['claude-opus-5'],
      deltaModels: ['claude-opus-5'],
    });
    // Today: reopened and used a little, on a different model.
    send(db, ADA, 'session.start', day(3, 11), { sessionId: 'chat', startedAt: day(0) });
    send(db, ADA, 'usage.delta', day(3, 11), {
      sessionId: 'chat',
      totals: { inputTokens: 500 },
      messageCount: 3,
      models: ['claude-opus-5', 'claude-opus-5-5'],
      deltaModels: ['claude-opus-5-5'],
    });
    db.prepare('UPDATE sessions SET updated_at = ?').run(day(3, 11, 55));

    const [chat] = liveSessions(db, now, todayStart);
    assert.equal(chat.today.tokens, 500);
    assert.equal(chat.today.messages, 3);
    assert.deepEqual(chat.today.models, ['claude-opus-5-5']);
    assert.equal(chat.grandTotal, 1_000_500, 'the session total is still there');
    assert.equal(chat.activity, 'working');
  });

  test('history first read today is filed on the day it was written', () => {
    // An extension sees an old chat for the first time when it is reopened,
    // and reports its history today with the time each hour of replies was written.
    const db = openTestDatabase();
    const now = Date.parse(day(3, 12));
    addDevice(db, ADA, 'ada-pc', 'Ada', new Date(now - 30_000).toISOString());
    send(db, ADA, 'session.start', day(3, 11), { sessionId: 'chat', startedAt: day(0) });
    send(db, ADA, 'usage.delta', day(3, 11, 1), {
      sessionId: 'chat',
      totals: { inputTokens: 77_000_000 },
      messageCount: 400,
      deltaModels: ['claude-opus-5'],
      occurredAt: day(0, 16),
    });
    send(db, ADA, 'usage.delta', day(3, 11, 1), {
      sessionId: 'chat',
      totals: { inputTokens: 900 },
      messageCount: 2,
      deltaModels: ['claude-opus-5-5'],
      occurredAt: day(3, 11),
    });

    const [chat] = liveSessions(db, now, day(3, 0));
    assert.equal(chat.today.tokens, 900);
    assert.equal(chat.today.messages, 2);
    assert.deepEqual(chat.today.models, ['claude-opus-5-5']);
    assert.equal(chat.grandTotal, 77_000_900);

    const week = periodUsage(db, WEEK);
    assert.equal(week.team[0].tokens, 77_000_000);
    assert.equal(week.team[3].tokens, 900);
  });

  test('a reply time in the future is not trusted', () => {
    const db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada');
    send(db, ADA, 'usage.delta', day(1, 10), {
      sessionId: 'x',
      totals: { inputTokens: 10 },
      messageCount: 1,
      occurredAt: day(5),
    });
    assert.equal(periodUsage(db, WEEK).team[1].tokens, 10);
  });

  test('a reopened chat with nothing new today shows zero today', () => {
    const db = openTestDatabase();
    const now = Date.parse(day(3, 12));
    addDevice(db, ADA, 'ada-pc', 'Ada', new Date(now - 30_000).toISOString());
    send(db, ADA, 'usage.delta', day(0), {
      sessionId: 'chat',
      totals: { outputTokens: 900 },
      messageCount: 9,
    });
    send(db, ADA, 'session.start', day(3, 11, 58), { sessionId: 'chat', startedAt: day(0) });
    db.prepare('UPDATE sessions SET updated_at = ?').run(day(3, 11, 58));

    const [chat] = liveSessions(db, now, day(3, 0));
    assert.equal(chat.today.tokens, null);
    assert.equal(chat.today.messages, 0);
    assert.equal(chat.activity, 'working', 'just reopened counts as activity');
  });

  test('a session open with no activity for a while is idle, and listed after working ones', () => {
    const db = openTestDatabase();
    const now = Date.parse(day(3, 12));
    addDevice(db, ADA, 'ada-pc', 'Ada', new Date(now - 30_000).toISOString());
    send(db, ADA, 'usage.delta', day(3, 9), {
      sessionId: 'quiet',
      totals: { inputTokens: 99_999 },
    });
    send(db, ADA, 'usage.delta', day(3, 11, 59), { sessionId: 'busy', totals: { inputTokens: 1 } });
    db.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = 'quiet'").run(day(3, 9));
    db.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = 'busy'").run(day(3, 11, 59));

    const live = liveSessions(db, now, day(3, 0));
    assert.deepEqual(
      live.map((s) => [s.sessionId, s.activity]),
      [
        ['busy', 'working'],
        ['quiet', 'idle'],
      ],
    );
  });
});

describe('usage slots from the PC', () => {
  const slot = (start, tokens, messages, models = ['claude-opus-5-5']) => ({
    start,
    lastAt: start,
    totals: { inputTokens: tokens },
    messages,
    models,
  });

  test('history misfiled on today is moved to the days it happened', () => {
    const db = openTestDatabase();
    const now = Date.parse(day(6, 12));
    addDevice(db, ADA, 'ada-pc', 'Ada', new Date(now - 30_000).toISOString());
    // An older extension read a reopened chat for the first time today and
    // reported its whole history as today's.
    send(db, ADA, 'session.start', day(6, 9), { sessionId: 'chat', startedAt: day(3, 18) });
    send(db, ADA, 'usage.delta', day(6, 9, 1), {
      sessionId: 'chat',
      totals: { inputTokens: 77_000_000 },
      messageCount: 280,
    });
    assert.equal(liveSessions(db, now, day(6, 0))[0].today.tokens, 77_000_000);

    // The upgraded extension reports the exact slots.
    const slots = [slot(day(3, 18), 70_000_000, 250), slot(day(3, 18, 15), 7_000_000, 30)];
    send(db, ADA, 'usage.slots', day(6, 10), {
      sessionId: 'chat',
      firstAt: day(3, 18),
      lastAt: day(3, 18, 20),
      slots,
    });

    const [chat] = liveSessions(db, now, day(6, 0));
    assert.equal(chat.today.tokens, null, 'nothing new today');
    assert.equal(chat.today.messages, 0);
    assert.equal(chat.grandTotal, 77_000_000);
    const week = periodUsage(db, WEEK);
    assert.equal(week.team[3].tokens, 77_000_000);
    assert.equal(week.team[6].tokens, null);
    assert.equal(week.messages, 280);

    // Sending the same slots again changes nothing.
    send(db, ADA, 'usage.slots', day(6, 11), { sessionId: 'chat', slots });
    assert.equal(periodUsage(db, WEEK).total, 77_000_000);
  });

  test('a slot is replaced, not added to, as it fills up', () => {
    const db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada');
    send(db, ADA, 'usage.slots', day(1, 10, 5), {
      sessionId: 's',
      slots: [slot(day(1, 10), 100, 1)],
    });
    send(db, ADA, 'usage.slots', day(1, 10, 9), {
      sessionId: 's',
      slots: [slot(day(1, 10), 250, 3)],
    });
    const week = periodUsage(db, WEEK);
    assert.equal(week.team[1].tokens, 250);
    assert.equal(week.messages, 3);
    const row = db.prepare('SELECT input_tokens, message_count FROM sessions').get();
    assert.deepEqual({ ...row }, { input_tokens: 250, message_count: 3 });
  });

  test('a chat known only from history is recorded as finished, not live', () => {
    const db = openTestDatabase();
    const now = Date.parse(day(6, 12));
    addDevice(db, ADA, 'ada-pc', 'Ada', new Date(now - 30_000).toISOString());
    send(db, ADA, 'usage.slots', day(6, 11), {
      sessionId: 'old',
      project: '/home/ada/clients/shop/',
      firstAt: day(0, 9),
      lastAt: day(0, 9, 40),
      slots: [slot(day(0, 9), 500, 4), slot(day(0, 9, 30), 300, 2)],
    });
    assert.equal(liveSessions(db, now, day(6, 0)).length, 0);
    const row = db.prepare('SELECT state, workspace, started_at FROM sessions').get();
    assert.deepEqual({ ...row }, { state: 'ended', workspace: 'shop', started_at: day(0, 9) });
    assert.equal(periodUsage(db, WEEK).team[0].tokens, 800);
    // A path is cut down to its last part: only the name is kept.
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM sessions').all()).includes('/home/ada'));
  });

  test("a PC cannot write slots into another PC's session", () => {
    const db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada');
    addDevice(db, BOB, 'bob-pc', 'Bob');
    send(db, ADA, 'session.start', day(1), { sessionId: 'mine', startedAt: day(1) });
    const result = send(db, BOB, 'usage.slots', day(1, 1), {
      sessionId: 'mine',
      slots: [slot(day(1), 999, 1)],
    });
    assert.notEqual(result, 'applied');
    assert.equal(periodUsage(db, WEEK).total, null);
  });

  test('slots dated in the future are ignored', () => {
    const db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada');
    send(db, ADA, 'usage.slots', day(1), { sessionId: 's', slots: [slot(day(4), 10, 1)] });
    assert.equal(periodUsage(db, WEEK).total, null);
  });
});

describe('usage by model', () => {
  test('a row belongs to its one model; several models are mixed, none unknown', () => {
    assert.equal(rowModel('["claude-opus-5-5"]'), 'claude-opus-5-5');
    assert.equal(rowModel('["claude-opus-5-5","<synthetic>"]'), 'claude-opus-5-5');
    assert.equal(rowModel('["claude-opus-5-5","claude-fable-5-2"]'), 'mixed');
    assert.equal(rowModel(null), 'unknown');
    assert.equal(rowModel('not json'), 'unknown');
  });

  test('each developer and the team get tokens per model', () => {
    const db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada');
    addDevice(db, BOB, 'bob-pc', 'Bob');
    const slot = (start, tokens, models) => ({
      start,
      lastAt: start,
      totals: { inputTokens: tokens },
      messages: 1,
      models,
    });
    send(db, ADA, 'usage.slots', day(1, 12), {
      sessionId: 'a',
      slots: [
        slot(day(1, 9), 700, ['claude-opus-5-5']),
        slot(day(1, 10), 200, ['claude-fable-5-2']),
        slot(day(1, 11), 100, ['claude-opus-5-5']),
      ],
    });
    send(db, BOB, 'usage.slots', day(2, 12), {
      sessionId: 'b',
      slots: [slot(day(2, 9), 50, ['claude-fable-5-2', 'claude-opus-5-5'])],
    });

    const week = periodUsage(db, WEEK);
    const ada = week.developers.find((p) => p.developer === 'Ada');
    assert.deepEqual(ada.models, [
      { model: 'claude-opus-5-5', tokens: 800, messages: 2 },
      { model: 'claude-fable-5-2', tokens: 200, messages: 1 },
    ]);
    const bob = week.developers.find((p) => p.developer === 'Bob');
    assert.deepEqual(bob.models, [{ model: 'mixed', tokens: 50, messages: 1 }]);
    assert.deepEqual(
      week.models.map((m) => [m.model, m.tokens]),
      [
        ['claude-opus-5-5', 800],
        ['claude-fable-5-2', 200],
        ['mixed', 50],
      ],
    );
  });
});

describe('usage by project', () => {
  test('tokens per developer and project, all time and this week', () => {
    const db = openTestDatabase();
    addDevice(db, ADA, 'ada-pc', 'Ada');
    addDevice(db, BOB, 'bob-pc', 'Bob');
    const slot = (start, tokens) => ({ start, lastAt: start, totals: { inputTokens: tokens }, messages: 1, models: [] });
    // Ada: "shop" last week and this week, "api" this week, one chat with no project.
    send(db, ADA, 'usage.slots', day(3), { sessionId: 'a1', project: 'shop', slots: [slot(day(-3), 100)] });
    send(db, ADA, 'usage.slots', day(3), { sessionId: 'a2', project: '/home/ada/code/shop', slots: [slot(day(1), 40)] });
    send(db, ADA, 'usage.slots', day(3), { sessionId: 'a3', project: 'api', slots: [slot(day(2), 7)] });
    send(db, ADA, 'usage.slots', day(3), { sessionId: 'a4', slots: [slot(day(2), 5)] });
    send(db, BOB, 'usage.slots', day(3), { sessionId: 'b1', project: 'shop', slots: [slot(day(2), 1000)] });

    const rows = usageByProject(db, WEEK[0]);
    const ada = Object.fromEntries(rows.filter((r) => r.developer === 'Ada').map((r) => [r.project, r]));
    assert.deepEqual(Object.keys(ada).sort(), ['api', 'null', 'shop']);
    assert.equal(ada.shop.total, 140);
    assert.equal(ada.shop.week, 40);
    assert.equal(ada.shop.chats, 2);
    assert.equal(ada.api.week, 7);
    assert.equal(ada.null.total, 5);
    assert.equal(rows.find((r) => r.developer === 'Bob').total, 1000, "Bob's shop is his own");
  });
});
