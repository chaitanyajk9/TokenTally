import * as crypto from 'node:crypto';

/**
 * Credential handling.
 *
 * Device tokens are stored only as a SHA-256 digest, so a stolen copy of the
 * database cannot be replayed against the API. Comparisons use a
 * constant-time check to avoid leaking information through timing.
 */

export function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function tokenMatches(token, expectedHash) {
  if (typeof token !== 'string' || typeof expectedHash !== 'string') return false;
  const actual = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/** Extracts a bearer token from the Authorization header. */
export function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * Constant-time comparison for the admin password and enrolment token.
 *
 * Both are shared secrets compared on every request, so an early-exit string
 * comparison would be a timing oracle.
 */
export function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Parses HTTP Basic credentials, used for the admin dashboard. */
export function basicCredentials(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const index = decoded.indexOf(':');
    if (index === -1) return null;
    return { user: decoded.slice(0, index), password: decoded.slice(index + 1) };
  } catch {
    return null;
  }
}

/**
 * Minimal fixed-window rate limiter.
 *
 * Applied to registration so an unauthenticated endpoint on the LAN cannot be
 * used to flood the device table.
 */
export class RateLimiter {
  #hits = new Map();

  constructor(limit = 20, windowMs = 60_000) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  allow(key) {
    const now = Date.now();
    const entry = this.#hits.get(key);
    if (!entry || now - entry.start > this.windowMs) {
      this.#hits.set(key, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    if (entry.count > this.limit) return false;
    return true;
  }

  /** Drops stale windows so the map cannot grow without bound. */
  prune() {
    const now = Date.now();
    for (const [key, entry] of this.#hits) {
      if (now - entry.start > this.windowMs) this.#hits.delete(key);
    }
  }
}
