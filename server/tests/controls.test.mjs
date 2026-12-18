import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDatabase } from '../src/db.mjs';
import { createServer } from '../src/index.mjs';
import { RateLimiter } from '../src/auth.mjs';
import { workingDaysSilent } from '../src/controlsApi.mjs';

/** Pause, resume, log out, PC health and the audit log. */

const ADMIN = 'admin-password-123';
const VIEWER = 'viewer-password-456';
const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADA2 = 'abababab-abab-4bab-8bab-abababababab';
const OLD = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
let server;
let base;
let db;

before(async () => {
  db = openTestDatabase();
  const config = {
    basePath: '/api',
    adminPassword: ADMIN,
    viewerPassword: VIEWER,
    enrollmentToken: '',
    requireApproval: false,
    trustProxy: false,
    updatesDir: '/nonexistent',
  };
  server = createServer({
    db,
    config,
    limiter: new RateLimiter(1000, 60_000),
    loginLimiter: new RateLimiter(1000, 60_000),
    quiet: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

async function call(method, path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

async function login(password) {
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ password }),
  });
  const body = await res.json();
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  return { cookie, 'x-csrf-token': body.csrfToken ?? '', origin: base };
}

const tokens = {};
async function register(deviceId, name, developer, kind = 'agent') {
  const path = kind === 'agent' ? '/api/v1/devices/register' : '/api/devices/register';
  const res = await call('POST', path, {
    deviceId,
    deviceName: name,
    developerName: developer,
    hostname: name,
    platform: 'linux',
    agentVersion: '0.1.0',
    extensionVersion: '1.0.0',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  tokens[deviceId] = res.body.deviceToken;
}

const bearer = (id) => ({ authorization: `Bearer ${tokens[id]}` });
const heartbeat = (id, extra = {}) =>
  call('POST', '/api/v1/devices/heartbeat', { deviceId: id, agentVersion: '0.1.0', ...extra }, bearer(id));
const policy = (id) => call('GET', `/api/v1/devices/policy?deviceId=${id}`, null, bearer(id));

let admin;
let viewer;

describe('controls', () => {
  test('setup: two agent PCs for Ada, one old-extension PC for Bob', async () => {
    await register(ADA, 'ada-laptop', 'Ada');
    await register(ADA2, 'ada-desktop', 'ada ');
    await register(OLD, 'bob-pc', 'Bob', 'extension');
    admin = await login(ADMIN);
    viewer = await login(VIEWER);
  });

  test('only an admin can pause, and only with a CSRF token', async () => {
    const body = { developer: 'Ada', paused: true, message: 'Budget review' };
    assert.equal((await call('POST', '/admin/developers/policy', body, viewer)).status, 403);
    const noCsrf = { ...admin, 'x-csrf-token': '' };
    assert.equal((await call('POST', '/admin/developers/policy', body, noCsrf)).status, 403);
    assert.equal((await call('GET', '/admin/controls', null, viewer)).status, 403);
  });

  test('pausing a developer applies to all their PCs and is audited', async () => {
    const res = await call(
      'POST',
      '/admin/developers/policy',
      { developer: 'Ada', paused: true, message: 'Budget review\nuntil Monday' },
      admin,
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const ada = res.body.developers.find((d) => d.developer.toLowerCase() === 'ada');
    assert.equal(ada.paused, true);
    assert.equal(ada.pcs.length, 2);

    for (const id of [ADA, ADA2]) {
      const p = await policy(id);
      assert.equal(p.body.paused, true);
      assert.equal(p.body.message, 'Budget review until Monday');
      const hb = await heartbeat(id);
      assert.equal(hb.body.policy.paused, true);
    }
    const entry = (await call('GET', '/admin/audit', null, viewer)).body.entries[0];
    assert.equal(entry.action, 'developer.pause');
    assert.equal(entry.actor, 'admin');
    assert.equal(entry.target, 'Ada');
    assert.equal(entry.result, 'ok');
  });

  test('a pause on the old extension is flagged as not enforceable', async () => {
    await call('POST', '/admin/developers/policy', { developer: 'Bob', paused: true }, admin);
    const pcs = (await call('GET', '/admin/pcs', null, viewer)).body.pcs;
    const bob = pcs.find((p) => p.deviceId === OLD);
    assert.equal(bob.clientKind, 'extension');
    assert.match(bob.problems.join(' '), /old extension/);
    assert.equal(bob.canLogOut, false);
  });

  test('resume clears the pause and its message', async () => {
    const res = await call('POST', '/admin/developers/policy', { developer: 'ADA', paused: false, message: 'x' }, admin);
    assert.equal(res.status, 200);
    const p = await policy(ADA);
    assert.equal(p.body.paused, false);
    assert.equal(p.body.message, '');
    const entry = (await call('GET', '/admin/audit', null, viewer)).body.entries[0];
    assert.equal(entry.action, 'developer.resume');
  });

  test('unknown developers and bad input are refused', async () => {
    assert.equal((await call('POST', '/admin/developers/policy', { developer: 'Nobody', paused: true }, admin)).status, 404);
    assert.equal((await call('POST', '/admin/developers/policy', { developer: 'Ada', paused: 'yes' }, admin)).status, 400);
    assert.equal((await call('POST', '/admin/developers/policy', { paused: true }, admin)).status, 400);
  });

  test('log out: queued once, delivered, reported, audited', async () => {
    const ask = () => call('POST', `/admin/devices/${ADA}`, { action: 'logout' }, admin);
    assert.equal((await call('POST', `/admin/devices/${ADA}`, { action: 'logout' }, viewer)).status, 403);
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 409, 'only one waits at a time');

    let entry = (await call('GET', '/admin/audit', null, viewer)).body.entries[0];
    assert.equal(entry.action, 'device.logout');
    assert.equal(entry.target, 'ada-laptop');
    assert.equal(entry.result, 'pending');

    // The other PC of the same developer gets nothing.
    assert.deepEqual((await heartbeat(ADA2)).body.commands, []);
    const hb = await heartbeat(ADA);
    assert.equal(hb.body.commands.length, 1);
    assert.equal(hb.body.commands[0].kind, 'logout');
    // Until the PC answers, it is offered again (the PC remembers what it did).
    assert.equal((await policy(ADA)).body.commands.length, 1);
    const pending = (await call('GET', '/admin/pcs', null, viewer)).body.pcs.find((p) => p.deviceId === ADA);
    assert.ok(pending.pendingLogout?.deliveredAt);

    const id = hb.body.commands[0].id;
    const done = await call(
      'POST',
      `/api/v1/devices/commands/${id}/result`,
      { deviceId: ADA, ok: true, detail: 'ran claude auth logout (exit 0); logged out' },
      bearer(ADA),
    );
    assert.equal(done.status, 200);
    assert.deepEqual((await policy(ADA)).body.commands, []);
    entry = (await call('GET', '/admin/audit', null, viewer)).body.entries.find((e) => e.action === 'device.logout');
    assert.equal(entry.result, 'ok');
    assert.match(entry.detail, /logged out/);

    // Another PC cannot report on it.
    const other = await call('POST', `/api/v1/devices/commands/${id}/result`, { deviceId: ADA2, ok: false }, bearer(ADA2));
    assert.equal(other.status, 404);
  });

  test('a failed log out shows as a problem', async () => {
    await call('POST', `/admin/devices/${ADA2}`, { action: 'logout' }, admin);
    const id = (await heartbeat(ADA2)).body.commands[0].id;
    await call(
      'POST',
      `/api/v1/devices/commands/${id}/result`,
      { deviceId: ADA2, ok: false, detail: 'still logged in' },
      bearer(ADA2),
    );
    const pc = (await call('GET', '/admin/pcs', null, viewer)).body.pcs.find((p) => p.deviceId === ADA2);
    assert.equal(pc.lastLogout.ok, false);
    assert.ok(pc.problems.includes('Last log out failed'));
    const entry = (await call('GET', '/admin/audit', null, viewer)).body.entries.find((e) => e.action === 'device.logout');
    assert.equal(entry.result, 'failed');
  });

  test('the old extension cannot be logged out', async () => {
    const res = await call('POST', `/admin/devices/${OLD}`, { action: 'logout' }, admin);
    assert.equal(res.status, 409);
  });

  test('PC health: hook removed and dropped events are problems', async () => {
    await heartbeat(ADA, { hookStatus: 'ok', loggedIn: false, paused: false });
    await heartbeat(ADA, { hookStatus: 'removed', droppedEvents: 4, queuedEvents: 1500, paused: false });
    const pc = (await call('GET', '/admin/pcs', null, viewer)).body.pcs.find((p) => p.deviceId === ADA);
    assert.equal(pc.hookStatus, 'removed');
    assert.equal(pc.loggedIn, false);
    assert.equal(pc.online, true);
    assert.ok(pc.problems.includes('Pause hook removed'));
    assert.ok(pc.problems.some((p) => /4 events lost/.test(p)));
    assert.ok(pc.problems.some((p) => /1500 events waiting/.test(p)));
    const removed = (await call('GET', '/admin/audit', null, viewer)).body.entries.find((e) => e.action === 'hook.removed');
    assert.equal(removed.target, 'ada-laptop');
    assert.equal(removed.result, 'failed');

    await heartbeat(ADA, { hookStatus: 'repaired', droppedEvents: 0, queuedEvents: 0 });
    const fixed = (await call('GET', '/admin/pcs', null, viewer)).body.pcs.find((p) => p.deviceId === ADA);
    assert.ok(!fixed.problems.includes('Pause hook removed'));
    assert.ok(fixed.warnings.some((w) => /put back/.test(w)));
  });

  test('a pause the PC has not applied is flagged after a grace period', async () => {
    await call('POST', '/admin/developers/policy', { developer: 'Ada', paused: true }, admin);
    // Pretend the pause was set ten minutes ago and the PC still says "not paused".
    db.prepare(`UPDATE developer_policy SET updated_at = ? WHERE developer_key = 'ada'`).run(
      new Date(Date.now() - 600_000).toISOString(),
    );
    await heartbeat(ADA, { paused: false });
    let pc = (await call('GET', '/admin/pcs', null, viewer)).body.pcs.find((p) => p.deviceId === ADA);
    assert.ok(pc.problems.includes('Pause not applied on this PC'));
    await heartbeat(ADA, { paused: true });
    pc = (await call('GET', '/admin/pcs', null, viewer)).body.pcs.find((p) => p.deviceId === ADA);
    assert.ok(!pc.problems.includes('Pause not applied on this PC'));
    await call('POST', '/admin/developers/policy', { developer: 'Ada', paused: false }, admin);
  });

  test('use after a pause is flagged even when the PC reports it paused', async () => {
    await call('POST', '/admin/developers/policy', { developer: 'Ada', paused: true }, admin);
    const pausedAt = Date.now() - 40 * 60_000;
    db.prepare(`UPDATE developer_policy SET updated_at = ? WHERE developer_key = 'ada'`).run(new Date(pausedAt).toISOString());
    await heartbeat(ADA, { paused: true });
    const pcOf = async (id) => (await call('GET', '/admin/team', null, viewer)).body.developers
      .find((d) => d.developer.toLowerCase() === 'ada').pcs.find((p) => p.deviceId === id);
    assert.equal((await pcOf(ADA)).pauseState, 'applied');

    const slot = (lastAt) => {
      const start = Math.floor(lastAt / 900_000) * 900_000;
      db.prepare(
        `INSERT INTO usage_slots (session_id, device_id, start, last_at, input_tokens, output_tokens,
           cache_creation_tokens, cache_read_tokens, thinking_tokens, messages, models, updated_at)
         VALUES (?, ?, ?, ?, 10, 10, 0, 0, 0, 1, '{}', ?)`,
      ).run(`chat-${lastAt}`, ADA, new Date(start).toISOString(), new Date(lastAt).toISOString(), new Date().toISOString());
    };
    // A reply that was already running when the pause came finishes: not flagged.
    slot(pausedAt + 2 * 60_000);
    assert.equal((await pcOf(ADA)).pauseState, 'applied');

    // A reply well after the pause: the pause is not working on this PC.
    const usedAt = Date.now() - 3 * 60_000;
    slot(usedAt);
    const pc = await pcOf(ADA);
    assert.equal(pc.pauseState, 'used');
    assert.equal(pc.usedWhilePausedAt, new Date(usedAt).toISOString());
    assert.ok(pc.problems.some((p) => /still used on this PC after the pause/.test(p)));

    // Ada's other PC has not reported since the pause.
    db.prepare(`UPDATE devices SET last_heartbeat_at = ? WHERE device_id = ?`).run(
      new Date(pausedAt - 60 * 60_000).toISOString(),
      ADA2,
    );
    const other = await pcOf(ADA2);
    assert.equal(other.pauseState, 'offline');
    assert.ok(other.warnings.some((w) => /not delivered/.test(w)));

    await call('POST', '/admin/developers/policy', { developer: 'Ada', paused: false }, admin);
    assert.equal((await pcOf(ADA)).pauseState, null);
    db.prepare(`DELETE FROM usage_slots WHERE device_id = ?`).run(ADA);
  });

  test('silent for two working days', () => {
    // 2026-12-17 is a Thursday.
    const thu = '2026-12-17T10:00:00';
    assert.equal(workingDaysSilent(thu, new Date('2026-12-18T09:00:00')), 0);
    assert.equal(workingDaysSilent(thu, new Date('2026-12-21T09:00:00')), 1, 'Mon: only Friday passed');
    assert.equal(workingDaysSilent(thu, new Date('2026-12-22T09:00:00')), 2, 'Tue: Friday and Monday');
    assert.equal(workingDaysSilent(null), Infinity);
  });

  test('the audit log pages', async () => {
    const first = await call('GET', '/admin/audit?limit=2', null, viewer);
    assert.equal(first.body.entries.length, 2);
    assert.ok(first.body.nextBefore);
    const next = await call('GET', `/admin/audit?limit=2&before=${first.body.nextBefore}`, null, viewer);
    assert.ok(next.body.entries[0].id < first.body.entries[1].id + 1);
    assert.equal((await call('GET', '/admin/audit')).status, 401);
  });

  test('removing a PC is audited and drops its commands', async () => {
    const res = await call('POST', `/admin/devices/${ADA2}`, { action: 'forget' }, admin);
    assert.equal(res.status, 200);
    assert.equal(db.prepare('SELECT count(*) AS n FROM device_commands WHERE device_id = ?').get(ADA2).n, 0);
    const entry = (await call('GET', '/admin/audit', null, viewer)).body.entries[0];
    assert.equal(entry.action, 'device.remove');
    assert.equal(entry.target, 'ada-desktop');
  });
});
