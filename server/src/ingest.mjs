import { addMetric, normaliseTotals } from './metrics.mjs';
import { modelNames, storableModels } from './models.mjs';
import { isDeletedSession, projectFor } from './db.mjs';

/**
 * Applies device events to the database: the desktop agent's and, during
 * rollout, the predecessor VS Code extension's.
 *
 * ## The double-counting trap, and how it is avoided
 *
 * The extension sends two kinds of usage information, and they are NOT the
 * same shape:
 *
 *   - `usage.delta`  carries an INCREMENTAL batch of newly counted tokens and
 *                    newly counted messages, emitted as a session progresses.
 *   - `session.end`  carries the session's CUMULATIVE totals, which already
 *                    include every delta previously sent for that session.
 *
 * Adding both would therefore count every token roughly twice. So:
 *
 *   - `usage.delta`  ADDS to the running totals.
 *   - `session.end`  OVERWRITES them with its authoritative cumulative values
 *                    and marks the session `finalized`.
 *   - Any `usage.delta` arriving AFTER finalisation is ignored, because the
 *     authoritative figure already accounts for it. Without this guard a
 *     late-arriving retry would inflate a finalised session.
 *   - A `session.start` for a finalised session REOPENS it. Claude Code
 *     resumes sessions under the same id routinely, and the extension
 *     announces each resume. Usage after a resume is genuinely new — it was
 *     counted after the cumulative total was taken — so it is added again.
 *     This is only safe because the extension delivers strictly in order: a
 *     delta that went into the final total always arrives before the
 *     `session.end` carrying it, never after a later resume.
 *
 * ## Idempotency
 *
 * Every event is gated on its `eventId` being new. The extension derives that
 * id from content, so a retry after a partial failure produces the same id and
 * is recognised here as the event we already hold. This is what makes the
 * extension's retry loop safe.
 */

/** Outcome codes for a single event. */
export const APPLIED = 'applied';
export const DUPLICATE = 'duplicate';
export const REJECTED = 'rejected';

function ensureSession(db, deviceId, sessionId, now) {
  const existing = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
  if (existing) return existing;
  db.prepare(
    `INSERT INTO sessions (session_id, device_id, state, first_seen_at, updated_at)
     VALUES (?, ?, 'active', ?, ?)`,
  ).run(sessionId, deviceId, now, now);
  return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
}

function mergeModels(existingJson, incoming) {
  let current = [];
  try {
    const parsed = JSON.parse(existingJson ?? '[]');
    if (Array.isArray(parsed)) current = parsed.filter((m) => typeof m === 'string');
  } catch {
    current = [];
  }
  const merged = new Set(current);
  for (const model of Array.isArray(incoming) ? incoming : []) {
    if (typeof model === 'string' && model.length > 0 && model.length <= 120) merged.add(model);
  }
  return JSON.stringify([...merged]);
}

