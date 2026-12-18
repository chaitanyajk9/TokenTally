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
const agentEnv = {
  ...process.env,
  TT_SERVER_URL: base,
  CLAUDE_CONFIG_DIR: claudeDir,
  TOKENTALLY_DATA_DIR: dataDir,
  TOKENTALLY_NO_KEYCHAIN: '1',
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
  const get = async (p) => {
    const res = await fetch(`${base}${p}`, { headers: { cookie } });
    if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
    return res;
  };
  const projects = async () => (await get('/admin/projects')).json();

  // ---- setup, status before running, sync ----
  const setup = agent('setup', '--pc-name', 'e2e-pc', '--developer', 'E2E Dev');
  check(setup.status === 0, `setup exits 0 (${setup.status}) ${setup.stderr.trim()}`);
  check(setup.stdout.includes('never collected'), 'setup shows the privacy notice');

  const sync = agent('sync');
  check(sync.status === 0, `sync exits 0 (${sync.status})\n${sync.stdout}${sync.stderr}`);
  check(/Recording/.test(sync.stdout), 'sync reports Recording');

  let report = await projects();
  const dev = report.developers.find((d) => d.developer === 'E2E Dev') ?? report.developers[0];
  const byName = Object.fromEntries((dev?.projects ?? []).map((p) => [p.project, p.tokens]));
  check(report.total.tokens === expectShop + expectApi, `team total ${report.total.tokens} = ${expectShop + expectApi}`);
  check(byName.shop === expectShop, `project shop ${byName.shop} = ${expectShop}`);
  check(byName.api === expectApi, `project api ${byName.api} (with subagent) = ${expectApi}`);

  const again = agent('sync');
  report = await projects();
  check(again.status === 0 && report.total.tokens === expectShop + expectApi, 'a second sync changes nothing');

  const status = agent('status');
  check(status.status === 0 && status.stdout.includes('e2e-pc / E2E Dev'), 'status shows PC and developer');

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
    report = await projects();
    check(report.total.tokens === expectShop + expectApi, `headless delivered the new reply (${report.total.tokens})`);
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
