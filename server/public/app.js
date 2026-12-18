/*
 * TokenTally dashboard.
 *
 * Plain DOM, no framework and no build step, so the server stays dependency
 * free and the page can be read and modified in place on the host machine.
 *
 * Pages, chosen by the URL hash:
 *   #live        who is running Claude Code right now, on which project
 *   #week, #month, #all, #ranking
 *                usage per developer by day, week or month, and the all-time
 *                ranking (filters of one usage page)
 *   #projects    developer → project folder → chat, for a chosen range
 *   #developers  every developer and PC
 *   #pcs         PC health: agent, pause hook, login, backlog, problems
 *   #controls    pause or resume a developer, log a PC out, remove a PC (admin)
 *   #audit       every admin action and its result
 *
 * Access comes from a login session (cookie). Every POST carries the
 * session's CSRF token. A developer opening their own view from the tray sees
 * only their own figures; the server never sends anyone else's.
 *
 * A metric that was never reported by Claude Code renders as an em dash,
 * never as 0. Conflating the two would misrepresent a developer's usage.
 */

const DASH = '—';
const WEEK_STARTS_ON = 2; // Tuesday (0 = Sunday)
const ONLINE_MS = 5 * 60 * 1000;
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ---------------------------------------------------------------- formatting

function num(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  return value.toLocaleString();
}

function compact(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH;
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
  return String(value);
}

