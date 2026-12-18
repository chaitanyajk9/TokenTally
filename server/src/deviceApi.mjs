import { applyBatch } from './ingest.mjs';
import { audit } from './db.mjs';
import { bearerToken, generateToken, hashToken, secretMatches, tokenMatches } from './auth.mjs';
import { field, readJsonBody, requiredUuid, sendJson } from './http.mjs';

/**
 * The legacy device API the predecessor VS Code extension speaks (the agent uses /api/v1, see agentApi.mjs).
 *
 * Response shapes here are dictated by the Zod schemas in the extension
 * (`src/models/device.ts`, `src/models/events.ts`). The extension validates
 * every response and raises `ApiContractError` on a mismatch, so these bodies
 * are a contract, not a suggestion.
 */

/**
 * Resolves the calling device and whether it is authorised.
 *
 * A subtlety that matters: a device awaiting approval has NO credential,
 * because registration returned `pending` without a token. It must still be
 * able to call `/devices/heartbeat` and `/devices/status`, or it could never
 * discover that it has been approved. So those two endpoints accept an
 * unauthenticated lookup by device id and disclose only status, while
 * `/devices/events` requires a valid credential before accepting any data.
 */
export function resolveDevice(db, req, deviceId) {
  const device = deviceId
    ? db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId)
    : undefined;
  if (!device) return { device: null, authorised: false };
  const token = bearerToken(req);
  const authorised =
    device.token_hash !== null && token !== null && tokenMatches(token, device.token_hash);
  return { device, authorised };
}

/**
 * Registration, shared by the legacy extension API and the agent API
 * (`kind` = 'extension' or 'agent').
 */
