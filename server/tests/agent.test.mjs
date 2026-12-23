import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDatabase } from '../src/db.mjs';
import { createServer } from '../src/index.mjs';
import { RateLimiter } from '../src/auth.mjs';

/** The /api/v1 device API the desktop agent speaks. */

const PC = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
let server;
let base;
let db;

before(async () => {
  db = openTestDatabase();
  const config = {
    basePath: '/api',
    adminPassword: 'admin-password-123',
    enrollmentToken: '',
    requireApproval: false,
    trustProxy: false,
    updatesDir: '/nonexistent',
  };
  server = createServer({ db, config, limiter: new RateLimiter(1000, 60_000), quiet: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

async function call(method, path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

const registration = {
  deviceId: PC,
  deviceName: 'ada-laptop',
  developerName: 'Ada',
  hostname: 'ada-laptop',
  platform: 'linux',
  osRelease: 'Ubuntu 24.04.1 LTS',
  arch: 'x64',
  agentVersion: '0.1.0',
  claudeCodeVersion: '2.1.346',
};

let token;

describe('agent device API', () => {
  test('registering marks the PC as an agent and returns a token', async () => {
    const res = await call('POST', '/api/v1/devices/register', registration);
    assert.equal(res.body.status, 'approved');
    token = res.body.deviceToken;
    assert.ok(token);
    const row = db.prepare('SELECT client_kind, agent_version FROM devices').get();
    assert.deepEqual({ ...row }, { client_kind: 'agent', agent_version: '0.1.0' });
  });

  test('a heartbeat stores PC health and returns the policy', async () => {
    const res = await call(
      'POST',
      '/api/v1/devices/heartbeat',
      {
        deviceId: PC,
        agentVersion: '0.1.1',
        claudeCodeVersion: '2.1.350',
        hookStatus: 'ok',
        loggedIn: true,
        lastCollectedAt: '2026-11-17T09:00:00.000Z',
        queuedEvents: 3,
        droppedEvents: 0,
        paused: false,
      },
      token,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.policy, { paused: false, message: '', updatedAt: null });
    assert.deepEqual(res.body.commands, []);
    const row = db.prepare('SELECT * FROM devices').get();
    assert.equal(row.agent_version, '0.1.1');
    assert.equal(row.hook_status, 'ok');
    assert.equal(row.logged_in, 1);
    assert.equal(row.queued_events, 3);
  });

  test('a removed hook is recorded in the audit log', async () => {
    await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC, hookStatus: 'removed' }, token);
    const row = db.prepare("SELECT * FROM audit WHERE action = 'hook.removed'").get();
    assert.equal(row.target, 'ada-laptop');
    assert.equal(row.result, 'failed');
  });

  test('names changed in the PC\'s setup reach the server, with an audit line', async () => {
    // The same names: nothing changes, nothing is logged.
    await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC, pcName: 'ada-laptop', developerName: 'Ada' }, token);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'device.rename'").get().n, 0);

    await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC, pcName: 'ada-desk', developerName: 'Ada Lovelace' }, token);
    let row = db.prepare('SELECT device_name, developer_name FROM devices WHERE device_id = ?').get(PC);
    assert.deepEqual({ ...row }, { device_name: 'ada-desk', developer_name: 'Ada Lovelace' });
    const logged = db.prepare("SELECT * FROM audit WHERE action = 'device.rename'").get();
    assert.equal(logged.detail, 'ada-laptop / Ada → ada-desk / Ada Lovelace');

    // An older agent sends no names: they are kept. So are empty ones.
    await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC, pcName: ' ', developerName: '' }, token);
    await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC }, token);
    row = db.prepare('SELECT device_name, developer_name FROM devices WHERE device_id = ?').get(PC);
    assert.deepEqual({ ...row }, { device_name: 'ada-desk', developer_name: 'Ada Lovelace' });

    // Back to the names the rest of these tests use.
    await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC, pcName: 'ada-laptop', developerName: 'Ada' }, token);
  });

  test('the policy follows the developer, case-insensitively', async () => {
    db.prepare(
      `INSERT INTO developer_policy (developer_key, developer_name, paused, message, updated_at, updated_by)
       VALUES ('ada', 'Ada', 1, 'Budget review', '2026-11-17T10:00:00.000Z', 'admin')`,
    ).run();
    const res = await call('GET', `/api/v1/devices/policy?deviceId=${PC}`, null, token);
    assert.equal(res.body.paused, true);
    assert.equal(res.body.message, 'Budget review');
  });

  test('commands are delivered until completed, and the result updates the audit row', async () => {
    const auditId = db
      .prepare(
        `INSERT INTO audit (at, actor, action, device_id, detail, target, result)
         VALUES ('t', 'admin', 'device.logout', ?, '', 'ada-laptop', 'pending')`,
      )
      .run(PC).lastInsertRowid;
    const id = db
      .prepare(
        `INSERT INTO device_commands (device_id, kind, created_at, created_by, audit_id)
         VALUES (?, 'logout', 't', 'admin', ?)`,
      )
      .run(PC, auditId).lastInsertRowid;

    const first = await call('GET', `/api/v1/devices/policy?deviceId=${PC}`, null, token);
    assert.deepEqual(first.body.commands.map((c) => c.kind), ['logout']);
    const again = await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC }, token);
    assert.equal(again.body.commands.length, 1, 'still pending until the PC answers');

    const done = await call(
      'POST',
      `/api/v1/devices/commands/${id}/result`,
      { deviceId: PC, ok: true, detail: 'logged out via the claude CLI' },
      token,
    );
    assert.equal(done.status, 200);
    const audit = db.prepare('SELECT result, detail FROM audit WHERE id = ?').get(auditId);
    assert.deepEqual({ ...audit }, { result: 'ok', detail: 'logged out via the claude CLI' });
    const after = await call('GET', `/api/v1/devices/policy?deviceId=${PC}`, null, token);
    assert.deepEqual(after.body.commands, []);
  });

  test('events go through the same idempotent ingest', async () => {
    const event = {
      eventId: 'agent-ev-1',
      kind: 'usage.slots',
      createdAt: '2026-11-17T09:20:00.000Z',
      payload: {
        sessionId: 'chat-1',
        project: 'billing',
        slots: [
          {
            start: '2026-11-17T09:00:00.000Z',
            lastAt: '2026-11-17T09:05:00.000Z',
            totals: { inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 3, cacheReadInputTokens: 4 },
            messages: 1,
            models: { 'claude-opus-5-5': 1 },
          },
        ],
      },
    };
    const res = await call('POST', '/api/v1/devices/events', { deviceId: PC, events: [event] }, token);
    assert.equal(res.body.accepted, 1);
    const again = await call('POST', '/api/v1/devices/events', { deviceId: PC, events: [event] }, token);
    assert.deepEqual(again.body.duplicates, ['agent-ev-1']);
  });

  test('a self link is a one-time path for the developer view', async () => {
    const res = await call('POST', '/api/v1/devices/self-link', { deviceId: PC }, token);
    assert.match(res.body.path, /^\/auth\/self\?t=[\w-]+$/);
  });

  test('a wrong token is refused with a hint to register again', async () => {
    const res = await call('POST', '/api/v1/devices/heartbeat', { deviceId: PC }, 'wrong');
    assert.equal(res.status, 401);
    assert.equal(res.body.action, 'reregister');
  });

  test('the agent API does not answer legacy paths and vice versa', async () => {
    assert.equal((await call('GET', '/api/v1/devices/nope', null, token)).status, 404);
  });
});
