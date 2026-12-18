import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { audit, initialise } from '../src/db.mjs';
import { removePassword, setupNeeded } from '../src/passwords.mjs';
import { serverDatabase } from './dbpath.mjs';

/**
 * For a forgotten admin password. Run on the server:
 *
 *   npm run reset-password                 (database: $TT_DB, TT_DB in server.env, or ./data/tokentally.db)
 *   npm run reset-password -- --db /var/lib/tokentally/tokentally.db
 *
 * It deletes the stored admin password and signs everyone out. Nothing else
 * changes. The server does not need a restart: the next visit to the
 * dashboard shows the "Set admin password" screen, and the setup code it asks
 * for appears in the server's log (pm2 logs tokentally).
 */

function databasePath(args) {
  const flag = args.indexOf('--db');
  return flag !== -1 && args[flag + 1] ? path.resolve(args[flag + 1]) : serverDatabase();
}

export function resetAdminPassword(file) {
  if (!fs.existsSync(file)) throw new Error(`There is no database at ${file}.`);
  const db = initialise(new DatabaseSync(file));
  try {
    const wasSet = !setupNeeded(db);
    removePassword(db, 'admin');
    db.prepare('DELETE FROM web_sessions').run();
    if (wasSet) audit(db, 'server', 'password.reset', null, 'admin password removed from the command line');
    return wasSet;
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const file = databasePath(process.argv.slice(2));
    const wasSet = resetAdminPassword(file);
    process.stdout.write(
      [
        '',
        wasSet ? `The admin password is removed from ${file}.` : `No admin password was set in ${file}.`,
        'Everyone is signed out. Open the dashboard: it asks for a new admin password and a',
        'setup code. The code is in the server log, for example: pm2 logs tokentally',
        '',
      ].join('\n'),
    );
  } catch (err) {
    process.stderr.write(`\nCould not reset the password: ${err.message}\n\n`);
    process.exit(1);
  }
}
