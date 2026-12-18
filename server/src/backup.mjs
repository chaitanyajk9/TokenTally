import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Daily SQLite backups with `VACUUM INTO`, which writes a consistent copy
 * while the server keeps running. One file per day, tokentally-YYYY-MM-DD.db,
 * and files older than TT_BACKUP_KEEP_DAYS are removed.
 */

const NAME = /^tokentally-(\d{4}-\d{2}-\d{2})\.db$/;

function day(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** Writes today's backup if it does not exist yet. Returns its path, or null. */
export function backupIfDue(db, dir, now = new Date()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `tokentally-${day(now)}.db`);
  if (fs.existsSync(target)) return null;
  const tmp = `${target}.tmp-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  db.prepare('VACUUM INTO ?').run(tmp);
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
  return target;
}

/** Removes backups dated more than `keepDays` days before `now`. */
export function pruneBackups(dir, keepDays, now = new Date()) {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - keepDays);
  const limit = day(cutoff);
  const removed = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const entry of entries) {
    const match = NAME.exec(entry);
    if (match && match[1] < limit) {
      fs.rmSync(path.join(dir, entry), { force: true });
      removed.push(entry);
    }
  }
  return removed;
}

/** Checks hourly; the first check runs straight away. Returns the timer. */
export function scheduleBackups(db, config, log = (line) => process.stdout.write(`${line}\n`)) {
  if (!config.backupDir) return null;
  const run = () => {
    try {
      const written = backupIfDue(db, config.backupDir);
      if (written) log(`Backup written: ${written}`);
      const removed = pruneBackups(config.backupDir, config.backupKeepDays);
      if (removed.length > 0) log(`Old backups removed: ${removed.join(', ')}`);
    } catch (err) {
      process.stderr.write(`Backup failed: ${err.message}\n`);
    }
  };
  run();
  const timer = setInterval(run, 3600_000);
  timer.unref();
  return timer;
}
