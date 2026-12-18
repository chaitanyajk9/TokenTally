import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initialise } from '../src/db.mjs';
import { mergeDatabase, parseRenames } from '../scripts/merge.mjs';

/**
 * Adding a ClaudeWatch server's history to a server already in use: chats
 * the agent has are kept, the rest are added once, PCs and names line up.
 */

const FIXTURE = new URL('./fixtures/claudewatch-v3.db', import.meta.url);
const CW_CHAI = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const CW_SHREY = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
const CW_VIN = 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3';
const AG_CHAI = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const AG_SHARED = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
const T = '2026-10-06T09:00:00.000Z';

let dir;
let source;
let target;

function addDevice(db, id, pc, developer, extra = '') {
  db.prepare(
    `INSERT INTO devices (device_id, device_name, developer_name, hostname, status, first_seen_at${extra ? ', client_kind' : ''})
     VALUES (?, ?, ?, ?, 'approved', ?${extra ? ', ?' : ''})`,
  ).run(id, pc, developer, pc, T, ...(extra ? [extra] : []));
}

function addChat(db, id, device, tokens) {
  db.prepare(
    `INSERT INTO sessions (session_id, device_id, state, workspace, git_branch, input_tokens, output_tokens, first_seen_at, updated_at)
     VALUES (?, ?, 'ended', 'secret-project', 'main', ?, 0, ?, ?)`,
  ).run(id, device, tokens, T, T);
  db.prepare(
    `INSERT INTO usage_slots (session_id, device_id, start, last_at, input_tokens, output_tokens, messages, models, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 1, '[]', ?)`,
  ).run(id, device, T, T, tokens, T);
}

/** Tokens per developer, the way the dashboard adds them up. */
function byDeveloper(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(
      db
        .prepare(
          `SELECT d.developer_name AS name,
                  SUM(COALESCE(u.input_tokens,0) + COALESCE(u.output_tokens,0) +
                      COALESCE(u.cache_creation_tokens,0) + COALESCE(u.cache_read_tokens,0)) AS tokens
             FROM usage_rows u JOIN devices d ON d.device_id = u.device_id
            GROUP BY d.developer_name ORDER BY d.developer_name`,
        )
        .all()
        .map((r) => [r.name, r.tokens]),
    );
  } finally {
    db.close();
  }
}

/** Ada's total as ClaudeWatch itself adds it up (slots, or ledger rows without slots). */
function adaInClaudeWatch() {
  const copy = path.join(dir, 'cw-copy.db');
  fs.copyFileSync(FIXTURE, copy);
  initialise(new DatabaseSync(copy)).close();
  return byDeveloper(copy).Ada;
}

function query(file, sql, ...params) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-merge-test-'));
  // ClaudeWatch: the fixture (Ada, schema 3) plus three more people.
  source = path.join(dir, 'claudewatch.db');
  fs.copyFileSync(FIXTURE, source);
  const cw = new DatabaseSync(source);
  addDevice(cw, CW_CHAI, 'chai-pc', 'Chaitanya');
  addDevice(cw, CW_SHREY, 'shared-pc', 'Shreyesh');
  addDevice(cw, CW_VIN, 'shared-pc', 'Vinayak');
  addChat(cw, 'chat-c', CW_CHAI, 1000);
  addChat(cw, 'chat-s', CW_SHREY, 2000);
  addChat(cw, 'chat-v', CW_VIN, 300);
  addChat(cw, 'chat-both', CW_SHREY, 400); // the agent has this one too
  cw.close();

  // This server: the agent on two PCs, with one chat it read itself.
  target = path.join(dir, 'tokentally.db');
  const tt = initialise(new DatabaseSync(target));
  addDevice(tt, AG_CHAI, 'chai-pc', 'Chaitanya Kulkarni', 'agent');
  addDevice(tt, AG_SHARED, 'shared-pc', 'shreyesh', 'agent');
  addChat(tt, 'chat-both', AG_SHARED, 500);
  tt.close();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('merging ClaudeWatch history', () => {
  test('a dry run changes nothing and says what it would do', () => {
    const before = fs.readFileSync(target);
    const r = mergeDatabase(source, target, { dryRun: true });
    assert.equal(r.chatsAdded, 5);
    assert.equal(r.chatsKept, 1);
    assert.deepEqual(r.pcsMatched, ['shared-pc (shreyesh)']);
    assert.deepEqual(
      r.unmatchedNames.map((u) => [u.name, u.suggestion]),
      [
        ['Ada', null],
        ['Chaitanya', 'Chaitanya=Chaitanya Kulkarni'],
        ['Vinayak', 'Vinayak=shreyesh'],
      ],
    );
    assert.equal(r.backup, null);
    assert.ok(fs.readFileSync(target).equals(before), 'the target file is untouched');
  });

  test('adds what is missing once, keeps the agent chats, and backs up first', () => {
    const r = mergeDatabase(source, target, { renames: parseRenames(['Chaitanya=Chaitanya Kulkarni']) });
    assert.ok(fs.existsSync(r.backup));
    assert.deepEqual(byDeveloper(target), {
      Ada: adaInClaudeWatch(),
      'Chaitanya Kulkarni': 1000,
      Vinayak: 300,
      shreyesh: 2000 + 500, // the agent's 500 for chat-both, not ClaudeWatch's 400
    });
    // Chaitanya's history joined the agent PC; Shreyesh matched without regard to case.
    assert.equal(query(target, "SELECT device_id FROM sessions WHERE session_id = 'chat-c'")[0].device_id, AG_CHAI);
    assert.equal(query(target, "SELECT device_id FROM sessions WHERE session_id = 'chat-s'")[0].device_id, AG_SHARED);
    assert.equal(query(target, 'SELECT count(*) AS n FROM devices')[0].n, 4, 'Ada and Vinayak are added as PCs');
    assert.equal(
      query(
        target,
        "SELECT count(*) AS n FROM sessions WHERE session_id != 'chat-both' AND (workspace IS NOT NULL OR git_branch IS NOT NULL)",
      )[0].n,
      0,
      'no project folders or branches are copied',
    );

    const again = mergeDatabase(source, target, { renames: parseRenames(['Chaitanya=Chaitanya Kulkarni']) });
    assert.equal(again.chatsAdded, 0, 'running it again adds nothing');
    assert.equal(byDeveloper(target).shreyesh, 2500);
    assert.equal(query(target, "SELECT count(*) AS n FROM audit WHERE action = 'import.merge'")[0].n, 2);
  });

  test('a rename given on a later run moves chats already added', () => {
    mergeDatabase(source, target);
    assert.equal(byDeveloper(target).Chaitanya, 1000, 'first run: a separate person');
    mergeDatabase(source, target, { renames: parseRenames(['Chaitanya=Chaitanya Kulkarni']) });
    const totals = byDeveloper(target);
    assert.equal(totals.Chaitanya, undefined);
    assert.equal(totals['Chaitanya Kulkarni'], 1000);
    assert.equal(query(target, 'SELECT count(*) AS n FROM devices WHERE device_id = ?', CW_CHAI)[0].n, 0, 'the duplicate PC is gone');
  });

  test('bad input is refused', () => {
    assert.throws(() => parseRenames(['no-equals-sign']), /Old name=New name/);
    assert.throws(() => mergeDatabase(path.join(dir, 'missing.db'), target), /does not exist/);
    assert.throws(() => mergeDatabase(source, path.join(dir, 'missing.db')), /no database/);
  });
});
