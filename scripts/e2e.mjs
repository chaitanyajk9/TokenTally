#!/usr/bin/env node
// End-to-end check: a real server, the real agent binary, made-up transcripts.
//
//   node scripts/e2e.mjs <path to tokentally-agent>
//
// The agent must be a debug build (it reads TT_SERVER_URL at run time). It
// runs against a temporary Claude config folder and data folder, never the
// keychain, and must deliver exactly the expected tokens and no content.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const agentBin = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !fs.existsSync(agentBin)) {
  console.error('usage: node scripts/e2e.mjs <path to tokentally-agent>');
  process.exit(64);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tokentally-e2e-'));
const claudeDir = path.join(tmp, 'claude');
const dataDir = path.join(tmp, 'agent');
const PASSWORD = 'e2e-admin-password-long';
const SECRETS = ['sk-ant-E2E-SECRET', 'PASSWORD=e2e-hunter2', 'e2e-private-client-folder'];

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures += 1;
}

// ---- transcripts ---------------------------------------------------------
const now = Date.now();
const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
const sidShop = randomUUID();
const sidApi = randomUUID();

function assistant(sid, cwd, msg, time, usage, model = 'claude-opus-4-7') {
  return JSON.stringify({
    type: 'assistant',
    sessionId: sid,
    cwd,
    version: '2.1.346',
    gitBranch: 'main',
    timestamp: time,
    requestId: `req_${msg}`,
    message: {
      id: msg,
      role: 'assistant',
      model,
      content: [{ type: 'text', text: SECRETS[1] }, { type: 'tool_use', input: { command: SECRETS[0] } }],
      usage: {
        input_tokens: usage[0],
        output_tokens: usage[1],
        cache_creation_input_tokens: usage[2],
        cache_read_input_tokens: usage[3],
      },
    },
  });
}
const user = (sid, text) => JSON.stringify({ type: 'user', sessionId: sid, message: { role: 'user', content: text } });

const shopCwd = path.join(os.homedir(), SECRETS[2], 'shop');
const apiCwd = path.join(os.homedir(), SECRETS[2], 'api');
const shopDir = path.join(claudeDir, 'projects', '-e2e-shop');
const apiDir = path.join(claudeDir, 'projects', '-e2e-api');
fs.mkdirSync(path.join(apiDir, sidApi, 'subagents'), { recursive: true });
fs.mkdirSync(shopDir, { recursive: true });
const shopFile = path.join(shopDir, `${sidShop}.jsonl`);
fs.writeFileSync(
  shopFile,
  [
    user(sidShop, SECRETS[0]),
    // One reply streamed as two lines with the same usage: counted once.
    assistant(sidShop, shopCwd, 'msg_a', at(20), [10, 200, 3000, 40000]),
    assistant(sidShop, shopCwd, 'msg_a', at(20), [10, 200, 3000, 40000]),
    assistant(sidShop, shopCwd, 'msg_b', at(18), [5, 100, 0, 43000]),
    JSON.stringify({ type: 'assistant', sessionId: sidShop, message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } }),
  ].join('\n') + '\n',
);
fs.writeFileSync(
  path.join(apiDir, `${sidApi}.jsonl`),
  assistant(sidApi, apiCwd, 'msg_c', at(10), [7, 70, 700, 7000], 'claude-sonnet-4-6') + '\n',
);
// A subagent's usage belongs to the parent chat.
fs.writeFileSync(
  path.join(apiDir, sidApi, 'subagents', 'agent-1.jsonl'),
  assistant(sidApi, apiCwd, 'msg_d', at(9), [1, 10, 100, 1000], 'claude-haiku-4-5') + '\n',
);
const sum = (...u) => u.flat().reduce((a, b) => a + b, 0);
let expectShop = sum([10, 200, 3000, 40000], [5, 100, 0, 43000]);
const expectApi = sum([7, 70, 700, 7000], [1, 10, 100, 1000]);

