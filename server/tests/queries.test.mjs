import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDatabase } from '../src/db.mjs';
import { applyEvent } from '../src/ingest.mjs';
import { listSessions, overview, usageByDeveloper, isEmptySession } from '../src/queries.mjs';

const DEVICE = '33333333-3333-4333-8333-333333333333';

describe('empty sessions in the dashboard', () => {
  let db;

  beforeEach(() => {
    db = openTestDatabase();
    db.prepare(
      `INSERT INTO devices (device_id, device_name, developer_name, status, first_seen_at)
       VALUES (?, 'pc', 'Ada', 'approved', ?)`,
    ).run(DEVICE, new Date().toISOString());
  });

  const start = (id, at) =>
    applyEvent(db, DEVICE, {
      eventId: `${id}-start`,
      kind: 'session.start',
      payload: { sessionId: id, startedAt: at },
    });
  const end = (id, extra = {}) =>
    applyEvent(db, DEVICE, {
      eventId: `${id}-end`,
      kind: 'session.end',
      payload: {
        sessionId: id,
        endedAt: new Date().toISOString(),
        state: 'ended',
        totals: {},
        promptCount: 0,
        messageCount: 0,
        toolInvocationCount: 0,
        ...extra,
      },
    });

  /**
   * Claude Code opens and closes short-lived sessions without a prompt. They
   * made up 11 of 14 rows on the first real machine and buried the one
   * session with any usage.
   */
  test('a finished session with no activity is not listed or counted', () => {
    const now = new Date().toISOString();
    start('empty', now);
    end('empty');
    start('real', now);
    end('real', {
      promptCount: 2,
      messageCount: 5,
      totals: { outputTokens: 10 },
      tokensAvailable: true,
    });

    const listed = listSessions(db).map((s) => s.sessionId);
    assert.deepEqual(listed, ['real']);
    assert.equal(overview(db).allTime.sessionCount, 1);
    assert.equal(usageByDeveloper(db)[0].sessionCount, 1);
  });

  test('a running session is shown even before its first prompt', () => {
    start('just-opened', new Date().toISOString());
    assert.deepEqual(
      listSessions(db).map((s) => s.sessionId),
      ['just-opened'],
    );
    assert.equal(overview(db).activeSessionCount, 1);
  });

  test('a session without a recorded start shows when it was first seen', () => {
    applyEvent(db, DEVICE, {
      eventId: 'no-start',
      kind: 'usage.delta',
      payload: { sessionId: 'orphan', totals: { outputTokens: 5 }, messageCount: 1 },
    });
    const row = listSessions(db).find((s) => s.sessionId === 'orphan');
    assert.ok(row.startedAt, 'a time is shown rather than a blank');
  });

  test('isEmptySession only matches finished sessions with nothing in them', () => {
    const base = { promptCount: 0, messageCount: 0, toolCount: 0, grandTotal: null };
    assert.equal(isEmptySession({ ...base, state: 'ended' }), true);
    assert.equal(isEmptySession({ ...base, state: 'active' }), false);
    assert.equal(isEmptySession({ ...base, state: 'ended', promptCount: 1 }), false);
    assert.equal(isEmptySession({ ...base, state: 'ended', grandTotal: 10 }), false);
  });
});
