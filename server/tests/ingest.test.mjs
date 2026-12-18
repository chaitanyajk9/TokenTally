import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDatabase } from '../src/db.mjs';
import { applyBatch, applyEvent, APPLIED, DUPLICATE, REJECTED } from '../src/ingest.mjs';

const DEVICE = '11111111-1111-4111-8111-111111111111';

function seedDevice(db) {
  db.prepare(
    `INSERT INTO devices (device_id, device_name, developer_name, status, first_seen_at)
     VALUES (?, 'pc-1', 'Ada', 'approved', ?)`,
  ).run(DEVICE, new Date().toISOString());
}

function totals(partial = {}) {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheCreationInputTokens: null,
    cacheReadInputTokens: null,
    thinkingTokens: null,
    ...partial,
  };
}

function session(db, id = 's1') {
  return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id);
}

describe('event ingestion', () => {
  let db;

  beforeEach(() => {
    db = openTestDatabase();
    seedDevice(db);
  });

  test('records a session start', () => {
    const result = applyEvent(db, DEVICE, {
      eventId: 'e1',
      kind: 'session.start',
      createdAt: '2026-11-20T10:00:00.000Z',
      payload: {
        sessionId: 's1',
        startedAt: '2026-11-20T10:00:00.000Z',
        workspace: 'project',
        gitBranch: 'main',
        claudeCodeVersion: '2.1.199',
        recovered: false,
      },
    });
    assert.equal(result, APPLIED);
    const row = session(db);
    assert.equal(row.workspace, 'project', 'the project is recorded by name');
    assert.equal(row.git_branch, null, 'the git branch is not recorded');
    assert.equal(row.state, 'active');
    assert.equal(row.finalized, 0);
  });

  test('is idempotent: the same event id is applied once', () => {
    const event = {
      eventId: 'dup',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 100 }), messageCount: 1 },
    };
    assert.equal(applyEvent(db, DEVICE, event), APPLIED);
    assert.equal(applyEvent(db, DEVICE, event), DUPLICATE);
    assert.equal(session(db).output_tokens, 100);
    assert.equal(session(db).message_count, 1);
  });

  test('accumulates successive usage deltas', () => {
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: {
        sessionId: 's1',
        totals: totals({ inputTokens: 10, outputTokens: 100, cacheReadInputTokens: 1000 }),
        messageCount: 1,
        models: ['claude-opus-5-5'],
      },
    });
    applyEvent(db, DEVICE, {
      eventId: 'u2',
      kind: 'usage.delta',
      payload: {
        sessionId: 's1',
        totals: totals({ inputTokens: 5, outputTokens: 50, cacheReadInputTokens: 500 }),
        messageCount: 2,
        models: ['claude-opus-5-5'],
      },
    });
    const row = session(db);
    assert.equal(row.input_tokens, 15);
    assert.equal(row.output_tokens, 150);
    assert.equal(row.cache_read_tokens, 1500);
    assert.equal(row.message_count, 3);
    assert.deepEqual(JSON.parse(row.models), ['claude-opus-5-5']);
  });

  /**
   * The central correctness property of the server. `usage.delta` is
   * incremental; `session.end` is cumulative and already includes every delta.
   * Adding both would roughly double every figure.
   */
  test('session.end overwrites rather than adds to accumulated deltas', () => {
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: {
        sessionId: 's1',
        totals: totals({ inputTokens: 10, outputTokens: 100 }),
        messageCount: 1,
      },
    });
    applyEvent(db, DEVICE, {
      eventId: 'u2',
      kind: 'usage.delta',
      payload: {
        sessionId: 's1',
        totals: totals({ inputTokens: 5, outputTokens: 50 }),
        messageCount: 1,
      },
    });
    assert.equal(session(db).output_tokens, 150);

    // The extension's session.end carries the session's cumulative totals.
    applyEvent(db, DEVICE, {
      eventId: 'end',
      kind: 'session.end',
      payload: {
        sessionId: 's1',
        endedAt: '2026-11-20T11:00:00.000Z',
        endReason: 'session-end-hook',
        state: 'ended',
        durationMs: 3_600_000,
        promptCount: 4,
        messageCount: 2,
        toolInvocationCount: 7,
        totals: totals({ inputTokens: 15, outputTokens: 150 }),
        tokensAvailable: true,
        costUsd: 0.42,
      },
    });

    const row = session(db);
    // 150, not 300.
    assert.equal(row.output_tokens, 150);
    assert.equal(row.input_tokens, 15);
    assert.equal(row.message_count, 2);
    assert.equal(row.prompt_count, 4);
    assert.equal(row.tool_count, 7);
    assert.equal(row.finalized, 1);
    assert.equal(row.end_reason, 'session-end-hook');
    assert.ok(Math.abs(row.cost_usd - 0.42) < 1e-9);
  });

  test('ignores a usage delta that arrives after the session was finalised', () => {
    applyEvent(db, DEVICE, {
      eventId: 'end',
      kind: 'session.end',
      payload: {
        sessionId: 's1',
        totals: totals({ outputTokens: 500 }),
        messageCount: 5,
        tokensAvailable: true,
      },
    });
    assert.equal(session(db).output_tokens, 500);

    // A late retry must not inflate the authoritative figure.
    const result = applyEvent(db, DEVICE, {
      eventId: 'late',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 999 }), messageCount: 9 },
    });
    assert.equal(result, APPLIED);
    assert.equal(session(db).output_tokens, 500);
    assert.equal(session(db).message_count, 5);
  });

  test('a late session.start does not reset accumulated usage', () => {
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 77 }), messageCount: 1 },
    });
    applyEvent(db, DEVICE, {
      eventId: 'start-late',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: '2026-11-20T09:00:00.000Z', workspace: 'project' },
    });
    const row = session(db);
    assert.equal(row.output_tokens, 77);
    assert.equal(row.message_count, 1);
  });

  test('preserves the difference between an unreported metric and a reported zero', () => {
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: {
        sessionId: 's1',
        totals: totals({ inputTokens: 0, outputTokens: 5 }),
        messageCount: 1,
      },
    });
    const row = session(db);
    assert.equal(row.input_tokens, 0, 'a reported zero stays zero');
    assert.equal(row.output_tokens, 5);
    assert.equal(row.cache_read_tokens, null, 'an unreported metric stays NULL, not 0');
    assert.equal(row.thinking_tokens, null);
  });

  test('adding to a null metric yields the added value, not NaN', () => {
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 10 }), messageCount: 1 },
    });
    applyEvent(db, DEVICE, {
      eventId: 'u2',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ inputTokens: 3 }), messageCount: 1 },
    });
    const row = session(db);
    assert.equal(row.input_tokens, 3);
    assert.equal(row.output_tokens, 10);
  });

  test('merges model names across events without duplicating', () => {
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals(), messageCount: 1, models: ['claude-opus-5-5'] },
    });
    applyEvent(db, DEVICE, {
      eventId: 'u2',
      kind: 'usage.delta',
      payload: {
        sessionId: 's1',
        totals: totals(),
        messageCount: 1,
        models: ['claude-opus-5-5', 'claude-haiku-5-5'],
      },
    });
    assert.deepEqual(JSON.parse(session(db).models).sort(), [
      'claude-haiku-5-5',
      'claude-opus-5-5',
    ]);
  });

  test('rejects an event with no id or kind, so it is not retried forever', () => {
    assert.equal(applyEvent(db, DEVICE, { kind: 'usage.delta', payload: {} }), REJECTED);
    assert.equal(applyEvent(db, DEVICE, { eventId: 'x', payload: {} }), REJECTED);
    assert.equal(
      applyEvent(db, DEVICE, { eventId: 'y', kind: 'usage.delta', payload: {} }),
      REJECTED,
      'a payload with no sessionId cannot be attributed',
    );
  });

  test('records an unknown event kind without applying it', () => {
    const result = applyEvent(db, DEVICE, {
      eventId: 'future',
      kind: 'something.new',
      payload: { sessionId: 's1' },
    });
    assert.equal(result, APPLIED);
    assert.equal(session(db), undefined, 'no session was fabricated');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM events').get().c, 1);
  });

  test('applies a batch and reports per-event outcomes', () => {
    const outcome = applyBatch(db, DEVICE, [
      { eventId: 'a', kind: 'session.start', payload: { sessionId: 's1', startedAt: 'x' } },
      {
        eventId: 'b',
        kind: 'usage.delta',
        payload: { sessionId: 's1', totals: totals({ outputTokens: 5 }), messageCount: 1 },
      },
      { eventId: 'a', kind: 'session.start', payload: { sessionId: 's1' } },
      { eventId: 'bad', kind: 'usage.delta', payload: {} },
    ]);
    assert.equal(outcome.accepted, 2);
    assert.deepEqual(outcome.duplicates, ['a']);
    assert.deepEqual(outcome.rejected, ['bad']);
  });

  test('updates the device last-event timestamp', () => {
    applyEvent(db, DEVICE, {
      eventId: 'e1',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: 'x' },
    });
    const device = db.prepare('SELECT last_event_at FROM devices WHERE device_id = ?').get(DEVICE);
    assert.ok(device.last_event_at, 'last_event_at was set');
  });
});

