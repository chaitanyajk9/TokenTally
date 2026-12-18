import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, closeDatabase } from './db.mjs';
import { RateLimiter } from './auth.mjs';
import { sendJson, sendText } from './http.mjs';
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
  requireAdmin,
} from './adminApi.mjs';
import { usageByDeveloper, overview } from './queries.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function loadConfig() {
  const adminPassword = process.env.CLAUDEWATCH_ADMIN_PASSWORD ?? '';
  const config = {
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? '0.0.0.0',
    basePath: process.env.CLAUDEWATCH_BASE_PATH ?? '/api',
    adminPassword,
    enrollmentToken: process.env.CLAUDEWATCH_ENROLLMENT_TOKEN ?? '',
    // Devices are approved automatically: on a trusted office LAN, having the
    // extension installed is the approval. Set "true" to approve each PC by
    // hand instead. A revoked device stays revoked either way.
    requireApproval: process.env.CLAUDEWATCH_REQUIRE_APPROVAL === 'true',
  };

  if (!Number.isFinite(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error(`PORT "${process.env.PORT}" is not a valid port number.`);
  }
  if (adminPassword.length < 8) {
    throw new Error(
      'CLAUDEWATCH_ADMIN_PASSWORD must be set to at least 8 characters. ' +
        'Refusing to start with an unprotected dashboard.',
    );
  }
  return config;
}

function serveStatic(req, res, urlPath) {
  const relative = urlPath === '/' || urlPath === '' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, relative);
  // Containment check: never serve outside the public directory, whatever the
  // request path contains.
  if (!resolved.startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }
  fs.readFile(resolved, (err, data) => {
    if (err) return sendText(res, 404, 'Not found');
    res.writeHead(200, {
      'content-type': MIME[path.extname(resolved)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      // The dashboard loads only its own assets and talks only to this origin.
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'",
      'referrer-policy': 'no-referrer',
    });
    res.end(data);
  });
}

