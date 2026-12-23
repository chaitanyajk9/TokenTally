import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { audit, developerKey, initialise } from '../src/db.mjs';
import { serverDatabase } from './dbpath.mjs';

/**
 * Deletes one person's chats in the projects named, with all their usage.
 * Run on the server:
 *
 *   npm run delete-chats -- --developer "Asha Patel" --project old-name --project other --dry-run
 *   npm run delete-chats -- --developer "Asha Patel" --project old-name --project other
 *
 * Options:
 *   --developer NAME   whose chats (required; matched without regard to case)
 *   --project NAME     a project as the dashboard shows it (required, repeatable)
 *   --pc NAME          only chats from this PC
 *   --no-audit         write no line in the dashboard's Audit page
 *   --dry-run          show what would go, change nothing
 *   --db FILE          the database ($TT_DB, TT_DB in server.env, or ./data/tokentally.db)
 *
 * Before deleting it saves a copy of the database next to it
 * (`<db>.before-delete-<time>`); to undo, stop the server and put that copy
 * back. The deleted chats are remembered, so neither a later
 * `npm run import -- … --merge` nor a PC can add them back. The audit log gets
 * a line without the project names. The server can keep running.
 */

const tokens = `(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) +
                 COALESCE(cache_creation_tokens, 0) + COALESCE(cache_read_tokens, 0))`;

/** The chats that match, with what each one holds. Changes nothing. */
export function findChats(db, { developer, projects, pc = null }) {
  if (!developer?.trim()) throw new Error('Say whose chats: --developer "Name".');
  if (!projects?.length) throw new Error('Name at least one project: --project NAME.');
  const wanted = new Set(projects.map((p) => p.trim().toLowerCase()));
  return db
    .prepare(
      `SELECT s.session_id, s.workspace, s.started_at, d.device_name, d.hostname, d.developer_name,
              COALESCE((SELECT SUM(${tokens}) FROM usage_rows u WHERE u.session_id = s.session_id), 0) AS tokens,
              (SELECT MAX(at) FROM usage_rows u WHERE u.session_id = s.session_id) AS last_at
         FROM sessions s
         JOIN devices d ON d.device_id = s.device_id
        ORDER BY s.workspace, s.started_at`,
    )
    .all()
    .filter(
      (r) =>
        developerKey(r.developer_name) === developerKey(developer) &&
        wanted.has(String(r.workspace ?? '').trim().toLowerCase()) &&
        (!pc || [r.device_name, r.hostname].some((n) => String(n ?? '').trim().toLowerCase() === pc.trim().toLowerCase())),
    )
    .map((r) => ({
      sessionId: r.session_id,
      project: r.workspace,
      pc: r.device_name,
      developer: r.developer_name,
      startedAt: r.started_at,
      lastAt: r.last_at,
      tokens: r.tokens,
    }));
}

/** Deletes the chats `findChats` returns, in one transaction, and remembers them. */
export function deleteChats(db, options, now = new Date()) {
  const chats = findChats(db, options);
  if (!chats.length) return chats;
  const at = now.toISOString();
  db.exec('BEGIN');
  try {
    for (const c of chats) {
      for (const table of ['usage_slots', 'usage_ledger', 'events', 'sessions']) {
        db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(c.sessionId);
      }
      // The project's name is not kept anywhere: deleting is how it is hidden.
      db.prepare(
        'INSERT OR REPLACE INTO deleted_sessions (session_id, deleted_at, developer, project) VALUES (?, ?, ?, NULL)',
      ).run(c.sessionId, at, c.developer);
    }
    const total = chats.reduce((n, c) => n + c.tokens, 0);
    if (!options.noAudit) {
      audit(
        db,
        'server',
        'chats.delete',
        null,
        `${chats.length} chat(s) of ${chats[0].developer} deleted (${total.toLocaleString('en-US')} tokens), from the command line`,
        { target: chats[0].developer },
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return chats;
}

function parseArgs(args) {
  const options = { projects: [], developer: null, pc: null, dryRun: false, noAudit: false, db: null };
  for (let i = 0; i < args.length; i += 1) {
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${args[i - 1]} needs a value.`);
      return v;
    };
    if (args[i] === '--developer') options.developer = value();
    else if (args[i] === '--project') options.projects.push(value());
    else if (args[i] === '--pc') options.pc = value();
    else if (args[i] === '--db') options.db = path.resolve(value());
    else if (args[i] === '--dry-run') options.dryRun = true;
    else if (args[i] === '--no-audit') options.noAudit = true;
    else throw new Error(`Unknown option ${args[i]}.`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const file = options.db ?? serverDatabase();
    if (!fs.existsSync(file)) throw new Error(`There is no database at ${file}.`);
    const db = initialise(new DatabaseSync(file));
    db.exec('PRAGMA busy_timeout = 10000');
    try {
      const chats = findChats(db, options);
      const out = ['', `Database: ${file}`, ''];
      if (!chats.length) {
        out.push(`No chats of ${options.developer} in ${options.projects.join(', ')}${options.pc ? ` on ${options.pc}` : ''}. Nothing to do.`);
      } else {
        for (const c of chats) {
          out.push(
            `  ${c.project}  ·  ${c.pc}  ·  ${(c.startedAt ?? c.lastAt ?? '').slice(0, 10)}  ·  ${c.tokens.toLocaleString('en-US')} tokens  ·  ${c.sessionId}`,
          );
        }
        const total = chats.reduce((n, c) => n + c.tokens, 0);
        out.push('', `  ${chats.length} chat(s), ${total.toLocaleString('en-US')} tokens recorded.`);
        if (options.dryRun) {
          out.push('', 'Dry run: nothing was changed. Run it again without --dry-run to delete these.');
        } else {
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          let backup = `${file}.before-delete-${stamp}`;
          for (let n = 2; fs.existsSync(backup); n += 1) backup = `${file}.before-delete-${stamp}-${n}`;
          db.prepare('VACUUM INTO ?').run(backup);
          deleteChats(db, options);
          out.push(
            '',
            'Deleted. They will not come back from a merge or a PC.',
            `Backup from just before: ${backup}`,
            '(To undo: stop the server, put the backup in place of the database, start it again.)',
          );
        }
      }
      process.stdout.write(`${out.join('\n')}\n\n`);
    } finally {
      db.close();
    }
  } catch (err) {
    process.stderr.write(`\nCould not delete: ${err.message}\n\n`);
    process.exit(1);
  }
}
