import { audit, developerKey } from './db.mjs';
import { field, readJsonBody, requiredUuid, sendJson } from './http.mjs';
import { handleEvents, handleRegister, resolveDevice } from './deviceApi.mjs';
import { createSelfLink } from './web.mjs';

/**
 * The device API the ClaudeWatch agent speaks, under /api/v1. Every call but
 * registration carries the device's bearer token.
 *
 * Besides delivering usage, the agent learns its policy here (whether its
 * developer is paused) and any one-shot commands (log out), both on every
 * heartbeat and from a lighter policy poll every 30 seconds.
 */

const HOOK_STATUSES = new Set(['ok', 'repaired', 'removed', 'locked', 'failed']);

/** The device for a request, or null after answering it. */
function authorisedDevice(ctx, req, res, deviceId) {
  const { device, authorised } = resolveDevice(ctx.db, req, deviceId);
  if (!device) {
    sendJson(res, 401, { ok: false, action: 'reregister', error: 'This PC is not known to the server.' });
    return null;
  }
  if (device.status !== 'approved') {
    sendJson(res, 403, {
      ok: false,
      action: 'reregister',
      error: device.note || `This PC is ${device.status}.`,
    });
    return null;
  }
  if (!authorised) {
    sendJson(res, 401, { ok: false, action: 'reregister', error: 'The device credential was not accepted.' });
    return null;
  }
  return device;
}

/** The pause policy of the developer a PC belongs to. */
export function policyFor(db, device) {
  const row = db
    .prepare('SELECT paused, message, updated_at FROM developer_policy WHERE developer_key = ?')
    .get(developerKey(device.developer_name));
  return {
    paused: row?.paused === 1,
    message: row?.paused === 1 ? row.message : '',
    updatedAt: row?.updated_at ?? null,
  };
}

/** Commands the PC has not completed yet; marks them delivered. */
export function pendingCommands(db, deviceId, now = new Date().toISOString()) {
  const rows = db
    .prepare(
      `SELECT id, kind, created_at FROM device_commands
        WHERE device_id = ? AND completed_at IS NULL ORDER BY id`,
    )
    .all(deviceId);
  if (rows.length > 0) {
    db.prepare(
      'UPDATE device_commands SET delivered_at = COALESCE(delivered_at, ?) WHERE device_id = ? AND completed_at IS NULL',
    ).run(now, deviceId);
  }
  return rows.map((r) => ({ id: r.id, kind: r.kind, createdAt: r.created_at }));
}

export async function handleAgentRegister(ctx, req, res) {
  return handleRegister(ctx, req, res, 'agent');
}