function str(value, max = 512) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function int(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

const LEDGER_INSERT = `INSERT INTO usage_ledger
  (session_id, device_id, at, input_tokens, output_tokens, cache_creation_tokens,
   cache_read_tokens, thinking_tokens, messages, models)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Records a change in usage with the time it happened (see db.mjs). */
function recordLedger(db, deviceId, sessionId, at, change, messages, models = null) {
  const values = [
    change.inputTokens,
    change.outputTokens,
    change.cacheCreationInputTokens,
    change.cacheReadInputTokens,
    change.thinkingTokens,
  ];
  if (messages === 0 && values.every((v) => v === null || v === 0)) return;
  const modelsJson = models && models !== '[]' ? models : null;
  db.prepare(LEDGER_INSERT).run(sessionId, deviceId, at, ...values, messages, modelsJson);
}

/** new − old for one metric, keeping "never reported on either side" as null. */
function difference(next, previous) {
  if ((next === null || next === undefined) && (previous === null || previous === undefined)) {
    return null;
  }
  return (next ?? 0) - (previous ?? 0);
}

/**
 * When the usage in an event happened: the time the extension observed it,
 * which can be much earlier than now if the device was offline and is sending
 * a backlog. A missing, unreadable or future time falls back to now.
 */
function eventTime(createdAt, now) {
  const at = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  const received = Date.parse(now);
  if (!Number.isFinite(at) || at > received + 5 * 60_000) return now;
  return new Date(at).toISOString();
}

/**
 * ## One session, one reporter
 *
 * During rollout a PC can run both the old extension and the agent, and both
 * read the same transcript. Each session therefore has one owner device
 * (`sessions.device_id`), and slots are keyed by session and time regardless
 * of device, so two reporters can never add up in one slot. When the agent
 * reports a session an extension on the SAME PC (same hostname) owns, the
 * agent takes it over and the extension's slots for it are dropped: the
 * agent reads every transcript from the start the first time, so its report
 * is complete (and also includes subagent usage the extension never saw).
 * From then on the extension's events for that session are acknowledged and
 * ignored. A different PC can never write into a session it does not own.
 */
function deviceRow(db, deviceId) {
  return db.prepare('SELECT device_id, client_kind, hostname FROM devices WHERE device_id = ?').get(deviceId);
}

function samePc(a, b) {
  const ha = (a?.hostname ?? '').trim().toLowerCase();
  const hb = (b?.hostname ?? '').trim().toLowerCase();
  return ha !== '' && ha === hb;
}

/**
 * Who may write to an existing session: 'own' (the owner), 'ignore' (an
 * extension writing to a session an agent has taken over), 'takeover' (an
 * agent claiming an extension's session on the same PC) or 'reject'.
 */
function ownership(db, deviceId, session) {
  if (!session || session.device_id === deviceId) return 'own';
  const me = deviceRow(db, deviceId);
  const owner = deviceRow(db, session.device_id);
  const meAgent = me?.client_kind === 'agent';
  const ownerAgent = owner?.client_kind === 'agent';
  if (!meAgent && ownerAgent) return 'ignore';
  if (meAgent && !ownerAgent && (!owner || samePc(me, owner))) return 'takeover';
  return 'reject';
}

/** Legacy handlers: an extension's report for an agent-owned session is a no-op. */
function legacyGate(db, deviceId, sessionId) {
  const session = db.prepare('SELECT device_id FROM sessions WHERE session_id = ?').get(sessionId);
  const verdict = ownership(db, deviceId, session);
  if (verdict === 'ignore') return APPLIED;
  return null;
}

/**
 * The project a chat is in, by name only: the agent sends the git
 * repository's folder name, the extension its workspace folder name. Only the
 * last part of a path is kept, so a full path is never stored.
 */
export function projectName(value) {
  const text = str(value, 1000);
  if (!text) return null;
  const name = text.replace(/[\\/]+$/, '').split(/[\\/]/).pop().trim();
  return name && !name.endsWith(':') ? name.slice(0, 200) : null;
}

function applySessionStart(db, deviceId, payload, now) {
  const sessionId = str(payload.sessionId, 200);
  if (!sessionId) return REJECTED;
  const gated = legacyGate(db, deviceId, sessionId);
  if (gated) return gated;

  const session = ensureSession(db, deviceId, sessionId, now);

  // Totals are never touched here, so an announcement can never reset usage
  // already recorded. A finalised session is reopened (see the module note).
  // The earliest known start time wins, so announcing a resume does not move
  // it: SQLite's multi-argument MIN() is NULL if either side is NULL, which
  // the COALESCE turns into "whichever one we have".
  db.prepare(
    `UPDATE sessions
        SET started_at = COALESCE(MIN(started_at, ?), ?, started_at),
            claude_code_version = COALESCE(?, claude_code_version),
            workspace = COALESCE(?, workspace),
            recovered = ?,
            state = 'active',
            ended_at = NULL,
            end_reason = NULL,
            finalized = 0,
            updated_at = ?
      WHERE session_id = ?`,
  ).run(
    str(payload.startedAt, 40),
    str(payload.startedAt, 40),
    str(payload.claudeCodeVersion, 40),
    projectFor(db, sessionId, projectName(payload.workspace ?? payload.project)),
    payload.recovered ? 1 : 0,
    now,
    sessionId,
  );
  void session;
  return APPLIED;
}

function applyUsageDelta(db, deviceId, payload, now, at) {
  const sessionId = str(payload.sessionId, 200);
  if (!sessionId) return REJECTED;
  const gated = legacyGate(db, deviceId, sessionId);
  if (gated) return gated;

  const session = ensureSession(db, deviceId, sessionId, now);

  // See the double-counting note above: once finalised, the cumulative figure
  // from session.end is authoritative and deltas must not be added to it.
  if (session.finalized === 1) return APPLIED;

  const delta = normaliseTotals(payload.totals);
  const messages = int(payload.messageCount) ?? 0;

  db.prepare(
    `UPDATE sessions
        SET input_tokens = ?,
            output_tokens = ?,
            cache_creation_tokens = ?,
            cache_read_tokens = ?,
            thinking_tokens = ?,
            message_count = message_count + ?,
            models = ?,
            tokens_available = 1,
            updated_at = ?
      WHERE session_id = ?`,
  ).run(
    addMetric(session.input_tokens, delta.inputTokens),
    addMetric(session.output_tokens, delta.outputTokens),
    addMetric(session.cache_creation_tokens, delta.cacheCreationInputTokens),
    addMetric(session.cache_read_tokens, delta.cacheReadInputTokens),
    addMetric(session.thinking_tokens, delta.thinkingTokens),
    messages,
    mergeModels(session.models, payload.models),
    now,
    sessionId,
  );
  // Prefer the models of just these messages; an older extension sends only
  // the session's whole list.
  const deltaModels = Array.isArray(payload.deltaModels) ? payload.deltaModels : payload.models;
  // A current extension says when the replies were written, so history read
  // from a chat reopened days later lands on those days, not on today.
  const occurred =
    typeof payload.occurredAt === 'string' ? eventTime(payload.occurredAt, now) : null;
  recordLedger(
    db,
    deviceId,
    sessionId,
    occurred ?? at ?? now,
    delta,
    messages,
    mergeModels('[]', deltaModels),
  );
  return APPLIED;
}

function applySessionEnd(db, deviceId, payload, now, at) {
  const sessionId = str(payload.sessionId, 200);
  if (!sessionId) return REJECTED;
  const gated = legacyGate(db, deviceId, sessionId);
  if (gated) return gated;

  const session = ensureSession(db, deviceId, sessionId, now);
  const totals = normaliseTotals(payload.totals);

  // Absolute assignment, not accumulation. These values are the session's
  // cumulative figures and already include every delta sent earlier.
  db.prepare(
    `UPDATE sessions
        SET ended_at = COALESCE(?, ended_at),
            end_reason = COALESCE(?, end_reason),
            state = COALESCE(?, state),
            duration_ms = COALESCE(?, duration_ms),
            prompt_count = COALESCE(?, prompt_count),
            message_count = COALESCE(?, message_count),
            tool_count = COALESCE(?, tool_count),
            models = ?,
            input_tokens = ?,
            output_tokens = ?,
            cache_creation_tokens = ?,
            cache_read_tokens = ?,
            thinking_tokens = ?,
            cost_usd = COALESCE(?, cost_usd),
            tokens_available = ?,
            finalized = 1,
            updated_at = ?
      WHERE session_id = ?`,
  ).run(
    str(payload.endedAt, 40),
    str(payload.endReason, 60),
    str(payload.state, 20),
    int(payload.durationMs),
    int(payload.promptCount),
    int(payload.messageCount),
    int(payload.toolInvocationCount),
    mergeModels(session.models, payload.models),
    totals.inputTokens,
    totals.outputTokens,
    totals.cacheCreationInputTokens,
    totals.cacheReadInputTokens,
    totals.thinkingTokens,
    typeof payload.costUsd === 'number' ? payload.costUsd : null,
    payload.tokensAvailable ? 1 : session.tokens_available,
    now,
    sessionId,
  );

  // The ledger gets only what this total adds over what was already recorded,
  // so per-day sums still equal the session's total. Usually that is nothing:
  // the deltas already carried it.
  const previousMessages = session.message_count ?? 0;
  recordLedger(
    db,
    deviceId,
    sessionId,
    at ?? now,
    {
      inputTokens: difference(totals.inputTokens, session.input_tokens),
      outputTokens: difference(totals.outputTokens, session.output_tokens),
      cacheCreationInputTokens: difference(
        totals.cacheCreationInputTokens,
        session.cache_creation_tokens,
      ),
      cacheReadInputTokens: difference(totals.cacheReadInputTokens, session.cache_read_tokens),
      thinkingTokens: difference(totals.thinkingTokens, session.thinking_tokens),
    },
    (int(payload.messageCount) ?? previousMessages) - previousMessages,
  );
  return APPLIED;
}

const MAX_SLOTS_PER_EVENT = 500;
/** No 15-minute slot holds more than this many tokens of one type. */
const MAX_SLOT_TOKENS = 1e9;

/** A slot's totals, or null when any value is negative, fractional or absurd. */
function boundedTotals(raw) {
  const totals = normaliseTotals(raw);
  for (const value of Object.values(totals)) {
    if (value === null) continue;
    if (!Number.isInteger(value) || value < 0 || value > MAX_SLOT_TOKENS) return null;
  }
  return totals;
}

const SLOT_UPSERT = `INSERT INTO usage_slots
  (session_id, device_id, start, last_at, input_tokens, output_tokens, cache_creation_tokens,
   cache_read_tokens, thinking_tokens, messages, models, updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT (session_id, start) DO UPDATE SET
    last_at = excluded.last_at,
    input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens,
    cache_creation_tokens = excluded.cache_creation_tokens,
    cache_read_tokens = excluded.cache_read_tokens,
    thinking_tokens = excluded.thinking_tokens,
    messages = excluded.messages,
    models = excluded.models,
    updated_at = excluded.updated_at`;

/** A valid instant no later than shortly after `now`, as ISO 8601, else null. */
function pastInstant(value, now) {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(at) || at > Date.parse(now) + 5 * 60_000) return null;
  return new Date(at).toISOString();
}

/**
 * Exact usage per 15-minute slot, as the PC worked it out from the reply times
 * in Claude Code's transcript. Figures replace what the slot held, so a PC
 * can resend its history (it does once, after upgrading) without anything
 * being counted twice, and history the server missed or filed on the wrong day
 * is put right. The session's totals are then recomputed from its slots.
 */
function applyUsageSlots(db, deviceId, payload, now) {
  const sessionId = str(payload.sessionId, 200);
  const slots = Array.isArray(payload.slots) ? payload.slots : null;
  if (!sessionId || !slots || slots.length > MAX_SLOTS_PER_EVENT) return REJECTED;

  let session = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
  // A session belongs to the PC that first reported it (see "One session,
  // one reporter" above).
  const verdict = ownership(db, deviceId, session);
  if (verdict === 'reject') return REJECTED;
  if (verdict === 'ignore') return APPLIED;
  // No slots: the agent only names the chat's project (it does this once for
  // chats it reported before projects were kept). That must never take a chat
  // over, which would drop its figures, nor create an empty chat.
  if (slots.length === 0) {
    const named = projectFor(db, sessionId, projectName(payload.project ?? payload.workspace));
    if (session && verdict !== 'takeover' && named) {
      db.prepare('UPDATE sessions SET workspace = ? WHERE session_id = ?').run(named, sessionId);
    }
    return APPLIED;
  }
  if (verdict === 'takeover') {
    db.prepare('DELETE FROM usage_slots WHERE session_id = ?').run(sessionId);
    db.prepare('UPDATE sessions SET device_id = ? WHERE session_id = ?').run(deviceId, sessionId);
    session = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
  }
  // The project's name (the newest one wins: a chat can move, but a name an
  // admin gave it stays); a git branch sent by an older agent is ignored.
  const project = projectFor(db, sessionId, projectName(payload.project ?? payload.workspace));
  const firstAt = pastInstant(payload.firstAt, now);
  const lastAt = pastInstant(payload.lastAt, now);
  if (!session) {
    // History from a chat this server never heard about: it is over, not live.
    db.prepare(
      `INSERT INTO sessions (session_id, device_id, state, started_at, ended_at, workspace,
                             first_seen_at, updated_at, finalized)
       VALUES (?, ?, 'ended', ?, ?, ?, ?, ?, 0)`,
    ).run(sessionId, deviceId, firstAt, lastAt, project, now, now);
  } else {
    db.prepare(
      `UPDATE sessions
          SET started_at = CASE WHEN ? IS NOT NULL AND (started_at IS NULL OR ? < started_at)
                                THEN ? ELSE started_at END,
              workspace = COALESCE(?, workspace)
        WHERE session_id = ?`,
    ).run(firstAt, firstAt, firstAt, project, sessionId);
  }

  const upsert = db.prepare(SLOT_UPSERT);
  for (const slot of slots) {
    if (!slot || typeof slot !== 'object') continue;
    const start = pastInstant(slot.start, now);
    if (!start) continue;
    // Slots sit on 15-minute boundaries; anything else is not from a collector.
    if (Date.parse(start) % (15 * 60_000) !== 0) continue;
    const totals = boundedTotals(slot.totals);
    if (!totals) continue;
    const models = storableModels(slot.models);
    upsert.run(
      sessionId,
      deviceId,
      start,
      pastInstant(slot.lastAt, now) ?? start,
      totals.inputTokens,
      totals.outputTokens,
      totals.cacheCreationInputTokens,
      totals.cacheReadInputTokens,
      totals.thinkingTokens,
      Math.min(1e6, Math.max(0, int(slot.messages) ?? 0)),
      models,
      now,
    );
  }

  session = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
  const sum = db
    .prepare(
      `SELECT SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cache_creation_tokens) AS cc,
              SUM(cache_read_tokens) AS cr, SUM(thinking_tokens) AS th, SUM(messages) AS m
         FROM usage_slots WHERE session_id = ?`,
    )
    .get(sessionId);
  let models = session.models;
  for (const row of db
    .prepare('SELECT models FROM usage_slots WHERE session_id = ? AND models IS NOT NULL')
    .all(sessionId)) {
    models = mergeModels(models, modelNames(row.models));
  }
  db.prepare(
    `UPDATE sessions
        SET input_tokens = ?, output_tokens = ?, cache_creation_tokens = ?,
            cache_read_tokens = ?, thinking_tokens = ?, message_count = ?, models = ?,
            tokens_available = 1
      WHERE session_id = ?`,
  ).run(sum.i, sum.o, sum.cc, sum.cr, sum.th, sum.m ?? 0, models, sessionId);
  return APPLIED;
}

/**
 * Whether a chat is being worked in right now, from the agent: `working` on
 * the first new reply after a quiet spell, `idle` after 10 minutes without
 * one, `ended` after an hour. Only the state changes; token figures are never
 * touched here, so this can neither add nor erase usage.
 */
function applySessionActivity(db, deviceId, payload, now) {
  const sessionId = str(payload.sessionId, 200);
  const state = { working: 'active', idle: 'idle', ended: 'ended' }[payload.state];
  if (!sessionId || !state) return REJECTED;
  const at = pastInstant(payload.at, now) ?? now;
  let session = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
  const verdict = ownership(db, deviceId, session);
  if (verdict === 'reject') return REJECTED;
  if (verdict === 'ignore') return APPLIED;
  if (verdict === 'takeover') {
    db.prepare('UPDATE sessions SET device_id = ? WHERE session_id = ?').run(deviceId, sessionId);
  }
  if (!session) {
    db.prepare(
      `INSERT INTO sessions (session_id, device_id, state, started_at, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, deviceId, state, at, now, at);
    return APPLIED;
  }
  // An older report arriving late must not undo a newer state.
  if (session.updated_at && session.updated_at > at && state !== 'active') return APPLIED;
  db.prepare(
    `UPDATE sessions
        SET state = ?, updated_at = ?,
            ended_at = CASE WHEN ? = 'ended' THEN ? ELSE NULL END,
            end_reason = CASE WHEN ? = 'ended' THEN 'quiet' ELSE NULL END
      WHERE session_id = ?`,
  ).run(state, at, state, at, state, sessionId);
  session = null;
  return APPLIED;
}

