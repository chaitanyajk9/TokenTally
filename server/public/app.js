/*
 * ClaudeWatch dashboard.
 *
 * Plain DOM, no framework and no build step, so the server stays dependency
 * free and the page can be read and modified in place on the host machine.
 *
 * Pages, chosen by the URL hash:
 *   #live        who is running Claude Code right now, on which PC
 *   #week, #month, #all, #ranking
 *                usage per developer by day, week or month, and the all-time
 *                ranking (filters of one usage page)
 *   #team        every developer and their PCs: usage, health, problems;
 *                admins also pause or resume, approve, block and log out
 *   #audit       every admin action and its result
 *   #settings    change the admin password; set or turn off the viewer one (admin)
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
    el('div', { class: 'project', title: 'The git repository (or folder) this chat works in' }, [
      el('span', { class: 'project-label', text: 'Project' }),
      s.project
        ? el('span', { class: 'project-name', text: s.project })
        : el('span', { class: 'project-name unknown', text: 'Not reported yet' }),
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
      "Who has Claude Code open, on which PC and project, and what each session has used today. A chat reopened from an earlier day counts only today's usage.",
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

// ---------------------------------------------------------------- Team page

/*
 * One page for people and PCs: each developer with their pause state and
 * usage, and under them every PC they use with its health. Admins also get
 * the controls: pause or resume a developer, and approve, block, log out or
 * remove a PC. Viewers see the same page without the controls.
 */

/** Data for the pages with their own source, each loaded when it is shown. */
const admin = {
  team: { data: null, error: null, busy: false, message: null },
  audit: { data: null, error: null },
  settings: { data: null, error: null, busy: false, message: null },
};

const ADMIN_SOURCES = {
  team: '/admin/team',
  audit: '/admin/audit?limit=300',
  settings: '/admin/settings',
};

/** The Team page's search text and filter; kept across refreshes. */
const teamUi = { query: '', show: 'all' };

const TEAM_FILTERS = {
  all: 'Everyone',
  working: 'Working now',
  attention: 'Needs attention',
  paused: 'Paused',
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
  if (state.page === page && !typing()) render();
}

/**
 * True while someone is typing in the page (a pause message, the search box).
 * Redrawing then would throw away what they typed, so refreshes wait.
 */
function typing() {
  const active = document.activeElement;
  const app = document.getElementById('app');
  if (active?.tagName === 'INPUT' && app.contains(active)) return true;
  // Something typed and left half-done (the search box keeps its text by itself).
  return [...app.querySelectorAll('input:not([type=search])')].some((i) => i.value !== '');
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
  if (pc.clientKind !== 'agent') return el('span', { class: 'muted', text: 'Old VS Code extension' });
  const [text, tone] = HOOK_LABELS[pc.hookStatus] ?? [DASH, null];
  return tone ? el('span', { class: `pill ${tone}`, text }) : el('span', { class: 'muted', text });
}

/** While a developer is paused: whether it holds on this PC. */
const PAUSE_STATES = {
  applied: ['Paused here', 'ok'],
  waiting: ['Pause sent, waiting for the PC', 'warn'],
  offline: ['Pause not delivered yet', 'warn'],
  'not-applied': ['Pause not applied', 'err'],
  used: ['Still used while paused', 'err'],
  extension: ['Cannot pause (old VS Code extension)', 'err'],
};

function pauseLine(pc) {
  const known = PAUSE_STATES[pc.pauseState];
  if (!known) return null;
  const [text, tone] = known;
  const detail = pc.pauseState === 'used' && pc.usedWhilePausedAt ? ` · last use ${ago(pc.usedWhilePausedAt)}` : '';
  return el('div', { class: 'pause-line' }, [el('span', { class: `pill ${tone}`, text: text + detail })]);
}

/** How far a developer's pause reaches: PCs where it holds, of those that count. */
function pauseReach(dev) {
  const pcs = dev.pcs.filter((pc) => pc.pauseState);
  const applied = pcs.filter((pc) => pc.pauseState === 'applied').length;
  const failing = pcs.filter((pc) => ['used', 'not-applied', 'extension'].includes(pc.pauseState)).length;
  return { total: pcs.length, applied, failing };
}

function yesNo(value) {
  return value === null || value === undefined ? DASH : value ? 'Yes' : 'No';
}

const isAdmin = () => auth.role === 'admin';
const keyOf = (name) => String(name ?? '').trim().toLowerCase();
const isBlocked = (pc) => pc.status === 'rejected' || pc.status === 'revoked';