export async function handleAgentHeartbeat(ctx, req, res) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const device = authorisedDevice(ctx, req, res, requiredUuid(body, 'deviceId'));
  if (!device) return;

  const now = new Date().toISOString();
  const count = (v) => (Number.isFinite(v) && v >= 0 ? Math.min(Math.trunc(v), 1e9) : null);
  const hook = HOOK_STATUSES.has(body.hookStatus) ? body.hookStatus : null;
  const hookAt = typeof body.hookStatusAt === 'string' ? body.hookStatusAt.slice(0, 40) : null;

  // A change of hook state is worth an audit line: someone removed it, or the
  // agent put it back.
  if (hook && hook !== device.hook_status && device.hook_status !== null) {
    if (hook === 'removed' || hook === 'repaired' || hook === 'failed') {
      audit(db, device.device_name, `hook.${hook}`, device.device_id, '', {
        target: device.device_name,
        result: hook === 'repaired' ? 'ok' : 'failed',
      });
    }
  }

  // The names come from the PC's own setup, where changing them needs the
  // uninstall password. Registering sent them once; a rename later arrives here.
  const pcName = field(body, 'pcName', 120).trim();
  const developerName = field(body, 'developerName', 120).trim();
  if ((pcName && pcName !== device.device_name) || (developerName && developerName !== device.developer_name)) {
    const before = `${device.device_name} / ${device.developer_name}`;
    const after = `${pcName || device.device_name} / ${developerName || device.developer_name}`;
    db.prepare(
      `UPDATE devices SET device_name = COALESCE(NULLIF(?, ''), device_name),
                          developer_name = COALESCE(NULLIF(?, ''), developer_name)
        WHERE device_id = ?`,
    ).run(pcName, developerName, device.device_id);
    audit(db, after, 'device.rename', device.device_id, `${before} → ${after}`, { target: after, result: 'ok' });
  }

  db.prepare(
    `UPDATE devices
        SET last_heartbeat_at = ?, monitoring = 1,
            agent_version = COALESCE(NULLIF(?, ''), agent_version),
            claude_code_version = COALESCE(NULLIF(?, ''), claude_code_version),
            hook_status = COALESCE(?, hook_status),
            hook_status_at = CASE WHEN ? IS NOT NULL THEN COALESCE(?, ?) ELSE hook_status_at END,
            logged_in = COALESCE(?, logged_in), last_collected_at = COALESCE(?, last_collected_at),
            queued_events = ?, dropped_events = ?, paused_reported = COALESCE(?, paused_reported)
      WHERE device_id = ?`,
  ).run(
    now,
    field(body, 'agentVersion', 32),
    field(body, 'claudeCodeVersion', 32),
    hook,
    hook,
    hookAt,
    now,
    typeof body.loggedIn === 'boolean' ? Number(body.loggedIn) : null,
    typeof body.lastCollectedAt === 'string' ? body.lastCollectedAt.slice(0, 40) : null,
    count(body.queuedEvents) ?? 0,
    count(body.droppedEvents) ?? 0,
    typeof body.paused === 'boolean' ? Number(body.paused) : null,
    device.device_id,
  );

  return sendJson(res, 200, {
    ok: true,
    action: 'none',
    serverTime: now,
    features: ['usage.slots', 'session.activity'],
    policy: policyFor(db, device),
    commands: pendingCommands(db, device.device_id, now),
  });
}

export function handleAgentPolicy(ctx, req, res, url) {
  const device = authorisedDevice(ctx, req, res, url.searchParams.get('deviceId'));
  if (!device) return;
  return sendJson(res, 200, {
    ...policyFor(ctx.db, device),
    serverTime: new Date().toISOString(),
    commands: pendingCommands(ctx.db, device.device_id),
  });
}

export async function handleAgentEvents(ctx, req, res) {
  return handleEvents(ctx, req, res);
}

/**
 * The agent reports how a command went. The audit row written when the admin
 * asked for it is updated with the result.
 */
export async function handleCommandResult(ctx, req, res, commandId) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const device = authorisedDevice(ctx, req, res, requiredUuid(body, 'deviceId'));
  if (!device) return;
  const command = db
    .prepare('SELECT * FROM device_commands WHERE id = ? AND device_id = ?')
    .get(Number(commandId), device.device_id);
  if (!command) return sendJson(res, 404, { error: 'No such command for this PC.' });
  if (command.completed_at) return sendJson(res, 200, { ok: true, alreadyCompleted: true });

  const ok = body.ok === true;
  const detail = field(body, 'detail', 300);
  const now = new Date().toISOString();
  db.prepare('UPDATE device_commands SET completed_at = ?, ok = ?, detail = ? WHERE id = ?').run(
    now,
    Number(ok),
    detail,
    command.id,
  );
  if (command.audit_id) {
    db.prepare('UPDATE audit SET result = ?, detail = ? WHERE id = ?').run(
      ok ? 'ok' : 'failed',
      detail,
      command.audit_id,
    );
  }
  return sendJson(res, 200, { ok: true });
}

/** A one-time, 60-second link to the developer's own dashboard view. */
export async function handleSelfLinkRequest(ctx, req, res) {
  const body = await readJsonBody(req);
  const device = authorisedDevice(ctx, req, res, requiredUuid(body, 'deviceId'));
  if (!device) return;
  if (!device.developer_name?.trim()) {
    return sendJson(res, 409, { error: 'This PC has no developer name yet.' });
  }
  const token = createSelfLink(ctx.db, device.developer_name);
  return sendJson(res, 200, { path: `/auth/self?t=${token}` });
}
