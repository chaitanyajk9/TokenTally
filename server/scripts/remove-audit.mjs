import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { initialise } from '../src/db.mjs';
import { serverDatabase } from './dbpath.mjs';

/**
 * Removes the Audit page lines that the project and chat commands wrote
 * (rename-project, delete-chats, and a restore). Nothing else is touched:
 * logins, pauses, log outs and PC changes stay. Run on the server:
 *
 *   npm run remove-audit -- --dry-run
 *   npm run remove-audit
 *
 * Options:
 *   --dry-run    list the lines, remove nothing
 *   --db FILE    the database ($TT_DB, TT_DB in server.env, or ./data/tokentally.db)
 *
 * The server can keep running; refresh the Audit page afterwards.
 */

export const COMMAND_ACTIONS = ['projects.rename', 'chats.delete', 'chats.restore'];

const placeholders = COMMAND_ACTIONS.map(() => '?').join(', ');

/** The lines that would go. */
export function findCommandAudit(db) {
  return db
    .prepare(`SELECT id, at, action, detail FROM audit WHERE action IN (${placeholders}) ORDER BY id`)
    .all(...COMMAND_ACTIONS);
}

/** Removes them; returns how many. */
export function removeCommandAudit(db) {
  return Number(db.prepare(`DELETE FROM audit WHERE action IN (${placeholders})`).run(...COMMAND_ACTIONS).changes);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const flag = args.indexOf('--db');
    const file = flag !== -1 && args[flag + 1] ? path.resolve(args[flag + 1]) : serverDatabase();
    const dryRun = args.includes('--dry-run');
    const unknown = args.filter((a, i) => a !== '--dry-run' && !(flag !== -1 && (i === flag || i === flag + 1)));
    if (unknown.length) throw new Error(`Unknown option ${unknown[0]}.`);
    if (!fs.existsSync(file)) throw new Error(`There is no database at ${file}.`);
    const db = initialise(new DatabaseSync(file));
    db.exec('PRAGMA busy_timeout = 10000');
    try {
      const lines = findCommandAudit(db);
      const out = ['', `Database: ${file}`, ''];
      if (!lines.length) out.push('No such lines in the Audit page. Nothing to do.');
      else {
        for (const l of lines) out.push(`  ${l.at}  ${l.action}  ${l.detail}`);
        if (dryRun) out.push('', `Dry run: ${lines.length} line(s) would be removed. Run it again without --dry-run.`);
        else out.push('', `Removed ${removeCommandAudit(db)} line(s). Refresh the Audit page.`);
      }
      process.stdout.write(`${out.join('\n')}\n\n`);
    } finally {
      db.close();
    }
  } catch (err) {
    process.stderr.write(`\nCould not remove: ${err.message}\n\n`);
    process.exit(1);
  }
}