// ---- server --------------------------------------------------------------
const port = await new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'server/src/index.mjs')], {
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    TT_ADMIN_PASSWORD: PASSWORD,
    TT_DB: path.join(tmp, 'server.db'),
    TT_BACKUP_DIR: path.join(tmp, 'backups'),
    TT_UPDATES_DIR: path.join(tmp, 'updates'),
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
let serverExit = null;
server.on('exit', (code, signal) => (serverExit = signal ?? code));
const agentEnv = {
  ...process.env,
  TT_SERVER_URL: base,
  CLAUDE_CONFIG_DIR: claudeDir,
  TOKENTALLY_DATA_DIR: dataDir,
  TOKENTALLY_NO_KEYCHAIN: '1',
  // Never the real `claude` program: a test must not log this PC out.
  TOKENTALLY_CLAUDE_CLI: 'none',
};
const agent = (...args) =>
  spawnSync(agentBin, args, { env: agentEnv, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let headless;
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {}
    if (serverExit !== null) throw new Error(`server exited before it was ready (${serverExit})`);
    if (i > 100) throw new Error('server did not start');
    await sleep(100);
  }

  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  check(login.ok && cookie, 'admin can log in');
  const csrf = (await login.clone().json()).csrfToken;
  const get = async (p) => {
    const res = await fetch(`${base}${p}`, { headers: { cookie } });
    if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
    return res;
  };
  const post = async (p, body) => {
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { cookie, origin: base, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${p}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  };
  let hookProgram = agentBin;
  // The hook as Claude Code runs it: no data-dir variable, the folder in the
  // arguments, the prompt on stdin (which it must not need).
  const hook = (event = 'user-prompt-submit') => {
    const { TOKENTALLY_DATA_DIR: _drop, ...env } = agentEnv;
    void _drop;
    const input =
      event === 'pre-tool-use'
        ? { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: SECRETS[0] } }
        : { hook_event_name: 'UserPromptSubmit', prompt: SECRETS[0] };
    return spawnSync(hookProgram, ['hook', event, '--data-dir', dataDir], {
      env,
      // A large prompt, more than a pipe holds: the hook must read it all.
      input: JSON.stringify(input) + ' '.repeat(256 * 1024),
      encoding: 'utf8',
      timeout: 10_000,
    });
  };
  /** Tokens recorded per chat, and in all. */
  const usage = async () => {
    const data = await (await get('/admin/data')).json();
    const chats = Object.fromEntries(data.sessions.map((c) => [c.sessionId, c.grandTotal]));
    return { chats, total: data.byDeveloper.reduce((sum, d) => sum + (d.grandTotal ?? 0), 0), sessions: data.sessions };
  };

  // ---- setup, status before running, sync ----
  const setup = agent('setup', '--pc-name', 'e2e-pc', '--developer', 'E2E Dev');
  check(setup.status === 0, `setup exits 0 (${setup.status}) ${setup.stderr.trim()}`);
  check(setup.stdout.includes('never collected'), 'setup shows the privacy notice');

  const sync = agent('sync');
  check(sync.status === 0, `sync exits 0 (${sync.status})\n${sync.stdout}${sync.stderr}`);
  check(/Recording/.test(sync.stdout), 'sync reports Recording');

  let report = await usage();
  check(report.total === expectShop + expectApi, `team total ${report.total} = ${expectShop + expectApi}`);
  check(report.chats[sidShop] === expectShop, `chat one ${report.chats[sidShop]} = ${expectShop}`);
  check(report.chats[sidApi] === expectApi, `chat two ${report.chats[sidApi]} (with subagent) = ${expectApi}`);
  const projectOf = Object.fromEntries(report.sessions.map((c) => [c.sessionId, c.project]));
  check(projectOf[sidShop] === 'shop' && projectOf[sidApi] === 'api', 'each chat is recorded with its project name');
  check(report.sessions.every((c) => !('gitBranch' in c)), 'no git branch is recorded');

  const again = agent('sync');
  report = await usage();
  check(again.status === 0 && report.total === expectShop + expectApi, 'a second sync changes nothing');

  const team = await (await get('/admin/team')).json();
  const member = team.developers.find((d) => d.developer === 'E2E Dev');
  check(member?.pcs?.[0]?.pcName === 'e2e-pc', 'the Team page lists the developer with their PC');

  const status = agent('status');
  check(status.status === 0 && status.stdout.includes('e2e-pc / E2E Dev'), 'status shows PC and developer');

  // A rename on the PC reaches the dashboard with the next sync.
  agent('setup', '--pc-name', 'e2e-desk', '--developer', 'E2E Dev');
  agent('sync');
  const renamed = (await (await get('/admin/team')).json()).developers.find((d) => d.developer === 'E2E Dev');
  check(renamed?.pcs?.[0]?.pcName === 'e2e-desk', `a PC renamed with setup shows its new name (${renamed?.pcs?.[0]?.pcName})`);
  agent('setup', '--pc-name', 'e2e-pc', '--developer', 'E2E Dev');
  agent('sync');

  // ---- the pause hook in Claude Code's settings ----
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  const entry = settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0];
  // The small hook program next to the agent when it was built, else the agent.
  const hookBin = path.join(path.dirname(agentBin), `tokentally-hook${process.platform === 'win32' ? '.exe' : ''}`);
  const expected = fs.existsSync(hookBin) ? hookBin : agentBin;
  check(entry?.command === expected && entry?.args?.[0] === 'hook', `sync installed the pause hook (exec form, ${path.basename(expected)})`);
  check(entry?.args?.includes(dataDir), 'the hook entry names the moved data folder');
  const toolEntry = settings.hooks?.PreToolUse?.[0]?.hooks?.[0];
  check(
    toolEntry?.command === entry?.command && toolEntry?.args?.[1] === 'pre-tool-use' && settings.hooks.PreToolUse[0].matcher === '*',
    'sync installed the tool-call hook too',
  );
  hookProgram = entry?.command ?? agentBin;

  // ---- pause, resume ----
  let h = hook();
  check(h.status === 0 && h.stdout === '' && h.stderr === '', `not paused: hook exits 0 silently (${h.status})`);
  await post('/admin/developers/policy', { developer: 'E2E Dev', paused: true, message: 'Budget review' });
  agent('sync');
  h = hook();
  check(h.status === 2, `paused: hook exits 2 (${h.status})`);
  check(h.stderr.trim() === 'Paused by your manager. Budget review', `paused: message on stderr (${h.stderr.trim()})`);
  h = hook('pre-tool-use');
  let stop = null;
  try {
    stop = JSON.parse(h.stdout);
  } catch {
    /* checked below */
  }
  check(
    h.status === 0 && stop?.continue === false && stop?.stopReason === 'Paused by your manager. Budget review' &&
      stop?.hookSpecificOutput?.permissionDecision === 'deny',
    `paused: a running turn stops at its next tool call (${h.status} ${h.stdout.trim()})`,
  );
  check(/Paused by manager/.test(agent('status').stdout), 'status says Paused by manager');
  await post('/admin/developers/policy', { developer: 'E2E Dev', paused: false });
  agent('sync');
  h = hook();
  check(h.status === 0, `resumed: hook exits 0 (${h.status})`);
  h = hook('pre-tool-use');
  check(h.status === 0 && h.stdout === '', `resumed: tool calls go ahead silently (${h.status})`);
  // Claude Code waits for the hook before every prompt.
  const times = [];
  for (let i = 0; i < 15; i++) {
    const t = performance.now();
    hook();
    times.push(performance.now() - t);
  }
  const median = times.sort((a, b) => a - b)[7];
  console.log(`     hook median ${median.toFixed(1)} ms over 15 runs`);
  check(median < 250, `the hook answers quickly (median ${median.toFixed(1)} ms)`);

  // ---- log out (the credential file is made up; it is never read) ----
  const credentials = path.join(claudeDir, '.credentials.json');
  fs.writeFileSync(credentials, '{"fake": true}');
  agent('sync');
  let pcs = (await (await get('/admin/pcs')).json()).pcs;
  check(pcs[0]?.loggedIn === true, 'PC health shows Claude Code logged in');
  check(pcs[0]?.hookStatus === 'ok', `PC health shows the hook OK (${pcs[0]?.hookStatus})`);
  await post(`/admin/devices/${pcs[0].deviceId}`, { action: 'logout' });
  agent('sync');
  check(!fs.existsSync(credentials), 'log out deleted the credentials file');
  const audit = (await (await get('/admin/audit')).json()).entries;
  const logoutEntry = audit.find((e) => e.action === 'device.logout');
  check(logoutEntry?.result === 'ok', `audit log shows the log out succeeded (${logoutEntry?.result}: ${logoutEntry?.detail})`);
  agent('sync');
  pcs = (await (await get('/admin/pcs')).json()).pcs;
  check(pcs[0]?.loggedIn === false, 'PC health shows Claude Code logged out');

  // ---- remove-hook takes out only ours ----
  const rm = agent('remove-hook');
  const after = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  check(rm.status === 0 && after.hooks === undefined, 'remove-hook removes the entry');

  // ---- nothing but metadata reached the server or the agent's files ----
  const exported = await (await get('/admin/export')).text();
  const agentFiles = fs
    .readdirSync(dataDir, { recursive: true })
    .map((f) => path.join(dataDir, f))
    .filter((f) => fs.statSync(f).isFile())
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');
  for (const secret of SECRETS) {
    check(!exported.includes(secret), `server export has no "${secret}"`);
    check(!agentFiles.includes(secret), `agent data folder has no "${secret}"`);
  }
  check(!/"main"/.test(exported), 'server export has no git branch');

  // ---- headless: a new reply arrives while it runs; SIGTERM stops it cleanly ----
  if (process.platform !== 'win32') {
    headless = spawn(agentBin, ['--headless'], { env: agentEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    headless.stderr.on('data', (d) => (log += d));
    await sleep(2000);
    fs.appendFileSync(shopFile, assistant(sidShop, shopCwd, 'msg_e', at(0), [1, 2, 3, 4]) + '\n');
    expectShop += 10;
    // Usage is reported at most once a minute per chat; shutdown sends the rest.
    await sleep(3000);
    headless.kill('SIGTERM');
    const code = await new Promise((resolve) => {
      const t = setTimeout(() => resolve('timeout'), 15_000);
      headless.on('exit', (c) => (clearTimeout(t), resolve(c)));
    });
    check(code === 0, `headless stops on SIGTERM with 0 (${code})`);
    report = await usage();
    check(report.total === expectShop + expectApi, `headless delivered the new reply (${report.total})`);
    if (code !== 0) console.error(log);
  }
} catch (err) {
  console.error(err);
  failures += 1;
} finally {
  headless?.kill('SIGKILL');
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall end-to-end checks passed');
process.exit(failures ? 1 : 0);
