import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The database the server uses: $TT_DB, else TT_DB in server.env next to
 * package.json (the PM2 setup), else ./data/tokentally.db. Relative paths are
 * taken from the server folder, as the server does.
 */
export function serverDatabase() {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  let db = process.env.TT_DB;
  const envFile = path.join(root, 'server.env');
  if (!db && fs.existsSync(envFile)) {
    const line = fs
      .readFileSync(envFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('TT_DB='));
    if (line) db = line.slice('TT_DB='.length).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return path.resolve(root, db || './data/tokentally.db');
}
