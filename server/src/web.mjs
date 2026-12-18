import * as crypto from 'node:crypto';
import { audit, developerKey } from './db.mjs';
import {
  clientIp,
  expectedOrigin,
  generateToken,
  hashToken,
  isHttps,
  secretMatches,
} from './auth.mjs';
import { readJsonBody, sendJson } from './http.mjs';

/**
 * Dashboard logins.
 *
 * A password decides the role: the admin password gives `admin`, the optional
 * viewer password `viewer`. A developer opening their own view from the tray
 * gets `developer`, limited to their own usage. The session lives in an
 * HttpOnly, SameSite=Strict cookie; only a keyed hash of it is stored. Every POST from
 * the dashboard must carry the session's CSRF token and a matching Origin.
 */

export const COOKIE = 'tt_session';
const SESSION_HOURS = 12;
const ROLE_RANK = { developer: 1, viewer: 2, admin: 3 };

function cookieValue(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function setCookie(ctx, req, res, token, maxAgeSeconds) {
  const secure = isHttps(req, ctx.config.trustProxy) ? '; Secure' : '';
  res.setHeader(
    'set-cookie',
    `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`,
  );
}

/**
 * Stored session hashes are keyed by the current passwords, so changing either
 * password (and restarting) signs everyone out: old cookies no longer match.
 */
const sessionKeys = new WeakMap();
function sessionHash(config, token) {
  let key = sessionKeys.get(config);
  if (!key) {
    key = crypto
      .createHash('sha256')
      .update(`${config.adminPassword ?? ''}\0${config.viewerPassword ?? ''}`, 'utf8')
      .digest();
    sessionKeys.set(config, key);
  }
  return crypto.createHmac('sha256', key).update(token, 'utf8').digest('hex');
}

export function createWebSession(ctx, role, devKey = null, now = Date.now()) {
  const { db, config } = ctx;
  const token = generateToken();
  const csrf = generateToken();
  const iso = new Date(now).toISOString();
  db.prepare(
    `INSERT INTO web_sessions (token_hash, role, csrf_token, developer_key, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(sessionHash(config, token), role, csrf, devKey, iso, new Date(now + SESSION_HOURS * 3600_000).toISOString(), iso);
  return { token, csrf };
}

/** The caller's live session, sliding its expiry forward, or null. */
export function readWebSession(ctx, req, now = Date.now()) {
  const { db, config } = ctx;
  const token = cookieValue(req, COOKIE);
  if (!token || token.length > 100) return null;
  const hash = sessionHash(config, token);
  const row = db.prepare('SELECT * FROM web_sessions WHERE token_hash = ?').get(hash);
  if (!row) return null;
  if (Date.parse(row.expires_at) <= now) {
    db.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(hash);
    return null;
  }
  // Slide the expiry, at most once a minute to keep writes rare.
  if (now - Date.parse(row.last_seen_at) > 60_000) {
    db.prepare('UPDATE web_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?').run(
      new Date(now).toISOString(),
      new Date(now + SESSION_HOURS * 3600_000).toISOString(),
      hash,
    );
  }
  return {
    tokenHash: hash,
    role: row.role,
    csrf: row.csrf_token,
    developerKey: row.developer_key,
    actor: row.role === 'developer' ? `developer:${row.developer_key}` : row.role,
  };
}

export function pruneWebSessions(db, now = Date.now()) {
  const iso = new Date(now).toISOString();
  db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(iso);
  db.prepare('DELETE FROM self_links WHERE expires_at <= ?').run(iso);
}

function sameOrigin(ctx, req) {
  const origin = req.headers.origin;
  return typeof origin === 'string' && origin === expectedOrigin(req, ctx.config.trustProxy);
}

function csrfMatches(session, req) {
  const sent = req.headers['x-csrf-token'];
  if (typeof sent !== 'string' || sent.length !== session.csrf.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(session.csrf));
}

/**
 * Lets the request through only for a session of at least `minRole`.
 * State-changing requests must also pass the CSRF and Origin checks.
 * Returns the session, or null after answering the request itself.
 */
export function requireRole(ctx, req, res, minRole = 'viewer') {
  const session = readWebSession(ctx, req);
  if (!session) {
    sendJson(res, 401, { error: 'Please log in.' });
    return null;
  }
  if ((ROLE_RANK[session.role] ?? 0) < ROLE_RANK[minRole]) {
    sendJson(res, 403, { error: 'Your login cannot do this.' });
    return null;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (!sameOrigin(ctx, req) || !csrfMatches(session, req)) {
      sendJson(res, 403, { error: 'The request was refused (CSRF check). Reload the page.' });
      return null;
    }
  }
  return session;
}

export async function handleLogin(ctx, req, res) {
  const { db, config, loginLimiter } = ctx;
  if (!sameOrigin(ctx, req)) {
    return sendJson(res, 403, { error: 'The request was refused (origin check).' });
  }
  const ip = clientIp(req, config.trustProxy);
  if (!loginLimiter.peek(ip)) {
    return sendJson(res, 429, { error: 'Too many failed attempts. Wait 15 minutes and try again.' });
  }
  const body = await readJsonBody(req);
  const password = typeof body.password === 'string' ? body.password.slice(0, 500) : '';

  let role = null;
  if (secretMatches(password, config.adminPassword)) role = 'admin';
  else if (config.viewerPassword && secretMatches(password, config.viewerPassword)) role = 'viewer';

  if (!role) {
    loginLimiter.allow(ip);
    audit(db, ip, 'login.failed', null, '', { result: 'failed' });
    return sendJson(res, 401, { error: 'Wrong password.' });
  }
  const { token, csrf } = createWebSession(ctx, role);
  setCookie(ctx, req, res, token, SESSION_HOURS * 3600);
  audit(db, role, 'login', null, ip);
  return sendJson(res, 200, { role, csrfToken: csrf });
}

export function handleMe(ctx, req, res) {
  const session = readWebSession(ctx, req);
  if (!session) return sendJson(res, 401, { error: 'Please log in.' });
  return sendJson(res, 200, {
    role: session.role,
    csrfToken: session.csrf,
    developer: session.role === 'developer' ? developerName(ctx.db, session.developerKey) : null,
  });
}

export function handleLogout(ctx, req, res) {
  const session = requireRole(ctx, req, res, 'developer');
  if (!session) return;
  ctx.db.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(session.tokenHash);
  setCookie(ctx, req, res, '', 0);
  return sendJson(res, 200, { ok: true });
}

function developerName(db, key) {
  const row = db
    .prepare(
      `SELECT developer_name FROM devices WHERE lower(trim(developer_name)) = ? LIMIT 1`,
    )
    .get(key);
  return row?.developer_name?.trim() || key;
}

/** Issues a one-time, 60-second link to a developer's own view (agent API). */
export function createSelfLink(db, developerName, now = Date.now()) {
  const token = generateToken();
  db.prepare('INSERT INTO self_links (token_hash, developer_key, expires_at) VALUES (?, ?, ?)').run(
    hashToken(token),
    developerKey(developerName),
    new Date(now + 60_000).toISOString(),
  );
  return token;
}

/** GET /auth/self?t=…: trades a one-time link for a developer session. */
export function handleSelfLink(ctx, req, res, url) {
  const token = url.searchParams.get('t') ?? '';
  const hash = hashToken(token);
  const row = ctx.db.prepare('SELECT * FROM self_links WHERE token_hash = ?').get(hash);
  ctx.db.prepare('DELETE FROM self_links WHERE token_hash = ?').run(hash);
  if (!row || Date.parse(row.expires_at) <= Date.now()) {
    res.writeHead(302, { location: '/login?expired=1', 'cache-control': 'no-store' });
    return res.end();
  }
  const { token: session } = createWebSession(ctx, 'developer', row.developer_key);
  setCookie(ctx, req, res, session, SESSION_HOURS * 3600);
  res.writeHead(302, { location: '/#week', 'cache-control': 'no-store' });
  return res.end();
}
