import * as fs from 'node:fs';
import * as path from 'node:path';
import { sendText } from './http.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.sig': 'text/plain; charset=utf-8',
};

/** The dashboard loads only its own assets and talks only to this origin. */
export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/**
 * Serves `relative` from inside `root`, never outside it whatever the path
 * contains. Returns true when it answered.
 */
export function serveFile(res, root, relative, { csp = true, download = false } = {}) {
  let decoded;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    sendText(res, 400, 'Bad request');
    return true;
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, decoded.replace(/^\/+/, ''));
  if (!resolved.startsWith(base + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return true;
  }
  let data;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw new Error('not a file');
    data = fs.readFileSync(resolved);
  } catch {
    sendText(res, 404, 'Not found');
    return true;
  }
  const headers = {
    'content-type': MIME[path.extname(resolved)] ?? 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
  if (csp) {
    headers['content-security-policy'] = CSP;
    headers['x-frame-options'] = 'DENY';
  }
  if (download) headers['content-disposition'] = `attachment; filename="${path.basename(resolved)}"`;
  res.writeHead(200, headers);
  res.end(data);
  return true;
}
