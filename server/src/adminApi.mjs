import { audit } from './db.mjs';
import { requestLogout } from './controlsApi.mjs';
import { readJsonBody, sendJson } from './http.mjs';
import { projectsCsv, projectsReport } from './projects.mjs';
import {
  dailyUsage,
  defaultWeekBounds,
  listDevices,
  liveSessions,
  parseBounds,
  periodUsage,
  listSessions,
  overview,
  recentAudit,
  usageByDevice,
  usageByDeveloper,
  usageByModel,
} from './queries.mjs';

/**
 * Dashboard data and admin actions. Every handler here receives the caller's
 * session (see web.mjs); the router has already checked its role.
 *
 * A `developer` session (a developer's own view, opened from the tray) only
 * ever receives that developer's own figures: the filtering happens in the
 * queries, so nothing about anyone else is sent to the browser.
 */

function sinceFor(range) {
  const now = new Date();
  switch (range) {
    case 'today':
      return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    case '7d':
      return new Date(now.getTime() - 7 * 86400_000).toISOString();
    case '30d':
      return new Date(now.getTime() - 30 * 86400_000).toISOString();
    default:
      return null;
  }
}

const NOTES = {
  quota:
    'These are tokens recorded from Claude Code session records on the reporting PCs. They are not a measure of Claude subscription quota and do not show how much of a plan remains.',
  nulls: 'A metric shown as an em dash was never reported by Claude Code. It is not zero.',
  categories:
    'Token categories are kept separate because they are priced differently. The combined total is for spotting trends, not for billing.',
};

export function handleDashboardData(ctx, req, res, url) {
  const { db } = ctx;
  const range = url.searchParams.get('range') ?? 'all';
  const since = sinceFor(range);
  return sendJson(res, 200, {
    range,
    overview: overview(db),
    byDeveloper: usageByDeveloper(db, since),
    byDevice: usageByDevice(db, since),
    byModel: usageByModel(db, since),
    daily: dailyUsage(db, 30),
    devices: listDevices(db),
    sessions: listSessions(db, { limit: 200, since }),
    audit: recentAudit(db, 50),
    notes: NOTES,
  });
}

