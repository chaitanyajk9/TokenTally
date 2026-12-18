import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDatabase } from '../src/db.mjs';
import { createServer } from '../src/index.mjs';
import { RateLimiter } from '../src/auth.mjs';

const DEVICE = '22222222-2222-4222-8222-222222222222';
const ADMIN_PASSWORD = 'admin-password-123';

let server;
let base;
let db;
let config;

const VIEWER_PASSWORD = 'viewer-password-456';

/** Headers of a logged-in admin: cookie, CSRF token and a same-origin Origin. */
let adminHeader = {};

async function login(password) {
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ password }),
  });
  const body = await res.json();
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  return {
    status: res.status,
    body,
    headers: { cookie, 'x-csrf-token': body.csrfToken ?? '', origin: base },
  };
}

async function startServer(overrides = {}) {
  db = openTestDatabase();
  config = {
    port: 0,
    host: '127.0.0.1',
    basePath: '/api',
    adminPassword: ADMIN_PASSWORD,
    viewerPassword: VIEWER_PASSWORD,
    enrollmentToken: '',
    requireApproval: true,
    trustProxy: false,
    updatesDir: '/nonexistent-updates',
    ...overrides,
  };
  const ctx = { db, config, limiter: new RateLimiter(1000, 60_000), quiet: true };
  server = createServer(ctx);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  adminHeader = (await login(ADMIN_PASSWORD)).headers;
}

function stopServer() {
  return new Promise((resolve) => (server ? server.close(resolve) : resolve()));
}

async function post(path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

async function get(path, headers = {}) {
  const res = await fetch(`${base}${path}`, { headers, redirect: 'manual' });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed, raw: text };
}


function registrationBody(overrides = {}) {
  return {
    deviceId: DEVICE,
    deviceName: 'dev-pc-1',
    developerName: 'Ada Lovelace',
    employeeId: 'EMP-1',
    description: 'Workstation',
    hostname: 'dev-pc-1',
    platform: 'linux',
    osRelease: 'Linux 7.0',
    arch: 'x64',
    extensionVersion: '0.1.0',
    vscodeVersion: '1.143.1',
    claudeCodeVersion: '2.1.199',
    ...overrides,
  };
}

