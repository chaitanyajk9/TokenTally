import { audit, developerKey } from './db.mjs';
import { readJsonBody, sendJson } from './http.mjs';
import { policyFor } from './agentApi.mjs';

/**
 * The administrator's controls and the health of every PC:
 *
 *   GET  /admin/pcs                 one row per PC, with what is wrong (viewer+)
 *   GET  /admin/team                developers with their pause state and PCs (viewer+)
 *   GET  /admin/controls            the same, kept for scripts written against it (admin)
 *   POST /admin/developers/policy   pause or resume a developer on all their PCs (admin)
 *   GET  /admin/audit               the audit log, newest first (viewer+)
 *
 * Log out is a device action (POST /admin/devices/:id {action: "logout"}).
 * Every change is written to the audit log with who did it, to what, and how
 * it went; a log out's result is filled in when the PC reports back.
 */

/** A PC heartbeats every minute; three missed in a row reads as offline. */
const OFFLINE_MS = 3 * 60_000;
/** After a pause or resume, how long a PC has to report it before it is flagged. */
const POLICY_GRACE_MS = 3 * 60_000;
/**
 * A pause blocks new prompts; a reply already running finishes. Use this long
 * after the pause means the pause is not working on that PC.
 */
const PAUSED_USE_GRACE_MS = 5 * 60_000;
const BACKLOG_LIMIT = 1000;
const MESSAGE_MAX = 300;

/**
 * Whole working days (Monday to Friday, server local time) between the day
 * of `lastIso` and today, both excluded. Seen on Thursday and it is Monday:
 * 1 (Friday). Seen on Thursday and it is Tuesday: 2.
 */