function parseInstant(text) {
  const t = typeof text === 'string' && text.length <= 40 ? Date.parse(text) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** The developer name a developer session is limited to, else null. */
function scopeOf(session) {
  return session?.role === 'developer' ? session.developerKey : null;
}

/**
 * Everything the Live and Usage pages show, in one request. The browser
 * supplies the day boundaries in its own local time.
 */
export function handleDashboard(ctx, req, res, url, session) {
  const { db } = ctx;
  const developer = scopeOf(session);
  const mine = (name) => developer === null || String(name ?? '').trim().toLowerCase() === developer;

  const bounds = parseBounds(url.searchParams.get('bounds')) ?? defaultWeekBounds();
  const usageBounds = parseBounds(url.searchParams.get('usage'));
  const devices = listDevices(db).filter((d) => mine(d.developerName));
  const usage = new Map(usageByDevice(db).map((u) => [u.deviceId, u]));
  return sendJson(res, 200, {
    generatedAt: new Date().toISOString(),
    role: session?.role ?? 'admin',
    live: liveSessions(
      db,
      Date.now(),
      parseInstant(url.searchParams.get('today')) ?? undefined,
    ).filter((s) => mine(s.developerName)),
    period: periodUsage(db, bounds, { developer }),
    usage: usageBounds ? periodUsage(db, usageBounds, { developer }) : null,
    developers: developer === null ? usageByDeveloper(db) : [],
    devices: devices.map((d) => ({
      ...d,
      tokens: usage.get(d.deviceId)?.grandTotal ?? null,
      sessionCount: usage.get(d.deviceId)?.sessionCount ?? 0,
    })),
  });
}

function projectQuery(url, session) {
  const scope = scopeOf(session);
  const requested = url.searchParams.get('developer');
  return {
    from: parseInstant(url.searchParams.get('from')),
    to: parseInstant(url.searchParams.get('to')),
    // A developer session can only ever see itself, whatever it asks for.
    developer: scope ?? (requested ? requested.slice(0, 120) : null),
  };
}

export function handleProjects(ctx, req, res, url, session) {
  return sendJson(res, 200, projectsReport(ctx.db, projectQuery(url, session)));
}

export function handleProjectsCsv(ctx, req, res, url, session) {
  const body = projectsCsv(projectsReport(ctx.db, projectQuery(url, session)));
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="tokentally-projects-${new Date()
      .toISOString()
      .slice(0, 10)}.csv"`,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export async function handleDeviceAction(ctx, req, res, deviceId, session) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const action = typeof body.action === 'string' ? body.action : '';
  const note = typeof body.note === 'string' ? body.note.slice(0, 500) : '';
  const actor = session?.actor ?? 'admin';

  const device = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
  if (!device) return sendJson(res, 404, { error: 'No such PC.' });
  const target = device.device_name;

  switch (action) {
    case 'approve':
      // The credential is issued on the PC's next registration attempt, which
      // it makes automatically; no token is minted that the PC did not ask for.
      db.prepare('UPDATE devices SET status = ?, note = ? WHERE device_id = ?').run('approved', note, deviceId);
      audit(db, actor, 'device.approve', deviceId, note, { target });
      break;

    case 'reject':
      db.prepare('UPDATE devices SET status = ?, token_hash = NULL, note = ? WHERE device_id = ?').run(
        'rejected',
        note,
        deviceId,
      );
      audit(db, actor, 'device.reject', deviceId, note, { target });
      break;

    case 'revoke':
      // Clearing the hash invalidates the credential at once.
      db.prepare('UPDATE devices SET status = ?, token_hash = NULL, note = ? WHERE device_id = ?').run(
        'revoked',
        note,
        deviceId,
      );
      audit(db, actor, 'device.revoke', deviceId, note, { target });
      break;

    case 'setDeveloper': {
      const developer = typeof body.developerName === 'string' ? body.developerName.slice(0, 120) : '';
      db.prepare('UPDATE devices SET developer_name = ? WHERE device_id = ?').run(developer.trim(), deviceId);
      audit(db, actor, 'device.setDeveloper', deviceId, developer, { target });
      break;
    }

    case 'logout': {
      // Claude Code's own log out, run by the agent on that PC. Asked for
      // with a confirmation in the dashboard; the result arrives later.
      const refused = requestLogout(db, device, actor);
      if (refused) return sendJson(res, refused.status, { error: refused.error });
      break;
    }

    case 'forget':
      // "Remove PC": the PC and everything attributed to it. Irreversible, so
      // the dashboard asks for confirmation first.
      db.exec('BEGIN');
      try {
        for (const table of ['events', 'usage_ledger', 'usage_slots', 'sessions', 'device_commands']) {
          db.prepare(`DELETE FROM ${table} WHERE device_id = ?`).run(deviceId);
        }
        db.prepare('DELETE FROM devices WHERE device_id = ?').run(deviceId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      audit(db, actor, 'device.remove', deviceId, note, { target });
      break;

    default:
      return sendJson(res, 400, { error: `Unsupported action "${action}".` });
  }

  return sendJson(res, 200, { ok: true, devices: listDevices(db) });
}

export function handleExport(ctx, req, res) {
  const { db } = ctx;
  const payload = {
    exportedAt: new Date().toISOString(),
    overview: overview(db),
    devices: listDevices(db),
    byDeveloper: usageByDeveloper(db),
    byDevice: usageByDevice(db),
    byModel: usageByModel(db),
    daily: dailyUsage(db, 400),
    sessions: listSessions(db, { limit: 1000 }),
    disclaimer:
      'Tokens recorded from Claude Code on reporting PCs. Not Claude subscription quota. Null metrics were never reported and must not be treated as zero.',
  };
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': `attachment; filename="tokentally-export-${new Date()
      .toISOString()
      .slice(0, 10)}.json"`,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** CSV for spreadsheet users, with unavailable metrics left genuinely empty. */
export function handleCsv(ctx, req, res, url) {
  const { db } = ctx;
  const since = sinceFor(url.searchParams.get('range') ?? 'all');
  const rows = usageByDeveloper(db, since);

  const cell = (value) => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };

  const lines = [
    'developer,devices,sessions,prompts,messages,tool_calls,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,total_tokens,cost_usd',
    ...rows.map((r) =>
      [
        cell(r.developer),
        cell(r.devices.join(' | ')),
        cell(r.sessionCount),
        cell(r.promptCount),
        cell(r.messageCount),
        cell(r.toolCount),
        cell(r.totals.inputTokens),
        cell(r.totals.outputTokens),
        cell(r.totals.cacheCreationInputTokens),
        cell(r.totals.cacheReadInputTokens),
        cell(r.grandTotal),
        cell(r.costUsd === null ? null : r.costUsd.toFixed(4)),
      ].join(','),
    ),
  ];
  const body = `${lines.join('\n')}\n`;
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="tokentally-usage-${new Date()
      .toISOString()
      .slice(0, 10)}.csv"`,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}