async function controlAction(run, success) {
  const c = admin.team;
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
  render();
  await loadAdminPage('team');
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

/** Approve or block a PC: a new PC waiting for approval, or one already in use. */
function accessButtons(pc) {
  const busy = admin.team.busy;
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
  if (isBlocked(pc)) return [button('Unblock', 'secondary', 'approve', null, `${pc.pcName} is unblocked.`)];
  return [block('revoke')];
}

function logoutButton(pc) {
  if (pc.pendingLogout) {
    return el('span', {
      class: 'pill warn',
      text: pc.pendingLogout.deliveredAt ? 'Logging out…' : 'Log out waiting',
    });
  }
  return el('button', {
    class: 'btn small secondary',
    type: 'button',
    disabled: !pc.canLogOut || admin.team.busy,
    title: pc.canLogOut ? 'Remove Claude Code’s saved login on this PC' : 'Only approved PCs running the ClaudeWatch agent can be logged out.',
    text: 'Log out',
    onclick: () => {
      if (
        window.confirm(
          `Log Claude Code out on ${pc.pcName}?\n\n${pc.developer || 'The developer'} will have to log in to Claude Code again. ClaudeWatch keeps running.`,
        )
      ) {
        deviceAction(pc, 'logout', `Log out sent to ${pc.pcName}. The result appears in the audit log.`);
      }
    },
  });
}

/**
 * What the dashboard data says about each PC (tokens, open chats) and each
 * developer (today and this week), keyed for the Team page.
 */
function teamUsage(data) {
  const byDevice = new Map();
  const byDeveloper = new Map();
  if (!data) return { byDevice, byDeveloper, projects: new Map() };
  for (const d of data.devices) {
    byDevice.set(d.deviceId, { tokens: d.tokens, sessions: d.sessionCount, chats: 0, working: false });
  }
  for (const s of data.live) {
    const pc = byDevice.get(s.deviceId);
    if (!pc) continue;
    pc.chats += 1;
    if (s.activity === 'working') pc.working = true;
  }
  const t = todayIndex(weekBounds(0));
  for (const p of data.period.developers) {
    byDeveloper.set(keyOf(p.developer), { week: p.total, today: t >= 0 ? (p.days[t]?.tokens ?? null) : null });
  }
  const projects = new Map();
  for (const p of data.projects ?? []) {
    const key = keyOf(p.developer);
    if (!projects.has(key)) projects.set(key, []);
    projects.get(key).push(p);
  }
  return { byDevice, byDeveloper, projects };
}

/** Where a PC is: working, idle in a chat, online, offline or blocked. */
function pcState(pc, use) {
  if (isBlocked(pc)) return { dot: 'off', text: 'Blocked' };
  if (use?.working) return { dot: 'live', text: `Working · ${use.chats} chat${use.chats === 1 ? '' : 's'} open` };
  if (use?.chats) return { dot: 'idle', text: `Idle · ${use.chats} chat${use.chats === 1 ? '' : 's'} open` };
  if (pc.online) return { dot: 'on', text: 'Online' };
  return { dot: 'off', text: pc.lastSeenAt ? `Offline · seen ${ago(pc.lastSeenAt)}` : 'Never reported' };
}

function pcRows(pc, use) {
  const where = pcState(pc, use);
  const blocked = isBlocked(pc);
  const system = [osName(pc.platform), pc.osRelease].filter(Boolean).join(' ');
  const client = pc.clientKind === 'agent' ? `ClaudeWatch ${pc.version ?? DASH}` : `Old VS Code extension ${pc.version ?? ''}`.trim();
  const notes = [
    ...pc.problems.map((text) => el('li', { class: 'problem', text })),
    // "Waiting for approval" is already a label beside the PC's name.
    ...pc.warnings
      .filter((text) => !(pc.status === 'pending' && text === 'Waiting for approval'))
      .map((text) => el('li', { class: 'warning', text })),
  ];
  const lastLogout = pc.lastLogout && !pc.pendingLogout
    ? el('li', {
        class: pc.lastLogout.ok ? 'note' : 'problem',
        text: `Last log out ${ago(pc.lastLogout.at)}: ${pc.lastLogout.ok ? 'done' : 'failed'}`,
      })
    : null;
  const status =
    pc.status === 'pending'
      ? el('span', { class: 'pill warn', text: 'Waiting for approval' })
      : blocked
        ? el('span', { class: 'pill err', text: 'Blocked' })
        : null;

  const row = el('tr', { class: blocked ? 'muted-row' : pc.problems.length ? 'problem-row' : null }, [
    el('td', {}, [
      el('div', { class: 'pc-name' }, [el('span', { class: 'pc-icon', 'aria-hidden': 'true' }), el('span', { text: pc.pcName })]),
      el('div', { class: 'pc-state' }, [el('span', { class: `dot ${where.dot}` }), where.text]),
      status ? el('div', { class: 'pc-status' }, [status]) : null,
    ]),
    el('td', {}, [
      el('div', { text: system || DASH }),
      el('div', { class: 'muted small', text: client }),
      el('div', { class: 'muted small', text: pc.claudeCodeVersion ? `Claude Code ${pc.claudeCodeVersion}` : 'Claude Code version not reported' }),
    ]),
    el('td', {}, [hookPill(pc), pauseLine(pc)]),
    el('td', { text: yesNo(pc.loggedIn) }),
    el('td', { class: 'num', text: pc.queuedEvents ? num(pc.queuedEvents) : DASH }),
    el('td', { class: 'num strong', text: compact(use?.tokens ?? null) }),
    el('td', { class: 'num', text: num(use?.sessions ?? 0) }),
    isAdmin()
      ? el('td', { class: 'pc-actions' }, [
          el('div', {}, [...accessButtons(pc), pc.status === 'approved' ? logoutButton(pc) : null]),
        ])
      : null,
  ]);
  if (notes.length === 0 && !lastLogout) return [row];
  return [
    row,
    el('tr', { class: `notes-row${pc.problems.length ? ' problem-row' : ''}` }, [
      el('td', { colspan: isAdmin() ? '8' : '7' }, [el('ul', { class: 'pc-notes' }, [...notes, lastLogout])]),
    ]),
  ];
}

/** A developer's tokens per project: this week and all time. */
function projectTable(rows, { title = 'Projects' } = {}) {
  if (!rows?.length) return null;
  const sorted = [...rows].sort((a, b) => b.week - a.week || b.total - a.total);
  return el('div', { class: 'team-projects' }, [
    title ? el('div', { class: 'team-projects-title', text: title }) : null,
    el('div', { class: 'table-wrap flat' }, [
      el('table', { class: 'project-table' }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: 'Project', title: 'The git repository (or folder) the chats worked in' }),
            el('th', { class: 'num', text: 'This week' }),
            el('th', { class: 'num', text: 'All time' }),
            el('th', { class: 'num', text: 'Chats' }),
            el('th', { text: 'Last used' }),
          ]),
        ]),
        el(
          'tbody',
          {},
          sorted.map((p) =>
            el('tr', {}, [
              el('td', {}, [
                p.project
                  ? el('span', { class: 'project-cell', text: p.project })
                  : el('span', { class: 'muted', text: 'Not recorded', title: 'Chats recorded before projects were kept (before 0.1.4), or by a PC that does not report them' }),
              ]),
              el('td', { class: 'num strong', text: p.week ? compact(p.week) : DASH }),
              el('td', { class: 'num', text: compact(p.total) }),
              el('td', { class: 'num', text: num(p.chats) }),
              el('td', { class: 'muted', text: p.lastAt ? ago(p.lastAt) : DASH }),
            ]),
          ),
        ),
      ]),
    ]),
  ]);
}