export function workingDaysSilent(lastIso, now = new Date()) {
  if (!lastIso) return Infinity;
  const day = new Date(lastIso);
  if (Number.isNaN(day.getTime())) return Infinity;
  day.setHours(0, 0, 0, 0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  let count = 0;
  for (day.setDate(day.getDate() + 1); day < today && count < 1000; day.setDate(day.getDate() + 1)) {
    const weekday = day.getDay();
    if (weekday !== 0 && weekday !== 6) count += 1;
  }
  return count;
}

function latestOf(...values) {
  return values.filter(Boolean).sort().at(-1) ?? null;
}

function commandsFor(db, deviceId) {
  const pending = db
    .prepare(
      `SELECT id, created_at, created_by, delivered_at FROM device_commands
        WHERE device_id = ? AND kind = 'logout' AND completed_at IS NULL ORDER BY id DESC LIMIT 1`,
    )
    .get(deviceId);
  const last = db
    .prepare(
      `SELECT id, completed_at, ok, detail FROM device_commands
        WHERE device_id = ? AND kind = 'logout' AND completed_at IS NOT NULL ORDER BY id DESC LIMIT 1`,
    )
    .get(deviceId);
  return {
    pendingLogout: pending
      ? { id: pending.id, requestedAt: pending.created_at, requestedBy: pending.created_by, deliveredAt: pending.delivered_at }
      : null,
    lastLogout: last ? { id: last.id, at: last.completed_at, ok: last.ok === 1, detail: last.detail ?? '' } : null,
  };
}

/**
 * The time of the last reply recorded on a PC after `afterIso`, or null. It
 * comes from what the PC reported, so a PC whose agent is not running shows
 * nothing here until the agent starts again.
 */
function lastUseAfter(db, deviceId, afterIso) {
  // Slots start on 15-minute boundaries; one that started up to 15 minutes
  // earlier can still hold a later reply.
  const slotFrom = new Date(Date.parse(afterIso) - 15 * 60_000).toISOString();
  const row = db
    .prepare(
      `SELECT MAX(t) AS t FROM (
         SELECT MAX(last_at) AS t FROM usage_slots WHERE device_id = ? AND start >= ? AND last_at > ?
         UNION ALL
         SELECT MAX(at) AS t FROM usage_ledger WHERE device_id = ? AND at > ?)`,
    )
    .get(deviceId, slotFrom, afterIso, deviceId, afterIso);
  return row?.t ?? null;
}

/**
 * Whether a developer's pause is in force on one of their PCs:
 *   applied      the agent reports it paused, and nothing was used since
 *   used         Claude Code was used on this PC well after the pause
 *   not-applied  the agent reported since the pause, and is not paused
 *   waiting      the pause is new; the agent has not reported since
 *   offline      the agent has not reported since the pause (PC off, or the agent is not running)
 *   extension    the old VS Code extension cannot pause
 * null when the developer is not paused, or the PC is blocked.
 */
function pauseStateOf(db, d, policy, now, agent, online) {
  if (!policy.paused) return { state: null, usedAt: null };
  if (!agent) return { state: 'extension', usedAt: null };
  const changed = policy.updatedAt ? Date.parse(policy.updatedAt) : 0;
  const usedAt = changed ? lastUseAfter(db, d.device_id, new Date(changed + PAUSED_USE_GRACE_MS).toISOString()) : null;
  if (usedAt) return { state: 'used', usedAt };
  const heard = d.last_heartbeat_at ? Date.parse(d.last_heartbeat_at) : 0;
  if (heard > changed && d.paused_reported !== null && d.paused_reported !== undefined) {
    if (d.paused_reported === 1) return { state: 'applied', usedAt: null };
    if (heard - changed > POLICY_GRACE_MS) return { state: 'not-applied', usedAt: null };
  }
  if (!online) return { state: 'offline', usedAt: null };
  return { state: now - changed > POLICY_GRACE_MS ? 'not-applied' : 'waiting', usedAt: null };
}

/** One row per PC with its health, and the problems that make it red. */
export function pcHealth(db, now = new Date()) {
  const devices = db.prepare('SELECT * FROM devices ORDER BY developer_name COLLATE NOCASE, device_name COLLATE NOCASE').all();
  return devices.map((d) => {
    const policy = policyFor(db, d);
    const lastSeenAt = latestOf(d.last_heartbeat_at, d.last_event_at);
    const online = d.last_heartbeat_at ? now - Date.parse(d.last_heartbeat_at) < OFFLINE_MS : false;
    const silentDays = workingDaysSilent(lastSeenAt, now);
    const agent = d.client_kind === 'agent';
    const { pendingLogout, lastLogout } = commandsFor(db, d.device_id);
    const blocked = d.status === 'rejected' || d.status === 'revoked';
    const pause = blocked ? { state: null, usedAt: null } : pauseStateOf(db, d, policy, now, agent, online);

    const problems = [];
    const warnings = [];
    if (d.status === 'pending') warnings.push('Waiting for approval');
    if (!blocked) {
      if (silentDays >= 2) problems.push(lastSeenAt ? `Silent for ${silentDays === Infinity ? 'many' : silentDays} working days` : 'Never reported');
      if (agent && (d.hook_status === 'removed' || d.hook_status === 'failed')) {
        problems.push(d.hook_status === 'removed' ? 'Pause hook removed' : 'Pause hook could not be installed');
      }
      if (agent && d.hook_status === 'repaired') warnings.push('Pause hook was removed and put back');
      if ((d.dropped_events ?? 0) > 0) problems.push(`${d.dropped_events} events lost (queue full)`);
      if ((d.queued_events ?? 0) > BACKLOG_LIMIT) problems.push(`${d.queued_events} events waiting to be sent`);
      if (pause.state === 'extension') problems.push('Paused, but this PC runs the old VS Code extension, which cannot pause');
      if (pause.state === 'used') {
        problems.push('Paused, but Claude Code was still used on this PC after the pause');
      }
      if (pause.state === 'not-applied') problems.push('Pause not applied on this PC');
      if (pause.state === 'offline') {
        warnings.push('Pause not delivered yet: the agent has not reported since (PC off, or the agent is not running)');
      }
      if (!policy.paused && agent && d.last_heartbeat_at && d.paused_reported === 1) {
        const changed = policy.updatedAt ? Date.parse(policy.updatedAt) : 0;
        if (Date.parse(d.last_heartbeat_at) - changed > POLICY_GRACE_MS) problems.push('Resume not applied on this PC');
      }
      if (lastLogout && !lastLogout.ok && !pendingLogout) problems.push('Last log out failed');
    }

    return {
      deviceId: d.device_id,
      pcName: d.device_name,
      developer: d.developer_name,
      platform: d.platform,
      osRelease: d.os_release,
      clientKind: d.client_kind ?? 'extension',
      version: (agent ? d.agent_version : d.extension_version) || null,
      claudeCodeVersion: d.claude_code_version,
      status: d.status,
      online,
      lastSeenAt,
      silentWorkingDays: Number.isFinite(silentDays) ? silentDays : null,
      hookStatus: agent ? d.hook_status : null,
      hookStatusAt: agent ? d.hook_status_at : null,
      loggedIn: d.logged_in === null || d.logged_in === undefined ? null : d.logged_in === 1,
      queuedEvents: d.queued_events ?? 0,
      droppedEvents: d.dropped_events ?? 0,
      paused: policy.paused,
      pausedReported: d.paused_reported === null || d.paused_reported === undefined ? null : d.paused_reported === 1,
      pauseState: pause.state,
      usedWhilePausedAt: pause.usedAt,
      lastCollectedAt: d.last_collected_at,
      pendingLogout,
      lastLogout,
      canLogOut: agent && d.status === 'approved',
      problems,
      warnings,
    };
  });
}

export function handlePcs(ctx, req, res) {
  return sendJson(res, 200, { pcs: pcHealth(ctx.db) });
}

/** Developers (from their PCs and from any pause set before) with their PCs. */
export function controlsView(db) {
  const pcs = pcHealth(db);
  const developers = new Map();
  const ensure = (name) => {
    const key = developerKey(name);
    if (!developers.has(key)) {
      developers.set(key, { developer: name.trim(), paused: false, message: '', updatedAt: null, updatedBy: null, pcs: [] });
    }
    return developers.get(key);
  };
  for (const pc of pcs) {
    if (pc.developer?.trim()) ensure(pc.developer).pcs.push(pc);
  }
  for (const row of db.prepare('SELECT * FROM developer_policy').all()) {
    const dev = developers.get(row.developer_key) ?? (row.paused === 1 ? ensure(row.developer_name) : null);
    if (!dev) continue;
    dev.paused = row.paused === 1;
    dev.message = row.message;
    dev.updatedAt = row.updated_at;
    dev.updatedBy = row.updated_by;
  }
  const unassigned = pcs.filter((pc) => !pc.developer?.trim());
  return {
    developers: [...developers.values()].sort((a, b) => a.developer.localeCompare(b.developer)),
    unassigned,
  };
}

export function handleControls(ctx, req, res) {
  return sendJson(res, 200, controlsView(ctx.db));
}

/** The Team page: everyone, their PCs and their pause state. Viewers see it too. */
export function handleTeam(ctx, req, res) {
  return sendJson(res, 200, controlsView(ctx.db));
}

/** Pause or resume one developer, on every PC they use. */
export async function handleDeveloperPolicy(ctx, req, res, session) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const name = typeof body.developer === 'string' ? body.developer.trim().slice(0, 120) : '';
  if (!name) return sendJson(res, 400, { error: 'Choose a developer.' });
  if (typeof body.paused !== 'boolean') return sendJson(res, 400, { error: '"paused" must be true or false.' });
  const message =
    body.paused && typeof body.message === 'string'
      ? body.message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MESSAGE_MAX)
      : '';
  const key = developerKey(name);
  // Compared in JS: SQLite's lower() only folds ASCII.
  const known =
    db
      .prepare('SELECT DISTINCT developer_name FROM devices')
      .all()
      .some((r) => developerKey(r.developer_name) === key) ||
    db.prepare('SELECT 1 FROM developer_policy WHERE developer_key = ?').get(key);
  if (!known) return sendJson(res, 404, { error: `No developer called "${name}".` });

  const actor = session?.actor ?? 'admin';
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO developer_policy (developer_key, developer_name, paused, message, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(developer_key) DO UPDATE SET
       developer_name = excluded.developer_name, paused = excluded.paused, message = excluded.message,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(key, name, Number(body.paused), message, now, actor);
  audit(db, actor, body.paused ? 'developer.pause' : 'developer.resume', null, message, { target: name });
  return sendJson(res, 200, { ok: true, ...controlsView(db) });
}

