import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, closeDatabase } from './db.mjs';
import { RateLimiter } from './auth.mjs';
import { loadConfig, ENV_HELP } from './config.mjs';
import { sendJson, sendText } from './http.mjs';
import { serveFile } from './static.mjs';
import { scheduleBackups } from './backup.mjs';
import {
  handleRegister,
  handleHeartbeat,
  handleEvents,
  handleSessionWrite,
  handleDeviceStatus,
} from './deviceApi.mjs';
import {
  handleDashboard,
  handleDashboardData,
  handleDeviceAction,
  handleExport,
  handleCsv,
} from './adminApi.mjs';
import {
  handleLogin,
  handleLogout,
  handleMe,
  handleRemoveViewer,
  handleSelfLink,
  handleSetPassword,
  handleSettings,
  handleSetup,
  pruneWebSessions,
  readWebSession,
  requireRole,
} from './web.mjs';
import { adoptEnvPasswords, passwordStatus, setupCode, setupNeeded } from './passwords.mjs';
import { usageByDeveloper, overview } from './queries.mjs';
import {
  handleAgentEvents,
  handleAgentHeartbeat,
  handleAgentPolicy,
  handleAgentRegister,
  handleCommandResult,
  handleSelfLinkRequest,
} from './agentApi.mjs';
import {
  handleAudit,
  handleControls,
  handleDeveloperPolicy,
  handlePcs,
  handleTeam,
} from './controlsApi.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, '..', 'public');
export const VERSION = JSON.parse(
  fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'),
).version;

/** Dashboard files anyone may load: the login page and what it needs. */
const PUBLIC_FILES = new Set(['/login.html', '/login.js', '/setup.js', '/styles.css']);

/**
 * This machine's non-loopback IPv4 addresses, most likely-useful first.
 * Docker and other virtual bridges are left out.
 */
function lanAddresses() {
  const skip = /^(docker|br-|veth|virbr|tailscale|lo)/;
  const found = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (skip.test(name)) continue;
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) found.push({ name, address: addr.address });
    }
  }
  const isPrivate = (ip) =>
    /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  return found.sort((a, b) => Number(isPrivate(b.address)) - Number(isPrivate(a.address)));
}

function redirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