describe('resumed sessions', () => {
  let db;

  beforeEach(() => {
    db = openTestDatabase();
    seedDevice(db);
  });

  /**
   * Claude Code resumes a session under the same id. Before this was handled
   * the server kept the session finished and ignored every delta after it,
   * which froze that developer's figures mid-session.
   */
  test('a session.start reopens a finalised session and later usage counts', () => {
    applyEvent(db, DEVICE, {
      eventId: 'start',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: '2026-11-20T10:00:00.000Z' },
    });
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 100 }), messageCount: 1 },
    });
    applyEvent(db, DEVICE, {
      eventId: 'end',
      kind: 'session.end',
      payload: {
        sessionId: 's1',
        endedAt: '2026-11-20T10:30:00.000Z',
        state: 'ended',
        totals: totals({ outputTokens: 100 }),
        messageCount: 1,
        tokensAvailable: true,
      },
    });
    assert.equal(session(db).finalized, 1);

    applyEvent(db, DEVICE, {
      eventId: 'resume',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: '2026-11-20T10:00:00.000Z' },
    });
    let row = session(db);
    assert.equal(row.finalized, 0);
    assert.equal(row.state, 'active');
    assert.equal(row.ended_at, null);
    assert.equal(row.end_reason, null);

    applyEvent(db, DEVICE, {
      eventId: 'u2',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 40 }), messageCount: 1 },
    });
    row = session(db);
    assert.equal(row.output_tokens, 140, 'usage after the resume is added');
    assert.equal(row.message_count, 2);
  });

  test('announcing a session again keeps its earliest start time', () => {
    applyEvent(db, DEVICE, {
      eventId: 'a',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: '2026-11-20T10:00:00.000Z' },
    });
    applyEvent(db, DEVICE, {
      eventId: 'b',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: '2026-11-21T09:00:00.000Z' },
    });
    assert.equal(session(db).started_at, '2026-11-20T10:00:00.000Z');
  });

  test('a start time arrives even if the first announcement had none', () => {
    applyEvent(db, DEVICE, {
      eventId: 'a',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 1 }), messageCount: 1 },
    });
    assert.equal(session(db).started_at, null);
    applyEvent(db, DEVICE, {
      eventId: 'b',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: '2026-11-20T10:00:00.000Z' },
    });
    assert.equal(session(db).started_at, '2026-11-20T10:00:00.000Z');
  });

  test('a replayed announcement does not reset usage', () => {
    applyEvent(db, DEVICE, {
      eventId: 'u1',
      kind: 'usage.delta',
      payload: { sessionId: 's1', totals: totals({ outputTokens: 77 }), messageCount: 3 },
    });
    applyEvent(db, DEVICE, {
      eventId: 'again',
      kind: 'session.start',
      payload: { sessionId: 's1', startedAt: '2026-11-20T10:00:00.000Z' },
    });
    assert.equal(session(db).output_tokens, 77);
    assert.equal(session(db).message_count, 3);
  });
});
