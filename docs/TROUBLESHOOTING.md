# Troubleshooting

Start with the **status** of the PC, then find the matching problem below.

- [First: check the status](#first-check-the-status)
- [Where the logs are](#where-the-logs-are)
- [A PC is offline or silent](#a-pc-is-offline-or-silent)
- [The PC is connected but shows no usage](#the-pc-is-connected-but-shows-no-usage)
- [The server can't be reached](#the-server-cant-be-reached)
- ["The server has not approved this PC yet"](#the-server-has-not-approved-this-pc-yet)
- [Hook removed or could not be installed](#hook-removed-or-could-not-be-installed)
- [A pause is not applied, or someone is blocked by mistake](#a-pause-is-not-applied-or-someone-is-blocked-by-mistake)
- [The agent is not running](#the-agent-is-not-running)
- [Updates don't arrive](#updates-dont-arrive)
- [The server won't start](#the-server-wont-start)

---

## First: check the status

The agent has no window, so check it in a terminal on the PC:

```bash
tokentally-agent status
```

(For where the program is on Windows, see
[INSTALL-AGENT.md](INSTALL-AGENT.md#command-line).)

It shows:

```
ClaudeWatch agent 0.1.0
  Status          Recording
  Server          http://192.168.2.5:3000
  PC / developer  asha-laptop / Asha Patel
  Today           1204332 tokens recorded, 84 replies
  Last collected  2026-12-18T10:41:07Z
  Last contact    2026-12-18T10:42:30Z
  Waiting to send 0 event(s)
  Hook            ok
  Updated         2026-12-18T10:42:30Z
```

**Status** is one of: Recording, Can't reach server, Waiting for approval, Blocked by the
administrator, or Paused by manager. **Hook** is `ok`, `repaired`, `locked`, `removed` or
`failed`. A **Note** line, if any, says what is wrong in plain words. On the server side, the **Team** page
shows the same picture for every PC.

---

## Where the logs are

| | Agent log |
|---|---|
| Ubuntu | `~/.local/share/tokentally/logs/agent.log` |
| Windows | `%LOCALAPPDATA%\TokenTally\logs\agent.log` |
| macOS | `~/Library/Application Support/TokenTally/logs/agent.log` |

The log keeps up to about 5 MB and then starts a new file. It never contains prompts, replies,
code, tokens or passwords. For more detail, start the agent with the variable
`TOKENTALLY_LOG=debug`, for example `TOKENTALLY_LOG=debug tokentally-agent --headless`.

Server logs: `sudo journalctl -u tokentally` (systemd), `docker compose logs` (Docker), or the
log file you set for NSSM or launchd.

---

## A PC is offline or silent

"Silent for N working days" means the server has heard nothing from that PC. Check, in order:

1. **Is the PC on, and is the developer still using it?** Holidays and spare laptops show up here.
2. **Is the agent running?** Run `tokentally-agent status`. See
   [The agent is not running](#the-agent-is-not-running).
3. **Does it start at login?** The agent turns its start-at-login entry back on each time it
   starts. Start it once from the app menu (Windows: the Start menu), and it starts with the
   computer again.
4. **Can it reach the server?** See [The server can't be reached](#the-server-cant-be-reached).
5. **Was it blocked?** A blocked PC stops reporting on purpose. Check the **Team** page.

---

## The PC is connected but shows no usage

The agent reports only what Claude Code records **on that PC**.

- **Claude Code runs somewhere else.** With VS Code Remote-SSH, WSL, dev containers or a cloud
  workspace, Claude Code runs on the other machine, and its usage is recorded there. Install the
  agent where Claude Code runs. On a server or in WSL without a desktop, use
  [headless mode](INSTALL-AGENT.md#headless-mode-servers-ssh-only-machines).
- **Not Claude Code.** The Claude website and the Claude desktop chat app are not tracked. Only
  Claude Code (the terminal tool and its editor extensions) is.
- **Claude Code's folder was moved.** If the developer sets `CLAUDE_CONFIG_DIR`, the agent must see
  the same variable. Set it for the whole user session, not just in a shell profile: on Windows
  in *Environment Variables*, on Linux in `~/.config/environment.d/`, on macOS with
  `launchctl setenv`. Then restart the agent.
- **It is waiting.** Usage appears within about a minute of each reply. To send at once, run
  `tokentally-agent sync`.
- **Wrong developer name.** Usage goes under the name set on that PC. Check it on the Team page,
  and fix it on the PC with `tokentally-agent setup --developer "Right Name"` (it asks for the
  uninstall password).

---

## The server can't be reached

From the PC, open the server address in a browser, or run:

```bash
curl http://192.168.2.5:3000/healthz
```

| Result | Likely cause |
|---|---|
| Connection refused | The server is not running, or listens on another port. Check it on the server: `systemctl status tokentally`. |
| Times out | A firewall. Open the port on the server (`sudo ufw allow 3000/tcp`) and check any firewall between the PC and the server. |
| Works in the browser, but the agent still can't connect | The installer was built for a different address. The status shows the address it uses. Build installers with the right `TT_SERVER_URL`. |
| Certificate error (HTTPS) | The PC doesn't trust the certificate. Install your CA on the PC, or use a public certificate. |

While the server can't be reached, the agent keeps everything on disk and sends it later. Nothing
is lost unless the backlog grows beyond its limit (many days offline).

---

## "The server has not approved this PC yet"

- If the server runs with `TT_REQUIRE_APPROVAL=true`, approve the PC on the **Team** page.
- If it was **blocked**, click **Unblock** on the Team page.
- If the **Audit** page shows "bad enrolment token", the installer was built with a different
  `TT_ENROLLMENT_TOKEN` from the server's. Make them match, and reinstall with a new build if
  needed.

---

## Hook removed or could not be installed

The pause hook is one entry in Claude Code's user settings file:

| | File |
|---|---|
| Ubuntu, macOS | `~/.claude/settings.json` |
| Windows | `%USERPROFILE%\.claude\settings.json` |

**"Removed"**: someone deleted the entry, and the agent could not put it back. Run
`tokentally-agent repair-hook`.

**"Could not be installed"**: usually the settings file is not valid JSON, for example after a
hand edit. The agent never overwrites a file it cannot read, so it doesn't destroy the developer's
settings. To fix it:

1. Open the file and correct the JSON. Claude Code also reports the error when it starts.
2. Run `tokentally-agent repair-hook`.

Each time the agent changes the file, it first saves a copy in the `backups` folder of its data
folder (the folder above `logs`). It keeps the last 10 copies.

If the hook keeps disappearing, consider [locked mode](ADMIN-GUIDE.md#locked-mode).

---

## A pause is not applied, or someone is blocked by mistake

**Pause not applied, or "Still used while paused":**

The Team page shows, under each PC's pause hook, whether the pause holds there. On a PC where it
does not:

- The agent must be running. `tokentally-agent status` on that PC says so; if it is not running,
  start it (or sign out and in again). A PC whose agent is not running never hears of the pause.
- Restart Claude Code on that PC (close the VS Code window or the terminal session and open it
  again). Claude Code may read its hooks only when a session starts, so a session opened before
  the agent was installed can run without the hook.
- On that PC, check that `~/.claude/settings.json` (Windows: `%USERPROFILE%\.claude\settings.json`)
  has a `UserPromptSubmit` hook running `tokentally-hook`, and does not set `"disableAllHooks": true`.
  A project's own `.claude/settings.json` or `.claude/settings.local.json` can also set
  `disableAllHooks`. [Locked mode](ADMIN-GUIDE.md#locked-mode) puts the hook where neither can
  turn it off.
- Test the hook by hand on that PC while the developer is paused: run
  `tokentally-hook user-prompt-submit`. It should print "Paused by your manager." and exit with
  code 2.

Also check:

- The PC must run the ClaudeWatch agent, not the old extension.
- The hook must be in place (see above). `tokentally-agent status` shows the hook as `ok`,
  `repaired` or `locked`.
- The PC must reach the server. A PC that was offline when you paused picks it up when it
  reconnects.
- The developer name must match. A pause applies to the name, so a PC set up as "Asha P." is not
  covered by a pause on "Asha Patel".

**Blocked by mistake:** the message says "Paused by your manager". Check the **Team** page
first. If the developer is not paused there:

- The PC may be unable to reach the server, and the installers may be built with
  `TT_FAIL_CLOSED=true`. Then fix the connection. Once it reconnects, prompts are allowed within
  30 seconds.
- **Emergency only, and only when not in locked mode:** `tokentally-agent remove-hook` (it asks
  for the uninstall password) removes the hook straight away. The agent puts it back within a
  minute while it is running, so this is a short-term fix. Find the cause.

---

## The agent is not running

There is no icon to look for. Check for the process instead:

- **Ubuntu:** `pgrep -a tokentally-agent`
- **Windows:** Task Manager → **Details** → `tokentally-agent.exe`

If it is not there, start **ClaudeWatch** from the app menu (Windows: the Start menu). It starts
silently. If setup was never finished, the setup window opens instead. Then check its log (see
[Where the logs are](#where-the-logs-are)) for the reason it stopped.

---

## Updates don't arrive

- Updates come from **your server**, not GitHub. Check that `latest.json` is in the server's
  update folder: open `http://192.168.2.5:3000/updates/latest.json` in a browser.
- The installers must be built with `TT_UPDATER_PUBKEY`, and the release signed with the matching
  private key. A PC rejects an update with a wrong signature and keeps its version.
- PCs check about 2 minutes after starting, then every 6 hours. Starting the agent again checks
  sooner.
- Only the per-user Windows `.exe` updates itself. Ubuntu and `.msi` PCs are updated by
  installing the new package (see [INSTALL-AGENT.md](INSTALL-AGENT.md)).

---

## The server won't start

Look at its log (see [Where the logs are](#where-the-logs-are)). The usual messages:

| Message | Fix |
|---|---|
| `TT_ADMIN_PASSWORD must be at least 12 characters` | Make it longer, or remove it: the admin password can be set on the dashboard. |
| `TT_VIEWER_PASSWORD must differ from TT_ADMIN_PASSWORD` | Choose a different viewer password. |
| `EADDRINUSE` | Another program uses the port. Stop it, or set `PORT`. |
| `No such built-in module: node:sqlite` or a syntax error | Node.js is too old. Install 22.13 or newer. |
| `SQLITE_CANTOPEN` / permission denied | The service user can't write the database folder. Check the owner of `TT_DB`'s folder. |