describe('device API with approval required', () => {
  before(() => startServer());
  after(stopServer);

  beforeEach(() => {
    db.exec('DELETE FROM events; DELETE FROM sessions; DELETE FROM devices; DELETE FROM audit;');
  });

  test('registration returns pending and issues no credential', async () => {
    const res = await post('/api/devices/register', registrationBody());
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'pending');
    assert.equal(res.body.deviceToken, undefined, 'a pending device gets no token');
    assert.equal(res.body.serverDeviceId, DEVICE);
    assert.ok(res.body.message);
  });

  test('registration rejects an invalid device id', async () => {
    const res = await post('/api/devices/register', registrationBody({ deviceId: 'not-a-uuid' }));
    assert.equal(res.status, 400);
    assert.equal(res.body.status, 'rejected');
  });

  test('registration rejects a blank device name', async () => {
    const res = await post('/api/devices/register', registrationBody({ deviceName: '   ' }));
    assert.equal(res.status, 400);
  });

  /**
   * A pending device has no credential, so it must still be able to poll its
   * own status. Without this it could never discover that it was approved.
   */
  test('a pending device can read its status unauthenticated', async () => {
    await post('/api/devices/register', registrationBody());
    const res = await get(`/api/devices/status?deviceId=${DEVICE}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'pending');
  });

  test('a pending device can heartbeat and is told to keep waiting', async () => {
    await post('/api/devices/register', registrationBody());
    const res = await post('/api/devices/heartbeat', {
      deviceId: DEVICE,
      sentAt: new Date().toISOString(),
      monitoring: true,
      activeSessionCount: 0,
      queuedEventCount: 3,
      extensionVersion: '0.1.0',
      claudeCodeVersion: '2.1.199',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.action, 'none');
  });

  test('a pending device cannot submit events, and the status tells it to keep them', async () => {
    await post('/api/devices/register', registrationBody());
    const res = await post('/api/devices/events', {
      deviceId: DEVICE,
      sentAt: new Date().toISOString(),
      events: [
        { eventId: 'x', kind: 'session.start', createdAt: 'x', payload: { sessionId: 's' } },
      ],
    });
    // 403 is deliberate: the extension treats it as retryable so nothing is lost.
    assert.equal(res.status, 403);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 0);
  });

  test('an unknown device is told to register', async () => {
    const res = await post('/api/devices/heartbeat', {
      deviceId: '99999999-9999-4999-8999-999999999999',
      sentAt: new Date().toISOString(),
      monitoring: true,
      activeSessionCount: 0,
      queuedEventCount: 0,
      extensionVersion: '0.1.0',
      claudeCodeVersion: null,
    });
    assert.equal(res.body.action, 'reregister');
  });

  test('approval then re-registration issues a credential', async () => {
    await post('/api/devices/register', registrationBody());
    const approve = await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, adminHeader);
    assert.equal(approve.status, 200);

    const status = await get(`/api/devices/status?deviceId=${DEVICE}`);
    assert.equal(status.body.status, 'approved');

    const again = await post('/api/devices/register', registrationBody());
    assert.equal(again.body.status, 'approved');
    assert.ok(again.body.deviceToken, 'an approved device receives a token');
    return again.body.deviceToken;
  });

  test('an approved device with a valid token can submit events end to end', async () => {
    await post('/api/devices/register', registrationBody());
    await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, adminHeader);
    const { body } = await post('/api/devices/register', registrationBody());
    const auth = { authorization: `Bearer ${body.deviceToken}` };

    const events = await post(
      '/api/devices/events',
      {
        deviceId: DEVICE,
        sentAt: new Date().toISOString(),
        events: [
          {
            eventId: 'ev-start',
            kind: 'session.start',
            createdAt: '2026-11-20T10:00:00.000Z',
            payload: {
              sessionId: 'sess-1',
              startedAt: '2026-11-20T10:00:00.000Z',
              workspace: 'project',
              gitBranch: 'main',
              claudeCodeVersion: '2.1.199',
              recovered: false,
            },
          },
          {
            eventId: 'ev-usage',
            kind: 'usage.delta',
            createdAt: '2026-11-20T10:01:00.000Z',
            payload: {
              sessionId: 'sess-1',
              observedAt: '2026-11-20T10:01:00.000Z',
              totals: {
                inputTokens: 10,
                outputTokens: 200,
                cacheCreationInputTokens: 50,
                cacheReadInputTokens: 5000,
                thinkingTokens: null,
                webSearchRequests: null,
                webFetchRequests: null,
              },
              messageCount: 2,
              models: ['claude-opus-5-5'],
            },
          },
        ],
      },
      auth,
    );

    assert.equal(events.status, 200);
    assert.equal(events.body.accepted, 2);
    assert.deepEqual(events.body.duplicates, []);
    assert.deepEqual(events.body.rejected, []);

    const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('sess-1');
    assert.equal(row.output_tokens, 200);
    assert.equal(row.cache_read_tokens, 5000);
    assert.equal(row.thinking_tokens, null);
    assert.equal(row.workspace, 'project', 'the project is recorded by name');
    assert.equal(row.git_branch, null, 'nor the git branch');

    // Re-sending the identical batch must be recognised as duplicates.
    const replay = await post(
      '/api/devices/events',
      {
        deviceId: DEVICE,
        sentAt: new Date().toISOString(),
        events: [
          {
            eventId: 'ev-start',
            kind: 'session.start',
            createdAt: 'x',
            payload: { sessionId: 'sess-1' },
          },
          {
            eventId: 'ev-usage',
            kind: 'usage.delta',
            createdAt: 'x',
            payload: { sessionId: 'sess-1' },
          },
        ],
      },
      auth,
    );
    assert.equal(replay.body.accepted, 0);
    assert.equal(replay.body.duplicates.length, 2);
    assert.equal(
      db.prepare('SELECT output_tokens FROM sessions WHERE session_id = ?').get('sess-1')
        .output_tokens,
      200,
      'a replay did not double count',
    );
  });

  test('a wrong token is refused', async () => {
    await post('/api/devices/register', registrationBody());
    await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, adminHeader);
    await post('/api/devices/register', registrationBody());

    const res = await post(
      '/api/devices/events',
      { deviceId: DEVICE, sentAt: new Date().toISOString(), events: [] },
      { authorization: 'Bearer definitely-not-the-token' },
    );
    assert.equal(res.status, 401);
  });

  test('revocation invalidates the credential immediately', async () => {
    await post('/api/devices/register', registrationBody());
    await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, adminHeader);
    const { body } = await post('/api/devices/register', registrationBody());
    const auth = { authorization: `Bearer ${body.deviceToken}` };

    await post(`/admin/devices/${DEVICE}`, { action: 'revoke' }, adminHeader);

    const events = await post(
      '/api/devices/events',
      { deviceId: DEVICE, sentAt: new Date().toISOString(), events: [] },
      auth,
    );
    assert.equal(events.status, 403);

    const heartbeat = await post('/api/devices/heartbeat', {
      deviceId: DEVICE,
      sentAt: new Date().toISOString(),
      monitoring: true,
      activeSessionCount: 0,
      queuedEventCount: 0,
      extensionVersion: '0.1.0',
      claudeCodeVersion: null,
    });
    assert.equal(heartbeat.body.action, 'reregister');

    const status = await get(`/api/devices/status?deviceId=${DEVICE}`);
    assert.equal(status.body.status, 'revoked');
  });

  test('the token is never stored in plain text', async () => {
    await post('/api/devices/register', registrationBody());
    await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, adminHeader);
    const { body } = await post('/api/devices/register', registrationBody());

    const row = db.prepare('SELECT token_hash FROM devices WHERE device_id = ?').get(DEVICE);
    assert.ok(row.token_hash);
    assert.notEqual(row.token_hash, body.deviceToken);
    assert.equal(row.token_hash.length, 64, 'stored as a sha-256 hex digest');
  });

  test('a re-registered device keeps its identity and history', async () => {
    await post('/api/devices/register', registrationBody());
    await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, adminHeader);
    const first = await post('/api/devices/register', registrationBody());

    await post(
      '/api/devices/events',
      {
        deviceId: DEVICE,
        sentAt: new Date().toISOString(),
        events: [
          {
            eventId: 'keep-me',
            kind: 'usage.delta',
            createdAt: 'x',
            payload: { sessionId: 'sess-keep', totals: { outputTokens: 42 }, messageCount: 1 },
          },
        ],
      },
      { authorization: `Bearer ${first.body.deviceToken}` },
    );

    // Renaming the PC must not create a second device row.
    const renamed = await post(
      '/api/devices/register',
      registrationBody({ deviceName: 'renamed-pc' }),
    );
    assert.equal(renamed.body.status, 'approved');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM devices').get().c, 1);
    assert.equal(
      db.prepare('SELECT device_name FROM devices WHERE device_id = ?').get(DEVICE).device_name,
      'renamed-pc',
    );
    assert.equal(
      db.prepare('SELECT output_tokens FROM sessions WHERE session_id = ?').get('sess-keep')
        .output_tokens,
      42,
      'history survived re-registration',
    );
  });

  test('a rejected device is told so and cannot re-enrol silently', async () => {
    await post('/api/devices/register', registrationBody());
    await post(
      `/admin/devices/${DEVICE}`,
      { action: 'reject', note: 'Not an office PC' },
      adminHeader,
    );

    const again = await post('/api/devices/register', registrationBody());
    assert.equal(again.body.status, 'rejected');
    assert.match(again.body.message, /Not an office PC/);
  });
});

describe('admin API protection', () => {
  before(() => startServer());
  after(stopServer);

  test('the dashboard sends a visitor without a session to the login page', async () => {
    const res = await get('/');
    assert.equal(res.status, 302);
    const page = await get('/login');
    assert.equal(page.status, 200);
    assert.match(page.raw, /Log in/);
  });

  test('admin data requires a session', async () => {
    assert.equal((await get('/admin/data')).status, 401);
    assert.equal((await get('/admin/export')).status, 401);
    assert.equal((await get('/admin/export.csv')).status, 401);
    assert.equal((await get('/admin/team')).status, 401);
    assert.equal((await get('/admin/projects')).status, 404, 'the projects report is gone');
  });

  test('a wrong password is refused', async () => {
    const res = await login('wrong-password-000');
    assert.equal(res.status, 401);
    assert.equal(res.headers.cookie, '');
  });

  test('the session cookie is HttpOnly and SameSite=Strict, and only its hash is stored', async () => {
    const res = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const token = cookie.split(';')[0].split('=')[1];
    const stored = db.prepare('SELECT token_hash FROM web_sessions').all().map((r) => r.token_hash);
    assert.ok(!stored.includes(token), 'the raw token is not in the database');
  });

  test('the dashboard loads with a session', async () => {
    const res = await get('/', adminHeader);
    assert.equal(res.status, 200);
    assert.match(res.raw, /ClaudeWatch/);
  });

  test('admin data returns the expected shape', async () => {
    const res = await get('/admin/data', adminHeader);
    assert.equal(res.status, 200);
    for (const key of [
      'overview',
      'byDeveloper',
      'byDevice',
      'byModel',
      'daily',
      'devices',
      'sessions',
      'notes',
    ]) {
      assert.ok(key in res.body, `response contains ${key}`);
    }
    assert.match(res.body.notes.quota, /not a measure of Claude subscription quota/i);
  });

  test('health needs no authentication, for monitoring', async () => {
    for (const path of ['/api/health', '/healthz']) {
      const res = await get(path);
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
    }
    assert.equal((await get('/healthz')).body.db, 'ok');
  });

  test('static serving cannot escape the public directory', async () => {
    for (const attempt of ['/../src/db.mjs', '/..%2fsrc%2fdb.mjs', '/%2e%2e/package.json']) {
      const res = await get(attempt, adminHeader);
      assert.ok(
        res.status === 403 || res.status === 404,
        `${attempt} was not served (${res.status})`,
      );
      assert.ok(!res.raw.includes('DatabaseSync'), 'no source was leaked');
    }
  });

  test('pages carry a strict content security policy', async () => {
    const res = await fetch(`${base}/login`);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
  });
});

describe('roles and CSRF', () => {
  before(() => startServer({ requireApproval: false }));
  after(stopServer);

  test('a POST without the CSRF token is refused', async () => {
    await post('/api/devices/register', registrationBody());
    const { 'x-csrf-token': _csrf, ...noCsrf } = adminHeader;
    void _csrf;
    const res = await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, noCsrf);
    assert.equal(res.status, 403);
  });

  test('a POST from another origin is refused even with the token', async () => {
    const res = await post(
      `/admin/devices/${DEVICE}`,
      { action: 'approve' },
      { ...adminHeader, origin: 'http://evil.example' },
    );
    assert.equal(res.status, 403);
  });

  test('a login from another origin is refused', async () => {
    const res = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    assert.equal(res.status, 403);
  });

  test('the viewer can read but not act', async () => {
    const viewer = await login(VIEWER_PASSWORD);
    assert.equal(viewer.body.role, 'viewer');
    assert.equal((await get('/admin/dashboard', viewer.headers)).status, 200);
    const team = await get('/admin/team', viewer.headers);
    assert.equal(team.status, 200, 'a viewer sees the Team page');
    assert.deepEqual(team.body.developers.map((d) => d.developer), ['Ada Lovelace']);
    assert.equal(team.body.developers[0].pcs[0].pcName, 'dev-pc-1');
    assert.equal((await get('/admin/controls', viewer.headers)).status, 403);
    const act = await post(`/admin/devices/${DEVICE}`, { action: 'revoke' }, viewer.headers);
    assert.equal(act.status, 403);
    assert.equal(db.prepare('SELECT status FROM devices').get().status, 'approved');
  });

  test('the admin can act, and the action is audited with actor and target', async () => {
    const res = await post(`/admin/devices/${DEVICE}`, { action: 'revoke' }, adminHeader);
    assert.equal(res.status, 200);
    const row = db.prepare("SELECT * FROM audit WHERE action = 'device.revoke'").get();
    assert.equal(row.actor, 'admin');
    assert.equal(row.target, 'dev-pc-1');
    assert.equal(row.result, 'ok');
  });

  test('logging out ends the session', async () => {
    const session = await login(ADMIN_PASSWORD);
    assert.equal((await post('/auth/logout', {}, session.headers)).status, 200);
    assert.equal((await get('/admin/dashboard', session.headers)).status, 401);
  });

  test('repeated wrong passwords are rate limited', async () => {
    let last;
    for (let i = 0; i < 7; i += 1) last = await login('wrong-password-000');
    assert.equal(last.status, 429);
  });
});

describe("a developer's own view", () => {
  before(() => startServer({ requireApproval: false }));
  after(stopServer);

  test('a one-time link opens a session that sees only that developer', async () => {
    const { createSelfLink } = await import('../src/web.mjs');
    const OTHER = '66666666-6666-4666-8666-666666666666';
    await post('/api/devices/register', registrationBody());
    await post(
      '/api/devices/register',
      registrationBody({ deviceId: OTHER, deviceName: 'bob-pc', developerName: 'Bob', hostname: 'bob-pc' }),
    );
    const at = new Date(Date.now() - 3600_000);
    at.setUTCMinutes(0, 0, 0);
    for (const [device, session] of [
      [DEVICE, 'ada-chat'],
      [OTHER, 'bob-chat'],
    ]) {
      db.prepare(
        `INSERT INTO sessions (session_id, device_id, state, first_seen_at, updated_at)
         VALUES (?, ?, 'ended', ?, ?)`,
      ).run(session, device, at.toISOString(), at.toISOString());
      db.prepare(
        `INSERT INTO usage_slots (session_id, device_id, start, last_at, input_tokens, output_tokens,
                                  messages, updated_at) VALUES (?, ?, ?, ?, 10, 20, 1, ?)`,
      ).run(session, device, at.toISOString(), at.toISOString(), at.toISOString());
    }

    const token = createSelfLink(db, 'ada lovelace');
    const res = await fetch(`${base}/auth/self?t=${token}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const headers = { cookie: res.headers.get('set-cookie').split(';')[0], origin: base };

    const me = await get('/auth/me', headers);
    assert.equal(me.body.role, 'developer');
    assert.equal(me.body.developer, 'Ada Lovelace');

    assert.equal((await get('/admin/team', headers)).status, 403, 'the Team page is staff only');
    const dash = await get('/admin/dashboard', headers);
    assert.deepEqual(
      dash.body.devices.map((d) => d.deviceName),
      ['dev-pc-1'],
    );
    assert.equal((await get('/admin/data', headers)).status, 403);
    assert.equal((await post(`/admin/devices/${OTHER}`, { action: 'revoke' }, headers)).status, 403);

    const reuse = await fetch(`${base}/auth/self?t=${token}`, { redirect: 'manual' });
    assert.match(reuse.headers.get('location'), /expired/, 'a link works once');
  });
});

