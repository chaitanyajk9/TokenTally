/* Login form. No inline script: the page's CSP forbids it. */
const form = document.getElementById('login');
const error = document.getElementById('error');

if (new URLSearchParams(location.search).has('expired')) {
  document.getElementById('hint').textContent =
    'That link has expired or was already used. Open the dashboard again from the ClaudeWatch tray icon, or log in with a password.';
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.hidden = true;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: form.password.value }),
    });
    if (res.ok) {
      location.replace('/');
      return;
    }
    const body = await res.json().catch(() => ({}));
    error.textContent = body.error ?? `Login failed (${res.status}).`;
    error.hidden = false;
  } catch (err) {
    error.textContent = `Could not reach the server: ${err.message ?? err}`;
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});