export function createServer(ctx) {
  const { config } = ctx;
  ctx.loginLimiter ??= new RateLimiter(5, 15 * 60_000);
  ctx.startedAt ??= Date.now();
  // TT_ADMIN_PASSWORD / TT_VIEWER_PASSWORD from an older setup move into the
  // database once; every request waits for that.
  ctx.passwordsReady ??= adoptEnvPasswords(ctx.db, config);
  const legacy = config.basePath.replace(/\/+$/, '');

  /** Routes that need a dashboard login: [method, path, minimum role, handler]. */
  const webRoutes = [
    ['GET', '/admin/dashboard', 'developer', (req, res, url, s) => handleDashboard(ctx, req, res, url, s)],
    ['GET', '/admin/data', 'viewer', (req, res, url) => handleDashboardData(ctx, req, res, url)],
    ['GET', '/admin/export', 'viewer', (req, res) => handleExport(ctx, req, res)],
    ['GET', '/admin/export.csv', 'viewer', (req, res, url) => handleCsv(ctx, req, res, url)],
    ['GET', '/admin/pcs', 'viewer', (req, res) => handlePcs(ctx, req, res)],
    ['GET', '/admin/team', 'viewer', (req, res) => handleTeam(ctx, req, res)],
    ['GET', '/admin/audit', 'viewer', (req, res, url) => handleAudit(ctx, req, res, url)],
    ['GET', '/admin/controls', 'admin', (req, res) => handleControls(ctx, req, res)],
    ['POST', '/admin/developers/policy', 'admin', (req, res, url, s) => handleDeveloperPolicy(ctx, req, res, s)],
    ['GET', '/admin/settings', 'admin', (req, res) => handleSettings(ctx, req, res)],
    ['POST', '/admin/settings/password', 'admin', (req, res, url, s) => handleSetPassword(ctx, req, res, s)],
    ['POST', '/admin/settings/viewer/remove', 'admin', (req, res, url, s) => handleRemoveViewer(ctx, req, res, s)],
  ];

  return http.createServer(async (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return sendText(res, 400, 'Bad request');
    }
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    const log = (status) => {
      // Never log request bodies, cookies or Authorization headers.
      if (ctx.quiet) return;
      process.stdout.write(
        `${new Date().toISOString()} ${method} ${route} -> ${status} ${Date.now() - started}ms\n`,
      );
    };

    try {
      await ctx.passwordsReady;
      // ---- Monitoring ----------------------------------------------------
      if (route === '/healthz' || route === '/health' || route === `${legacy}/health`) {
        let dbOk = false;
        try {
          dbOk = ctx.db.prepare('SELECT 1 AS ok').get().ok === 1;
        } catch {
          dbOk = false;
        }
        sendJson(res, dbOk ? 200 : 503, {
          ok: dbOk,
          db: dbOk ? 'ok' : 'error',
          version: VERSION,
          uptimeS: Math.round((Date.now() - ctx.startedAt) / 1000),
          serverTime: new Date().toISOString(),
        });
        return log(res.statusCode);
      }

      // ---- Update feed for the agent (no login; installers are not secret)
      if (method === 'GET' && route.startsWith('/updates/')) {
        serveFile(res, config.updatesDir, route.slice('/updates/'.length), {
          csp: false,
          download: !route.endsWith('.json'),
        });
        return log(res.statusCode);
      }

      // ---- Agent device API ----------------------------------------------
      if (route.startsWith('/api/v1/devices/')) {
        const sub = route.slice('/api/v1/devices/'.length);
        const commandResult = /^commands\/(\d{1,12})\/result$/.exec(sub);
        if (sub === 'register' && method === 'POST') await handleAgentRegister(ctx, req, res);
        else if (sub === 'heartbeat' && method === 'POST') await handleAgentHeartbeat(ctx, req, res);
        else if (sub === 'policy' && method === 'GET') handleAgentPolicy(ctx, req, res, url);
        else if (sub === 'events' && method === 'POST') await handleAgentEvents(ctx, req, res);
        else if (sub === 'self-link' && method === 'POST') await handleSelfLinkRequest(ctx, req, res);
        else if (commandResult && method === 'POST') await handleCommandResult(ctx, req, res, commandResult[1]);
        else sendJson(res, 404, { error: 'Not found' });
        return log(res.statusCode);
      }

      // ---- Legacy device API (the predecessor VS Code extension) ---------
      if (route === `${legacy}/devices/register` && method === 'POST') {
        await handleRegister(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === `${legacy}/devices/heartbeat` && method === 'POST') {
        await handleHeartbeat(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === `${legacy}/devices/events` && method === 'POST') {
        await handleEvents(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === `${legacy}/devices/status` && method === 'GET') {
        handleDeviceStatus(ctx, req, res, url);
        return log(res.statusCode);
      }
      for (const kind of ['start', 'update', 'end']) {
        if (route === `${legacy}/sessions/${kind}` && method === 'POST') {
          await handleSessionWrite(ctx, req, res, `session.${kind}`);
          return log(res.statusCode);
        }
      }
      if (route === `${legacy}/usage/summary` && method === 'GET') {
        if (!requireRole(ctx, req, res, 'viewer')) return log(res.statusCode);
        sendJson(res, 200, { overview: overview(ctx.db), byDeveloper: usageByDeveloper(ctx.db) });
        return log(200);
      }

      // ---- Dashboard login -------------------------------------------------
      if (route === '/auth/login' && method === 'POST') {
        await handleLogin(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === '/auth/setup' && method === 'POST') {
        await handleSetup(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === '/auth/logout' && method === 'POST') {
        handleLogout(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === '/auth/me' && method === 'GET') {
        handleMe(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === '/auth/self' && method === 'GET') {
        handleSelfLink(ctx, req, res, url);
        return log(res.statusCode);
      }

      // ---- Dashboard data and actions --------------------------------------
      for (const [m, p, role, handler] of webRoutes) {
        if (route === p && method === m) {
          const session = requireRole(ctx, req, res, role);
          if (!session) return log(res.statusCode);
          await handler(req, res, url, session);
          return log(res.statusCode);
        }
      }
      const deviceAction = /^\/admin\/devices\/([0-9a-f-]{36})$/i.exec(route);
      if (deviceAction && method === 'POST') {
        const session = requireRole(ctx, req, res, 'admin');
        if (!session) return log(res.statusCode);
        await handleDeviceAction(ctx, req, res, deviceAction[1], session);
        return log(res.statusCode);
      }

      // ---- Dashboard pages -------------------------------------------------
      if (method === 'GET' && !route.startsWith('/admin') && !route.startsWith('/api')) {
        // Until an admin password exists, every page leads to the setup screen.
        const firstRun = setupNeeded(ctx.db);
        if (route === '/setup') {
          if (!firstRun) {
            redirect(res, '/login');
            return log(302);
          }
          setupCode(ctx); // made now and written to the log, if not already
          serveFile(res, PUBLIC_DIR, 'setup.html');
          return log(res.statusCode);
        }
        if (route === '/login') {
          if (firstRun) {
            redirect(res, '/setup');
            return log(302);
          }
          serveFile(res, PUBLIC_DIR, 'login.html');
          return log(res.statusCode);
        }
        if (PUBLIC_FILES.has(route)) {
          serveFile(res, PUBLIC_DIR, route);
          return log(res.statusCode);
        }
        if (!readWebSession(ctx, req)) {
          redirect(res, firstRun ? '/setup' : '/login');
          return log(302);
        }
        serveFile(res, PUBLIC_DIR, route === '/' ? 'index.html' : url.pathname);
        return log(res.statusCode);
      }

      sendJson(res, 404, { error: 'Not found' });
      return log(404);
    } catch (err) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      // The message is logged; the caller gets a generic body for a 500.
      process.stderr.write(`${new Date().toISOString()} ERROR ${method} ${route}: ${err?.message}\n`);
      if (!res.headersSent) {
        sendJson(res, status, { error: status === 500 ? 'Internal server error.' : String(err.message) });
      }
      return log(status);
    }
  });
}

export function start() {
  const config = loadConfig();
  const db = openDatabase(config.db);
  const ctx = { db, config, limiter: new RateLimiter(20, 60_000) };
  const server = createServer(ctx);

  const housekeeping = setInterval(() => {
    ctx.limiter.prune();
    ctx.loginLimiter.prune();
    pruneWebSessions(db);
  }, 60_000);
  housekeeping.unref();
  const backupTimer = scheduleBackups(db, config);

  server.on('error', (err) => {
    const port = config.port;
    if (err.code === 'EADDRINUSE') {
      process.stderr.write(
        [
          '',
          `ClaudeWatch server could not start: port ${port} is already in use.`,
          '',
          '  Most often an earlier copy of this server is still running. Find it:',
          `    ss -ltnp | grep :${port}`,
          `  Or use another port:  PORT=3001 npm start`,
          '',
        ].join('\n'),
      );
    } else if (err.code === 'EACCES') {
      process.stderr.write(
        `\nClaudeWatch server could not start: permission denied for port ${port}. Use a port above 1023.\n\n`,
      );
    } else {
      process.stderr.write(`\nClaudeWatch server could not start: ${err.message}\n\n`);
    }
    closeDatabase();
    process.exit(1);
  });

  server.listen(config.port, config.host, async () => {
    const adopted = await ctx.passwordsReady;
    const passwords = passwordStatus(db);
    const addresses = lanAddresses();
    const lines = [
      '',
      `ClaudeWatch server ${VERSION}`,
      `  Listening   ${config.host}:${config.port}`,
      `  Approval    ${config.requireApproval ? 'required (PCs start as pending)' : 'automatic'}`,
      `  Enrollment  ${config.enrollmentToken ? 'token required' : 'no token configured'}`,
      `  Admin       ${passwords.admin.set ? 'password set' : 'not set yet: open the dashboard to set it'}`,
      `  Viewer      ${passwords.viewer.set ? 'read-only login enabled' : 'not configured'}`,
      `  Database    ${path.resolve(config.db)}`,
      `  Backups     ${config.backupDir ? `${path.resolve(config.backupDir)} (keep ${config.backupKeepDays} days)` : 'off (set TT_BACKUP_DIR)'}`,
      `  Updates     ${config.updatesDir}`,
      '',
    ];
    if (addresses.length === 0) {
      lines.push(`  Dashboard   http://127.0.0.1:${config.port}/  (no network address found)`, '');
    } else {
      lines.push('  Dashboard and agent server URL (TT_SERVER_URL):');
      for (const { address, name } of addresses) {
        lines.push(`    http://${address}:${config.port}${' '.repeat(Math.max(1, 22 - address.length))}(${name})`);
      }
      lines.push('');
    }
    if (adopted.length > 0) {
      lines.push(
        `  The ${adopted.join(' and ')} password from the environment is now stored (hashed) in the`,
        '  database. Change passwords on the dashboard\'s Settings page; TT_ADMIN_PASSWORD and',
        '  TT_VIEWER_PASSWORD are no longer used and can be removed from server.env.',
        '',
      );
    } else if (config.adminPassword || config.viewerPassword) {
      lines.push(
        '  Note: TT_ADMIN_PASSWORD / TT_VIEWER_PASSWORD are ignored: the passwords stored in the',
        '  database are used. Change them on the dashboard\'s Settings page.',
        '',
      );
    }
    process.stdout.write(lines.join('\n'));
    if (!passwords.admin.set) setupCode(ctx);
  });

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`\nReceived ${signal}, shutting down.\n`);
    clearInterval(housekeeping);
    if (backupTimer) clearInterval(backupTimer);
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
    // Idle keep-alive connections would otherwise hold the close open.
    server.closeIdleConnections?.();
    setTimeout(() => {
      closeDatabase();
      process.exit(0);
    }, 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return server;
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

if (isMainModule(import.meta.url)) {
  try {
    start();
  } catch (err) {
    process.stderr.write(`\nClaudeWatch server could not start.\n\n  ${err.message}\n\n${ENV_HELP}\n`);
    process.exit(1);
  }
}
