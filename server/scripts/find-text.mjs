import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { serverDatabase } from './dbpath.mjs';

/**
 * Searches every table of the database for words (project names, say), to
 * check that nothing you renamed or deleted is still there. Read only: it
 * changes nothing and can run while the server is stopped or running.
 *
 *   npm run find-text -- old-name other-name
 *   npm run find-text -- old-name --db /path/to/tokentally.db
 *
 * Matching ignores case and finds the word inside longer text too. It exits
 * with 0 when nothing is found and 1 when something is.
 */

/** Where each word appears: [{ word, table, column, rows, example }]. */
export function findText(db, words) {
  const found = [];
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((t) => t.name);
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
    for (const column of columns) {
      for (const word of words) {
        const pattern = `%${word.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        const where = `LOWER(CAST("${column}" AS TEXT)) LIKE ? ESCAPE '\\'`;
        const { n } = db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`).get(pattern);
        if (!n) continue;
        const { v } = db.prepare(`SELECT CAST("${column}" AS TEXT) AS v FROM "${table}" WHERE ${where} LIMIT 1`).get(pattern);
        found.push({ word, table, column, rows: n, example: String(v).slice(0, 120) });
      }
    }
  }
  return found;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = args.indexOf('--db');
  const file = flag !== -1 && args[flag + 1] ? path.resolve(args[flag + 1]) : serverDatabase();
  const words = args.filter((a, i) => (flag === -1 || (i !== flag && i !== flag + 1)) && a.trim());
  if (!words.length) {
    process.stderr.write('\nGive the words to look for: npm run find-text -- old-name other-name\n\n');
    process.exit(2);
  }
  if (!fs.existsSync(file)) {
    process.stderr.write(`\nThere is no database at ${file}.\n\n`);
    process.exit(2);
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const found = findText(db, words);
    const out = ['', `Database: ${file}`, `Looked for: ${words.join(', ')}`, ''];
    if (!found.length) {
      out.push('Not found anywhere in the database.');
    } else {
      for (const f of found) {
        out.push(`  "${f.word}" in ${f.table}.${f.column}: ${f.rows} row(s), for example: ${f.example}`);
      }
    }
    process.stdout.write(`${out.join('\n')}\n\n`);
    process.exitCode = found.length ? 1 : 0;
  } finally {
    db.close();
  }
}