function ago(value) {
  const t = value ? Date.parse(value) : NaN;
  if (Number.isNaN(t)) return DASH;
  const seconds = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function clock(date) {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** "14:20" today, "Mon 14:20" this week, "18 Nov 14:20" otherwise. */
function startedLabel(value) {
  const t = value ? Date.parse(value) : NaN;
  if (Number.isNaN(t)) return DASH;
  const date = new Date(t);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return clock(date);
  if (Date.now() - t < 6 * 86400_000) return `${DAY_NAMES[date.getDay()]} ${clock(date)}`;
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${clock(date)}`;
}

function dayHeading(date) {
  return {
    name: DAY_NAMES[date.getDay()],
    date: date.toLocaleDateString([], { day: 'numeric', month: 'short' }),
  };
}

function modelName(model) {
  return model.replace(/^claude-/, '');
}

function initials(name) {
  const parts = String(name || '?')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

/** A stable colour per developer, so the same person looks the same everywhere. */
function hue(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

// ---------------------------------------------------------------- DOM helper

/** Builds an element. Text is always set via textContent, never innerHTML. */
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    // Via the CSSOM, not setAttribute: the page's Content Security Policy
    // (style-src 'self') blocks inline style attributes.
    else if (key === 'style') node.style.cssText = String(value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value);
    } else node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? String(child) : child);
  }
  return node;
}

function avatar(name) {
  return el('span', {
    class: 'avatar',
    style: `background:hsl(${hue(name)} 55% 42%)`,
    text: initials(name),
    'aria-hidden': 'true',
  });
}

function stat(label, value, sub, tone) {
  return el('div', { class: `stat${tone ? ` ${tone}` : ''}` }, [
    el('div', { class: 'stat-label', text: label }),
    el('div', { class: `stat-value${value === DASH ? ' na' : ''}`, text: value }),
    sub ? el('div', { class: 'stat-sub', text: sub }) : null,
  ]);
}

function empty(title, text) {
  return el('div', { class: 'empty' }, [
    el('div', { class: 'empty-title', text: title }),
    text ? el('div', { text }) : null,
  ]);
}

function section(title, hint, body, actions) {
  return el('section', {}, [
    el('div', { class: 'section-head' }, [
      el('div', {}, [
        el('h2', { text: title }),
        hint ? el('p', { class: 'hint', text: hint }) : null,
      ]),
      actions ?? null,
    ]),
    body,
  ]);
}

// ---------------------------------------------------------------- week logic

/** Day boundaries for the week `offset` weeks from the current one. */
function weekBounds(offset) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() - WEEK_STARTS_ON + 7) % 7) + offset * 7);
  const bounds = [];
  for (let i = 0; i <= 7; i += 1) {
    const day = new Date(start);
    day.setDate(start.getDate() + i);
    bounds.push(day);
  }
  return bounds;
}

/** Index of the day containing now, or -1 when the week is not this week. */
function todayIndex(bounds) {
  const now = Date.now();
  for (let i = 0; i < bounds.length - 1; i += 1) {
    if (now >= bounds[i].getTime() && now < bounds[i + 1].getTime()) return i;
  }
  return -1;
}

// ---------------------------------------------------------------- state

const state = {
  page: 'live',
  /** Usage page filter: week, month, all or ranking. */
  view: 'week',
  /** How many weeks or months back each filter is showing. */
  offsets: { week: 0, month: 0 },
  data: null,
  /** Which filter and offset `data.usage` was loaded for. */
  usageFor: null,
  loadedAt: null,
  error: null,
};

/**
 * A same-origin URL without credentials. Opening the dashboard as
 * http://admin:password@host/ makes the page URL carry them, and the browser
 * then refuses every relative fetch; the origin never includes them.
 */
function api(path) {
  return new URL(path, window.location.origin).toString();
}

/** The login session: role (admin, viewer or developer) and CSRF token. */
const auth = { role: null, csrf: null, developer: null };

/** GET JSON; a lost session goes back to the login page. */
async function getJson(path) {
  const res = await fetch(api(path), { credentials: 'same-origin' });
  if (res.status === 401) {
    location.replace('/login');
    throw new Error('Logged out');
  }
  if (!res.ok) throw new Error(`The server responded ${res.status}.`);
  return res.json();
}

/** POST JSON with the CSRF token. */
async function postJson(path, body) {
  const res = await fetch(api(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-csrf-token': auth.csrf ?? '' },
    body: JSON.stringify(body ?? {}),
  });
  if (res.status === 401) {
    location.replace('/login');
    throw new Error('Logged out');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `The server responded ${res.status}.`);
  return data;
}

// ---------------------------------------------------------------- Live page

/**
 * Most tokens on a long chat are cache reads: Claude re-reads the whole
 * conversation for every reply. Saying so keeps a large figure from looking
 * like a mistake.
 */
function cacheNote(totals) {
  const total = TOKEN_FIELDS.reduce((sum, f) => sum + (totals?.[f] ?? 0), 0);
  const cached = totals?.cacheReadInputTokens ?? 0;
  if (total <= 0 || cached <= 0) return null;
  // Rounded down, so a little new usage never reads as "100%".
  const share = Math.floor((cached / total) * 100);
  return el('div', {
    class: 'fig-note',
    text: `${share}% re-read chat context (cache) · ${compact(total - cached)} new`,
  });
}

const TOKEN_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheCreationInputTokens',
  'cacheReadInputTokens',
  'thinkingTokens',
];

function sessionCard(s) {
  const developer = s.developerName || 'Unknown developer';
  const idle = s.activity !== 'working';
  // Today's models when there has been usage today; otherwise the models the
  // chat used before, which is what it will most likely carry on with.
  const models = (s.today.models.length > 0 ? s.today.models : (s.models ?? []))
    .filter((m) => !m.startsWith('<'))
    .map(modelName);
  const todayTokens = s.today.tokens ?? (s.tokensAvailable ? 0 : null);

  return el('article', { class: `session-card${idle ? ' idle' : ''}` }, [
    el('header', { class: 'session-head' }, [
      avatar(developer),
      el('div', { class: 'who' }, [
        el('div', { class: 'who-name', text: developer }),
        el('div', { class: 'who-pc', text: s.deviceName || DASH }),
      ]),
      el('span', { class: `pill ${idle ? 'warn' : 'ok'}` }, [
        el('span', { class: `dot ${idle ? 'idle' : 'live'}` }),
        idle ? 'Idle' : 'Working',
      ]),
    ]),
    el('div', { class: 'project' }, [
      el('span', { class: 'project-label', text: 'Project' }),
      el('span', { class: 'project-name', text: s.workspace || 'Unknown project' }),
      s.gitBranch ? el('span', { class: 'branch', text: s.gitBranch }) : null,
    ]),
    el('div', { class: 'session-figures' }, [
      el('div', {}, [
        el('div', { class: 'fig-value', text: compact(todayTokens) }),
        el('div', { class: 'fig-label', text: 'tokens today' }),
      ]),
      el('div', {}, [
        el('div', { class: 'fig-value', text: num(s.today.messages) }),
        el('div', { class: 'fig-label', text: 'replies today' }),
      ]),
      el('div', {}, [
        el('div', { class: 'fig-value', text: ago(s.lastActivityAt) }),
        el('div', { class: 'fig-label', text: 'last active' }),
      ]),
    ]),
    cacheNote(s.today.totals),
    el('footer', { class: 'session-foot' }, [
      models.length > 0
        ? el(
            'span',
            { class: 'models' },
            models.map((m) => el('span', { class: 'chip', text: m })),
          )
        : el('span', { text: 'Model not reported yet' }),
      el('span', { text: `Chat started ${startedLabel(s.startedAt)}` }),
    ]),
  ]);
}

/**
 * Today per developer, all chats included, split into the chats still open
 * (the cards above) and chats closed earlier today. The total is the same
 * figure as today's column on the weekly page, so the two pages reconcile.
 */
function todayTable(data, t) {
  const openByDeveloper = new Map();
  for (const s of data.live) {
    const name = s.developerName || 'Unknown developer';
    const entry = openByDeveloper.get(name) ?? { tokens: 0, messages: 0, chats: 0 };
    entry.tokens += s.today.tokens ?? 0;
    entry.messages += s.today.messages ?? 0;
    entry.chats += 1;
    openByDeveloper.set(name, entry);
  }

  const people = data.period.developers
    .map((p) => ({ name: p.developer, day: p.days[t] ?? { tokens: null, messages: 0 } }))
    .filter((p) => (p.day.tokens ?? 0) > 0 || openByDeveloper.has(p.name))
    .sort((a, b) => (b.day.tokens ?? 0) - (a.day.tokens ?? 0));

  if (people.length === 0) {
    return empty('No usage yet today', 'Figures appear here as soon as anyone uses Claude Code.');
  }

  let teamOpen = 0;
  const rows = people.map((p) => {
    const open = openByDeveloper.get(p.name) ?? { tokens: 0, messages: 0, chats: 0 };
    const total = p.day.tokens ?? 0;
    // Never negative: a card can briefly be ahead of the day total between refreshes.
    const closed = Math.max(0, total - open.tokens);
    teamOpen += open.tokens;
    return el('tr', {}, [
      el('td', {}, [
        el('div', { class: 'who-cell' }, [
          avatar(p.name),
          el('div', {}, [
            el('div', { class: 'who-name', text: p.name }),
            el('div', {
              class: 'who-pc',
              text: `${open.chats} chat${open.chats === 1 ? '' : 's'} open now`,
            }),
          ]),
        ]),
      ]),
      el('td', { class: 'num strong', text: total ? compact(total) : DASH }),
      el('td', { class: 'num', text: open.tokens ? compact(open.tokens) : DASH }),
      el('td', { class: 'num', text: closed ? compact(closed) : DASH }),
      el('td', { class: 'num', text: num(p.day.messages ?? 0) }),
    ]);
  });

  const team = data.period.team[t] ?? { tokens: null, messages: 0 };
  const teamClosed = Math.max(0, (team.tokens ?? 0) - teamOpen);
  const head = el('tr', {}, [
    el('th', { text: 'Developer' }),
    el('th', { class: 'num', text: 'Today, all chats' }),
    el('th', { class: 'num', text: 'In open chats' }),
    el('th', { class: 'num', text: 'In chats closed today' }),
    el('th', { class: 'num', text: 'Replies today' }),
  ]);
  const foot = el('tr', { class: 'total-row' }, [
    el('td', { text: 'Team total' }),
    el('td', { class: 'num strong', text: compact(team.tokens) }),
    el('td', { class: 'num', text: teamOpen ? compact(teamOpen) : DASH }),
    el('td', { class: 'num', text: teamClosed ? compact(teamClosed) : DASH }),
    el('td', { class: 'num', text: num(team.messages ?? 0) }),
  ]);
  return el('div', { class: 'table-wrap' }, [
    el('table', {}, [el('thead', {}, [head]), el('tbody', {}, rows), el('tfoot', {}, [foot])]),
  ]);
}

function renderLive(data) {
  const live = data.live;
  const working = new Set(
    live.filter((s) => s.activity === 'working').map((s) => s.developerName || s.deviceId),
  );
  const bounds = weekBounds(0);
  // `period` is always the current week; the usage page loads its own.
  const current = true;
  const t = current ? todayIndex(bounds) : -1;
  const todayTokens = t >= 0 ? data.period.team[t]?.tokens : null;
  const online = data.devices.filter(
    (d) => d.lastHeartbeatAt && Date.now() - Date.parse(d.lastHeartbeatAt) < ONLINE_MS,
  ).length;

  const stats = el('div', { class: 'stats' }, [
    stat(
      'Working now',
      String(working.size),
      `developer${working.size === 1 ? '' : 's'}`,
      'accent',
    ),
    stat('Active sessions', String(live.length), 'Claude Code open right now'),
    stat('Team tokens today', current ? compact(todayTokens) : DASH, 'all chats since midnight'),
    stat('Team tokens this week', current ? compact(data.period.total) : DASH, 'Tuesday to Monday'),
    stat('PCs online', String(online), `of ${data.devices.length} installed`),
  ]);

  const cards =
    live.length === 0
      ? empty(
          'Nobody is running Claude Code right now',
          'Sessions appear here as soon as someone starts Claude Code.',
        )
      : el('div', { class: 'session-grid' }, live.map(sessionCard));

  return [
    stats,
    section(
      'Active sessions',
      "Who has Claude Code open, on which project, and what each session has used today. A chat reopened from an earlier day counts only today's usage.",
      cards,
    ),
    t >= 0
      ? section(
          'Today by developer',
          "Everything each person used today. The cards above show only chats still open, so anyone who closed a chat earlier today has more here than on their cards. This matches today's column on the weekly page.",
          todayTable(data, t),
        )
      : null,
  ];
}

// ---------------------------------------------------------------- Usage page

/*
 * One page, four filters, chosen by the hash:
 *   #week     days of a Tuesday-to-Monday week
 *   #month    the Tuesday-to-Monday weeks of a calendar month, cut at its edges
 *   #all      every month
 *   #ranking  developers ranked by all-time usage, top three in gold, silver
 *             and bronze
 * All boundaries are worked out here in local time and sent to the server.
 */
const VIEWS = { week: 'Week', month: 'Month', all: 'All time', ranking: 'Ranking' };
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const MONTH_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
/** Months shown on "All time"; anything older is gathered into "Earlier". */
const ALL_TIME_MONTHS = 30;

/** Local midnight on the first of the month `offset` months from this one. */
function monthStart(offset) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(1);
  d.setMonth(d.getMonth() + offset);
  return d;
}

/** The month's Tuesday-to-Monday weeks, the first and last cut at the month's edges. */
function monthBounds(offset) {
  const start = monthStart(offset);
  const end = monthStart(offset + 1);
  const bounds = [start];
  const d = new Date(start);
  d.setDate(d.getDate() + 1);
  while (d < end) {
    if (d.getDay() === WEEK_STARTS_ON) bounds.push(new Date(d));
    d.setDate(d.getDate() + 1);
  }
  bounds.push(end);
  return bounds;
}

/** "Earlier", then one column per month up to this one. */
function allTimeBounds() {
  const bounds = [new Date(0)];
  for (let i = ALL_TIME_MONTHS - 1; i >= -1; i -= 1) bounds.push(monthStart(-i));
  return bounds;
}

function usageBounds(view, offset) {
  if (view === 'week') return weekBounds(offset);
  if (view === 'month') return monthBounds(offset);
  return allTimeBounds();
}

const shortDate = (d) => `${MONTH_NAMES[d.getMonth()]} ${d.getDate()}`;

/** Column headings for the view: a label, a smaller line, and a CSV key. */
function usageColumns(view, bounds) {
  return bounds.slice(0, -1).map((start, i) => {
    if (view === 'week') {
      const h = dayHeading(start);
      return { label: h.name, sub: h.date, key: start.toLocaleDateString('en-CA') };
    }
    if (view === 'month') {
      const last = new Date(bounds[i + 1]);
      last.setDate(last.getDate() - 1);
      const range =
        last.getDate() === start.getDate()
          ? shortDate(start)
          : `${shortDate(start)}–${last.getDate()}`;
      return { label: `Week ${i + 1}`, sub: range, key: start.toLocaleDateString('en-CA') };
    }
    if (i === 0) return { label: 'Earlier', sub: '', key: 'earlier' };
    return {
      label: MONTH_NAMES[start.getMonth()],
      sub: String(start.getFullYear()),
      key: start.toLocaleDateString('en-CA').slice(0, 7),
    };
  });
}

/** First column worth showing: on "All time", the first month with usage. */
function firstColumn(view, period) {
  if (view === 'week' || view === 'month') return 0;
  const first = period.team.findIndex((d) => (d.tokens ?? 0) > 0);
  return first === -1 ? period.team.length - 1 : first;
}

function usageChart(period, cols, from, current, what) {
  const team = period.team.slice(from);
  const max = Math.max(1, ...team.map((d) => d.tokens ?? 0));
  return el(
    'div',
    {
      class: 'week-chart',
      role: 'img',
      'aria-label': `Team tokens per ${what}`,
      style: `grid-template-columns:repeat(${team.length}, minmax(0, 1fr))`,
    },
    team.map((d, j) => {
      const i = from + j;
      const share = (d.tokens ?? 0) / max;
      return el('div', { class: `bar-col${i === current ? ' today' : ''}` }, [
        el('div', { class: 'bar-value', text: d.tokens ? compact(d.tokens) : '' }),
        el('div', { class: 'bar-track' }, [
          el('div', {
            class: 'bar',
            style: `height:${d.tokens ? Math.max(2, Math.round(share * 100)) : 0}%`,
            title: `${cols[i].label} ${cols[i].sub}: ${num(d.tokens)} tokens`,
          }),
        ]),
        el('div', { class: 'bar-day', text: cols[i].label }),
        el('div', { class: 'bar-date', text: cols[i].sub }),
      ]);
    }),
  );
}

function usageTable(period, cols, from, current, totalLabel, emptyText) {
  if (period.developers.length === 0) return empty(emptyText);
  const shown = (days) => days.slice(from);
  const cellMax = Math.max(
    1,
    ...period.developers.flatMap((p) => shown(p.days).map((d) => d.tokens ?? 0)),
  );
  const maxTotal = Math.max(1, ...period.developers.map((p) => p.total ?? 0));
  const heat = (value) =>
    value
      ? `background:color-mix(in srgb, var(--accent) ${Math.round(8 + (value / cellMax) * 40)}%, transparent)`
      : null;

  const head = el('tr', {}, [
    el('th', { text: 'Developer' }),
    ...cols
      .slice(from)
      .map((c, j) =>
        el('th', { class: `num${from + j === current ? ' today' : ''}` }, [
          el('div', { text: c.label }),
          el('div', { class: 'th-date', text: c.sub }),
        ]),
      ),
    el('th', { class: 'num', text: totalLabel }),
    el('th', { text: 'Share' }),
  ]);

  const rows = period.developers.map((p) =>
    el('tr', {}, [
      el('td', {}, [
        el('div', { class: 'who-cell' }, [
          avatar(p.developer),
          el('div', {}, [
            el('div', { class: 'who-name', text: p.developer }),
            el('div', {
              class: 'who-pc',
              text: `${p.devices.join(', ') || DASH} · ${p.sessionCount} session${p.sessionCount === 1 ? '' : 's'}`,
            }),
          ]),
        ]),
      ]),
      ...shown(p.days).map((d, j) =>
        el('td', {
          class: `num heat${from + j === current ? ' today' : ''}${d.tokens ? '' : ' na'}`,
          style: heat(d.tokens),
          text: d.tokens ? compact(d.tokens) : DASH,
          title: d.tokens ? `${num(d.tokens)} tokens · ${num(d.messages)} replies` : 'No usage',
        }),
      ),
      el('td', { class: 'num strong', text: compact(p.total) }),
      el('td', {}, [
        el('div', { class: 'meter' }, [
          el('span', { style: `width:${Math.round(((p.total ?? 0) / maxTotal) * 100)}%` }),
        ]),
      ]),
    ]),
  );

  const foot = el('tr', { class: 'total-row' }, [
    el('td', { text: 'Team total' }),
    ...shown(period.team).map((d, j) =>
      el('td', {
        class: `num${from + j === current ? ' today' : ''}`,
        text: d.tokens ? compact(d.tokens) : DASH,
      }),
    ),
    el('td', { class: 'num strong', text: compact(period.total) }),
    el('td', {}),
  ]);

  return el('div', { class: 'table-wrap' }, [
    el('table', {}, [el('thead', {}, [head]), el('tbody', {}, rows), el('tfoot', {}, [foot])]),
  ]);
}

function downloadCsv(period, cols, from, fileName) {
  const cell = (v) => {
    const text = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const keys = cols.slice(from).map((c) => c.key);
  const lines = [
    ['developer', 'pcs', 'sessions', ...keys, 'total'].join(','),
    ...period.developers.map((p) =>
      [
        p.developer,
        p.devices.join(' | '),
        p.sessionCount,
        ...p.days.slice(from).map((d) => d.tokens),
        p.total,
      ]
        .map(cell)
        .join(','),
    ),
  ];
  const blob = new Blob([`${lines.join('\n')}\n`], { type: 'text/csv' });
  const link = el('a', { href: URL.createObjectURL(blob), download: fileName });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function viewFilters(active) {
  return el(
    'nav',
    { class: 'filters', 'aria-label': 'Usage period' },
    Object.entries(VIEWS).map(([view, label]) =>
      el('a', {
        href: `#${view}`,
        class: 'filter',
        text: label,
        'aria-current': view === active ? 'page' : null,
      }),
    ),
  );
}

