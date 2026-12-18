import { invoke } from '@tauri-apps/api/core';

// The app shows a window only twice: the first-run setup (privacy notice and
// names), and when someone uninstalls (the uninstall password).

interface SetupView {
  mode: 'setup';
  notice: string;
  serverUrl: string | null;
  version: string;
  defaultPcName: string;
}

interface PasswordView {
  mode: 'password';
  version: string;
}

type View = SetupView | PasswordView;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

function show(id: 'setup-view' | 'done-view' | 'password-view'): void {
  for (const view of ['setup-view', 'done-view', 'password-view']) {
    $(view).hidden = view !== id;
  }
}

function setup(view: SetupView): void {
  // The notice is wrapped for a terminal; let the window wrap it instead.
  $('notice').textContent = view.notice.replace(/([^\n])\n(?!\n| +- )/g, '$1 ');
  $('server').textContent = view.serverUrl ? `Server: ${view.serverUrl}` : '';
  $<HTMLInputElement>('pc-name').value = view.defaultPcName;
  show('setup-view');
  $<HTMLInputElement>('developer').focus();

  $('setup-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = $('setup-error');
    const save = $<HTMLButtonElement>('save');
    error.textContent = '';
    save.disabled = true;
    try {
      await invoke('save_setup', {
        pcName: $<HTMLInputElement>('pc-name').value,
        developerName: $<HTMLInputElement>('developer').value,
      });
      show('done-view');
      setTimeout(() => void invoke('close_window'), 3000);
    } catch (err) {
      error.textContent = String(err);
      save.disabled = false;
    }
  });
}

function password(): void {
  show('password-view');
  const input = $<HTMLInputElement>('password');
  input.focus();

  $('password-view').addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = $('password-error');
    const button = $<HTMLButtonElement>('uninstall');
    error.textContent = '';
    button.disabled = true;
    try {
      // On success the app exits and the uninstaller carries on.
      await invoke('submit_password', { password: input.value });
    } catch (err) {
      error.textContent = String(err);
      input.value = '';
      input.focus();
      button.disabled = false;
    }
  });
  $('cancel').addEventListener('click', () => void invoke('cancel'));
}

void (async () => {
  const view = await invoke<View>('get_view');
  $('version').textContent = `v${view.version}`;
  if (view.mode === 'password') password();
  else setup(view);
})();