export async function handleRegister(ctx, req, res, kind = 'extension') {
  const { db, config, limiter } = ctx;
  const peer = req.socket.remoteAddress ?? 'unknown';

  if (!limiter.allow(peer)) {
    return sendJson(res, 429, { status: 'rejected', message: 'Too many registration attempts.' });
  }

  const body = await readJsonBody(req);
  const deviceId = requiredUuid(body, 'deviceId');
  const deviceName = field(body, 'deviceName', 120).trim();
  const developerName = field(body, 'developerName', 120).trim();

  if (!deviceId) {
    return sendJson(res, 400, { status: 'rejected', message: 'A valid deviceId is required.' });
  }
  if (deviceName === '') {
    return sendJson(res, 400, { status: 'rejected', message: 'deviceName is required.' });
  }

  // Enrolment gate. When a shared secret is configured, a device cannot join
  // the fleet without it, which is what prevents unauthorised registration on
  // an open LAN.
  if (config.enrollmentToken) {
    const provided = field(body, 'enrollmentToken', 400);
    if (!secretMatches(provided, config.enrollmentToken)) {
      audit(db, peer, 'register.rejected', deviceId, 'bad enrolment token');
      return sendJson(res, 403, {
        status: 'rejected',
        message: 'The enrolment token is missing or incorrect. Ask your administrator for it.',
      });
    }
  }

  const now = new Date().toISOString();
  const existing = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);

  const descriptive = {
    device_name: deviceName,
    developer_name: developerName,
    employee_id: field(body, 'employeeId', 64).trim(),
    description: field(body, 'description', 500).trim(),
    hostname: field(body, 'hostname', 253),
    platform: field(body, 'platform', 32),
    os_release: field(body, 'osRelease', 120),
    arch: field(body, 'arch', 32),
    extension_version: field(body, 'extensionVersion', 32),
    vscode_version: field(body, 'vscodeVersion', 32),
    claude_code_version: field(body, 'claudeCodeVersion', 32) || null,
    agent_version: kind === 'agent' ? field(body, 'agentVersion', 32) || null : null,
  };

  if (existing && existing.status === 'rejected') {
    return sendJson(res, 200, {
      status: 'rejected',
      message: existing.note || 'An administrator has rejected this device.',
    });
  }

  // A device that re-registers keeps its row, so renaming a PC or reinstalling
  // the extension does not fragment its history.
  const autoApprove = !config.requireApproval;

  // With automatic approval, a revoked device would otherwise approve itself
  // again on its next registration, making "Revoke" meaningless. It stays out
  // until an administrator lets it back in from the dashboard. The answer is
  // "rejected" because that is the refusal every released extension
  // understands in a registration response.
  if (existing && existing.status === 'revoked' && autoApprove) {
    return sendJson(res, 200, {
      status: 'rejected',
      message: existing.note || 'An administrator has revoked this device.',
    });
  }
  const nextStatus = existing
    ? existing.status === 'approved'
      ? 'approved'
      : autoApprove
        ? 'approved'
        : 'pending'
    : autoApprove
      ? 'approved'
      : 'pending';

  let token = null;
  let tokenHash = existing?.token_hash ?? null;
  if (nextStatus === 'approved') {
    // Always issue a fresh credential on registration, so re-registering after
    // a revocation cannot reuse a leaked token.
    token = generateToken();
    tokenHash = hashToken(token);
  }

  if (existing) {
    db.prepare(
      `UPDATE devices
          SET device_name = ?, developer_name = ?, employee_id = ?, description = ?,
              hostname = ?, platform = ?, os_release = ?, arch = ?,
              extension_version = ?, vscode_version = ?, claude_code_version = ?,
              status = ?, token_hash = ?, last_registered_at = ?,
              client_kind = ?, agent_version = COALESCE(?, agent_version)
        WHERE device_id = ?`,
    ).run(
      descriptive.device_name,
      descriptive.developer_name,
      descriptive.employee_id,
      descriptive.description,
      descriptive.hostname,
      descriptive.platform,
      descriptive.os_release,
      descriptive.arch,
      descriptive.extension_version,
      descriptive.vscode_version,
      descriptive.claude_code_version,
      nextStatus,
      tokenHash,
      now,
      kind,
      descriptive.agent_version,
      deviceId,
    );
  } else {
    db.prepare(
      `INSERT INTO devices (
         device_id, device_name, developer_name, employee_id, description,
         hostname, platform, os_release, arch,
         extension_version, vscode_version, claude_code_version,
         status, token_hash, first_seen_at, last_registered_at, client_kind, agent_version
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      deviceId,
      descriptive.device_name,
      descriptive.developer_name,
      descriptive.employee_id,
      descriptive.description,
      descriptive.hostname,
      descriptive.platform,
      descriptive.os_release,
      descriptive.arch,
      descriptive.extension_version,
      descriptive.vscode_version,
      descriptive.claude_code_version,
      nextStatus,
      tokenHash,
      now,
      now,
      kind,
      descriptive.agent_version,
    );
  }

  audit(db, deviceName, `register.${nextStatus}`, deviceId, developerName);

  if (nextStatus === 'approved') {
    return sendJson(res, 200, {
      status: 'approved',
      deviceToken: token,
      serverDeviceId: deviceId,
      message: 'Device approved.',
    });
  }
  return sendJson(res, 200, {
    status: 'pending',
    serverDeviceId: deviceId,
    message: 'Awaiting administrator approval on the ClaudeWatch server.',
  });
}

export async function handleHeartbeat(ctx, req, res) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const deviceId = requiredUuid(body, 'deviceId');
  const { device, authorised } = resolveDevice(db, req, deviceId);

  if (!device) {
    // Unknown device: tell it to register rather than silently accepting.
    return sendJson(res, 200, {
      ok: false,
      action: 'reregister',
      message: 'This device is not known to the server. Please register it.',
      serverTime: new Date().toISOString(),
    });
  }

  if (device.status === 'revoked' || device.status === 'rejected') {
    return sendJson(res, 200, {
      ok: false,
      action: 'reregister',
      message:
        device.note ||
        `This device has been ${device.status} by an administrator. Re-register to request access again.`,
      serverTime: new Date().toISOString(),
    });
  }

  if (device.status === 'pending') {
    return sendJson(res, 200, {
      ok: true,
      action: 'none',
      message: 'Still awaiting administrator approval.',
      serverTime: new Date().toISOString(),
    });
  }

  if (!authorised) {
    return sendJson(res, 401, {
      ok: false,
      action: 'reregister',
      message: 'The device credential was not accepted.',
    });
  }

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE devices
        SET last_heartbeat_at = ?, monitoring = ?, active_sessions = ?, queued_events = ?,
            extension_version = COALESCE(NULLIF(?, ''), extension_version),
            claude_code_version = COALESCE(NULLIF(?, ''), claude_code_version)
      WHERE device_id = ?`,
  ).run(
    now,
    body.monitoring === true ? 1 : 0,
    Number.isFinite(body.activeSessionCount) ? Math.trunc(body.activeSessionCount) : 0,
    Number.isFinite(body.queuedEventCount) ? Math.trunc(body.queuedEventCount) : 0,
    field(body, 'extensionVersion', 32),
    field(body, 'claudeCodeVersion', 32),
    deviceId,
  );

  // `features` tells the extension what this server understands; it holds
  // back its one-off history report until the server can store it.
  return sendJson(res, 200, {
    ok: true,
    action: 'none',
    serverTime: now,
    features: ['usage.slots'],
  });
}