function periodNav(view, offset, bounds) {
  const goTo = (next) => {
    state.offsets[view] = next;
    load();
  };
  let title;
  let hint;
  if (view === 'week') {
    const first = dayHeading(bounds[0]);
    const last = dayHeading(bounds[bounds.length - 2]);
    title = `${first.name} ${first.date} – ${last.name} ${last.date}`;
    hint =
      offset === 0
        ? 'This week'
        : `${Math.abs(offset)} week${Math.abs(offset) === 1 ? '' : 's'} ago`;
  } else {
    title = `${MONTH_LONG[bounds[0].getMonth()]} ${bounds[0].getFullYear()}`;
    hint =
      offset === 0
        ? 'This month'
        : `${Math.abs(offset)} month${Math.abs(offset) === 1 ? '' : 's'} ago`;
  }
  const unit = view === 'week' ? 'week' : 'month';
  return el('div', { class: 'week-nav' }, [
    el('button', {
      class: 'btn secondary',
      type: 'button',
      text: '‹ Previous',
      onclick: () => goTo(offset - 1),
    }),
    el('div', { class: 'week-range' }, [
      el('div', { class: 'week-title', text: title }),
      el('div', { class: 'hint', text: hint }),
    ]),
    el('button', {
      class: 'btn secondary',
      type: 'button',
      text: 'Next ›',
      disabled: offset >= 0,
      onclick: () => goTo(offset + 1),
    }),
    offset !== 0
      ? el('button', { class: 'btn', type: 'button', text: `This ${unit}`, onclick: () => goTo(0) })
      : null,
  ]);
}

function peakOf(team, from) {
  return team.reduce(
    (best, d, i) => (i >= from && (d.tokens ?? 0) > (best.tokens ?? 0) ? { ...d, i } : best),
    { tokens: 0, i: -1 },
  );
}

const MEDALS = [
  { kind: 'gold', name: 'Gold' },
  { kind: 'silver', name: 'Silver' },
  { kind: 'bronze', name: 'Bronze' },
];

function medal(rank) {
  const m = MEDALS[rank - 1];
  return m
    ? el('span', { class: `medal ${m.kind}`, title: `${m.name}, #${rank}`, text: String(rank) })
    : el('span', { class: 'rank', text: String(rank) });
}