function pcTable(pcs, usage) {
  if (pcs.length === 0) return el('p', { class: 'muted small', text: 'No PCs. This developer is kept only for their pause setting.' });
  return el('div', { class: 'table-wrap flat' }, [
    el('table', { class: `pc-table${isAdmin() ? ' with-actions' : ''}` }, [
      el(
        'colgroup',
        {},
        ['pc', 'system', 'hook', 'login', 'waiting', 'tokens', 'sessions', isAdmin() ? 'actions' : null]
          .filter(Boolean)
          .map((name) => el('col', { class: `col-${name}` })),
      ),
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: 'PC' }),
          el('th', { text: 'System' }),
          el('th', { text: 'Pause hook', title: 'The check that blocks prompts while a developer is paused' }),
          el('th', { text: 'Claude login', title: 'Claude Code has a saved login on this PC (ClaudeWatch never reads it)' }),
          el('th', { class: 'num', text: 'Waiting', title: 'Usage events not yet delivered to the server' }),
          el('th', { class: 'num', text: 'Tokens' }),
          el('th', { class: 'num', text: 'Sessions' }),
          isAdmin() ? el('th', { class: 'pc-actions', text: '' }) : null,
        ]),
      ]),
      el('tbody', {}, pcs.flatMap((pc) => pcRows(pc, usage.byDevice.get(pc.deviceId)))),
    ]),
  ]);
}

function figure(value, label) {
  return el('div', { class: 'figure' }, [
    el('div', { class: `figure-value${value === DASH ? ' na' : ''}`, text: value }),
    el('div', { class: 'figure-label', text: label }),
  ]);
}