describe('enrolment token gate', () => {
  before(() => startServer({ enrollmentToken: 'shared-office-secret', requireApproval: false }));
  after(stopServer);

  test('registration without the token is refused', async () => {
    const res = await post('/api/devices/register', registrationBody());
    assert.equal(res.status, 403);
    assert.equal(res.body.status, 'rejected');
  });

  test('registration with a wrong token is refused', async () => {
    const res = await post('/api/devices/register', registrationBody({ enrollmentToken: 'guess' }));
    assert.equal(res.status, 403);
  });

  test('registration with the token is approved when approval is automatic', async () => {
    const res = await post(
      '/api/devices/register',
      registrationBody({ enrollmentToken: 'shared-office-secret' }),
    );
    assert.equal(res.body.status, 'approved');
    assert.ok(res.body.deviceToken);
  });
});

describe('automatic approval (the default)', () => {
  before(() => startServer({ requireApproval: false }));
  after(stopServer);

  test('a new PC is approved and gets a credential straight away', async () => {
    const res = await post('/api/devices/register', registrationBody());
    assert.equal(res.body.status, 'approved');
    assert.ok(res.body.deviceToken);
  });

  test('a heartbeat tells the extension the server stores usage slots', async () => {
    const { body } = await post('/api/devices/register', registrationBody());
    const res = await post(
      '/api/devices/heartbeat',
      {
        deviceId: DEVICE,
        sentAt: new Date().toISOString(),
        monitoring: true,
        activeSessionCount: 0,
        queuedEventCount: 0,
        extensionVersion: '0.1.0',
        claudeCodeVersion: '2.1.199',
      },
      { authorization: `Bearer ${body.deviceToken}` },
    );
    assert.equal(res.body.action, 'none');
    // The extension holds back its one-off history report until it sees this.
    assert.deepEqual(res.body.features, ['usage.slots']);
  });

  test('a blocked PC does not approve itself again by re-registering', async () => {
    const block = await post(`/admin/devices/${DEVICE}`, { action: 'revoke' }, adminHeader);
    assert.equal(block.status, 200);

    const again = await post('/api/devices/register', registrationBody());
    assert.equal(again.body.status, 'rejected');
    assert.equal(again.body.deviceToken, undefined);
    assert.equal(db.prepare('SELECT status FROM devices').get().status, 'revoked');
  });

  test('allowing a blocked PC lets it register again', async () => {
    await post(`/admin/devices/${DEVICE}`, { action: 'approve' }, adminHeader);
    const res = await post('/api/devices/register', registrationBody());
    assert.equal(res.body.status, 'approved');
    assert.ok(res.body.deviceToken);
  });

  test('the dashboard endpoint returns live sessions, the week and devices', async () => {
    const bounds = Array.from({ length: 8 }, (_, i) =>
      new Date(Date.UTC(2026, 10, 17 + i)).toISOString(),
    ).join(',');
    const res = await get(`/admin/dashboard?bounds=${encodeURIComponent(bounds)}`, adminHeader);
    assert.equal(res.status, 200);
    for (const key of ['live', 'period', 'developers', 'devices']) {
      assert.ok(key in res.body, `response contains ${key}`);
    }
    assert.equal(res.body.period.team.length, 7);
    assert.equal(res.body.devices[0].deviceName, 'dev-pc-1');
  });

  test("the dashboard endpoint also returns the usage page's own columns", async () => {
    // A month cut into its Tuesday-to-Monday weeks: Nov 1, 3, 10, 17, 24, Dec 1.
    const week = Array.from({ length: 8 }, (_, i) =>
      new Date(Date.UTC(2026, 10, 17 + i)).toISOString(),
    ).join(',');
    const month = [1, 3, 10, 17, 24, 31]
      .map((d) => new Date(Date.UTC(2026, 10, d)).toISOString())
      .join(',');
    const res = await get(
      `/admin/dashboard?bounds=${encodeURIComponent(week)}&usage=${encodeURIComponent(month)}`,
      adminHeader,
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.period.team.length, 7, 'the current week is unchanged');
    assert.equal(res.body.usage.team.length, 5);
    assert.deepEqual(res.body.usage.bounds.length, 6);

    const without = await get(`/admin/dashboard?bounds=${encodeURIComponent(week)}`, adminHeader);
    assert.equal(without.body.usage, null);
  });

  test('the dashboard endpoint requires the password', async () => {
    const res = await get('/admin/dashboard');
    assert.equal(res.status, 401);
  });
});
