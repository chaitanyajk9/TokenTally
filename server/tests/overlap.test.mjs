import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDatabase } from '../src/db.mjs';
import { applyBatch, applyEvent } from '../src/ingest.mjs';
import { periodUsage, usageByDeveloper } from '../src/queries.mjs';

/**
 * One PC, two reporters during rollout: the predecessor VS Code extension
 * (its own random device id) and the TokenTally agent (a hashed device id).
 * Both read the same transcript. Whatever order their reports arrive in, the
 * session must be counted exactly once.
 */

const EXT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ELSEWHERE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const T = (h, m = 0) => new Date(Date.UTC(2026, 10, 17, h, m)).toISOString();
const WEEK = Array.from({ length: 8 }, (_, i) => new Date(Date.UTC(2026, 10, 17 + i)).toISOString());
const NOW = T(23);

function setup() {
  const db = openTestDatabase();
  const add = (id, kind, host) =>
    db
      .prepare(
        `INSERT INTO devices (device_id, device_name, developer_name, hostname, status, first_seen_at, client_kind)
         VALUES (?, ?, 'Ada', ?, 'approved', ?, ?)`,
      )
      .run(id, `${kind}-${host}`, host, T(0), kind);
  add(EXT, 'extension', 'Ada-PC');
  add(AGENT, 'agent', 'ada-pc'); // hostnames compare without case
  add(ELSEWHERE, 'agent', 'other-pc');
  return db;
}

const totals = (input, output) => ({
  inputTokens: input,
  outputTokens: output,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
});

/** The extension's view of the transcript (no subagents): 2 slots, 150 tokens. */
const extSlots = (id = 'x-slots') => ({
  eventId: id,
  kind: 'usage.slots',
  payload: {
    sessionId: 'chat',
    workspace: 'billing',
    slots: [
      { start: T(9), lastAt: T(9, 5), totals: totals(10, 90), messages: 2, models: ['claude-opus-5-5'] },
      { start: T(9, 15), lastAt: T(9, 20), totals: totals(5, 45), messages: 1, models: ['claude-opus-5-5'] },
    ],
  },
});

/** The agent's view: the same slots plus a subagent's usage in the first. */
const agentSlots = (id = 'a-slots') => ({
  eventId: id,
  kind: 'usage.slots',
  payload: {
    sessionId: 'chat',
    project: 'billing',
    slots: [
      { start: T(9), lastAt: T(9, 5), totals: totals(30, 170), messages: 4, models: { 'claude-opus-5-5': 4 } },
      { start: T(9, 15), lastAt: T(9, 20), totals: totals(5, 45), messages: 1, models: { 'claude-opus-5-5': 1 } },
    ],
  },
});
const AGENT_TOTAL = 30 + 170 + 5 + 45;

const legacy = (id, kind, payload) => ({ eventId: id, kind, createdAt: T(9, 30), payload: { sessionId: 'chat', ...payload } });

function figures(db) {
  return {
    week: periodUsage(db, WEEK).total,
    replies: periodUsage(db, WEEK).messages,
    allTime: usageByDeveloper(db)[0]?.grandTotal ?? null,
    owner: db.prepare("SELECT device_id FROM sessions WHERE session_id = 'chat'").get()?.device_id,
  };
}