function renderRanking(period, cols, from) {
  const people = [...period.developers]
    .filter((p) => (p.total ?? 0) > 0)
    .sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
  if (people.length === 0) {
    return [
      empty('No usage recorded yet', 'The ranking appears once anyone has used Claude Code.'),
    ];
  }
  const teamTotal = period.total ?? 0;
  const pct = (v) => (teamTotal > 0 ? `${((v / teamTotal) * 100).toFixed(1)}%` : DASH);
  const since = (p) => {
    const i = p.days.findIndex((d, k) => k >= from && (d.tokens ?? 0) > 0);
    return i === -1 ? DASH : `${cols[i].label} ${cols[i].sub}`.trim();
  };

  const podium = el(
    'div',
    { class: 'podium' },
    people.slice(0, 3).map((p, i) =>
      el('div', { class: `podium-card ${MEDALS[i].kind}` }, [
        el('div', { class: 'podium-top' }, [
          medal(i + 1),
          el('span', { class: 'podium-title', text: MEDALS[i].name }),
        ]),
        el('div', { class: 'who-cell' }, [
          avatar(p.developer),
          el('div', {}, [
            el('div', { class: 'who-name', text: p.developer }),
            el('div', { class: 'who-pc', text: p.devices.join(', ') || DASH }),
          ]),
        ]),
        el('div', { class: 'podium-value', text: compact(p.total) }),
        el('div', {
          class: 'hint',
          text: `tokens all time · ${pct(p.total)} of the team · ${num(p.messages)} replies`,
        }),
      ]),
    ),
  );

  const maxTotal = people[0].total ?? 1;
  const head = el('tr', {}, [
    el('th', { text: 'Rank' }),
    el('th', { text: 'Developer' }),
    el('th', { class: 'num', text: 'All-time tokens' }),
    el('th', { class: 'num', text: 'Replies' }),
    el('th', { class: 'num', text: 'Sessions' }),
    el('th', { class: 'num', text: 'Share of team' }),
    el('th', { text: 'Main model' }),
    el('th', { text: 'Using since' }),
    el('th', { text: '' }),
  ]);
  const rows = people.map((p, i) =>
    el('tr', { class: i < 3 ? `ranked ${MEDALS[i].kind}` : null }, [
      el('td', {}, [medal(i + 1)]),
      el('td', {}, [
        el('div', { class: 'who-cell' }, [
          avatar(p.developer),
          el('div', {}, [
            el('div', { class: 'who-name', text: p.developer }),
            el('div', { class: 'who-pc', text: p.devices.join(', ') || DASH }),
          ]),
        ]),
      ]),
      el('td', { class: 'num strong', text: compact(p.total) }),
      el('td', { class: 'num', text: num(p.messages) }),
      el('td', { class: 'num', text: num(p.sessionCount) }),
      el('td', { class: 'num', text: pct(p.total) }),
      el('td', {}, [el('span', { class: 'chip', text: mainModel(p) })]),
      el('td', { text: since(p) }),
      el('td', {}, [
        el('div', { class: 'meter' }, [
          el('span', { style: `width:${Math.round(((p.total ?? 0) / maxTotal) * 100)}%` }),
        ]),
      ]),
    ]),
  );

  return [
    podium,
    section(
      'All developers',
      'Ranked by all-time tokens. Most tokens are Claude re-reading the chat for each reply, so heavy, long chats rank high.',
      el('div', { class: 'table-wrap' }, [
        el('table', {}, [el('thead', {}, [head]), el('tbody', {}, rows)]),
      ]),
    ),
  ];
}

// Model colours, in order of team usage. Mixed and unknown are always grey.
const MODEL_COLORS = ['#4f86f7', '#e8a33d', '#3fb68b', '#b46ad6', '#e5616e'];
const MODEL_COLUMNS = MODEL_COLORS.length;
const NEUTRAL = '#8a94a6';

function modelLabel(model) {
  if (model === 'mixed') return 'Mixed';
  if (model === 'unknown') return 'Not recorded';
  if (model === 'other') return 'Other models';
  return modelName(model);
}

/**
 * The team's models, most used first, capped at MODEL_COLUMNS; the rest are
 * gathered into "Other models". Mixed and Not recorded always come last.
 */
function modelColumns(period) {
  const special = new Set(['mixed', 'unknown']);
  const named = period.models.filter((m) => !special.has(m.model)).map((m) => m.model);
  const shown = named.slice(0, MODEL_COLUMNS);
  const columns = shown.map((model, i) => ({ model, color: MODEL_COLORS[i] }));
  if (named.length > shown.length) columns.push({ model: 'other', color: NEUTRAL });
  for (const model of ['mixed', 'unknown']) {
    if (period.models.some((m) => m.model === model)) columns.push({ model, color: '#c3c9d3' });
  }
  return columns;
}

/** A person's (or the team's) tokens in each column. */
function tokensByColumn(models, columns) {
  const named = new Set(columns.map((c) => c.model));
  return columns.map((c) =>
    c.model === 'other'
      ? models.filter((m) => !named.has(m.model)).reduce((a, m) => a + m.tokens, 0)
      : (models.find((m) => m.model === c.model)?.tokens ?? 0),
  );
}

function mixBar(values, columns) {
  const total = values.reduce((a, v) => a + v, 0);
  return el(
    'div',
    { class: 'mix' },
    total > 0
      ? values.map((v, i) =>
          v > 0
            ? el('span', {
                style: `width:${(v / total) * 100}%;background:${columns[i].color}`,
                title: `${modelLabel(columns[i].model)}: ${num(v)} tokens (${Math.round((v / total) * 100)}%)`,
              })
            : null,
        )
      : [],
  );
}

function modelSection(period, scope) {
  if (period.models.length === 0) return null;
  const columns = modelColumns(period);
  const cell = (v, total) =>
    el('td', { class: `num${v ? '' : ' na'}` }, [
      el('div', { text: v ? compact(v) : DASH }),
      v && total
        ? el('div', { class: 'th-date', text: `${Math.round((v / total) * 100)}%` })
        : null,
    ]);

  const legend = el(
    'div',
    { class: 'legend' },
    columns.map((c) =>
      el('span', { class: 'legend-item' }, [
        el('span', { class: 'swatch', style: `background:${c.color}` }),
        modelLabel(c.model),
      ]),
    ),
  );

  const head = el('tr', {}, [
    el('th', { text: 'Developer' }),
    el('th', { text: 'Model mix' }),
    ...columns.map((c) => el('th', { class: 'num', text: modelLabel(c.model) })),
    el('th', { class: 'num', text: 'Total' }),
  ]);
  const rows = period.developers.map((p) => {
    const values = tokensByColumn(p.models ?? [], columns);
    const total = values.reduce((a, v) => a + v, 0);
    return el('tr', {}, [
      el('td', {}, [
        el('div', { class: 'who-cell' }, [
          avatar(p.developer),
          el('div', {}, [el('div', { class: 'who-name', text: p.developer })]),
        ]),
      ]),
      el('td', { class: 'mix-cell' }, [mixBar(values, columns)]),
      ...values.map((v) => cell(v, total)),
      el('td', { class: 'num strong', text: compact(total || null) }),
    ]);
  });
  const teamValues = tokensByColumn(period.models, columns);
  const teamTotal = teamValues.reduce((a, v) => a + v, 0);
  const foot = el('tr', { class: 'total-row' }, [
    el('td', { text: 'Team total' }),
    el('td', { class: 'mix-cell' }, [mixBar(teamValues, columns)]),
    ...teamValues.map((v) => cell(v, teamTotal)),
    el('td', { class: 'num strong', text: compact(teamTotal || null) }),
  ]);

  const hasUnsplit = columns.some((c) => c.model === 'mixed' || c.model === 'unknown');
  return section(
    'Usage by model',
    `Tokens per developer per model, ${scope}. The percentage is the share of that person's tokens.` +
      (hasUnsplit
        ? ' "Mixed" is a 15-minute stretch that used more than one model, which is not split by guesswork; "Not recorded" is usage from before models were tracked.'
        : ''),
    el('div', {}, [
      legend,
      el('div', { class: 'table-wrap' }, [
        el('table', {}, [el('thead', {}, [head]), el('tbody', {}, rows), el('tfoot', {}, [foot])]),
      ]),
    ]),
  );
}

/** A developer's most used model, ignoring usage that cannot be attributed. */
function mainModel(p) {
  const top = (p.models ?? []).find((m) => m.model !== 'mixed' && m.model !== 'unknown');
  return top ? modelName(top.model) : DASH;
}

