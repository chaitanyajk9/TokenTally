import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { audit, developerKey, initialise } from '../src/db.mjs';
import { serverDatabase } from './dbpath.mjs';

/**
 * Gives one person's chats in a project another project name. The chats and
 * their tokens stay as they are; only the name shown changes. Run on the
 * server:
 *
 *   npm run rename-project -- --developer "Asha Patel" --project "old-name=new-name" --dry-run
 *   npm run rename-project -- --developer "Asha Patel" --project "old-name=new-name" --project "other=another"
 *
 * Options:
 *   --developer NAME        whose chats (required; matched without regard to case)
 *   --project "OLD=NEW"     the project as the dashboard shows it, and its new name
 *                           (required, repeatable)
 *   --pc NAME               only chats from this PC
 *   --no-audit              write no line in the dashboard's Audit page
 *   --dry-run               show what would change, change nothing
 *   --db FILE               the database ($TT_DB, TT_DB in server.env, or ./data/tokentally.db)
 *
 * A copy of the database is saved next to it first
 * (`<db>.before-rename-<time>`). The new names are remembered, so a PC that
 * sends the chat again, or a later `npm run import -- … --merge`, keeps them.
 * The audit log gets a line with the new names only. The server can keep
 * running.
 */

const tokens = `(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) +
                 COALESCE(cache_creation_tokens, 0) + COALESCE(cache_read_tokens, 0))`;

/** "OLD=NEW" pairs into a map from the old name (lower case) to the new one. */
export function parsePairs(pairs = []) {
  const map = new Map();
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    const from = pair.slice(0, eq).trim();
    const to = pair.slice(eq + 1).trim();
    if (eq < 1 || !from || !to) throw new Error(`--project needs "Old name=New name", not "${pair}".`);
    if (to.length > 200) throw new Error(`The new name "${to.slice(0, 40)}…" is too long.`);
    map.set(from.toLowerCase(), to);
  }
  return map;
}

/** The chats that would be renamed, with their new name. Changes nothing. */
export function findRenames(db, { developer, projects, pc = null }) {
  if (!developer?.trim()) throw new Error('Say whose chats: --developer "Name".');
  if (!projects?.size) throw new Error('Name at least one project: --project "Old=New".');
  return db
    .prepare(
      `SELECT s.session_id, s.workspace, d.device_name, d.hostname, d.developer_name,
              COALESCE((SELECT SUM(${tokens}) FROM usage_rows u WHERE u.session_id = s.session_id), 0) AS tokens
         FROM sessions s
         JOIN devices d ON d.device_id = s.device_id
        ORDER BY s.workspace, s.started_at`,
    )
    .all()
    .filter(
      (r) =>
        developerKey(r.developer_name) === developerKey(developer) &&
        projects.has(String(r.workspace ?? '').trim().toLowerCase()) &&
        (!pc || [r.device_name, r.hostname].some((n) => String(n ?? '').trim().toLowerCase() === pc.trim().toLowerCase())),
    )
    .map((r) => ({
      sessionId: r.session_id,
      from: r.workspace,
      to: projects.get(String(r.workspace).trim().toLowerCase()),
      pc: r.device_name,
      developer: r.developer_name,
      tokens: r.tokens,
    }));
}

/** Renames what `findRenames` returns, in one transaction, and remembers the names. */
export function renameProjects(db, options, now = new Date()) {
  const chats = findRenames(db, options);
  if (!chats.length) return chats;
  const at = now.toISOString();
  db.exec('BEGIN');
  try {
    for (const c of chats) {
      db.prepare('UPDATE sessions SET workspace = ? WHERE session_id = ?').run(c.to, c.sessionId);
      db.prepare(
        'INSERT OR REPLACE INTO renamed_projects (session_id, project, renamed_at) VALUES (?, ?, ?)',
      ).run(c.sessionId, c.to, at);
    }
    // Only the new names: the old ones are what the rename hides.
    const names = [...new Set(chats.map((c) => c.to))].join(', ');
    if (!options.noAudit) {
      audit(db, 'server', 'projects.rename', null, `${chats.length} chat(s) of ${chats[0].developer} renamed to ${names}, from the command line`, {
        target: chats[0].developer,
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return chats;
}

function parseArgs(args) {
  const raw = [];
  const options = { developer: null, pc: null, dryRun: false, noAudit: false, db: null };
  for (let i = 0; i < args.length; i += 1) {
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${args[i - 1]} needs a value.`);
      return v;
    };
    if (args[i] === '--developer') options.developer = value();
    else if (args[i] === '--project') raw.push(value());
    else if (args[i] === '--pc') options.pc = value();
    else if (args[i] === '--db') options.db = path.resolve(value());
    else if (args[i] === '--dry-run') options.dryRun = true;
    else if (args[i] === '--no-audit') options.noAudit = true;
    else throw new Error(`Unknown option ${args[i]}.`);
  }
  return { ...options, projects: parsePairs(raw) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const file = options.db ?? serverDatabase();
    if (!fs.existsSync(file)) throw new Error(`There is no database at ${file}.`);
    const db = initialise(new DatabaseSync(file));
    db.exec('PRAGMA busy_timeout = 10000');
    try {
      const chats = findRenames(db, options);
      const out = ['', `Database: ${file}`, ''];
      if (!chats.length) {
        out.push(
          `No chats of ${options.developer} in ${[...options.projects.keys()].join(', ')}${options.pc ? ` on ${options.pc}` : ''}. Nothing to do.`,
        );
      } else {
        for (const c of chats) {
          out.push(`  ${c.from}  →  ${c.to}  ·  ${c.pc}  ·  ${c.tokens.toLocaleString('en-US')} tokens  ·  ${c.sessionId}`);
        }
        out.push('', `  ${chats.length} chat(s). Their tokens stay as they are; only the project name changes.`);
        if (options.dryRun) {
          out.push('', 'Dry run: nothing was changed. Run it again without --dry-run to rename.');
        } else {
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          let backup = `${file}.before-rename-${stamp}`;
          for (let n = 2; fs.existsSync(backup); n += 1) backup = `${file}.before-rename-${stamp}-${n}`;
          db.prepare('VACUUM INTO ?').run(backup);
          renameProjects(db, options);
          out.push('', 'Renamed. The new names stay, whatever a PC or a merge sends later.', `Backup from just before: ${backup}`);
        }
      }
      process.stdout.write(`${out.join('\n')}\n\n`);
    } finally {
      db.close();
    }
  } catch (err) {
    process.stderr.write(`\nCould not rename: ${err.message}\n\n`);
    process.exit(1);
  }
}
