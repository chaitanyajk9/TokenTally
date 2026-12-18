import { invoke } from '@tauri-apps/api/core';

interface Setup {
  pcName: string;
  developerName: string;
  completedAt: string | null;
}

interface Status {
  registration: string;
  reachable: boolean;
  paused: boolean;
  pauseMessage: string;
  message: string | null;
  serverUrl: string;
  pcName: string;
  developerName: string;
  todayTokens: number;
  todayReplies: number;
  lastCollectedAt: string | null;
  lastContactAt: string | null;
  queuedEvents: number;
  hookStatus: string | null;
}

interface View {
  setup: Setup | null;
  status: Status | null;
  notice: string;
  serverUrl: string | null;
  version: string;
  problem: string | null;
  allowQuit: boolean;
  defaultPcName: string;
  message: string | null;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

let editing = false;

// Same wording as the agent's `status` command (status.rs).
function headline(s: Status): string {
  if (s.paused) return 'Paused by manager';
  if (!s.reachable) return "Can't reach server";
  if (s.registration === 'pending') return 'Waiting for approval';
  if (s.registration === 'rejected' || s.registration === 'revoked') {
    return 'Blocked by the administrator';
  }
  return 'Recording';
}

function when(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function fact(name: string, value: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const dt = document.createElement('dt');
  dt.textContent = name;
  const dd = document.createElement('dd');
  dd.textContent = value;
  frag.append(dt, dd);
  return frag;
}

function render(view: View): void {
  $('version').textContent = `v${view.version}`;
  $('notice').textContent = view.notice;
  $('server').textContent = view.serverUrl ? `Server: ${view.serverUrl}` : '';
  const problem = $('problem');
  problem.hidden = !view.problem;
  problem.textContent = view.problem ?? '';
  if (view.message) $('action-message').textContent = view.message;

  const setUp = view.setup !== null;
  const showForm = !setUp || editing;
  $('setup-view').hidden = !showForm;
  $('status-view').hidden = showForm;
  $<HTMLDetailsElement>('notice-box').open = !setUp;
  $('cancel').hidden = !setUp;
  $('setup-title').textContent = setUp ? 'Change names' : 'Set up TokenTally';
  $('save').textContent = setUp ? 'Save' : 'Agree and start';

  if (showForm) return;
  const s = view.status;
  const headlineEl = $('headline');
  headlineEl.textContent = s ? headline(s) : 'Starting…';
  headlineEl.dataset.state = s ? headline(s) : '';
  const facts = $('facts');
  facts.replaceChildren();
  if (s) {
    facts.append(
      fact('PC / developer', `${s.pcName} / ${s.developerName}`),
      fact('Today', `${s.todayTokens.toLocaleString()} tokens recorded, ${s.todayReplies} replies`),
      fact('Last collected', when(s.lastCollectedAt)),
      fact('Last contact', when(s.lastContactAt)),
      fact('Waiting to send', `${s.queuedEvents} event(s)`),
    );
    facts.append(fact('Claude Code hook', s.hookStatus ?? '—'));
    if (s.paused) facts.append(fact('Pause message', s.pauseMessage || '—'));
    if (s.message) facts.append(fact('Note', s.message));
  }
}

async function refresh(): Promise<void> {
  try {
    render(await invoke<View>('get_view'));
  } catch (err) {
    $('problem').hidden = false;
    $('problem').textContent = String(err);
  }
}

async function startEditing(): Promise<void> {
  const view = await invoke<View>('get_view');
  editing = true;
  $<HTMLInputElement>('pc-name').value = view.setup?.pcName ?? view.defaultPcName;
  $<HTMLInputElement>('developer').value = view.setup?.developerName ?? '';
  render(view);
}

$('setup-view').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = $('setup-error');
  error.textContent = '';
  try {
    const view = await invoke<View>('save_setup', {
      pcName: $<HTMLInputElement>('pc-name').value,
      developerName: $<HTMLInputElement>('developer').value,
    });
    editing = false;
    render(view);
  } catch (err) {
    error.textContent = String(err);
  }
});

$('cancel').addEventListener('click', () => {
  editing = false;
  void refresh();
});
$('edit').addEventListener('click', () => void startEditing());

$('sync').addEventListener('click', async () => {
  await invoke('sync_now');
  $('action-message').textContent = 'Sending now…';
  setTimeout(() => void refresh(), 2500);
});

$('repair').addEventListener('click', async () => {
  await invoke('repair_hook');
  $('action-message').textContent = 'Checking the Claude Code hook…';
  setTimeout(() => void refresh(), 2500);
});

$('dashboard').addEventListener('click', async () => {
  const message = $('action-message');
  message.textContent = 'Opening your dashboard in the browser…';
  try {
    await invoke('open_dashboard');
    message.textContent = '';
  } catch (err) {
    message.textContent = String(err);
  }
});

void (async () => {
  const view = await invoke<View>('get_view');
  if (!view.setup) await startEditing();
  else render(view);
  setInterval(() => {
    if (!editing) void refresh();
  }, 3000);
})();
