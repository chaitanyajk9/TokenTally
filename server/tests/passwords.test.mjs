import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initialise, openTestDatabase } from '../src/db.mjs';
import { createServer } from '../src/index.mjs';
import { RateLimiter } from '../src/auth.mjs';
import { hashPassword, storedPassword, verifyPassword } from '../src/passwords.mjs';
import { resetAdminPassword } from '../scripts/reset-password.mjs';

/** Dashboard passwords: first-run setup, scrypt storage, Settings, reset. */

const ADMIN = 'first-admin-password';
const VIEWER = 'viewer-password-456';

let server;
let base;
let db;
let ctx;

async function start(config = {}, existingDb = null) {
  db = existingDb ?? openTestDatabase();
  ctx = {
    db,
    config: {
      basePath: '/api',
      adminPassword: '',
      viewerPassword: '',
      enrollmentToken: '',
      requireApproval: false,
      trustProxy: false,
      updatesDir: '/nonexistent',
      ...config,
    },
    limiter: new RateLimiter(1000, 60_000),
    loginLimiter: new RateLimiter(1000, 60_000),
    quiet: true,
  };
  server = createServer(ctx);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
}

function stop() {
  return new Promise((resolve) => (server ? server.close(resolve) : resolve()));
}

async function call(method, route, body, session) {
  const headers = { origin: base };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (session) {
    headers.cookie = session.cookie;
    headers['x-csrf-token'] = session.csrf;
  }
  const res = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? null;
  return { status: res.status, body: parsed, location: res.headers.get('location'), cookie };
}

async function login(password) {
  const res = await call('POST', '/auth/login', { password });
  return res.status === 200 ? { cookie: res.cookie, csrf: res.body.csrfToken, role: res.body.role } : null;
}

describe('password hashes', () => {
  test('scrypt: salted, never the password, and checked correctly', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    assert.match(a, /^scrypt\$16384\$8\$1\$[\w-]+\$[\w-]+$/);
    assert.notEqual(a, b, 'a new salt every time');
    assert.ok(!a.includes('correct horse'));
    assert.equal(await verifyPassword('correct horse battery', a), true);
    assert.equal(await verifyPassword('correct horse batterY', a), false);
    assert.equal(await verifyPassword('anything', null), false);
    assert.equal(await verifyPassword('anything', 'md5$abc'), false);
  });
});

describe('first run: no admin password yet', () => {
  beforeEach(() => start());
  afterEach(stop);

  test('every page leads to the setup screen, and login is refused', async () => {
    assert.equal((await call('GET', '/')).location, '/setup');
    assert.equal((await call('GET', '/login')).location, '/setup');
    const page = await call('GET', '/setup');
    assert.equal(page.status, 200);
    assert.match(page.body.raw, /Set admin password/);
    assert.equal((await call('POST', '/auth/login', { password: 'x'.repeat(20) })).status, 409);
  });

  test('setup needs the code from the log, then logs the admin in', async () => {
    await call('GET', '/setup');
    const code = ctx.setupCode;
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const wrong = await call('POST', '/auth/setup', { code: 'AAAA-AAAA', password: ADMIN });
    assert.equal(wrong.status, 403);
    const short = await call('POST', '/auth/setup', { code, password: 'short' });
    assert.equal(short.status, 400);

    // The code is accepted in lower case and without the dash.
    const ok = await call('POST', '/auth/setup', { code: code.toLowerCase().replace('-', ''), password: ADMIN });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.role, 'admin');
    const me = await call('GET', '/auth/me', undefined, { cookie: ok.cookie, csrf: '' });
    assert.equal(me.body.role, 'admin');

    const stored = storedPassword(db, 'admin');
    assert.match(stored, /^scrypt\$/);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM settings').all()).includes(ADMIN), 'only a hash is stored');

    // Done once: the setup screen and endpoint are closed now.
    assert.equal((await call('POST', '/auth/setup', { code, password: 'another-password-1' })).status, 409);
    assert.equal((await call('GET', '/setup')).location, '/login');
    assert.equal((await login(ADMIN))?.role, 'admin');
    const entries = db.prepare("SELECT action, result FROM audit WHERE action LIKE 'setup%'").all();
    assert.deepEqual(entries.map((e) => [e.action, e.result]), [['setup.failed', 'failed'], ['setup', 'ok']]);
  });
});