const HANDLERS = {
  'session.activity': applySessionActivity,
  'session.start': applySessionStart,
  'session.update': applyUsageDelta,
  'usage.delta': applyUsageDelta,
  'session.end': applySessionEnd,
  'usage.slots': applyUsageSlots,
};

/**
 * Applies one event, returning APPLIED, DUPLICATE or REJECTED.
 *
 * REJECTED means the server will never accept this event, which tells the
 * extension to stop retrying it rather than blocking its queue forever.
 */
export function applyEvent(db, deviceId, event, now = new Date().toISOString()) {
  const eventId = str(event?.eventId, 128);
  const kind = str(event?.kind, 40);
  if (!eventId || !kind) return REJECTED;

  const seen = db.prepare('SELECT 1 FROM events WHERE event_id = ?').get(eventId);
  if (seen) return DUPLICATE;

  const handler = HANDLERS[kind];
  if (!handler) {
    // An unknown kind from a newer extension is recorded but not applied, so
    // it is not retried forever and not silently lost either.
    db.prepare(
      'INSERT INTO events (event_id, device_id, kind, created_at, received_at) VALUES (?,?,?,?,?)',
    ).run(eventId, deviceId, kind, str(event.createdAt, 40), now);
    return APPLIED;
  }

  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  // A chat an admin deleted stays deleted: accepted, so the PC stops sending
  // it, and dropped.
  if (isDeletedSession(db, str(payload.sessionId, 200))) return APPLIED;
  const result = handler(db, deviceId, payload, now, eventTime(event.createdAt, now));
  if (result === REJECTED) return REJECTED;

  db.prepare(
    'INSERT INTO events (event_id, device_id, kind, created_at, received_at, session_id) VALUES (?,?,?,?,?,?)',
  ).run(eventId, deviceId, kind, str(event.createdAt, 40), now, str(payload.sessionId, 200));

  db.prepare('UPDATE devices SET last_event_at = ? WHERE device_id = ?').run(now, deviceId);
  return result;
}

/** Applies a batch inside one transaction, so a mid-batch failure rolls back. */
export function applyBatch(db, deviceId, events) {
  const outcome = { accepted: 0, duplicates: [], rejected: [] };
  db.exec('BEGIN');
  try {
    for (const event of events) {
      const result = applyEvent(db, deviceId, event);
      if (result === APPLIED) outcome.accepted += 1;
      else if (result === DUPLICATE) outcome.duplicates.push(event.eventId);
      else outcome.rejected.push(event?.eventId ?? 'unknown');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return outcome;
}
