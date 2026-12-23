import { addTotals, emptyTotals, grandTotal, sumMetric } from './metrics.mjs';
import { modelNames } from './models.mjs';

/**
 * Read models for the dashboard.
 *
 * All aggregation happens here in JavaScript rather than in SQL `SUM()`,
 * because SQL's SUM treats NULL as zero when any non-null value is present and
 * returns NULL only when every value is NULL. That is close to what we want
 * but not identical, and relying on it would make the null-versus-zero rule
 * depend on SQLite's quirks. Doing it explicitly keeps the semantics obvious.
 */

function parseModels(json) {
  try {
    const parsed = JSON.parse(json ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function sessionRow(row) {
  const totals = {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheCreationInputTokens: row.cache_creation_tokens,
    cacheReadInputTokens: row.cache_read_tokens,
    thinkingTokens: row.thinking_tokens,
  };
  return {
    sessionId: row.session_id,
    deviceId: row.device_id,
    deviceName: row.device_name ?? null,
    developerName: row.developer_name ?? null,
    // A session whose start announcement was lost still has a first-seen
    // time, which is a much better answer than a blank.
    startedAt: row.started_at ?? row.first_seen_at,
    endedAt: row.ended_at,
    endReason: row.end_reason,
    state: row.state,
    durationMs: row.duration_ms,
    promptCount: row.prompt_count,
    messageCount: row.message_count,
    toolCount: row.tool_count,
    models: parseModels(row.models),
    totals,
    grandTotal: grandTotal(totals),
    costUsd: row.cost_usd,
    tokensAvailable: row.tokens_available === 1,
    finalized: row.finalized === 1,
    recovered: row.recovered === 1,
    claudeCodeVersion: row.claude_code_version,
    // The project's name only (see ingest.mjs projectName).
    project: row.workspace ?? null,
    updatedAt: row.updated_at,
  };
}

/**
 * A finished session that did nothing.
 *
 * Claude Code starts short-lived processes that open and close a session
 * within a second without a single prompt (verified: 11 of 14 sessions on one
 * machine were exactly that). They carry no usage, and listing or counting
 * them buries the real sessions, so they are left out of every view. A
 * session that is still running is always shown, even before its first
 * prompt, because someone has just started it.
 */
export function isEmptySession(session) {
  const running = session.state === 'active' || session.state === 'idle';
  return (
    !running &&
    (session.promptCount ?? 0) === 0 &&
    (session.messageCount ?? 0) === 0 &&
    (session.toolCount ?? 0) === 0 &&
    session.grandTotal === null
  );
}

function aggregate(sessions) {
  const totals = {
    inputTokens: sumMetric(sessions.map((s) => s.totals.inputTokens)),
    outputTokens: sumMetric(sessions.map((s) => s.totals.outputTokens)),
    cacheCreationInputTokens: sumMetric(sessions.map((s) => s.totals.cacheCreationInputTokens)),
    cacheReadInputTokens: sumMetric(sessions.map((s) => s.totals.cacheReadInputTokens)),
    thinkingTokens: sumMetric(sessions.map((s) => s.totals.thinkingTokens)),
  };
  const costs = sessions.map((s) => s.costUsd).filter((c) => typeof c === 'number');
  return {
    totals,
    grandTotal: grandTotal(totals),
    sessionCount: sessions.length,
    messageCount: sessions.reduce((a, s) => a + (s.messageCount ?? 0), 0),
    promptCount: sessions.reduce((a, s) => a + (s.promptCount ?? 0), 0),
    toolCount: sessions.reduce((a, s) => a + (s.toolCount ?? 0), 0),
    activeMs: sessions.reduce((a, s) => a + (s.durationMs ?? 0), 0),
    costUsd: costs.length > 0 ? costs.reduce((a, b) => a + b, 0) : null,
    tokensAvailable: sessions.some((s) => s.tokensAvailable),
  };
}

const SESSION_SELECT = `
  SELECT s.*, d.device_name, d.developer_name
    FROM sessions s
    LEFT JOIN devices d ON d.device_id = s.device_id
`;

export function listDevices(db) {
  const rows = db.prepare('SELECT * FROM devices ORDER BY developer_name, device_name').all();
  return rows.map((row) => ({
    deviceId: row.device_id,
    deviceName: row.device_name,
    developerName: row.developer_name,
    employeeId: row.employee_id,
    description: row.description,
    hostname: row.hostname,
    platform: row.platform,
    osRelease: row.os_release,
    arch: row.arch,
    extensionVersion: row.extension_version,
    vscodeVersion: row.vscode_version,
    claudeCodeVersion: row.claude_code_version,
    status: row.status,
    hasCredential: row.token_hash !== null,
    firstSeenAt: row.first_seen_at,
    lastRegisteredAt: row.last_registered_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    lastEventAt: row.last_event_at,
    monitoring: row.monitoring === null ? null : row.monitoring === 1,
    activeSessions: row.active_sessions,
    queuedEvents: row.queued_events,
    note: row.note,
  }));
}

export function listSessions(db, { limit = 200, deviceId = null, since = null } = {}) {
  const clauses = [];
  const params = [];
  if (deviceId) {
    clauses.push('s.device_id = ?');
    params.push(deviceId);
  }
  if (since) {
    clauses.push('COALESCE(s.started_at, s.first_seen_at) >= ?');
    params.push(since);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `${SESSION_SELECT} ${where} ORDER BY COALESCE(s.started_at, s.first_seen_at) DESC LIMIT ?`,
    )
    .all(...params, Math.min(5000, Math.max(1, limit) * 5));
  return rows
    .map(sessionRow)
    .filter((session) => !isEmptySession(session))
    .slice(0, Math.min(1000, Math.max(1, limit)));
}

function allSessions(db, since = null) {
  const rows = since
    ? db.prepare(`${SESSION_SELECT} WHERE COALESCE(s.started_at, s.first_seen_at) >= ?`).all(since)
    : db.prepare(SESSION_SELECT).all();
  return rows.map(sessionRow).filter((session) => !isEmptySession(session));
}

/** Per-developer rollup: the headline view an administrator wants. */
export function usageByDeveloper(db, since = null) {
  const sessions = allSessions(db, since);
  const groups = new Map();
  for (const session of sessions) {
    const key = session.developerName?.trim() || '(unassigned)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(session);
  }

  const devices = listDevices(db);
  const deviceNamesFor = (developer) =>
    devices
      .filter((d) => (d.developerName?.trim() || '(unassigned)') === developer)
      .map((d) => d.deviceName);

  return [...groups.entries()]
    .map(([developer, group]) => ({
      developer,
      devices: deviceNamesFor(developer),
      ...aggregate(group),
    }))
    .sort((a, b) => (b.grandTotal ?? -1) - (a.grandTotal ?? -1));
}

/**
 * Tokens per developer and project (the chat's project name; null for chats
 * recorded without one): all time, and since `weekStart` when given.
 */
export function usageByProject(db, weekStart = null) {
  const tokens = `(COALESCE(u.input_tokens, 0) + COALESCE(u.output_tokens, 0) +
                   COALESCE(u.cache_creation_tokens, 0) + COALESCE(u.cache_read_tokens, 0))`;
  return db
    .prepare(
      `SELECT MAX(TRIM(d.developer_name)) AS developer,
              s.workspace AS project,
              SUM(${tokens}) AS total,
              SUM(CASE WHEN ? IS NOT NULL AND u.at >= ? THEN ${tokens} ELSE 0 END) AS week,
              COUNT(DISTINCT u.session_id) AS chats,
              MAX(u.last_at) AS last_at
         FROM usage_rows u
         JOIN devices d ON d.device_id = u.device_id
         LEFT JOIN sessions s ON s.session_id = u.session_id
        WHERE TRIM(COALESCE(d.developer_name, '')) != ''
        GROUP BY LOWER(TRIM(d.developer_name)), s.workspace
        ORDER BY total DESC`,
    )
    .all(weekStart, weekStart)
    .map((r) => ({
      developer: r.developer,
      project: r.project ?? null,
      total: r.total ?? 0,
      week: r.week ?? 0,
      chats: r.chats,
      lastAt: r.last_at,
    }));
}

export function usageByDevice(db, since = null) {
  const sessions = allSessions(db, since);
  const devices = listDevices(db);
  return devices
    .map((device) => ({
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      developerName: device.developerName,
      status: device.status,
      lastHeartbeatAt: device.lastHeartbeatAt,
      ...aggregate(sessions.filter((s) => s.deviceId === device.deviceId)),
    }))
    .sort((a, b) => (b.grandTotal ?? -1) - (a.grandTotal ?? -1));
}

export function usageByModel(db, since = null) {
  const sessions = allSessions(db, since);
  const groups = new Map();
  for (const session of sessions) {
    // Attribute tokens only where a session used exactly one model, mirroring
    // the extension: inventing a split across models would be fabrication.
    if (session.models.length !== 1) continue;
    const model = session.models[0];
    if (!groups.has(model)) groups.set(model, []);
    groups.get(model).push(session);
  }
  return [...groups.entries()]
    .map(([model, group]) => ({ model, ...aggregate(group) }))
    .sort((a, b) => b.messageCount - a.messageCount);
}

/** Daily series, keyed on the session start date. */
export function dailyUsage(db, days = 30) {
  const sessions = allSessions(db);
  const byDay = new Map();
  for (const session of sessions) {
    const stamp = session.startedAt ?? session.updatedAt;
    if (!stamp) continue;
    const day = stamp.slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(session);
  }
  return [...byDay.entries()]
    .map(([day, group]) => ({ date: day, ...aggregate(group) }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-days);
}

export function overview(db) {
  const sessions = allSessions(db);
  const devices = listDevices(db);
  const today = new Date().toISOString().slice(0, 10);
  const todaySessions = sessions.filter((s) => (s.startedAt ?? '').slice(0, 10) === today);

  const staleAfterMs = 5 * 60 * 1000;
  const now = Date.now();
  const online = devices.filter((d) => {
    const at = d.lastHeartbeatAt ? Date.parse(d.lastHeartbeatAt) : NaN;
    return Number.isFinite(at) && now - at < staleAfterMs;
  });

  return {
    generatedAt: new Date().toISOString(),
    deviceCount: devices.length,
    approvedCount: devices.filter((d) => d.status === 'approved').length,
    pendingCount: devices.filter((d) => d.status === 'pending').length,
    onlineCount: online.length,
    developerCount: new Set(
      devices.map((d) => d.developerName?.trim()).filter((n) => n && n.length > 0),
    ).size,
    activeSessionCount: sessions.filter((s) => s.state === 'active' || s.state === 'idle').length,
    allTime: aggregate(sessions),
    today: aggregate(todaySessions),
  };
}

export function recentAudit(db, limit = 100) {
  return db
    .prepare('SELECT at, actor, action, device_id, detail FROM audit ORDER BY id DESC LIMIT ?')
    .all(Math.min(500, Math.max(1, limit)))
    .map((r) => ({
      at: r.at,
      actor: r.actor,
      action: r.action,
      deviceId: r.device_id,
      detail: r.detail,
    }));
}

/**
 * A session counts as live only while its machine is still reporting.
 *
 * A PC that is switched off mid-session never sends session.end, so its row
 * stays "active" forever. Without this check the live view would fill up with
 * sessions from machines that went home hours ago.
 */
export const LIVE_WINDOW_MS = 10 * 60 * 1000;

/** A live session with no activity for this long is shown as idle. */
export const IDLE_AFTER_MS = 10 * 60 * 1000;

function localMidnight(now) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
}

/**
 * Sessions open right now, each with what it has used TODAY.
 *
 * Claude Code resumes old chats under their original session id, so a chat
 * begun on Friday and reopened on Monday carries Friday's totals. Showing
 * those as "this session" made a just-opened chat look like hours of work.
 * The card figures therefore come from the usage ledger since `todayStart`.
 *
 * Working or idle is decided here from real activity (usage recorded, or the
 * session being opened or resumed) because the extension does not report
 * idleness to the server.
 */
export function liveSessions(db, now = Date.now(), todayStart = localMidnight(now)) {
  const heartbeats = new Map(
    db
      .prepare('SELECT device_id, last_heartbeat_at FROM devices')
      .all()
      .map((r) => [r.device_id, r.last_heartbeat_at]),
  );
  const recent = (iso, windowMs) => {
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) && now - t < windowMs;
  };

  const sessions = db
    .prepare(`${SESSION_SELECT} WHERE s.state IN ('active', 'idle')`)
    .all()
    .map(sessionRow)
    .filter(
      (s) =>
        recent(heartbeats.get(s.deviceId), LIVE_WINDOW_MS) || recent(s.updatedAt, LIVE_WINDOW_MS),
    );
  if (sessions.length === 0) return [];

  const ids = sessions.map((s) => s.sessionId);
  const marks = ids.map(() => '?').join(',');
  const todayRows = db
    .prepare(`SELECT * FROM usage_rows WHERE session_id IN (${marks}) AND at >= ?`)
    .all(...ids, todayStart);
  const lastUsage = new Map(
    db
      .prepare(
        `SELECT session_id, MAX(last_at) AS last_at FROM usage_rows
          WHERE session_id IN (${marks}) GROUP BY session_id`,
      )
      .all(...ids)
      .map((r) => [r.session_id, r.last_at]),
  );

  const today = new Map(ids.map((id) => [id, { totals: emptyTotals(), messages: 0, models: [] }]));
  for (const row of todayRows) {
    const entry = today.get(row.session_id);
    entry.totals = addTotals(entry.totals, {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheCreationInputTokens: row.cache_creation_tokens,
      cacheReadInputTokens: row.cache_read_tokens,
      thinkingTokens: row.thinking_tokens,
    });
    entry.messages += row.messages ?? 0;
    for (const model of modelNames(row.models)) {
      if (!entry.models.includes(model)) entry.models.push(model);
    }
  }

  return sessions
    .map((s) => {
      const t = today.get(s.sessionId);
      const lastUsageAt = lastUsage.get(s.sessionId) ?? null;
      const lastActivityAt = [lastUsageAt, s.updatedAt].filter(Boolean).sort().at(-1) ?? null;
      return {
        ...s,
        lastUsageAt,
        lastActivityAt,
        activity: recent(lastActivityAt, IDLE_AFTER_MS) ? 'working' : 'idle',
        today: {
          totals: t.totals,
          tokens: grandTotal(t.totals),
          messages: t.messages,
          models: t.models,
        },
      };
    })
    .sort(
      (a, b) =>
        (a.activity === 'working' ? 0 : 1) - (b.activity === 'working' ? 0 : 1) ||
        (b.today.tokens ?? -1) - (a.today.tokens ?? -1),
    );
}

/**
 * The most recent local midnight on `weekday` (0 = Sunday … 2 = Tuesday), and
 * the seven day boundaries after it, as ISO instants. Used only when the
 * browser does not send its own boundaries.
 */
export function defaultWeekBounds(weekday = 2, now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  start.setDate(start.getDate() - ((start.getDay() - weekday + 7) % 7));
  const bounds = [];
  for (let i = 0; i <= 7; i += 1) {
    const day = new Date(start);
    day.setDate(start.getDate() + i);
    bounds.push(day.toISOString());
  }
  return bounds;
}

/**
 * Validates day boundaries supplied by the browser: 2 to 32 ISO instants in
 * strictly increasing order. The browser sends them because "midnight" and
 * "Tuesday" are local-time ideas, and the viewer's clock is the one that
 * matters.
 */
export function parseBounds(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 2000) return null;
  const parts = text.split(',');
  if (parts.length < 2 || parts.length > 32) return null;
  const times = parts.map((p) => Date.parse(p));
  if (times.some((t) => !Number.isFinite(t))) return null;
  for (let i = 1; i < times.length; i += 1) if (times[i] <= times[i - 1]) return null;
  return times.map((t) => new Date(t).toISOString());
}

/**
 * Day-by-day usage per developer between consecutive `bounds`.
 *
 * Read from the usage ledger, so tokens land on the day they were used, not
 * the day their session happened to start.
 */
/** Labels for usage that cannot honestly be given to one model. */
export const MIXED_MODELS = 'mixed';
export const UNKNOWN_MODEL = 'unknown';

/**
 * The model a usage row belongs to. A 15-minute slot almost always comes from
 * one model, and then the attribution is exact. A row with several models is
 * "mixed" rather than split by a guess, and one without any is "unknown" (usage
 * recorded before models were tracked). Placeholders such as `<synthetic>`,
 * which Claude Code uses for replies that cost nothing, are ignored.
 */
export function rowModel(modelsJson) {
  const real = modelNames(modelsJson);
  if (real.length === 1) return real[0];
  return real.length === 0 ? UNKNOWN_MODEL : MIXED_MODELS;
}

/** Sorted [{model, tokens, messages}] from a Map of model -> {tokens, messages}. */
function modelList(map) {
  return [...map.entries()]
    .map(([model, v]) => ({ model, tokens: v.tokens, messages: v.messages }))
    .filter((m) => m.tokens > 0 || m.messages > 0)
    .sort((a, b) => b.tokens - a.tokens);
}

/**
 * `developer` (a name, any case) limits the figures to one developer; the
 * developer's own view uses it so no one else's usage is ever sent.
 */
export function periodUsage(db, bounds, { developer = null } = {}) {
  const from = bounds[0];
  const to = bounds[bounds.length - 1];
  const edges = bounds.map((b) => Date.parse(b));
  const dayCount = bounds.length - 1;

  const onlyOne = developer !== null;
  const rows = db
    .prepare(
      `SELECT l.*, d.developer_name, d.device_name
         FROM usage_rows l
         LEFT JOIN devices d ON d.device_id = l.device_id
        WHERE l.at >= ? AND l.at < ?
          ${onlyOne ? "AND lower(trim(COALESCE(d.developer_name, ''))) = ?" : ''}`,
    )
    .all(from, to, ...(onlyOne ? [String(developer).trim().toLowerCase()] : []));

  const blankDays = () =>
    Array.from({ length: dayCount }, () => ({ totals: emptyTotals(), messages: 0 }));
  const team = blankDays();
  const people = new Map();
  const teamModels = new Map();

  for (const row of rows) {
    const t = Date.parse(row.at);
    let index = -1;
    for (let i = 0; i < dayCount; i += 1) {
      if (t >= edges[i] && t < edges[i + 1]) {
        index = i;
        break;
      }
    }
    if (index < 0) continue;

    const developer = row.developer_name?.trim() || '(unassigned)';
    if (!people.has(developer)) {
      people.set(developer, {
        days: blankDays(),
        sessions: new Set(),
        devices: new Set(),
        models: new Map(),
      });
    }
    const person = people.get(developer);
    const change = {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheCreationInputTokens: row.cache_creation_tokens,
      cacheReadInputTokens: row.cache_read_tokens,
      thinkingTokens: row.thinking_tokens,
    };
    for (const bucket of [person.days[index], team[index]]) {
      bucket.totals = addTotals(bucket.totals, change);
      bucket.messages += row.messages ?? 0;
    }
    person.sessions.add(row.session_id);
    if (row.device_name) person.devices.add(row.device_name);

    const model = rowModel(row.models);
    const tokens = grandTotal(change) ?? 0;
    for (const map of [person.models, teamModels]) {
      const entry = map.get(model) ?? { tokens: 0, messages: 0 };
      entry.tokens += tokens;
      entry.messages += row.messages ?? 0;
      map.set(model, entry);
    }
  }

  const shape = (days) =>
    days.map((d) => ({ tokens: grandTotal(d.totals), messages: d.messages, totals: d.totals }));

  const developers = [...people.entries()]
    .map(([developer, p]) => {
      const days = shape(p.days);
      return {
        developer,
        devices: [...p.devices],
        sessionCount: p.sessions.size,
        days,
        total: sumMetric(days.map((d) => d.tokens)),
        messages: days.reduce((a, d) => a + d.messages, 0),
        models: modelList(p.models),
      };
    })
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1));

  const teamDays = shape(team);
  return {
    bounds,
    developers,
    team: teamDays,
    total: sumMetric(teamDays.map((d) => d.tokens)),
    messages: teamDays.reduce((a, d) => a + d.messages, 0),
    models: modelList(teamModels),
  };
}