function pauseArea(dev) {
  const busy = admin.team.busy;
  if (dev.paused) {
    const reach = pauseReach(dev);
    const headline =
      reach.total === 0
        ? 'Paused: they have no PC that reports, so this takes effect on their next PC'
        : reach.applied === reach.total
          ? `Claude Code is paused on ${reach.total === 1 ? 'their PC' : `all ${reach.total} of their PCs`}`
          : reach.failing
            ? `Paused, but it is not working on ${reach.failing === reach.total ? (reach.total === 1 ? 'their PC' : `any of their ${reach.total} PCs`) : `${reach.failing} of ${reach.total} PCs`}: see below`
            : `Paused on ${reach.applied} of ${reach.total} PCs; the others have not picked it up yet`;
    return el('div', { class: `pause-banner${reach.failing ? ' failing' : ''}` }, [
      el('div', { class: 'grow' }, [
        el('strong', { text: headline }),
        el('div', {
          class: 'small',
          text: `${dev.message ? `Message: “${dev.message}” · ` : ''}by ${dev.updatedBy ?? DASH} ${ago(dev.updatedAt)}`,
        }),
      ]),
      isAdmin()
        ? el('button', {
            class: 'btn',
            type: 'button',
            disabled: busy,
            text: 'Resume',
            onclick: () => setPaused(dev.developer, false, ''),
          })
        : null,
    ]);
  }
  if (!isAdmin()) return null;
  const input = el('input', {
    type: 'text',
    maxlength: '300',
    placeholder: 'Message shown when they try to use Claude Code (optional)',
    'aria-label': `Pause message for ${dev.developer}`,
  });
  return el(
    'form',
    {
      class: 'pause-form',
      onsubmit: (event) => {
        event.preventDefault();
        if (window.confirm(`Pause Claude Code for ${dev.developer} on all their PCs?`)) {
          const message = input.value;
          input.value = '';
          setPaused(dev.developer, true, message);
        }
      },
    },
    [input, el('button', { class: 'btn secondary', type: 'submit', disabled: busy, text: 'Pause' })],
  );
}

/** One developer, or the PCs without one: a header with figures, then their PCs. */
function teamCard(dev, usage) {
  const named = dev.developer !== null;
  const uses = dev.pcs.map((pc) => usage.byDevice.get(pc.deviceId));
  const chats = uses.reduce((n, u) => n + (u?.chats ?? 0), 0);
  const working = uses.some((u) => u?.working);
  const online = dev.pcs.some((pc) => pc.online && !isBlocked(pc));
  const problems = dev.pcs.reduce((n, pc) => n + pc.problems.length, 0);
  const pending = dev.pcs.filter((pc) => pc.status === 'pending').length;
  const own = usage.byDeveloper.get(keyOf(dev.developer));
  const known = uses.filter((u) => u?.tokens !== null && u?.tokens !== undefined);
  const allTime = known.length ? known.reduce((n, u) => n + u.tokens, 0) : null;
  const lastSeen = dev.pcs.map((pc) => pc.lastSeenAt).filter(Boolean).sort().at(-1);

  const presence = working
    ? { dot: 'live', text: `Working now · ${chats} chat${chats === 1 ? '' : 's'} open` }
    : chats
      ? { dot: 'idle', text: `Idle · ${chats} chat${chats === 1 ? '' : 's'} open` }
      : online
        ? { dot: 'on', text: 'Online' }
        : { dot: 'off', text: lastSeen ? `Offline · seen ${ago(lastSeen)}` : 'Not seen yet' };

  const head = el('div', { class: 'team-head' }, [
    named ? el('span', { class: 'avatar big', style: `background:hsl(${hue(dev.developer)} 55% 42%)`, text: initials(dev.developer), 'aria-hidden': 'true' }) : el('span', { class: 'avatar big unknown', text: '?', 'aria-hidden': 'true' }),
    el('div', { class: 'grow' }, [
      el('div', { class: 'team-name' }, [
        named ? dev.developer : 'PCs without a developer name',
        dev.paused ? el('span', { class: 'pill warn', text: 'Paused' }) : null,
        problems ? el('span', { class: 'pill err', text: `${problems} problem${problems === 1 ? '' : 's'}` }) : null,
        pending ? el('span', { class: 'pill warn', text: `${pending} waiting for approval` }) : null,
      ]),
      el('div', { class: 'pc-state' }, [
        el('span', { class: `dot ${presence.dot}` }),
        presence.text,
        el('span', { class: 'muted', text: ` · ${dev.pcs.length} PC${dev.pcs.length === 1 ? '' : 's'}` }),
      ]),
    ]),
    named
      ? el('div', { class: 'figures' }, [
          figure(compact(own?.today ?? null), 'today'),
          figure(compact(own?.week ?? null), 'this week'),
          figure(compact(allTime), 'all time'),
        ])
      : null,
  ]);

  const search = [dev.developer ?? '', ...dev.pcs.map((pc) => pc.pcName)].join(' ').toLowerCase();
  const tags = [
    working ? 'working' : null,
    dev.paused ? 'paused' : null,
    problems || pending ? 'attention' : null,
  ].filter(Boolean);
  return el(
    'article',
    {
      class: `team-card${dev.paused ? ' paused' : ''}${problems ? ' has-problems' : ''}`,
      'data-search': search,
      'data-tags': tags.join(' '),
    },
    [
      head,
      named ? pauseArea(dev) : null,
      pcTable(dev.pcs, usage),
      named ? projectTable(usage.projects.get(keyOf(dev.developer))) : null,
    ],
  );
}