export async function handleEvents(ctx, req, res) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const deviceId = requiredUuid(body, 'deviceId');
  const { device, authorised } = resolveDevice(db, req, deviceId);

  if (!device) {
    return sendJson(res, 401, { accepted: 0, duplicates: [], rejected: [] });
  }
  if (device.status !== 'approved') {
    // 403 is deliberate: the extension treats it as a credential problem and
    // keeps the events queued rather than discarding them, so nothing is lost
    // while the device waits for approval.
    return sendJson(res, 403, { accepted: 0, duplicates: [], rejected: [] });
  }
  if (!authorised) {
    return sendJson(res, 401, { accepted: 0, duplicates: [], rejected: [] });
  }

  const events = Array.isArray(body.events) ? body.events.slice(0, 500) : [];
  const outcome = applyBatch(db, deviceId, events);
  return sendJson(res, 200, outcome);
}

/** Session endpoints, for completeness of the published contract. */
export async function handleSessionWrite(ctx, req, res, kind) {
  const { db } = ctx;
  const body = await readJsonBody(req);
  const deviceId = requiredUuid(body, 'deviceId');
  const { device, authorised } = resolveDevice(db, req, deviceId);

  if (!device || device.status !== 'approved' || !authorised) {
    return sendJson(res, 401, { ok: false });
  }

  // Synthesise a deterministic event id so these calls share the same
  // idempotency ledger as batched delivery.
  const sessionId = field(body, 'sessionId', 200);
  const stamp = field(body, 'observedAt', 40) || field(body, 'startedAt', 40) || '';
  applyBatch(db, deviceId, [
    { eventId: `direct:${kind}:${sessionId}:${stamp}`, kind, createdAt: stamp, payload: body },
  ]);
  return sendJson(res, 200, { ok: true });
}

export function handleDeviceStatus(ctx, req, res, url) {
  const { db } = ctx;
  const deviceId = url.searchParams.get('deviceId');
  if (!deviceId) {
    return sendJson(res, 400, { status: 'unknown', message: 'deviceId is required.' });
  }
  const device = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
  if (!device) {
    return sendJson(res, 200, {
      status: 'unknown',
      message: 'This device is not known to the server.',
      serverTime: new Date().toISOString(),
    });
  }

  const statusMap = {
    approved: 'approved',
    pending: 'pending',
    rejected: 'rejected',
    revoked: 'revoked',
  };
  return sendJson(res, 200, {
    status: statusMap[device.status] ?? 'unknown',
    message: device.note || undefined,
    serverTime: new Date().toISOString(),
  });
}
