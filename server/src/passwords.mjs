import * as crypto from 'node:crypto';
import { promisify } from 'node:util';

/**
 * Dashboard passwords, kept in the database as salted scrypt hashes.
 *
 * The admin password is chosen on the "Set admin password" screen the first
 * time the dashboard is opened, and both passwords can be changed on the
 * Settings page. Only a hash is stored: `scrypt$N$r$p$salt$hash` (base64url).
 *
 * A server set up before this existed has TT_ADMIN_PASSWORD (and maybe
 * TT_VIEWER_PASSWORD) in its environment. The first time it starts, those are
 * hashed into the database; from then on the database decides, and the
 * variables can be removed.
 *
 * Until an admin password exists, anyone who can open the dashboard could
 * claim it. So the setup screen also asks for a one-time setup code, which
 * the server prints to its own log (`pm2 logs tokentally`): only someone who
 * can see the server's output can finish setup.
 */

export const MIN_PASSWORD = 12;
const MAX_PASSWORD = 500;
const N = 16384;
const R = 8;
const P = 1;
const KEY_LEN = 32;

const scrypt = promisify(crypto.scrypt);
const KEYS = { admin: 'password.admin', viewer: 'password.viewer' };

export const SETTINGS_DDL = `
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT
);`;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, KEY_LEN, { N, r: R, p: P });
  return ['scrypt', N, R, P, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

/** True when `password` matches a stored `scrypt$…` hash. Constant-time. */
export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  let actual;
  try {
    actual = await scrypt(password, Buffer.from(salt, 'base64url'), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** Why a new password cannot be used, or null if it can. */
export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return `The password must be at least ${MIN_PASSWORD} characters.`;
  }
  if (password.length > MAX_PASSWORD) return `The password must be at most ${MAX_PASSWORD} characters.`;
  if (password.trim() !== password) return 'The password must not start or end with a space.';
  return null;
}

function getSetting(db, key) {
  return db.prepare('SELECT value, updated_at, updated_by FROM settings WHERE key = ?').get(key) ?? null;
}

function putSetting(db, key, value, actor) {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
                                    updated_by = excluded.updated_by`,
  ).run(key, value, new Date().toISOString(), actor);
}

export function storedPassword(db, role) {
  return getSetting(db, KEYS[role])?.value ?? null;
}

export async function setPassword(db, role, password, actor) {
  putSetting(db, KEYS[role], await hashPassword(password), actor);
}

export function removePassword(db, role) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(KEYS[role]);
}

/** What the Settings page shows: which passwords exist and when they changed. */
export function passwordStatus(db) {
  const info = (role) => {
    const row = getSetting(db, KEYS[role]);
    return row ? { set: true, updatedAt: row.updated_at, updatedBy: row.updated_by } : { set: false };
  };
  return { admin: info('admin'), viewer: info('viewer') };
}

export function setupNeeded(db) {
  return storedPassword(db, 'admin') === null;
}

/** The role a password logs in as, or null. */
export async function roleFor(db, password) {
  if (typeof password !== 'string' || password === '') return null;
  if (await verifyPassword(password, storedPassword(db, 'admin'))) return 'admin';
  if (await verifyPassword(password, storedPassword(db, 'viewer'))) return 'viewer';
  return null;
}

/**
 * Hashes TT_ADMIN_PASSWORD / TT_VIEWER_PASSWORD into the database when it has
 * none yet. Returns the roles adopted.
 */
export async function adoptEnvPasswords(db, config) {
  const adopted = [];
  for (const role of ['admin', 'viewer']) {
    const value = config[`${role}Password`];
    if (value && storedPassword(db, role) === null) {
      await setPassword(db, role, value, 'server.env');
      adopted.push(role);
    }
  }
  return adopted;
}

/**
 * The one-time setup code, made (and written to the server's log) the first
 * time it is needed. It is kept in memory only; a restart makes a new one.
 */
export function setupCode(ctx) {
  if (!ctx.setupCode) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(8);
    const code = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
    ctx.setupCode = `${code.slice(0, 4)}-${code.slice(4)}`;
    if (!ctx.quiet) {
      process.stdout.write(
        [
          '',
          '  No admin password is set yet. Open the dashboard and enter this setup code',
          `  on the "Set admin password" screen:   ${ctx.setupCode}`,
          '',
        ].join('\n') + '\n',
      );
    }
  }
  return ctx.setupCode;
}

/** Compares a typed setup code with the real one, ignoring case and dashes. */
export function setupCodeMatches(ctx, typed) {
  const clean = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const a = crypto.createHash('sha256').update(clean(typed)).digest();
  const b = crypto.createHash('sha256').update(clean(setupCode(ctx))).digest();
  return crypto.timingSafeEqual(a, b);
}