describe('passwords from server.env', () => {
  afterEach(stop);

  test('are hashed into the database once, then the database decides', async () => {
    await start({ adminPassword: ADMIN, viewerPassword: VIEWER });
    assert.equal((await login(ADMIN))?.role, 'admin');
    assert.equal((await login(VIEWER))?.role, 'viewer');
    assert.match(storedPassword(db, 'admin'), /^scrypt\$/);
    await stop();

    // A later start with a different TT_ADMIN_PASSWORD does not change it.
    await start({ adminPassword: 'a-different-env-password' }, db);
    assert.equal(await login('a-different-env-password'), null);
    assert.equal((await login(ADMIN))?.role, 'admin');
  });

  test('a login survives a restart', async () => {
    await start({ adminPassword: ADMIN });
    const session = await login(ADMIN);
    await stop();
    await start({}, db);
    assert.equal((await call('GET', '/auth/me', undefined, session)).body.role, 'admin');
  });
});

describe('Settings page', () => {
  beforeEach(() => start({ adminPassword: ADMIN }));
  afterEach(stop);

  test('changing the admin password needs the current one and signs other admins out', async () => {
    const me = await login(ADMIN);
    const other = await login(ADMIN);
    const set = (body) => call('POST', '/admin/settings/password', body, me);

    assert.equal((await set({ role: 'admin', current: 'wrong-password-1', password: 'new-admin-password' })).status, 403);
    assert.equal((await set({ role: 'admin', current: ADMIN, password: 'short' })).status, 400);
    const ok = await set({ role: 'admin', current: ADMIN, password: 'new-admin-password' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.passwords.admin.set, true);

    assert.equal(await login(ADMIN), null, 'the old password no longer works');
    assert.equal((await login('new-admin-password'))?.role, 'admin');
    assert.equal((await call('GET', '/auth/me', undefined, me)).status, 200, 'who changed it stays in');
    assert.equal((await call('GET', '/auth/me', undefined, other)).status, 401, 'other admin sessions end');
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'password.admin'").get().n, 1);
  });

  test('the viewer login can be turned on, changed and turned off', async () => {
    const me = await login(ADMIN);
    assert.equal((await call('GET', '/admin/settings', undefined, me)).body.passwords.viewer.set, false);

    const same = await call('POST', '/admin/settings/password', { role: 'viewer', password: ADMIN }, me);
    assert.equal(same.status, 400, 'must differ from the admin password');
    const on = await call('POST', '/admin/settings/password', { role: 'viewer', password: VIEWER }, me);
    assert.equal(on.status, 200);
    assert.equal(on.body.passwords.viewer.set, true);

    const viewer = await login(VIEWER);
    assert.equal(viewer?.role, 'viewer');
    assert.equal((await call('GET', '/admin/settings', undefined, viewer)).status, 403, 'viewers cannot see Settings');
    const sneak = await call('POST', '/admin/settings/password', { role: 'viewer', password: 'viewer-takeover-1' }, viewer);
    assert.equal(sneak.status, 403);

    const off = await call('POST', '/admin/settings/viewer/remove', {}, me);
    assert.equal(off.status, 200);
    assert.equal(off.body.passwords.viewer.set, false);
    assert.equal(await login(VIEWER), null);
    assert.equal((await call('GET', '/auth/me', undefined, viewer)).status, 401, 'viewer sessions end');
  });

  test('changes need the CSRF token', async () => {
    const me = await login(ADMIN);
    const res = await call('POST', '/admin/settings/viewer/remove', {}, { cookie: me.cookie, csrf: 'nope' });
    assert.equal(res.status, 403);
  });
});

describe('npm run reset-password', () => {
  afterEach(stop);

  test('removes the admin password and signs everyone out; setup works again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-reset-'));
    const file = path.join(dir, 'tt.db');
    const fileDb = initialise(new DatabaseSync(file));
    await start({ adminPassword: ADMIN }, fileDb);
    const session = await login(ADMIN);

    assert.equal(resetAdminPassword(file), true);
    assert.equal((await call('GET', '/auth/me', undefined, session)).status, 401);
    assert.equal((await call('GET', '/')).location, '/setup');
    await call('GET', '/setup');
    const ok = await call('POST', '/auth/setup', { code: ctx.setupCode, password: 'brand-new-password' });
    assert.equal(ok.status, 200);
    await stop();
    server = null;
    fileDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