function renderUsage(data) {
  const view = state.view;
  const offset = state.offsets[view] ?? 0;
  const ready = data.usage && state.usageFor === `${view}:${offset}`;
  if (!ready) return [viewFilters(view), el('p', { class: 'loading', text: 'Loading…' })];

  const period = data.usage;
  const bounds = usageBounds(view, offset);
  const cols = usageColumns(view, bounds);
  const from = firstColumn(view, period);
  const current = todayIndex(bounds);

  if (view === 'ranking') {
    return [
      viewFilters(view),
      el('div', { class: 'week-nav' }, [
        el('div', { class: 'week-range left' }, [
          el('div', { class: 'week-title', text: 'Ranking' }),
          el('div', { class: 'hint', text: 'By all-time usage' }),
        ]),
      ]),
      ...renderRanking(period, cols, from),
    ];
  }

  const what = { week: 'day', month: 'week', all: 'month' }[view];
  const scope = { week: 'this week', month: 'this month', all: 'all time' }[view];
  const peak = peakOf(period.team, from);
  const busiest =
    peak.i < 0
      ? DASH
      : view === 'week'
        ? cols[peak.i].label
        : view === 'month'
          ? cols[peak.i].sub
          : `${cols[peak.i].label} ${cols[peak.i].sub}`.trim();

  const nav =
    view === 'all'
      ? el('div', { class: 'week-nav' }, [
          el('div', { class: 'week-range left' }, [
            el('div', { class: 'week-title', text: 'All time' }),
            el('div', {
              class: 'hint',
              text:
                peak.i < 0
                  ? 'No usage recorded yet'
                  : `Since ${`${cols[from].label} ${cols[from].sub}`.trim()}`,
            }),
          ]),
        ])
      : periodNav(view, offset, bounds);

  const stats = el('div', { class: 'stats' }, [
    stat('Team tokens', compact(period.total), scope, 'accent'),
    stat('Replies', num(period.messages), `from Claude ${scope}`),
    stat('Developers', String(period.developers.length), `used Claude Code ${scope}`),
    stat(
      `Busiest ${what}`,
      busiest,
      peak.i >= 0 ? `${compact(peak.tokens)} tokens` : 'no usage yet',
    ),
  ]);

  const fileName = `claudewatch-${view}-${cols[from]?.key ?? 'all'}.csv`;
  return [
    viewFilters(view),
    nav,
    stats,
    section(
      `Team usage by ${what}`,
      `Total tokens used across the team each ${what}.`,
      usageChart(period, cols, from, current, what),
    ),
    section(
      'Usage by developer',
      view === 'month'
        ? 'Tokens per person per week (Tuesday to Monday). The first and last weeks are cut at the month’s edges, so the columns add up to the month.'
        : `Tokens per person per ${what}. Usage counts when it happened, even when a session runs across several days.`,
      usageTable(
        period,
        cols,
        from,
        current,
        { week: 'Week', month: 'Month', all: 'All time' }[view],
        `No usage recorded ${scope === 'all time' ? 'yet' : `in this ${what === 'day' ? 'week' : 'month'}`}`,
      ),
      el('button', {
        class: 'btn secondary small',
        type: 'button',
        text: 'Download CSV',
        onclick: () => downloadCsv(period, cols, from, fileName),
      }),
    ),
    modelSection(period, scope),
  ];
}

// ---------------------------------------------------------------- Developers page

function renderDevelopers(data) {
  const liveByDevice = new Map();
  const workingDevices = new Set();
  for (const s of data.live) {
    liveByDevice.set(s.deviceId, (liveByDevice.get(s.deviceId) ?? 0) + 1);
    if (s.activity === 'working') workingDevices.add(s.deviceId);
  }
  const weekByDeveloper = new Map(data.period.developers.map((p) => [p.developer, p.total]));

  const devices = [...data.devices].sort((a, b) => {
    const order = (d) => (d.status === 'approved' ? 0 : d.status === 'pending' ? 1 : 2);
    return (
      order(a) - order(b) ||
      (liveByDevice.get(b.deviceId) ?? 0) - (liveByDevice.get(a.deviceId) ?? 0) ||
      (b.tokens ?? -1) - (a.tokens ?? -1) ||
      String(a.developerName).localeCompare(String(b.developerName))
    );
  });

  const statusPill = (d) => {
    if (d.status === 'approved') return null;
    const tone = d.status === 'pending' ? 'warn' : 'err';
    const text =
      { pending: 'Pending', revoked: 'Blocked', rejected: 'Blocked' }[d.status] ?? d.status;
    return el('span', { class: `pill ${tone}`, text });
  };

  const rows = devices.map((d) => {
    const online = d.lastHeartbeatAt && Date.now() - Date.parse(d.lastHeartbeatAt) < ONLINE_MS;
    const sessions = liveByDevice.get(d.deviceId) ?? 0;
    const developer = d.developerName || '(unassigned)';
    const blocked = d.status === 'revoked' || d.status === 'rejected';

    return el('tr', { class: blocked ? 'muted-row' : null }, [
      el('td', {}, [
        el('div', { class: 'who-cell' }, [
          avatar(developer),
          el('div', {}, [
            el('div', { class: 'who-name' }, [developer, ' ', statusPill(d)]),
            el('div', { class: 'who-pc', text: d.deviceName }),
          ]),
        ]),
      ]),
      el('td', {}, [
        el('span', {
          class: `dot ${blocked ? 'off' : workingDevices.has(d.deviceId) ? 'live' : sessions > 0 ? 'idle' : online ? 'on' : 'off'}`,
        }),
        blocked
          ? 'Not reporting'
          : sessions > 0
            ? `${workingDevices.has(d.deviceId) ? 'Working' : 'Idle'} (${sessions} open)`
            : online
              ? 'Online'
              : `Offline · ${ago(d.lastHeartbeatAt)}`,
      ]),
      el('td', { class: 'num', text: compact(weekByDeveloper.get(developer) ?? null) }),
      el('td', { class: 'num', text: compact(d.tokens) }),
      el('td', { class: 'num', text: num(d.sessionCount) }),
      el('td', {
        class: 'muted',
        text:
          { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[d.platform] ?? (d.platform || DASH),
      }),
      el('td', { class: 'mono muted', text: d.claudeCodeVersion || DASH }),
    ]);
  });

  const table =
    rows.length === 0
      ? empty('No PCs yet', 'A PC appears here once TokenTally is installed and set up on it.')
      : el('div', { class: 'table-wrap' }, [
          el('table', {}, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'Developer · PC' }),
                el('th', { text: 'Status' }),
                el('th', { class: 'num', text: 'This week' }),
                el('th', { class: 'num', text: 'All time' }),
                el('th', { class: 'num', text: 'Sessions' }),
                el('th', { text: 'OS' }),
                el('th', { text: 'Claude Code' }),
              ]),
            ]),
            el('tbody', {}, rows),
          ]),
        ]);

  const online = data.devices.filter(
    (d) => d.lastHeartbeatAt && Date.now() - Date.parse(d.lastHeartbeatAt) < ONLINE_MS,
  ).length;
  const people = new Set(data.devices.map((d) => d.developerName?.trim()).filter(Boolean));

  return [
    el('div', { class: 'stats' }, [
      stat('Developers', String(people.size), 'with TokenTally installed', 'accent'),
      stat('PCs', String(data.devices.length), `${online} online now`),
      stat('Working now', String(workingDevices.size), 'PCs active in the last 10 minutes'),
    ]),
    section(
      'Developers and PCs',
      'Everyone with TokenTally installed. A new PC appears here by itself once TokenTally is set up on it.',
      table,
    ),
  ];
}


// ---------------------------------------------------------------- Projects page

/**
 * Developer → project folder → chat, for today, this week (Tuesday to
 * Monday), this month, all time or a custom range, all in local time. Chats
 * with no replies and no tokens in the range are left out by the server, and
 * so are projects and developers with nothing left.
 */
const PROJECT_RANGES = {
  today: 'Today',
  week: 'This week',
  month: 'This month',
  all: 'All time',
  custom: 'Custom',
};

const projects = {
  range: 'week',
  from: '',
  to: '',
  developer: '',
  data: null,
  error: null,
  open: new Set(),
};