/** Shows only the cards matching the search text and filter, without a redraw. */
function applyTeamFilter() {
  const words = teamUi.query.toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const card of document.querySelectorAll('.team-card')) {
    const tags = card.dataset.tags.split(' ');
    const ok =
      words.every((w) => card.dataset.search.includes(w)) && (teamUi.show === 'all' || tags.includes(teamUi.show));
    card.hidden = !ok;
    if (ok) shown += 1;
  }
  const none = document.getElementById('team-none');
  if (none) none.hidden = shown > 0;
  for (const button of document.querySelectorAll('.team-tools .filter')) {
    if (button.dataset.show === teamUi.show) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function renderTeam(data) {
  const wait = loadingOr('team', 'the team');
  if (wait) return [wait];
  const { developers, unassigned } = admin.team.data;
  const usage = teamUsage(data);
  const groups = [...developers, ...(unassigned.length ? [{ developer: null, paused: false, pcs: unassigned }] : [])];
  const pcs = groups.flatMap((g) => g.pcs);
  const working = groups.filter((g) => g.pcs.some((pc) => usage.byDevice.get(pc.deviceId)?.working)).length;
  const attention = pcs.filter((pc) => pc.problems.length || pc.status === 'pending').length;
  const paused = developers.filter((d) => d.paused).length;
  const message = admin.team.message;

  const stats = el('div', { class: 'stats' }, [
    stat('Developers', String(developers.length), `${working} working now`, 'accent'),
    stat('PCs', String(pcs.length), `${pcs.filter((pc) => pc.online).length} online now`),
    stat('Paused', String(paused), paused === 1 ? 'developer' : 'developers', paused ? 'warn' : null),
    stat('Need attention', String(attention), 'PCs with a problem or waiting', attention ? 'warn' : null),
  ]);

  const tools = el('div', { class: 'team-tools' }, [
    el('input', {
      type: 'search',
      class: 'search',
      placeholder: 'Search developer or PC',
      'aria-label': 'Search developer or PC',
      value: teamUi.query,
      oninput: (event) => {
        teamUi.query = event.target.value;
        applyTeamFilter();
      },
    }),
    el(
      'div',
      { class: 'filters', role: 'group', 'aria-label': 'Show' },
      Object.entries(TEAM_FILTERS).map(([key, label]) =>
        el('button', {
          type: 'button',
          class: 'filter',
          'data-show': key,
          text: label,
          onclick: () => {
            teamUi.show = key;
            applyTeamFilter();
          },
        }),
      ),
    ),
  ]);

  const body =
    groups.length === 0
      ? empty('No one yet', 'Developers and their PCs appear here once ClaudeWatch is installed and set up.')
      : el('div', { class: 'team-list' }, [
          ...groups.map((g) => teamCard(g, usage)),
          el('div', { id: 'team-none', class: 'empty', hidden: true }, [
            el('div', { class: 'empty-title', text: 'Nobody matches' }),
            el('div', { text: 'Change the search or choose Everyone.' }),
          ]),
        ]);

  const hint = isAdmin()
    ? 'Everyone with ClaudeWatch, their PCs and their health. Pause stops Claude Code accepting new prompts on all of a developer’s PCs within about a minute; a PC that cannot reach the server keeps working. Log out removes Claude Code’s saved login on one PC. Every action is in the audit log.'
    : 'Everyone with ClaudeWatch, their PCs and their health. Tokens are all-time totals per PC.';

  // The filter is applied once the page is in the document.
  queueMicrotask(applyTeamFilter);
  return [
    stats,
    message ? el('div', { class: `notice ${message.tone}` }, [message.text]) : null,
    section('Team', hint, el('div', {}, [tools, body])),
  ];
}

// ---------------------------------------------------------------- Audit page

const AUDIT_LABELS = {
  login: 'Logged in',
  'login.failed': 'Failed login',
  setup: 'Set the first admin password',
  'setup.failed': 'Wrong setup code',
  'password.admin': 'Changed admin password',
  'password.viewer': 'Set viewer password',
  'password.viewer.removed': 'Turned off viewer login',
  'password.reset': 'Reset admin password (server)',
  'developer.pause': 'Paused developer',
  'developer.resume': 'Resumed developer',
  'device.logout': 'Logged out PC',
  'device.remove': 'Removed PC',
  'device.approve': 'Approved PC',
  'device.reject': 'Rejected PC',
  'device.revoke': 'Blocked PC',
  'device.setDeveloper': 'Renamed developer',
  'device.rename': 'Renamed on the PC',
  'chats.delete': 'Deleted chats',
  'projects.rename': 'Renamed projects',
  'chats.restore': 'Restored chats',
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

// ---------------------------------------------------------------- Settings page

/** Change the admin password; set, change or turn off the viewer password. */
async function settingsAction(run, success, form) {
  const c = admin.settings;
  if (c.busy) return;
  c.busy = true;
  c.message = null;
  try {
    const result = await run();
    if (result?.passwords) c.data = { passwords: result.passwords };
    c.message = { tone: 'ok', text: success };
    form?.reset();
  } catch (err) {
    c.message = { tone: 'warn', text: String(err.message ?? err) };
  }
  c.busy = false;
  render();
}

function changedLabel(info) {
  if (!info?.set) return 'Not set';
  const by = info.updatedBy === 'server.env' ? 'moved from server.env' : `by ${info.updatedBy ?? DASH}`;
  return `Last changed ${ago(info.updatedAt)}, ${by}`;
}

function field(label, name, autocomplete) {
  const id = `settings-${name}-${Math.random().toString(36).slice(2, 8)}`;
  return [
    el('label', { for: id, text: label }),
    el('input', { id, name, type: 'password', autocomplete, minlength: name === 'current' ? null : '12', required: true }),
  ];
}

function passwordForm(role, submitText, withCurrent) {
  const form = el(
    'form',
    {
      onsubmit: (event) => {
        event.preventDefault();
        const f = event.target;
        if (f.password.value !== f.confirm.value) {
          admin.settings.message = { tone: 'warn', text: 'The two new passwords are not the same.' };
          render();
          return;
        }
        settingsAction(
          () =>
            postJson('/admin/settings/password', {
              role,
              current: withCurrent ? f.current.value : undefined,
              password: f.password.value,
            }),
          role === 'admin'
            ? 'The admin password is changed. Anyone else logged in as admin was signed out.'
            : 'The viewer password is set. Anyone logged in with the old one was signed out.',
          f,
        );
      },
    },
    [
      ...(withCurrent ? field('Current admin password', 'current', 'current-password') : []),
      ...field('New password', 'password', 'new-password'),
      ...field('Type it again', 'confirm', 'new-password'),
      el('div', { class: 'row' }, [
        el('button', { class: 'btn', type: 'submit', disabled: admin.settings.busy, text: submitText }),
      ]),
    ],
  );
  return form;
}

function renderSettings() {
  const wait = loadingOr('settings', 'the settings');
  if (wait) return [wait];
  const { passwords } = admin.settings.data;
  const message = admin.settings.message;

  const adminCard = el('div', { class: 'settings-card' }, [
    el('h3', { text: 'Admin password' }),
    el('p', { class: 'hint', text: `Full access: the Team controls and these settings. ${changedLabel(passwords.admin)}.` }),
    passwordForm('admin', 'Change admin password', true),
  ]);

  const viewerCard = el('div', { class: 'settings-card' }, [
    el('h3', {}, [
      'Viewer password',
      passwords.viewer.set
        ? el('span', { class: 'pill ok', text: 'On' })
        : el('span', { class: 'pill', text: 'Off' }),
    ]),
    el('p', {
      class: 'hint',
      text: `Read-only: sees Live, Usage, Team and Audit, but cannot pause, log out or change anything. ${changedLabel(passwords.viewer)}.`,
    }),
    passwordForm('viewer', passwords.viewer.set ? 'Change viewer password' : 'Turn on viewer login', false),
    passwords.viewer.set
      ? el('div', { class: 'row' }, [
          el('button', {
            class: 'btn small ghost-danger',
            type: 'button',
            disabled: admin.settings.busy,
            text: 'Turn off viewer login',
            onclick: () => {
              if (window.confirm('Turn off the viewer login?\n\nAnyone logged in with it is signed out.')) {
                settingsAction(() => postJson('/admin/settings/viewer/remove'), 'The viewer login is turned off.');
              }
            },
          }),
        ])
      : null,
  ]);

  return [
    message ? el('div', { class: `notice ${message.tone}` }, [message.text]) : null,
    section(
      'Passwords',
      'Passwords are stored only as salted scrypt hashes, never as text. Forgot the admin password? On the server run "npm run reset-password", then open the dashboard to set a new one.',
      el('div', { class: 'settings-grid' }, [adminCard, viewerCard]),
    ),
  ];
}

// ---------------------------------------------------------------- projects

/** The Projects page's choices: the person picked ('' is everyone), whether
 *  every project is listed, and which people are opened below. */
const projectsUi = { who: '', showAll: false, open: new Set() };
const RECENT_PROJECTS = 10;
/** A project used this recently counts as active now. */
const ACTIVE_MS = 15 * 60 * 1000;

/** Rows of `usageByProject` added up per project, across people. */
function byProject(rows) {
  const out = new Map();
  for (const r of rows) {
    const key = r.project ?? '';
    const p = out.get(key) ?? { project: r.project, total: 0, week: 0, chats: 0, lastAt: null, people: [] };
    p.total += r.total;
    p.week += r.week;
    p.chats += r.chats;
    if (r.lastAt && (!p.lastAt || r.lastAt > p.lastAt)) p.lastAt = r.lastAt;
    p.people.push({ name: r.developer, total: r.total, week: r.week });
    out.set(key, p);
  }
  for (const p of out.values()) p.people.sort((a, b) => b.week - a.week || b.total - a.total);
  // Most recently used first; "Not recorded" last.
  return [...out.values()].sort(
    (a, b) =>
      (a.project === null) - (b.project === null) ||
      String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')) ||
      b.total - a.total,
  );
}

function projectName(p) {
  const active = p.lastAt && Date.now() - Date.parse(p.lastAt) < ACTIVE_MS;
  return p.project
    ? el('span', { class: 'project-name' }, [
        active ? el('span', { class: 'dot live', title: 'Used in the last 15 minutes' }) : null,
        el('span', { class: 'project-cell', text: p.project }),
      ])
    : el('span', {
        class: 'muted',
        text: 'Not recorded',
        title: 'Chats recorded before projects were kept (before 0.1.4), or by a PC that does not report them',
      });
}

function recentTable(projects, showPeople) {
  return el('div', { class: 'table-wrap' }, [
    el('table', { class: 'project-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: 'Project' }),
          el('th', { text: 'Last used' }),
          el('th', { class: 'num', text: 'This week' }),
          el('th', { class: 'num', text: 'All time' }),
          el('th', { class: 'num', text: 'Chats' }),
          showPeople ? el('th', { text: 'People' }) : null,
        ]),
      ]),
      el(
        'tbody',
        {},
        projects.map((p) =>
          el('tr', {}, [
            el('td', {}, [projectName(p)]),
            el('td', { class: 'muted', text: p.lastAt ? ago(p.lastAt) : DASH }),
            el('td', { class: 'num strong', text: p.week ? compact(p.week) : DASH }),
            el('td', { class: 'num', text: compact(p.total) }),
            el('td', { class: 'num', text: num(p.chats) }),
            showPeople
              ? el(
                  'td',
                  { class: 'project-people' },
                  p.people.map((who) =>
                    el('span', { class: 'project-person', title: `${compact(who.week)} this week · ${compact(who.total)} all time` }, [
                      el('span', { text: who.name }),
                      el('span', { class: 'muted', text: ` ${compact(who.week || who.total)}` }),
                    ]),
                  ),
                )
              : null,
          ]),
        ),
      ),
    ]),
  ]);
}

