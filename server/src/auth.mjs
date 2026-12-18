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
 * Constant-time comparison for the enrolment token, a shared secret compared
 * on every registration, where an early-exit comparison would be a timing
 * oracle. (Dashboard passwords are scrypt hashes, see passwords.mjs.)
 */
export function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}


/**
 * Minimal fixed-window rate limiter.
 *
 * Applied to registration so an unauthenticated endpoint on the LAN cannot be
 * used to flood the device table, and to failed dashboard logins.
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

  /** Whether another hit would still be allowed, without counting one. */
  peek(key) {
    const entry = this.#hits.get(key);
    if (!entry || Date.now() - entry.start > this.windowMs) return true;
    return entry.count < this.limit;
  }

  /** Drops stale windows so the map cannot grow without bound. */
  prune() {
    const now = Date.now();
    for (const [key, entry] of this.#hits) {
      if (now - entry.start > this.windowMs) this.#hits.delete(key);
    }
  }
}

/**
 * The caller's address. Behind a reverse proxy (TT_TRUST_PROXY=true) it is the
 * first X-Forwarded-For entry; otherwise the socket peer, because the header
 * can be forged by anyone who reaches the server directly.
 */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim() !== '') {
      return forwarded.split(',')[0].trim();
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Whether the request reached us (or the proxy in front of us) over HTTPS. */
export function isHttps(req, trustProxy) {
  if (req.socket.encrypted) return true;
  return trustProxy && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';
}

/** The origin the browser should be on, e.g. http://192.168.2.5:3000. */
export function expectedOrigin(req, trustProxy) {
  const host =
    (trustProxy && typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : req.headers.host) ?? '';
  return `${isHttps(req, trustProxy) ? 'https' : 'http'}://${host}`;
}