describe('extension and agent on the same PC', () => {
  let db;
  beforeEach(() => {
    db = setup();
  });

  test('extension first, then the agent: the agent takes over and replaces, not adds', () => {
    applyEvent(db, EXT, extSlots(), NOW);
    assert.equal(figures(db).week, 150);

    assert.equal(applyEvent(db, AGENT, agentSlots(), NOW), 'applied');
    assert.deepEqual(figures(db), {
      week: AGENT_TOTAL,
      replies: 5,
      allTime: AGENT_TOTAL,
      owner: AGENT,
    });
  });

  test('after takeover, every kind of extension report is acknowledged and ignored', () => {
    applyEvent(db, EXT, extSlots(), NOW);
    applyEvent(db, AGENT, agentSlots(), NOW);

    const outcome = applyBatch(db, EXT, [
      extSlots('x-slots-2'),
      legacy('x-start', 'session.start', { startedAt: T(9) }),
      legacy('x-delta', 'usage.delta', { totals: totals(999, 999), messageCount: 9, occurredAt: T(9, 30) }),
      legacy('x-end', 'session.end', { totals: totals(5000, 5000), messageCount: 50, state: 'ended' }),
    ]);
    assert.equal(outcome.accepted, 4, 'accepted so the extension stops retrying');
    assert.deepEqual(outcome.rejected, []);
    assert.equal(figures(db).week, AGENT_TOTAL);
    assert.equal(figures(db).allTime, AGENT_TOTAL);
    assert.equal(figures(db).owner, AGENT);
  });

  test('agent first, then the extension: the extension changes nothing', () => {
    applyEvent(db, AGENT, agentSlots(), NOW);
    applyEvent(db, EXT, extSlots(), NOW);
    applyEvent(db, EXT, legacy('x-end', 'session.end', { totals: totals(1, 1), messageCount: 1 }), NOW);
    assert.equal(figures(db).week, AGENT_TOTAL);
    assert.equal(figures(db).allTime, AGENT_TOTAL);
    assert.equal(figures(db).owner, AGENT);
  });

  test('an extension that only sent deltas (ledger) is replaced by the agent slots', () => {
    applyEvent(db, EXT, legacy('x-start', 'session.start', { startedAt: T(9), workspace: 'billing' }), NOW);
    applyEvent(
      db,
      EXT,
      legacy('x-delta', 'usage.delta', { totals: totals(15, 135), messageCount: 3, occurredAt: T(9, 10) }),
      NOW,
    );
    assert.equal(figures(db).week, 150);
    applyEvent(db, AGENT, agentSlots(), NOW);
    assert.equal(figures(db).week, AGENT_TOTAL, 'ledger rows no longer count once slots exist');
  });

  test('interleaved retries of both reporters still count once', () => {
    for (let i = 0; i < 3; i += 1) {
      applyBatch(db, EXT, [extSlots()]);
      applyBatch(db, AGENT, [agentSlots()]);
      applyBatch(db, AGENT, [agentSlots(`a-slots-resend-${i}`)]);
    }
    assert.equal(figures(db).week, AGENT_TOTAL);
  });

  test('an agent on a different PC cannot take a session over', () => {
    applyEvent(db, EXT, extSlots(), NOW);
    assert.equal(applyEvent(db, ELSEWHERE, agentSlots(), NOW), 'rejected');
    assert.equal(figures(db).week, 150);
    assert.equal(figures(db).owner, EXT);
  });

  test('one agent cannot write into another agent session', () => {
    applyEvent(db, AGENT, agentSlots(), NOW);
    assert.equal(applyEvent(db, ELSEWHERE, agentSlots('other'), NOW), 'rejected');
    assert.equal(figures(db).owner, AGENT);
  });
});

describe('a project name sent on its own (no slots)', () => {
  const nameOnly = (id, project) => ({ eventId: id, kind: 'usage.slots', payload: { sessionId: 'chat', project, slots: [] } });
  const project = (db) => db.prepare("SELECT workspace FROM sessions WHERE session_id = 'chat'").get()?.workspace;

  test("names the agent's own chat and keeps its figures", () => {
    const db = setup();
    const own = agentSlots();
    delete own.payload.project;
    applyEvent(db, AGENT, own, NOW);
    assert.equal(project(db), null);
    assert.equal(applyEvent(db, AGENT, nameOnly('n1', '/home/ada/shop'), NOW), 'applied');
    assert.equal(project(db), 'shop');
    assert.equal(figures(db).allTime, AGENT_TOTAL);
  });

  test("never takes over the extension's chat, so its figures stay", () => {
    const db = setup();
    applyEvent(db, EXT, extSlots(), NOW);
    applyEvent(db, AGENT, nameOnly('n2', 'shop'), NOW);
    assert.equal(figures(db).owner, EXT);
    assert.equal(figures(db).allTime, 150);
  });

  test('does not create a chat the server never saw', () => {
    const db = setup();
    applyEvent(db, AGENT, nameOnly('n3', 'shop'), NOW);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  });
});