/** One person, folded: their totals in the header, their projects inside. */
function personAccordion(key, name, mine) {
  const sum = (field) => mine.reduce((t, p) => t + (p[field] ?? 0), 0);
  const named = mine.filter((p) => p.project).length;
  const last = mine.reduce((at, p) => (p.lastAt && (!at || p.lastAt > at) ? p.lastAt : at), null);
  return el(
    'details',
    {
      class: 'project-acc',
      open: projectsUi.open.has(key),
      ontoggle: (event) => {
        if (event.target.open) projectsUi.open.add(key);
        else projectsUi.open.delete(key);
      },
    },
    [
      el('summary', {}, [
        avatar(name),
        el('div', { class: 'project-acc-name' }, [
          el('div', { class: 'strong', text: name }),
          el('div', { class: 'muted', text: `${named} project${named === 1 ? '' : 's'}${last ? ` · last used ${ago(last)}` : ''}` }),
        ]),
        el('div', { class: 'project-acc-figure' }, [
          el('div', { class: 'strong', text: sum('week') ? compact(sum('week')) : DASH }),
          el('div', { class: 'muted', text: 'this week' }),
        ]),
        el('div', { class: 'project-acc-figure' }, [
          el('div', { class: 'strong', text: compact(sum('total')) }),
          el('div', { class: 'muted', text: 'all time' }),
        ]),
        el('span', { class: 'project-acc-chevron', 'aria-hidden': 'true' }),
      ]),
      el('div', { class: 'project-acc-body' }, [projectTable(mine, { title: null })]),
    ],
  );
}

