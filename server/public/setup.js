/* First-run "Set admin password" form. No inline script: the page's CSP forbids it. */
const form = document.getElementById('setup');
const error = document.getElementById('error');

function fail(text) {
  error.textContent = text;
  error.hidden = false;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.hidden = true;
  if (form.password.value !== form.confirm.value) {
    fail('The two passwords are not the same.');
    return;
  }
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: form.code.value, password: form.password.value }),
    });
    if (res.ok) {
      location.replace('/');
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (res.status === 409) {
      location.replace('/login');
      return;
    }
    fail(body.error ?? `Setup failed (${res.status}).`);
  } catch (err) {
    fail(`Could not reach the server: ${err.message ?? err}`);
  } finally {
    button.disabled = false;
  }
});
