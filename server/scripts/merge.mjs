import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { audit, developerKey, initialise, isDeletedSession, projectFor, SCHEMA_VERSION } from '../src/db.mjs';
import { projectName } from '../src/ingest.mjs';

/**
 * Adds the usage history from a ClaudeWatch server's database to a server
 * that is already in use, without counting anything twice.
 *
 *   npm run import -- /path/to/claudewatch.db --merge [--dry-run] [--rename "Old=New" ...]
 *
 * Why: Claude Code deletes a chat's transcript 30 days after it was last
 * used, so the agent, installed later, can only read the chats still on the
 * PC. The ClaudeWatch extension recorded every reply as it happened, so its
 * server still has the months before that.
 *
 * Rules:
 * - A chat (session id) the agent reported is left alone: the agent read its
 *   whole transcript, helper agents included, so its figures are the better
 *   ones. Chats this server has never seen are added, with their usage by
 *   15-minute slot and by day. A chat added by an earlier merge (still owned
 *   by an extension PC) is brought up to date when ClaudeWatch has recorded
 *   more since, so the merge can be run again and again, as a sync, until
 *   every PC runs the agent.
 * - A ClaudeWatch PC with the same PC name and developer as a PC already
 *   here is the same PC: its chats are added to that PC. Others are added as
 *   PCs of their own (shown as running the old extension until the agent is
 *   installed there; the agent then takes their chats over).
 * - Developer names are matched without regard to case, and written the way
 *   this server already writes them. `--rename "Chaitanya=Chaitanya Kulkarni"`
 *   joins a name that was typed differently on the two systems.
 * - The project is copied by name only (the last part of the folder);
 *   git branches are not copied. A chat here with no project gets
 *   ClaudeWatch's.
 * - A chat deleted here with `npm run delete-chats` is never added back, and
 *   a project renamed with `npm run rename-project` keeps its new name.
 * - A copy of the target database is saved next to it first.
 * - Running it again adds nothing new.
 */

const USAGE_TABLES = ['usage_slots', 'usage_ledger'];

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

/** "Old=New" pairs into a map from the old name's key to the new name. */
export function parseRenames(pairs = []) {
  const map = new Map();
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq < 1 || eq === pair.length - 1) throw new Error(`--rename needs "Old name=New name", not "${pair}".`);
    map.set(developerKey(pair.slice(0, eq)), pair.slice(eq + 1).trim());
  }
  return map;
}