function renderProjects(data) {
  const all = (data.projects ?? []).filter((p) => p.total > 0);
  const people = [...new Map(all.map((p) => [keyOf(p.developer), p.developer])).entries()].sort((a, b) =>
    a[1].localeCompare(b[1]),
  );
  if (projectsUi.who && !people.some(([key]) => key === projectsUi.who)) projectsUi.who = '';
  const rows = projectsUi.who ? all.filter((p) => keyOf(p.developer) === projectsUi.who) : all;
  const hint =
    'Tokens recorded per project: the git repository (or folder) each chat worked in. Only the name is recorded, never the path.';
  if (!all.length) {
    return [
      section(
        'Projects',
        hint,
        empty('No projects yet', 'A project shows here once a PC with ClaudeWatch 0.1.4 or later reports a chat.'),
      ),
    ];
  }
  const projects = byProject(rows);
  const sum = (key) => rows.reduce((total, r) => total + (r[key] ?? 0), 0);
  const named = projects.filter((p) => p.project).length;
  const activeNow = projects.filter((p) => p.lastAt && Date.now() - Date.parse(p.lastAt) < ACTIVE_MS).length;
  const picked = people.find(([key]) => key === projectsUi.who)?.[1] ?? null;
  const showPeople = auth.role !== 'developer' && !picked;

  const stats = el('div', { class: 'stats' }, [
    stat('Projects', String(named), picked ? `worked on by ${picked}` : 'with tokens recorded', 'accent'),
    stat('Active now', String(activeNow), 'used in the last 15 minutes'),
    stat('This week', compact(sum('week')), 'tokens recorded'),
    stat('All time', compact(sum('total')), 'tokens recorded'),
  ]);

  const picker =
    auth.role !== 'developer' && people.length > 1
      ? el('div', { class: 'team-tools project-picker' }, [
          el(
            'select',
            {
              class: 'search',
              'aria-label': 'Show the projects of',
              onchange: (event) => {
                projectsUi.who = event.target.value;
                render();
              },
            },
            [
              el('option', { value: '', text: 'Everyone', selected: !projectsUi.who }),
              ...people.map(([key, name]) => el('option', { value: key, text: name, selected: key === projectsUi.who })),
            ],
          ),
        ])
      : null;

  const shown = projectsUi.showAll ? projects : projects.slice(0, RECENT_PROJECTS);
  const more =
    projects.length > RECENT_PROJECTS
      ? el('div', { class: 'project-more' }, [
          el('button', {
            class: 'btn secondary',
            type: 'button',
            text: projectsUi.showAll
              ? `Show only the ${RECENT_PROJECTS} most recent`
              : `Show all ${projects.length} projects`,
            onclick: () => {
              projectsUi.showAll = !projectsUi.showAll;
              render();
            },
          }),
        ])
      : null;

  const recent = section(
    picked ? `${picked}'s recent projects` : 'Recent projects',
    projectsUi.showAll || projects.length <= RECENT_PROJECTS
      ? `${hint} Most recently used first.`
      : `The ${RECENT_PROJECTS} most recently used. ${hint}`,
    el('div', {}, [recentTable(shown, showPeople), more]),
    picker,
  );

  const perPerson = showPeople
    ? section(
        'By person',
        'Each person\'s projects and tokens recorded. Open a name to see their projects.',
        el(
          'div',
          { class: 'project-acc-list' },
          people
            .map(([key, name]) => ({ key, name, mine: all.filter((p) => keyOf(p.developer) === key) }))
            .sort(
              (a, b) =>
                b.mine.reduce((t, p) => t + p.week, 0) - a.mine.reduce((t, p) => t + p.week, 0) ||
                b.mine.reduce((t, p) => t + p.total, 0) - a.mine.reduce((t, p) => t + p.total, 0),
            )
            .map(({ key, name, mine }) => personAccordion(key, name, mine)),
        ),
        el('div', { class: 'project-acc-actions' }, [
          el('button', {
            class: 'btn secondary',
            type: 'button',
            text: 'Open all',
            onclick: () => {
              for (const [key] of people) projectsUi.open.add(key);
              render();
            },
          }),
          el('button', {
            class: 'btn secondary',
            type: 'button',
            text: 'Close all',
            onclick: () => {
              projectsUi.open.clear();
              render();
            },
          }),
        ]),
      )
    : null;

  return [stats, recent, perPerson];
}