function localDateInput(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** [from, to) as Dates for the chosen range, or [null, null] for all time. */
function projectBounds() {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  switch (projects.range) {
    case 'today': {
      const end = new Date(midnight);
      end.setDate(end.getDate() + 1);
      return [midnight, end];
    }
    case 'week': {
      const b = weekBounds(0);
      return [b[0], b[7]];
    }
    case 'month': {
      const start = new Date(midnight.getFullYear(), midnight.getMonth(), 1);
      return [start, new Date(midnight.getFullYear(), midnight.getMonth() + 1, 1)];
    }
    case 'custom': {
      const from = projects.from ? new Date(`${projects.from}T00:00:00`) : null;
      let to = null;
      if (projects.to) {
        to = new Date(`${projects.to}T00:00:00`);
        to.setDate(to.getDate() + 1); // the end date is included
      }
      return [from, to];
    }
    default:
      return [null, null];
  }
}

function projectQuery() {
  const [from, to] = projectBounds();
  const params = new URLSearchParams();
  if (from) params.set('from', from.toISOString());
  if (to) params.set('to', to.toISOString());
  if (projects.developer) params.set('developer', projects.developer);
  return params.toString();
}

let projectSeq = 0;
async function loadProjects() {
  const seq = ++projectSeq;
  try {
    const data = await getJson(`/admin/projects?${projectQuery()}`);
    if (seq !== projectSeq) return;
    projects.data = data;
    projects.error = null;
  } catch (err) {
    if (seq !== projectSeq) return;
    projects.error = String(err.message ?? err);
  }
  if (state.page === 'projects') render();
}

function tokenCells(node) {
  const t = node.totals;
  return [
    el('td', { class: 'num strong', text: node.tokens ? compact(node.tokens) : DASH }),
    el('td', { class: 'num', text: t.inputTokens === null ? DASH : compact(t.inputTokens) }),
    el('td', { class: 'num', text: t.outputTokens === null ? DASH : compact(t.outputTokens) }),
    el('td', {
      class: 'num',
      text: t.cacheCreationInputTokens === null ? DASH : compact(t.cacheCreationInputTokens),
    }),
    el('td', {
      class: 'num',
      text: t.cacheReadInputTokens === null ? DASH : compact(t.cacheReadInputTokens),
    }),
    el('td', { class: 'num', text: num(node.replies) }),
    el('td', {
      text:
        Object.keys(node.models)
          .sort((a, b) => node.models[b] - node.models[a])
          .map(modelName)
          .join(', ') || DASH,
    }),
    el('td', { text: node.firstAt ? startedLabel(node.firstAt) : DASH }),
    el('td', { text: node.lastAt ? ago(node.lastAt) : DASH }),
  ];
}

function treeRow(level, key, label, node, hasChildren) {
  const expanded = projects.open.has(key);
  const name = hasChildren
    ? el('button', {
        class: 'tree-toggle',
        type: 'button',
        'aria-expanded': String(expanded),
        text: label,
        onclick: () => {
          if (projects.open.has(key)) projects.open.delete(key);
          else projects.open.add(key);
          render();
        },
      })
    : label;
  return el('tr', { class: `tree-row level-${level}` }, [el('td', {}, [name]), ...tokenCells(node)]);
}

function chatLabel(chat) {
  const parts = [chat.startedAt ? startedLabel(chat.startedAt) : 'Chat'];
  if (chat.gitBranch) parts.push(chat.gitBranch);
  parts.push(chat.sessionId.slice(0, 8));
  if (chat.device) parts.push(chat.device);
  return parts.join(' · ');
}

function projectFilters(developers) {
  const set = (patch) => {
    Object.assign(projects, patch);
    loadProjects();
    render();
  };
  const ranges = el(
    'nav',
    { class: 'filters', 'aria-label': 'Range' },
    Object.entries(PROJECT_RANGES).map(([key, label]) =>
      el('a', {
        href: '#projects',
        class: 'filter',
        text: label,
        'aria-current': projects.range === key ? 'page' : null,
        onclick: (event) => {
          event.preventDefault();
          if (key === 'custom' && !projects.from) {
            const b = weekBounds(0);
            projects.from = localDateInput(b[0]);
            projects.to = localDateInput(new Date());
          }
          set({ range: key });
        },
      }),
    ),
  );
  const custom =
    projects.range === 'custom'
      ? [
          el('label', { text: 'From ' }, [
            el('input', {
              type: 'date',
              value: projects.from,
              onchange: (e) => set({ from: e.target.value }),
            }),
          ]),
          el('label', { text: 'To ' }, [
            el('input', {
              type: 'date',
              value: projects.to,
              onchange: (e) => set({ to: e.target.value }),
            }),
          ]),
        ]
      : [];
  const developerPicker =
    auth.role === 'developer'
      ? null
      : el(
          'select',
          { 'aria-label': 'Developer', onchange: (e) => set({ developer: e.target.value }) },
          [
            el('option', { value: '', text: 'All developers' }),
            ...developers.map((name) =>
              el('option', { value: name, text: name, selected: name === projects.developer }),
            ),
          ],
        );
  const csv = el('a', {
    class: 'btn secondary',
    href: api(`/admin/projects.csv?${projectQuery()}`),
    text: 'Download CSV',
  });
  return el('div', { class: 'filter-bar' }, [ranges, ...custom, developerPicker, csv]);
}

function renderProjects(data) {
  const names = [
    ...new Set(data.devices.map((d) => d.developerName?.trim()).filter((n) => n && n.length > 0)),
  ].sort((a, b) => a.localeCompare(b));
  const filters = projectFilters(names);

  if (projects.error) {
    return [
      filters,
      el('div', { class: 'notice warn' }, [el('strong', { text: 'Could not load projects' }), projects.error]),
    ];
  }
  if (!projects.data) return [filters, el('p', { class: 'loading', text: 'Loading…' })];

  const report = projects.data;
  if (report.developers.length === 0) {
    return [
      filters,
      section('Projects', null, empty('No usage in this range', 'Chats with no replies and no tokens are not listed.')),
    ];
  }

  // A single developer starts expanded, so there is something to see.
  if (report.developers.length === 1) projects.open.add(`d:${report.developers[0].developer}`);

  const rows = [];
  for (const dev of report.developers) {
    const devKey = `d:${dev.developer}`;
    rows.push(treeRow(0, devKey, dev.developer, dev, true));
    if (!projects.open.has(devKey)) continue;
    for (const project of dev.projects) {
      const projectKey = `${devKey}/p:${project.project}`;
      rows.push(treeRow(1, projectKey, project.project, project, true));
      if (!projects.open.has(projectKey)) continue;
      for (const chat of project.chats) rows.push(treeRow(2, `c:${chat.sessionId}`, chatLabel(chat), chat, false));
    }
  }
  const head = el('tr', {}, [
    el('th', { text: 'Developer / project / chat' }),
    el('th', { class: 'num', text: 'Tokens recorded' }),
    el('th', { class: 'num', text: 'Input' }),
    el('th', { class: 'num', text: 'Output' }),
    el('th', { class: 'num', text: 'Cache write' }),
    el('th', { class: 'num', text: 'Cache read' }),
    el('th', { class: 'num', text: 'Replies' }),
    el('th', { text: 'Models' }),
    el('th', { text: 'First activity' }),
    el('th', { text: 'Last activity' }),
  ]);
  const foot = el('tr', {}, [el('td', { class: 'strong', text: 'Total' }), ...tokenCells(report.total)]);
  const note = cacheNote(report.total.totals);
  return [
    filters,
    section(
      'Projects',
      'Tokens recorded in Claude Code, by project folder and chat. Click a row to open it.',
      el('div', { class: 'table-wrap' }, [
        el('table', {}, [el('thead', {}, [head]), el('tbody', {}, rows), el('tfoot', {}, [foot])]),
      ]),
    ),
    note ? el('p', { class: 'hint', text: note.text }) : null,
  ];
}

// ---------------------------------------------------------------- shell

// ---------------------------------------------------------------- PCs, Controls and Audit pages

/**
 * Data for the three admin pages, each loaded when its page is shown. A
 * failed load keeps the last good data and says so.
 */
const admin = {
  pcs: { data: null, error: null },
  controls: { data: null, error: null, busy: false, message: null },
  audit: { data: null, error: null },
};

const ADMIN_SOURCES = {
  pcs: '/admin/pcs',
  controls: '/admin/controls',
  audit: '/admin/audit?limit=300',
};

let adminSeq = 0;
async function loadAdminPage(page) {
  const source = ADMIN_SOURCES[page];
  if (!source) return;
  const seq = ++adminSeq;
  try {
    const data = await getJson(source);
    if (seq !== adminSeq) return;
    admin[page].data = data;
    admin[page].error = null;
  } catch (err) {
    if (seq !== adminSeq) return;
    admin[page].error = String(err.message ?? err);
  }
  if (state.page === page) render();
}

function osName(platform) {
  return { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[platform] ?? (platform || DASH);
}

function loadingOr(page, title) {
  const { data, error } = admin[page];
  if (error && !data) {
    return el('div', { class: 'notice warn' }, [el('strong', { text: `Could not load ${title}` }), error]);
  }
  if (!data) return el('p', { class: 'loading', text: 'Loading…' });
  return null;
}

const HOOK_LABELS = {
  ok: ['OK', 'ok'],
  repaired: ['Repaired', 'warn'],
  removed: ['Removed', 'err'],
  failed: ['Failed', 'err'],
  locked: ['Locked', 'ok'],
};

function hookPill(pc) {
  if (pc.clientKind !== 'agent') return el('span', { class: 'muted', text: 'Old extension' });
  const [text, tone] = HOOK_LABELS[pc.hookStatus] ?? [DASH, null];
  return tone ? el('span', { class: `pill ${tone}`, text }) : el('span', { class: 'muted', text });
}

function yesNo(value) {
  return value === null || value === undefined ? DASH : value ? 'Yes' : 'No';
}

function renderPcs() {
  const wait = loadingOr('pcs', 'PCs');
  if (wait) return [wait];
  const pcs = admin.pcs.data.pcs;
  const withProblems = pcs.filter((p) => p.problems.length > 0);

  const rows = pcs.map((pc) => {
    const blocked = pc.status === 'rejected' || pc.status === 'revoked';
    const notes = [...pc.problems, ...pc.warnings];
    return el('tr', { class: blocked ? 'muted-row' : pc.problems.length ? 'problem-row' : null }, [
      el('td', {}, [
        el('div', { class: 'who-cell' }, [
          avatar(pc.developer || '?'),
          el('div', {}, [
            el('div', { class: 'who-name', text: pc.developer || '(unassigned)' }),
            el('div', { class: 'who-pc', text: pc.pcName }),
          ]),
        ]),
      ]),
      el('td', { class: 'muted', text: osName(pc.platform) }),
      el('td', { class: 'mono muted', text: pc.version ?? DASH }),
      el('td', {}, [
        el('span', { class: `dot ${pc.online ? 'on' : 'off'}` }),
        pc.online ? 'Online' : pc.lastSeenAt ? ago(pc.lastSeenAt) : 'Never',
      ]),
      el('td', {}, [hookPill(pc)]),
      el('td', { text: yesNo(pc.loggedIn) }),
      el('td', { class: 'num', text: num(pc.queuedEvents) }),
      el('td', {}, [
        pc.paused ? el('span', { class: 'pill warn', text: 'Paused' }) : el('span', { class: 'muted', text: 'No' }),
      ]),
      el('td', { class: 'notes' }, notes.length ? notes.map((n) => el('div', { text: n })) : [el('span', { class: 'muted', text: DASH })]),
    ]);
  });

  const table =
    rows.length === 0
      ? empty('No PCs yet', 'A PC appears here once TokenTally is installed and set up on it.')
      : el('div', { class: 'table-wrap' }, [
          el('table', {}, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'Developer · PC' }),
                el('th', { text: 'OS' }),
                el('th', { text: 'Version' }),
                el('th', { text: 'Last seen' }),
                el('th', { text: 'Pause hook' }),
                el('th', { text: 'Logged in' }),
                el('th', { class: 'num', text: 'Waiting' }),
                el('th', { text: 'Paused' }),
                el('th', { text: 'Problems' }),
              ]),
            ]),
            el('tbody', {}, rows),
          ]),
        ]);

  return [
    el('div', { class: 'stats' }, [
      stat('PCs', String(pcs.length), `${pcs.filter((p) => p.online).length} online now`, 'accent'),
      stat('With problems', String(withProblems.length), 'shown in red below', withProblems.length ? 'warn' : null),
      stat('Paused', String(pcs.filter((p) => p.paused).length), 'PCs of paused developers'),
    ]),
    section(
      'PC health',
      'Logged in means Claude Code has a saved login on that PC (TokenTally never reads it). Waiting is usage not yet delivered. A PC silent for two working days or more is flagged.',
      table,
    ),
  ];
}