/**
 * This machine's non-loopback IPv4 addresses, most likely-useful first.
 *
 * Docker and other virtual bridges are filtered out: they are never the
 * address a developer machine should be pointed at, and listing them invites
 * exactly the wrong choice.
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
  // Private ranges first: a public address on an office PC is unusual and
  // almost certainly not what devices should use.
  const isPrivate = (ip) =>
    /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  return found.sort((a, b) => Number(isPrivate(b.address)) - Number(isPrivate(a.address)));
}

export function createServer(ctx) {
  const { config } = ctx;
  const api = config.basePath.replace(/\/+$/, '');

  return http.createServer(async (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      return sendText(res, 400, 'Bad request');
    }
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    const log = (status) => {
      // Never log request bodies or Authorization headers.
      process.stdout.write(
        `${new Date().toISOString()} ${method} ${route} -> ${status} ${Date.now() - started}ms\n`,
      );
    };

    try {
      // ---- Device API (called by the VS Code extension) ------------------
      if (route === `${api}/devices/register` && method === 'POST') {
        await handleRegister(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === `${api}/devices/heartbeat` && method === 'POST') {
        await handleHeartbeat(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === `${api}/devices/events` && method === 'POST') {
        await handleEvents(ctx, req, res);
        return log(res.statusCode);
      }
      if (route === `${api}/devices/status` && method === 'GET') {
        handleDeviceStatus(ctx, req, res, url);
        return log(res.statusCode);
      }
      if (route === `${api}/sessions/start` && method === 'POST') {
        await handleSessionWrite(ctx, req, res, 'session.start');
        return log(res.statusCode);
      }
      if (route === `${api}/sessions/update` && method === 'POST') {
        await handleSessionWrite(ctx, req, res, 'session.update');
        return log(res.statusCode);
      }
      if (route === `${api}/sessions/end` && method === 'POST') {
        await handleSessionWrite(ctx, req, res, 'session.end');
        return log(res.statusCode);
      }

      // ---- Usage summary (published in the contract; admin-protected) ----
      if (route === `${api}/usage/summary` && method === 'GET') {
        if (!requireAdmin(ctx, req, res)) return log(401);
        sendJson(res, 200, {
          overview: overview(ctx.db),
          byDeveloper: usageByDeveloper(ctx.db),
        });
        return log(200);
      }

      // ---- Health --------------------------------------------------------
      if (route === `${api}/health` || route === '/health') {
        sendJson(res, 200, { ok: true, serverTime: new Date().toISOString() });
        return log(200);
      }

      // ---- Admin API -----------------------------------------------------
      if (route === '/admin/data' && method === 'GET') {
        if (!requireAdmin(ctx, req, res)) return log(401);
        handleDashboardData(ctx, req, res, url);
        return log(200);
      }
      if (route === '/admin/dashboard' && method === 'GET') {
        if (!requireAdmin(ctx, req, res)) return log(401);
        handleDashboard(ctx, req, res, url);
        return log(200);
      }
      if (route === '/admin/export' && method === 'GET') {
        if (!requireAdmin(ctx, req, res)) return log(401);
        handleExport(ctx, req, res);
        return log(200);
      }
      if (route === '/admin/export.csv' && method === 'GET') {
        if (!requireAdmin(ctx, req, res)) return log(401);
        handleCsv(ctx, req, res, url);
        return log(200);
      }
      const deviceAction = /^\/admin\/devices\/([0-9a-f-]{36})$/i.exec(route);
      if (deviceAction && method === 'POST') {
        if (!requireAdmin(ctx, req, res)) return log(401);
        await handleDeviceAction(ctx, req, res, deviceAction[1]);
        return log(res.statusCode);
      }

      // ---- Dashboard -----------------------------------------------------
      if (method === 'GET' && !route.startsWith('/admin') && !route.startsWith(api)) {
        if (!requireAdmin(ctx, req, res)) return log(401);
        serveStatic(req, res, url.pathname);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
      return log(404);
    } catch (err) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      // The message is logged but a generic body is returned, so internal
      // detail does not leak to a caller.
      process.stderr.write(
        `${new Date().toISOString()} ERROR ${method} ${route}: ${err?.message}\n`,
      );
      if (!res.headersSent) {
        sendJson(res, status, {
          error: status === 500 ? 'Internal server error.' : String(err.message),
        });
      }
      return log(status);
    }
  });
}

export function start() {
  const config = loadConfig();
  const db = openDatabase();
  const limiter = new RateLimiter(20, 60_000);
  const pruneTimer = setInterval(() => limiter.prune(), 60_000);
  pruneTimer.unref();

  const ctx = { db, config, limiter };
  const server = createServer(ctx);

  // Without this, a listen failure surfaces as an unhandled 'error' event and
  // Node prints a stack trace. The two realistic causes -- the port being
  // taken (often by an earlier copy of this same server) and insufficient
  // privilege -- both deserve a one-line explanation and a non-zero exit.
  server.on('error', (err) => {
    const port = config.port;
    if (err.code === 'EADDRINUSE') {
      process.stderr.write(
        [
          '',
          `ClaudeWatch server could not start: port ${port} is already in use.`,
          '',
          '  Most often this is an earlier copy of this server still running.',
          '  Find and stop it:',
          '',
          `    ss -ltnp | grep :${port}          # Linux: shows the process holding the port`,
          `    lsof -i :${port}                  # macOS/Linux alternative`,
          `    pkill -f 'claudewatch.*index.mjs'  # stop a previous ClaudeWatch server`,
          '',
          `  Or run on a different port:  PORT=3001 npm start`,
          '',
        ].join('\n'),
      );
    } else if (err.code === 'EACCES') {
      process.stderr.write(
        [
          '',
          `ClaudeWatch server could not start: permission denied binding port ${port}.`,
          '',
          '  Ports below 1024 require elevated privileges. Use a higher port instead:',
          '',
          '    PORT=3000 npm start',
          '',
        ].join('\n'),
      );
    } else {
      process.stderr.write(`\nClaudeWatch server could not start: ${err.message}\n\n`);
    }
    closeDatabase();
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    const api = config.basePath.replace(/\/+$/, '');
    // Print the machine's real LAN addresses rather than a placeholder: the
    // first thing anyone setting this up needs is the exact URL to put into
    // each developer's settings, and guessing it is a common failure.
    const addresses = lanAddresses();
    const lines = [
      '',
      'ClaudeWatch central server',
      '==========================',
      `  Listening   ${config.host}:${config.port}`,
      `  Approval    ${config.requireApproval ? 'required (devices start as pending)' : 'automatic'}`,
      `  Enrolment   ${config.enrollmentToken ? 'token required' : 'no token configured'}`,
      `  Database    ${path.resolve(process.env.CLAUDEWATCH_DB ?? './data/claudewatch.db')}`,
      '',
    ];

    if (addresses.length === 0) {
      lines.push(
        '  No external network address was found, so other machines cannot reach this',
        '  server. It is only usable from this computer.',
        '',
        `  Dashboard   http://127.0.0.1:${config.port}/`,
        `  Device API  http://127.0.0.1:${config.port}${api}`,
        '',
      );
    } else {
      lines.push('  Open the dashboard at:');
      for (const { address, name } of addresses) {
        lines.push(
          `    http://${address}:${config.port}/${' '.repeat(Math.max(1, 22 - address.length))}(${name})`,
        );
      }
      lines.push(
        '',
        '  On each developer machine, set these two VS Code settings:',
        '',
        `    claudewatch.serverUrl          http://${addresses[0].address}:${config.port}${api}`,
        '    claudewatch.allowInsecureHttp  true',
        '',
        '  Use whichever address above is on the same network as the developer machines.',
        '',
      );
    }
    process.stdout.write(lines.join('\n'));
  });

  const shutdown = (signal) => {
    process.stdout.write(`\nReceived ${signal}, shutting down.\n`);
    clearInterval(pruneTimer);
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
    // Do not hang indefinitely on a lingering keep-alive connection.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  try {
    start();
  } catch (err) {
    // A configuration mistake is the most likely reason the server will not
    // start, so say what is wrong in one line rather than printing a stack
    // trace at whoever is setting this up.
    process.stderr.write(`\nClaudeWatch server could not start.\n\n  ${err.message}\n\n`);
    process.stderr.write(
      'Required environment variables:\n' +
        '  CLAUDEWATCH_ADMIN_PASSWORD   dashboard password, at least 8 characters\n' +
        'Optional:\n' +
        '  PORT                         default 3000\n' +
        '  HOST                         default 0.0.0.0\n' +
        '  CLAUDEWATCH_DB               default ./data/claudewatch.db\n' +
        '  CLAUDEWATCH_ENROLLMENT_TOKEN shared secret devices must supply\n' +
        '  CLAUDEWATCH_REQUIRE_APPROVAL "true" to approve each device by hand\n\n',
    );
    process.exit(1);
  }
}
