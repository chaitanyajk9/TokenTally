import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { initialise, SCHEMA_VERSION } from '../src/db.mjs';
import { serverDatabase } from './dbpath.mjs';
import { mergeDatabase, parseRenames, printMergeReport } from './merge.mjs';

/**
 * Imports a database from the predecessor server.
 *
 *   npm run import -- /path/to/claudewatch.db            (target: $TT_DB, TT_DB in server.env, or ./data/tokentally.db)
 *   npm run import -- /path/to/claudewatch.db --to /var/lib/tokentally/tokentally.db
 *
 * Into a server already in use, add --merge (see merge.mjs), best with
 * --dry-run first:
 *
 *   npm run import -- /path/to/claudewatch.db --merge --dry-run
 *   npm run import -- /path/to/claudewatch.db --merge --rename "Chaitanya=Chaitanya Kulkarni"
 *
 * The source is opened read-only and copied with VACUUM INTO, which gives a
 * consistent copy even while the old server is still running. The copy is then
 * upgraded in place by the normal schema migrations. A target that already
 * holds PCs is never overwritten.
 */

const TABLES = ['devices', 'sessions', 'usage_slots', 'usage_ledger', 'events', 'audit'];

function count(db, table) {
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  } catch {
    return 0;
  }
}

export function importDatabase(source, target) {
  const from = path.resolve(source);
  const to = path.resolve(target);
  if (!fs.existsSync(from)) throw new Error(`The source database ${from} does not exist.`);
  if (from === to) throw new Error('The source and target are the same file.');

  const src = new DatabaseSync(from, { readOnly: true });
  let sourceVersion;
  try {
    const hasDevices = src
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'devices'")
      .get();
    if (!hasDevices) throw new Error(`${from} is not a ClaudeWatch or TokenTally database.`);
    sourceVersion = src.prepare('PRAGMA user_version').get().user_version;
    if (sourceVersion > SCHEMA_VERSION) {
      throw new Error(
        `${from} was written by a newer server (schema ${sourceVersion}); this one knows ${SCHEMA_VERSION}.`,
      );
    }

    if (fs.existsSync(to)) {
      const existing = new DatabaseSync(to, { readOnly: true });
      const pcs = count(existing, 'devices');
      existing.close();
      if (pcs > 0) {
        throw new Error(
          `${to} already holds ${pcs} PC(s). To add the ClaudeWatch history to a server ` +
            'already in use, add --merge (try --merge --dry-run first).',
        );
      }
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${to}${suffix}`, { force: true });
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    src.prepare('VACUUM INTO ?').run(to);
  } finally {
    src.close();
  }

  const db = new DatabaseSync(to);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    initialise(db);
    const counts = Object.fromEntries(TABLES.map((t) => [t, count(db, t)]));
    return {
      source: from,
      target: to,
      fromVersion: sourceVersion,
      toVersion: db.prepare('PRAGMA user_version').get().user_version,
      counts,
    };
  } finally {
    db.close();
  }
}

/**
 * True when this file was started directly (`node file.mjs`), on every OS, and
 * also under PM2, which loads it through its own wrapper and names the real
 * script in `pm_exec_path`.
 */
function isMainModule(url) {
  const self = fileURLToPath(url);
  const same = (file) => {
    let started = path.resolve(file);
    try {
      started = fs.realpathSync(started); // Node reports the main module's real path
    } catch {}
    // Windows paths are case-insensitive, and the drive letter's case can differ.
    return process.platform === 'win32' ? self.toLowerCase() === started.toLowerCase() : self === started;
  };
  return [process.argv[1], process.env.pm_exec_path].some((file) => file && same(file));
}

/** The values after every `--name` flag. */
function flagValues(args, name) {
  return args.flatMap((a, i) => (a === name && args[i + 1] !== undefined ? [args[i + 1]] : []));
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  const withValue = new Set(['--to', '--rename']);
  const target = flagValues(args, '--to')[0] ?? serverDatabase();
  const positional = args.filter((a, i) => !a.startsWith('--') && !withValue.has(args[i - 1]));
  const source = positional[0];
  if (!source) {
    process.stderr.write(
      [
        'Usage:',
        '  npm run import -- /path/to/claudewatch.db                 into a new, empty database',
        '  npm run import -- /path/to/claudewatch.db --merge --dry-run   preview adding history to this server',
        '  npm run import -- /path/to/claudewatch.db --merge [--rename "Old name=New name" ...]',
        'Options: --to /path/to/target.db',
        '',
      ].join('\n'),
    );
    process.exit(2);
  }
  try {
    if (args.includes('--merge')) {
      const report = mergeDatabase(source, target, {
        renames: parseRenames(flagValues(args, '--rename')),
        dryRun: args.includes('--dry-run'),
      });
      printMergeReport(report);
    } else {
      const result = importDatabase(source, target);
      process.stdout.write(
        [
          `Imported ${result.source}`,
          `      into ${result.target}`,
          `Schema version ${result.fromVersion} -> ${result.toVersion}`,
          ...Object.entries(result.counts).map(([t, n]) => `  ${t.padEnd(13)} ${n}`),
          '',
        ].join('\n'),
      );
    }
  } catch (err) {
    process.stderr.write(`Import failed: ${err.message}\n`);
    process.exit(1);
  }
}