export function mergeDatabase(source, target, { renames = new Map(), dryRun = false, now = new Date() } = {}) {
  const from = path.resolve(source);
  const to = path.resolve(target);
  if (!fs.existsSync(from)) throw new Error(`The ClaudeWatch database ${from} does not exist.`);
  if (!fs.existsSync(to)) throw new Error(`There is no database at ${to}. Start the server once first, or import without --merge.`);
  if (from === to) throw new Error('The source and target are the same file.');

  // Bring a copy of the source to this server's schema, so the columns match.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-merge-'));
  const copy = path.join(tmpDir, 'source.db');
  const src0 = new DatabaseSync(from, { readOnly: true });
  try {
    const hasDevices = src0.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'devices'").get();
    if (!hasDevices) throw new Error(`${from} is not a ClaudeWatch database.`);
    const version = src0.prepare('PRAGMA user_version').get().user_version;
    if (version > SCHEMA_VERSION) throw new Error(`${from} has a newer schema (${version}) than this server (${SCHEMA_VERSION}).`);
    src0.prepare('VACUUM INTO ?').run(copy);
  } finally {
    src0.close();
  }
  const src = initialise(new DatabaseSync(copy));
  const db = new DatabaseSync(to);
  db.exec('PRAGMA busy_timeout = 10000');
  initialise(db);

  const report = {
    source: from,
    target: to,
    backup: null,
    pcsMatched: [],
    pcsAdded: [],
    chatsAdded: 0,
    chatsUpdated: 0,
    chatsKept: 0,
    chatsDeletedHere: 0,
    tokensAdded: 0,
    tokensUpdated: 0,
    projectsFilled: 0,
    unmatchedNames: [],
    dryRun,
  };
  try {
    // ---- developer names: this server's spelling wins ----
    const known = new Map();
    for (const r of db.prepare('SELECT DISTINCT developer_name FROM devices').all()) {
      const name = r.developer_name?.trim();
      if (name) known.set(developerKey(name), name);
    }
    const nameFor = (name) => {
      const trimmed = String(name ?? '').trim();
      const renamed = renames.get(developerKey(trimmed)) ?? trimmed;
      return known.get(developerKey(renamed)) ?? renamed;
    };

    // ---- PCs ----
    const targetDevices = db.prepare('SELECT * FROM devices').all();
    const pcKey = (d) => (d.device_name || d.hostname || '').trim().toLowerCase();
    const deviceMap = new Map();
    const newDevices = [];
    // From an earlier merge: PCs to fold into the matching PC, or to rename.
    const folds = [];
    const renamed = [];
    for (const d of src.prepare('SELECT * FROM devices').all()) {
      const developer = nameFor(d.developer_name);
      const earlier = targetDevices.find((t) => t.device_id === d.device_id);
      const match = targetDevices.find(
        (t) =>
          t.device_id !== d.device_id &&
          pcKey(t) !== '' &&
          pcKey(t) === pcKey(d) &&
          developerKey(t.developer_name) === developerKey(developer),
      );
      if (earlier && match && earlier.client_kind !== 'agent') {
        folds.push({ from: earlier.device_id, to: match.device_id });
        deviceMap.set(d.device_id, match.device_id);
        report.pcsMatched.push(`${d.device_name} (${developer})`);
        continue;
      }
      if (earlier) {
        deviceMap.set(d.device_id, d.device_id);
        if (developer && developer !== String(earlier.developer_name ?? '').trim()) {
          renamed.push({ id: d.device_id, developer });
        }
        continue;
      }
      if (match) {
        deviceMap.set(d.device_id, match.device_id);
        report.pcsMatched.push(`${d.device_name} (${developer})`);
        continue;
      }
      deviceMap.set(d.device_id, d.device_id);
      newDevices.push({ ...d, developer_name: developer || d.developer_name });
      report.pcsAdded.push(`${d.device_name} (${developer || 'no name'})`);
      if (developer && !known.has(developerKey(developer))) {
        const samePcHere = targetDevices.find((t) => pcKey(t) !== '' && pcKey(t) === pcKey(d));
        report.unmatchedNames.push({
          name: developer,
          pc: d.device_name,
          suggestion: samePcHere?.developer_name ? `${developer}=${samePcHere.developer_name.trim()}` : null,
        });
      }
    }

    // ---- chats ----
    const here = new Map(
      db.prepare('SELECT session_id, device_id, workspace FROM sessions').all().map((r) => [r.session_id, r]),
    );
    const agentPcs = new Set(targetDevices.filter((t) => t.client_kind === 'agent').map((t) => t.device_id));
    const tokensOf = (r) =>
      (r.input_tokens ?? 0) + (r.output_tokens ?? 0) + (r.cache_creation_tokens ?? 0) + (r.cache_read_tokens ?? 0);
    // What counts is what the dashboard sums: a chat's slots, or its ledger rows if it has none.
    const usageOf = (dbx, sessionId) => {
      const slots = dbx.prepare('SELECT * FROM usage_slots WHERE session_id = ?').all(sessionId);
      const rows = slots.length ? slots : dbx.prepare('SELECT * FROM usage_ledger WHERE session_id = ?').all(sessionId);
      return rows.reduce((n, r) => n + tokensOf(r), 0);
    };
    const sessions = src.prepare('SELECT * FROM sessions').all();
    const adding = [];
    const updating = [];
    const projects = [];
    for (const s of sessions) {
      if (!deviceMap.has(s.device_id)) continue;
      if (isDeletedSession(db, s.session_id)) {
        report.chatsDeletedHere += 1;
        continue;
      }
      const mine = here.get(s.session_id);
      if (!mine) {
        adding.push(s);
        report.tokensAdded += usageOf(src, s.session_id);
        continue;
      }
      // An extension PC's chat (from an earlier merge) that ClaudeWatch has recorded more of since.
      if (!agentPcs.has(mine.device_id) && !folds.some((f) => f.from === mine.device_id)) {
        const before = usageOf(db, s.session_id);
        const after = usageOf(src, s.session_id);
        if (after > before) {
          updating.push({ s, device: mine.device_id });
          report.tokensUpdated += after - before;
          continue;
        }
      }
      report.chatsKept += 1;
      const project = projectName(s.workspace);
      if (!mine.workspace && project) projects.push({ id: s.session_id, project });
    }
    report.chatsAdded = adding.length;
    report.chatsUpdated = updating.length;
    report.projectsFilled = projects.length;

    if (dryRun) return report;

    // ---- write: a backup first, then everything in one transaction ----
    const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, '-');
    report.backup = `${to}.before-merge-${stamp}`;
    for (let n = 2; fs.existsSync(report.backup); n += 1) report.backup = `${to}.before-merge-${stamp}-${n}`;
    db.prepare('VACUUM INTO ?').run(report.backup);

    const insert = (table, row, skip = []) => {
      const cols = columns(db, table).filter((c) => c in row && !skip.includes(c));
      db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
        ...cols.map((c) => row[c]),
      );
    };
    db.exec('BEGIN');
    try {
      for (const { from: old, to: into } of folds) {
        for (const table of ['sessions', ...USAGE_TABLES]) {
          db.prepare(`UPDATE ${table} SET device_id = ? WHERE device_id = ?`).run(into, old);
        }
        db.prepare('DELETE FROM events WHERE device_id = ?').run(old);
        db.prepare('DELETE FROM devices WHERE device_id = ?').run(old);
      }
      for (const { id, developer } of renamed) {
        db.prepare('UPDATE devices SET developer_name = ? WHERE device_id = ?').run(developer, id);
      }
      for (const d of newDevices) insert('devices', d);
      const copyChat = (s, device) => {
        insert('sessions', {
          ...s,
          device_id: device,
          workspace: projectFor(db, s.session_id, projectName(s.workspace)),
          git_branch: null,
        });
        for (const table of USAGE_TABLES) {
          for (const r of src.prepare(`SELECT * FROM ${table} WHERE session_id = ?`).all(s.session_id)) {
            insert(table, { ...r, device_id: device }, ['id']);
          }
        }
      };
      for (const s of adding) copyChat(s, deviceMap.get(s.device_id));
      for (const { s, device } of updating) {
        for (const table of USAGE_TABLES) db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(s.session_id);
        db.prepare('DELETE FROM sessions WHERE session_id = ?').run(s.session_id);
        copyChat(s, device);
      }
      for (const { id, project } of projects) {
        db.prepare('UPDATE sessions SET workspace = ? WHERE session_id = ? AND workspace IS NULL').run(project, id);
      }
      audit(
        db,
        'server',
        'import.merge',
        null,
        `${report.chatsAdded} chats and ${report.pcsAdded.length} PCs added, ${report.chatsUpdated} chats updated, from ${path.basename(from)}`,
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return report;
  } finally {
    db.close();
    src.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function printMergeReport(r, write = (s) => process.stdout.write(s)) {
  const big = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : String(n));
  const lines = [
    '',
    r.dryRun ? 'Dry run: nothing was written. Without --dry-run this would:' : 'Merged:',
    `  from  ${r.source}`,
    `  into  ${r.target}`,
    r.backup ? `  backup of the target before the merge: ${r.backup}` : null,
    '',
    `  Chats added:            ${r.chatsAdded} (${big(r.tokensAdded)} tokens)`,
    `  Chats brought up to date: ${r.chatsUpdated} (${big(r.tokensUpdated)} more tokens)`,
    `  Chats already here:     ${r.chatsKept} (kept as they are)`,
    `  Project names filled in: ${r.projectsFilled}`,
    r.chatsDeletedHere ? `  Chats deleted here, not added back: ${r.chatsDeletedHere}` : null,
    `  PCs matched to one here: ${r.pcsMatched.length ? r.pcsMatched.join(', ') : 'none'}`,
    `  PCs added:              ${r.pcsAdded.length ? r.pcsAdded.join(', ') : 'none'}`,
    '',
  ];
  if (r.unmatchedNames.length) {
    lines.push('  These developer names are new to this server. If one is a person already here under');
    lines.push('  another spelling, add --rename (running the merge again is safe: nothing is added twice,');
    lines.push('  and chats already added move to the right person and PC):');
    for (const u of r.unmatchedNames) {
      lines.push(`    ${u.name} on ${u.pc}${u.suggestion ? `   e.g. --rename "${u.suggestion}"` : ''}`);
    }
    lines.push('');
  }
  write(lines.filter((l) => l !== null).join('\n') + '\n');
}