/**
 * Queues a log out for a PC. Only the agent can do it, and only one waits at
 * a time. The audit row says "pending" until the PC reports the result.
 */
export function requestLogout(db, device, actor) {
  if (device.client_kind !== 'agent') {
    return { status: 409, error: 'This PC runs the old VS Code extension, which cannot log Claude Code out.' };
  }
  if (device.status !== 'approved') {
    return { status: 409, error: `This PC is ${device.status}; it would not receive the request.` };
  }
  const pending = db
    .prepare(`SELECT 1 FROM device_commands WHERE device_id = ? AND kind = 'logout' AND completed_at IS NULL`)
    .get(device.device_id);
  if (pending) return { status: 409, error: 'A log out is already waiting for this PC.' };

  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    const auditId = audit(db, actor, 'device.logout', device.device_id, 'waiting for the PC', {
      target: device.device_name,
      result: 'pending',
    });
    db.prepare(
      `INSERT INTO device_commands (device_id, kind, created_at, created_by, audit_id) VALUES (?, 'logout', ?, ?, ?)`,
    ).run(device.device_id, now, actor, auditId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return null;
}

export function handleAudit(ctx, req, res, url) {
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 1000);
  const before = Number(url.searchParams.get('before')) || null;
  const rows = ctx.db
    .prepare(
      `SELECT id, at, actor, action, device_id, target, result, detail FROM audit
        ${before ? 'WHERE id < ?' : ''} ORDER BY id DESC LIMIT ?`,
    )
    .all(...(before ? [before, limit] : [limit]));
  return sendJson(res, 200, {
    entries: rows.map((r) => ({
      id: r.id,
      at: r.at,
      actor: r.actor,
      action: r.action,
      deviceId: r.device_id,
      target: r.target ?? '',
      result: r.result ?? 'ok',
      detail: r.detail ?? '',
    })),
    nextBefore: rows.length === limit ? rows.at(-1).id : null,
  });
}