// ---------------------------------------------------------------- shell

const PAGES = {
  live: renderLive,
  usage: renderUsage,
  projects: renderProjects,
  team: renderTeam,
  audit: renderAudit,
  settings: renderSettings,
};

/** Pages a developer's own view does not show. */
const STAFF_ONLY = new Set(['team', 'audit', 'settings']);
/** Pages only an admin sees (the server refuses the data to anyone else). */
const ADMIN_ONLY = new Set(['settings']);

/** Links to pages that were merged into the Team page still work. */
const OLD_PAGES = { developers: 'team', pcs: 'team', controls: 'team' };

function allowed(page) {
  if (auth.role === 'developer' && STAFF_ONLY.has(page)) return false;
  return !(auth.role !== 'admin' && ADMIN_ONLY.has(page));
}

/** Reads the page, and on the usage page its filter, from the hash. */
function applyHash() {
  const hash = location.hash.replace(/^#/, '');
  if (VIEWS[hash]) {
    state.page = 'usage';
    state.view = hash;
  } else {
    const page = OLD_PAGES[hash] ?? hash;
    state.page = PAGES[page] ? page : 'live';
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
  // Not while someone is typing: a redraw would throw away what they typed.
  if (!typing()) render();
  else updateClock();
}

window.addEventListener('hashchange', () => {
  const before = state.view;
  applyHash();
  // A different filter needs different columns from the server.
  if (state.page === 'usage' && state.view !== before) load();
  loadAdminPage(state.page);
  render();
});
document.getElementById('refresh').addEventListener('click', () => {
  load();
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
  loadAdminPage(state.page);
  // Keep a wall-mounted screen current without a reload.
  setInterval(() => {
    load();
    loadAdminPage(state.page);
  }, 20_000);
  setInterval(updateClock, 10_000);
}

boot();
