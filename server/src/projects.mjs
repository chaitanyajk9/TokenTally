import { emptyTotals, addTotals, grandTotal } from './metrics.mjs';
import { addModelCounts, parseModelCounts } from './models.mjs';
import { developerKey } from './db.mjs';

/**
 * The Projects report: developer → project folder → chat, for a time range.
 *
 * Read from `usage_rows`, so usage lands in the range it happened in, not the
 * range its chat started in. A chat is labelled by its start time, branch and
 * a short id; Claude Code's own chat titles are derived from the conversation
 * and are never collected.
 *
 * Hiding rule, applied bottom-up: a chat with no replies and no tokens in the
 * range is left out, then any project with no chat left, then any developer
 * with no project left.
 */

export const UNASSIGNED = '(unassigned)';
export const UNKNOWN_PROJECT = '(unknown project)';

function rowTotals(row) {
  return {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheCreationInputTokens: row.cache_creation_tokens,
    cacheReadInputTokens: row.cache_read_tokens,
    thinkingTokens: row.thinking_tokens,
  };
}

function blank() {
  return { totals: emptyTotals(), replies: 0, models: {}, firstAt: null, lastAt: null };
}

function absorb(into, part) {
  into.totals = addTotals(into.totals, part.totals);
  into.replies += part.replies;
  addModelCounts(into.models, part.models);
  if (part.firstAt && (!into.firstAt || part.firstAt < into.firstAt)) into.firstAt = part.firstAt;
  if (part.lastAt && (!into.lastAt || part.lastAt > into.lastAt)) into.lastAt = part.lastAt;
}

function finish(node) {
  return { ...node, tokens: grandTotal(node.totals) };
}

function visible(node) {
  return node.replies > 0 || (grandTotal(node.totals) ?? 0) > 0;
}

/**
 * @param {object} options
 * @param {string|null} options.from  ISO instant, inclusive (null = no lower bound)
 * @param {string|null} options.to    ISO instant, exclusive (null = no upper bound)
 * @param {string|null} options.developer  limit to one developer (name, any case)
 */
export function projectsReport(db, { from = null, to = null, developer = null } = {}) {
  const clauses = [];
  const params = [];
  if (from) {
    clauses.push('u.at >= ?');
    params.push(from);
  }
  if (to) {
    clauses.push('u.at < ?');
    params.push(to);
  }
  if (developer !== null) {
    clauses.push("lower(trim(COALESCE(d.developer_name, ''))) = ?");
    params.push(developerKey(developer));
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT u.*, s.workspace, s.git_branch, s.started_at, s.first_seen_at,
              d.developer_name, d.device_name
         FROM usage_rows u
         LEFT JOIN sessions s ON s.session_id = u.session_id
         LEFT JOIN devices d ON d.device_id = u.device_id
         ${where}`,
    )
    .all(...params);

  // session id -> chat accumulator
  const chats = new Map();
  for (const row of rows) {
    let chat = chats.get(row.session_id);
    if (!chat) {
      chat = {
        sessionId: row.session_id,
        developer: row.developer_name?.trim() || UNASSIGNED,
        project: row.workspace?.trim() || UNKNOWN_PROJECT,
        gitBranch: row.git_branch ?? null,
        device: row.device_name ?? null,
        startedAt: row.started_at ?? row.first_seen_at ?? null,
        ...blank(),
      };
      chats.set(row.session_id, chat);
    }
    absorb(chat, {
      totals: rowTotals(row),
      replies: row.messages ?? 0,
      models: parseModelCounts(row.models),
      firstAt: row.at,
      lastAt: row.last_at ?? row.at,
    });
  }

  const developers = new Map();
  for (const chat of chats.values()) {
    if (!visible(chat)) continue;
    let dev = developers.get(chat.developer);
    if (!dev) {
      dev = { developer: chat.developer, projects: new Map(), ...blank() };
      developers.set(chat.developer, dev);
    }
    let project = dev.projects.get(chat.project);
    if (!project) {
      project = { project: chat.project, chats: [], ...blank() };
      dev.projects.set(chat.project, project);
    }
    project.chats.push(finish(chat));
    absorb(project, chat);
    absorb(dev, chat);
  }

  const byTokens = (a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || b.replies - a.replies;
  const result = [...developers.values()]
    .map((dev) => {
      const projects = [...dev.projects.values()]
        .map((p) => ({ ...finish(p), chats: p.chats.sort(byTokens) }))
        .sort(byTokens);
      const { projects: _drop, ...rest } = dev;
      void _drop;
      return { ...finish(rest), projects };
    })
    .sort(byTokens);

  const team = blank();
  for (const dev of result) absorb(team, dev);
  return { from, to, developers: result, total: finish(team) };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  // Leading = + - @ would be read as a formula by spreadsheet software.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** One CSV line per visible chat. */
export function projectsCsv(report) {
  const header = [
    'developer', 'project', 'chat_started', 'session_id', 'git_branch', 'pc',
    'first_activity', 'last_activity', 'replies', 'input_tokens', 'output_tokens',
    'cache_creation_tokens', 'cache_read_tokens', 'total_tokens', 'models',
  ];
  const lines = [header.join(',')];
  for (const dev of report.developers) {
    for (const project of dev.projects) {
      for (const chat of project.chats) {
        lines.push(
          [
            dev.developer, project.project, chat.startedAt, chat.sessionId, chat.gitBranch,
            chat.device, chat.firstAt, chat.lastAt, chat.replies, chat.totals.inputTokens,
            chat.totals.outputTokens, chat.totals.cacheCreationInputTokens,
            chat.totals.cacheReadInputTokens, chat.tokens,
            Object.keys(chat.models).sort().join(' | '),
          ]
            .map(csvCell)
            .join(','),
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