async function controlAction(run, success) {
  const c = admin.controls;
  if (c.busy) return;
  c.busy = true;
  c.message = null;
  render();
  try {
    const result = await run();
    if (result?.developers) c.data = result;
    c.message = { tone: 'ok', text: success };
  } catch (err) {
    c.message = { tone: 'warn', text: String(err.message ?? err) };
  }
  c.busy = false;
  await loadAdminPage('controls');
  render();
}

function setPaused(developer, paused, message) {
  return controlAction(
    () => postJson('/admin/developers/policy', { developer, paused, message }),
    paused
      ? `${developer} is paused. Their PCs block new prompts within a minute.`
      : `${developer} can use Claude Code again.`,
  );
}

function deviceAction(pc, action, success) {
  return controlAction(() => postJson(`/admin/devices/${pc.deviceId}`, { action }), success);
}

function pcControls(pc) {
  const c = admin.controls;
  let logout;
  if (pc.pendingLogout) {
    logout = el('span', {
      class: 'pill warn',
      text: pc.pendingLogout.deliveredAt ? 'Log out in progress' : 'Log out waiting for the PC',
    });
  } else {
    logout = el('button', {
      class: 'btn small secondary',
      type: 'button',
      disabled: !pc.canLogOut || c.busy,
      title: pc.canLogOut ? null : 'Only PCs running the TokenTally agent can be logged out.',
      text: 'Log out',
      onclick: () => {
        if (
          window.confirm(
            `Log Claude Code out on ${pc.pcName}?\n\n${pc.developer || 'The developer'} will have to log in to Claude Code again. TokenTally keeps running.`,
          )
        ) {
          deviceAction(pc, 'logout', `Log out sent to ${pc.pcName}. The result appears in the audit log.`);
        }
      },
    });
  }
  const remove = el('button', {
    class: 'btn small ghost-danger',
    type: 'button',
    disabled: c.busy,
    text: 'Remove PC',
    onclick: () => {
      if (
        window.confirm(
          `Remove ${pc.pcName} and all usage recorded from it?\n\nThis cannot be undone. If TokenTally is still installed there, the PC registers again as new.`,
        )
      ) {
        deviceAction(pc, 'forget', `${pc.pcName} was removed.`);
      }
    },
  });
  const last = pc.lastLogout
    ? el('div', {
        class: 'muted small',
        text: `Last log out ${ago(pc.lastLogout.at)}: ${pc.lastLogout.ok ? 'done' : 'failed'}`,
      })
    : null;
  const blocked = pc.status === 'revoked' || pc.status === 'rejected';
  return el('div', { class: 'pc-control' }, [
    el('div', {}, [
      el('div', { class: 'who-pc' }, [
        pc.pcName,
        pc.status === 'pending' ? ' ' : null,
        pc.status === 'pending' ? el('span', { class: 'pill warn', text: 'Waiting for approval' }) : null,
        blocked ? ' ' : null,
        blocked ? el('span', { class: 'pill', text: 'Blocked' }) : null,
      ]),
      el('div', { class: 'muted small', text: `${osName(pc.platform)} · logged in: ${yesNo(pc.loggedIn)}` }),
      last,
    ]),
    el('div', { class: 'actions' }, [...accessButtons(pc, blocked), logout, remove]),
  ]);
}

/** Approve or block a PC: a new PC waiting for approval, or one already in use. */
function accessButtons(pc, blocked) {
  const busy = admin.controls.busy;
  const button = (text, cls, action, question, success) =>
    el('button', {
      class: `btn small ${cls}`,
      type: 'button',
      disabled: busy,
      text,
      onclick: () => {
        if (!question || window.confirm(question)) deviceAction(pc, action, success);
      },
    });
  const block = (action) =>
    button(
      'Block',
      'secondary',
      action,
      `Block ${pc.pcName}?\n\nIt stops reporting usage until you unblock it. Usage already recorded is kept.`,
      `${pc.pcName} is blocked.`,
    );
  if (pc.status === 'pending') {
    return [button('Approve', '', 'approve', null, `${pc.pcName} is approved.`), block('reject')];
  }
  if (blocked) return [button('Unblock', 'secondary', 'approve', null, `${pc.pcName} is unblocked.`)];
  return [block('revoke')];
}

function developerCard(dev) {
  const c = admin.controls;
  const input = el('input', {
    type: 'text',
    maxlength: '300',
    placeholder: 'Message shown to the developer (optional)',
    'aria-label': `Pause message for ${dev.developer}`,
  });
  const head = el('div', { class: 'dev-head' }, [
    avatar(dev.developer),
    el('div', { class: 'grow' }, [
      el('div', { class: 'who-name' }, [
        dev.developer,
        ' ',
        dev.paused ? el('span', { class: 'pill warn', text: 'Paused' }) : null,
      ]),
      dev.paused
        ? el('div', {
            class: 'muted small',
            text: `${dev.message ? `“${dev.message}” · ` : ''}by ${dev.updatedBy ?? DASH} ${ago(dev.updatedAt)}`,
          })
        : null,
    ]),
  ]);
  const form = dev.paused
    ? el('div', { class: 'actions' }, [
        el('button', {
          class: 'btn',
          type: 'button',
          disabled: c.busy,
          text: 'Resume',
          onclick: () => setPaused(dev.developer, false, ''),
        }),
      ])
    : el(
        'form',
        {
          class: 'pause-form',
          onsubmit: (event) => {
            event.preventDefault();
            if (window.confirm(`Pause Claude Code for ${dev.developer} on all their PCs?`)) {
              setPaused(dev.developer, true, input.value);
            }
          },
        },
        [input, el('button', { class: 'btn secondary', type: 'submit', disabled: c.busy, text: 'Pause' })],
      );
  return el('div', { class: 'dev-card' }, [head, form, ...dev.pcs.map(pcControls)]);
}

