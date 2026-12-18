import { audit } from './db.mjs';
import { basicCredentials, secretMatches } from './auth.mjs';
import { readJsonBody, sendJson } from './http.mjs';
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
 * Administrator API and dashboard data.
 *
 * Protected by HTTP Basic auth against a password supplied in the environment.
 * This is proportionate for a trusted LAN tool, but it is only as private as
 * the network: see the README's note on putting the server behind HTTPS if the
 * network is not trusted.
 */

export function requireAdmin(ctx, req, res) {
  const { config } = ctx;
  const credentials = basicCredentials(req);
  if (!credentials || !secretMatches(credentials.password, config.adminPassword)) {
    res.writeHead(401, {
      'www-authenticate': 'Basic realm="ClaudeWatch", charset="UTF-8"',
      'content-type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ error: 'Administrator authentication required.' }));
    return false;
  }
  return true;
}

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
    notes: {
      quota:
        'These totals are token usage observed in Claude Code session records on the reporting machines. They are not a measure of Claude subscription quota and do not show how much of a shared plan remains; Claude Code does not expose plan limits to extensions.',
      nulls: 'A metric shown as an em dash was never reported by Claude Code. It is not zero.',
      categories:
        'Token categories are kept separate because they are priced differently. The combined total is for spotting trends, not for billing.',
    },
  });
}

/**
 * Everything the web dashboard shows, in one request: who is working right
 * now, day-by-day usage for the chosen week, and the developer and device
 * list. The browser supplies the week's day boundaries in its own local time.
 */
function parseInstant(text) {
  const t = typeof text === 'string' && text.length <= 40 ? Date.parse(text) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function handleDashboard(ctx, req, res, url) {
  const { db } = ctx;
  const bounds = parseBounds(url.searchParams.get('bounds')) ?? defaultWeekBounds();
  // The usage page's own columns (days of a week, weeks of a month, or months),
  // also worked out in the browser's local time. The current week above stays
  // as it is, for the Live and Developers pages.
  const usageBounds = parseBounds(url.searchParams.get('usage'));
  const devices = listDevices(db);
  const usage = new Map(usageByDevice(db).map((u) => [u.deviceId, u]));
  return sendJson(res, 200, {
    generatedAt: new Date().toISOString(),
    live: liveSessions(db, Date.now(), parseInstant(url.searchParams.get('today')) ?? undefined),
    period: periodUsage(db, bounds),
    usage: usageBounds ? periodUsage(db, usageBounds) : null,
    developers: usageByDeveloper(db),
    devices: devices.map((d) => ({
      ...d,
      tokens: usage.get(d.deviceId)?.grandTotal ?? null,
      sessionCount: usage.get(d.deviceId)?.sessionCount ?? 0,
    })),
  });
}

export async function handleDeviceAction(ctx, req, res, deviceId) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const action = typeof body.action === 'string' ? body.action : '';
  const note = typeof body.note === 'string' ? body.note.slice(0, 500) : '';

  const device = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
  if (!device) return sendJson(res, 404, { error: 'No such device.' });

  switch (action) {
    case 'approve':
      // The credential is issued on the device's next registration attempt,
      // which it makes automatically; we never mint a token the device has not
      // asked for.
      db.prepare('UPDATE devices SET status = ?, note = ? WHERE device_id = ?').run(
        'approved',
        note,
        deviceId,
      );
      audit(db, 'admin', 'device.approve', deviceId, note);
      break;

    case 'reject':
      db.prepare(
        'UPDATE devices SET status = ?, token_hash = NULL, note = ? WHERE device_id = ?',
      ).run('rejected', note, deviceId);
      audit(db, 'admin', 'device.reject', deviceId, note);
      break;

    case 'revoke':
      // Clearing the hash immediately invalidates the credential, so the
      // device stops being accepted without waiting for it to notice.
      db.prepare(
        'UPDATE devices SET status = ?, token_hash = NULL, note = ? WHERE device_id = ?',
      ).run('revoked', note, deviceId);
      audit(db, 'admin', 'device.revoke', deviceId, note);
      break;

    case 'setDeveloper': {
      const developer =
        typeof body.developerName === 'string' ? body.developerName.slice(0, 120) : '';
      db.prepare('UPDATE devices SET developer_name = ? WHERE device_id = ?').run(
        developer.trim(),
        deviceId,
      );
      audit(db, 'admin', 'device.setDeveloper', deviceId, developer);
      break;
    }

    case 'forget':
      // Removes the device and everything attributed to it. Irreversible, so
      // the dashboard asks for confirmation before calling this.
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM events WHERE device_id = ?').run(deviceId);
        db.prepare('DELETE FROM usage_ledger WHERE device_id = ?').run(deviceId);
        db.prepare('DELETE FROM usage_slots WHERE device_id = ?').run(deviceId);
        db.prepare('DELETE FROM sessions WHERE device_id = ?').run(deviceId);
        db.prepare('DELETE FROM devices WHERE device_id = ?').run(deviceId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      audit(db, 'admin', 'device.forget', deviceId, note);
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
      'Observed Claude Code activity on reporting machines. Not Claude subscription quota consumption. Null metrics were never reported by Claude Code and must not be treated as zero.',
  };
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': `attachment; filename="claudewatch-export-${new Date()
      .toISOString()
      .slice(0, 10)}.json"`,
    'content-length': Buffer.byteLength(body),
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
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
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
    'content-disposition': `attachment; filename="claudewatch-usage-${new Date()
      .toISOString()
      .slice(0, 10)}.csv"`,
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