function renderControls() {
  const wait = loadingOr('controls', 'controls');
  if (wait) return [wait];
  const { developers, unassigned } = admin.controls.data;
  const message = admin.controls.message;
  const cards =
    developers.length === 0 && unassigned.length === 0
      ? empty('No developers yet', 'Developers appear here once TokenTally is set up on their PCs.')
      : el('div', { class: 'dev-cards' }, [
          ...developers.map(developerCard),
          unassigned.length
            ? el('div', { class: 'dev-card' }, [
                el('div', { class: 'who-name', text: 'PCs without a developer name' }),
                ...unassigned.map(pcControls),
              ])
            : null,
        ]);
  return [
    message ? el('div', { class: `notice ${message.tone}` }, [message.text]) : null,
    section(
      'Controls',
      'Pause stops Claude Code from accepting new prompts on all of a developer’s PCs, within about a minute. It needs the TokenTally agent; if a PC cannot be reached it keeps working (fail open). Log out removes Claude Code’s saved login on one PC. Every action is recorded in the audit log.',
      cards,
    ),
  ];
}

const AUDIT_LABELS = {
  login: 'Logged in',
  'login.failed': 'Failed login',
  'developer.pause': 'Paused developer',
  'developer.resume': 'Resumed developer',
  'device.logout': 'Logged out PC',
  'device.remove': 'Removed PC',
  'device.approve': 'Approved PC',
  'device.reject': 'Rejected PC',
  'device.revoke': 'Blocked PC',
  'device.setDeveloper': 'Renamed developer',
  'hook.removed': 'Pause hook removed',
  'hook.repaired': 'Pause hook put back',
  'hook.failed': 'Pause hook failed',
  'register.approved': 'PC registered',
  'register.pending': 'PC waiting for approval',
  'register.rejected': 'PC registration refused',
  'register.revoked': 'Blocked PC tried to register',
};

function renderAudit() {
  const wait = loadingOr('audit', 'the audit log');
  if (wait) return [wait];
  const entries = admin.audit.data.entries;
  const tone = { ok: 'ok', pending: 'warn', failed: 'err' };
  const rows = entries.map((e) =>
    el('tr', {}, [
      el('td', { class: 'mono muted', text: new Date(e.at).toLocaleString() }),
      el('td', { text: e.actor }),
      el('td', { text: AUDIT_LABELS[e.action] ?? e.action }),
      el('td', { text: e.target || DASH }),
      el('td', {}, [el('span', { class: `pill ${tone[e.result] ?? ''}`, text: e.result })]),
      el('td', { class: 'muted', text: e.detail || '' }),
    ]),
  );
  const table =
    rows.length === 0
      ? empty('Nothing yet', 'Logins and every admin action are recorded here.')
      : el('div', { class: 'table-wrap' }, [
          el('table', {}, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', { text: 'When' }),
                el('th', { text: 'Who' }),
                el('th', { text: 'Action' }),
                el('th', { text: 'Target' }),
                el('th', { text: 'Result' }),
                el('th', { text: 'Detail' }),
              ]),
            ]),
            el('tbody', {}, rows),
          ]),
        ]);
  return [section('Audit log', 'The latest 300 entries, newest first.', table)];
}

const PAGES = {
  live: renderLive,
  usage: renderUsage,
  projects: renderProjects,
  developers: renderDevelopers,
  pcs: renderPcs,
  controls: renderControls,
  audit: renderAudit,
};

/** Pages a developer's own view does not show. */
const STAFF_ONLY = new Set(['developers', 'pcs', 'controls', 'audit']);
/** Pages only an admin sees (the server refuses the data to anyone else). */
const ADMIN_ONLY = new Set(['controls']);

function allowed(page) {
  if (auth.role === 'developer' && STAFF_ONLY.has(page)) return false;
  if (auth.role !== 'admin' && ADMIN_ONLY.has(page)) return false;
  return true;
}

/** Reads the page, and on the usage page its filter, from the hash. */
function applyHash() {
  const hash = location.hash.replace(/^#/, '');
  if (VIEWS[hash]) {
    state.page = 'usage';
    state.view = hash;
  } else {
    state.page = PAGES[hash] ? hash : 'live';
  }
  if (!allowed(state.page)) state.page = auth.role === 'developer' ? 'usage' : 'live';
}

function render() {
  const app = document.getElementById('app');
  for (const link of document.querySelectorAll('.nav a')) {
    link.hidden = !allowed(link.dataset.page);
    if (link.dataset.page === state.page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const badge = document.getElementById('role');
  badge.textContent =
    auth.role === 'developer' ? `My usage · ${auth.developer ?? ''}` : (auth.role ?? '');

  if (state.error) {
    app.replaceChildren(
      el('div', { class: 'notice warn' }, [
        el('strong', { text: state.error.title }),
        state.error.text,
      ]),
    );
    return;
  }
  if (!state.data && !ADMIN_SOURCES[state.page]) {
    app.replaceChildren(el('p', { class: 'loading', text: 'Loading…' }));
    return;
  }
  app.replaceChildren(...PAGES[state.page](state.data).filter(Boolean));
  updateClock();
}

function updateClock() {
  const node = document.getElementById('updated');
  node.textContent = state.loadedAt ? `Updated ${ago(state.loadedAt.toISOString())}` : '';
}

// Each load is numbered and only the newest one may update the page, so a slow
// automatic refresh cannot overwrite the week someone has just clicked to.
let loadSeq = 0;

async function load() {
  const seq = ++loadSeq;
  const view = state.view;
  const offset = state.offsets[view] ?? 0;
  let next;
  try {
    const iso = (dates) => dates.map((d) => d.toISOString()).join(',');
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const query = [
      `bounds=${encodeURIComponent(iso(weekBounds(0)))}`,
      `usage=${encodeURIComponent(iso(usageBounds(view, offset)))}`,
      `today=${encodeURIComponent(midnight.toISOString())}`,
    ].join('&');
    next = { data: await getJson(`/admin/dashboard?${query}`) };
  } catch (err) {
    next = { error: { title: 'Could not load data', text: String(err.message ?? err) } };
  }
  if (seq !== loadSeq) return;
  if (next.data) {
    state.data = next.data;
    state.usageFor = `${view}:${offset}`;
    state.loadedAt = new Date();
    state.error = null;
  } else {
    state.error = next.error;
  }
  // The admin pages have their own data; redrawing would clear a pause
  // message being typed.
  if (!ADMIN_SOURCES[state.page]) render();
  else updateClock();
}

window.addEventListener('hashchange', () => {
  const before = state.view;
  applyHash();
  // A different filter needs different columns from the server.
  if (state.page === 'usage' && state.view !== before) load();
  if (state.page === 'projects') loadProjects();
  loadAdminPage(state.page);
  render();
});
document.getElementById('refresh').addEventListener('click', () => {
  load();
  if (state.page === 'projects') loadProjects();
  loadAdminPage(state.page);
});
document.getElementById('logout').addEventListener('click', async () => {
  try {
    await postJson('/auth/logout');
  } finally {
    location.replace('/login');
  }
});

async function boot() {
  try {
    const me = await getJson('/auth/me');
    auth.role = me.role;
    auth.csrf = me.csrfToken;
    auth.developer = me.developer;
  } catch {
    return; // getJson has already sent the browser to the login page
  }
  applyHash();
  load();
  if (state.page === 'projects') loadProjects();
  loadAdminPage(state.page);
  // Keep a wall-mounted screen current without a reload.
  setInterval(() => {
    load();
    if (state.page === 'projects') loadProjects();
    // Not while an admin is typing a pause message.
    if (state.page !== 'controls') loadAdminPage(state.page);
  }, 20_000);
  setInterval(updateClock, 10_000);
}

boot();
