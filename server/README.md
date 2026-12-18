# ClaudeWatch Central Server

The LAN collector and dashboard that receives reports from ClaudeWatch VS Code extensions and shows team-wide Claude Code usage in one place.

Runs on one machine in the office — in this deployment, **192.168.2.5**.

- **Zero runtime dependencies.** Node's built-in `http` and `node:sqlite` only.
- **One SQLite file** for all data, so backup is a file copy.
- **Automatic enrolment**: a PC joins when ClaudeWatch is installed on it. Admins can block or remove any PC.
- **Three-page dashboard**: who is working right now, day-by-day weekly usage (Tuesday to Monday), and developers.

---

## Requirements

|         |                                                                                     |
| ------- | ----------------------------------------------------------------------------------- |
| Node.js | **22.5 or newer** (`node:sqlite` is built in from 22.5; this was developed on 25.6) |
| Disk    | A few MB. One session row is well under 1 KB.                                       |
| Network | One TCP port, default 3000, reachable from the developer machines                   |

Check the host's Node version before you start:

```bash
node --version
```

---

## Quick start

```bash
cd server

# Pick a dashboard password. Anyone with it can read everyone's usage.
export CLAUDEWATCH_ADMIN_PASSWORD='choose-something-long'

npm start
```

The server prints where it is listening and refuses to start without a password of at least 8 characters, rather than quietly exposing the dashboard.

Open `http://192.168.2.5:3000/` and log in with username `admin` and that password.

---

## Configuration

All configuration is by environment variable. There is no config file to keep in sync.

| Variable                       | Default                 | Purpose                                                                                |
| ------------------------------ | ----------------------- | -------------------------------------------------------------------------------------- |
| `CLAUDEWATCH_ADMIN_PASSWORD`   | _(required)_            | Dashboard password. Minimum 8 characters; the server will not start without it.        |
| `PORT`                         | `3000`                  | Listening port.                                                                        |
| `HOST`                         | `0.0.0.0`               | Bind address. `0.0.0.0` accepts LAN connections; `127.0.0.1` would make it local-only. |
| `CLAUDEWATCH_DB`               | `./data/claudewatch.db` | SQLite file path. Parent directories are created.                                      |
| `CLAUDEWATCH_ENROLLMENT_TOKEN` | _(none)_                | Shared secret a device must present to register. Strongly recommended.                 |
| `CLAUDEWATCH_REQUIRE_APPROVAL` | `false`                 | Set to `true` to approve each new device by hand.                                      |
| `CLAUDEWATCH_BASE_PATH`        | `/api`                  | Base path for the device API.                                                          |

### Choosing an enrolment model

**Automatic (the default).** A PC that registers is approved at once and starts reporting. On a trusted office LAN, installing the extension is the approval. **Block** on the Developers page stops a PC; a blocked PC stays blocked even if it registers again, until you press **Allow**.

**Approval workflow.** Set `CLAUDEWATCH_REQUIRE_APPROVAL=true`. A device registers, appears as _pending_, reports nothing, and queues its events locally until you allow it on the Developers page.

**Enrolment token.** Set `CLAUDEWATCH_ENROLLMENT_TOKEN` and give the secret to each developer, so only machines with the secret can join. It combines with either mode.

---

## Running it permanently

### systemd (Linux)

```ini
# /etc/systemd/system/claudewatch.service
[Unit]
Description=ClaudeWatch central server
After=network.target

[Service]
Type=simple
User=claudewatch
WorkingDirectory=/opt/claudewatch/server
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/index.mjs
Restart=always
RestartSec=5

Environment=PORT=3000
Environment=CLAUDEWATCH_DB=/var/lib/claudewatch/claudewatch.db
# Keep the secrets out of the unit file, which is world-readable.
EnvironmentFile=/etc/claudewatch.env

# Hardening: the service needs nothing but its own data directory.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/claudewatch

[Install]
WantedBy=multi-user.target
```

```bash
sudo install -d -o claudewatch -g claudewatch /var/lib/claudewatch
printf 'CLAUDEWATCH_ADMIN_PASSWORD=%s\n' 'choose-something-long' | sudo tee /etc/claudewatch.env
sudo chmod 600 /etc/claudewatch.env
sudo systemctl enable --now claudewatch
sudo systemctl status claudewatch
```

### Windows

Use `nssm` or Task Scheduler with an "At startup" trigger running:

```
node.exe --disable-warning=ExperimentalWarning C:\claudewatch\server\src\index.mjs
```

Set the environment variables on the service or the machine. Remember to allow the port through Windows Firewall:

```powershell
New-NetFirewallRule -DisplayName "ClaudeWatch" -Direction Inbound -LocalPort 3000 -Protocol TCP -Action Allow
```

---

## The dashboard

Three pages, chosen from the top bar:

| Page           | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Live**       | One card per running Claude Code session: who, which PC, which project and branch, tokens and replies so far, when it started and when it was last active. Plus today's and this week's team totals.                                                                                                                                                                                                                                                                                                                                                                                              |
| **Usage**      | Four filters. **Week**: Tuesday to Monday, tokens per day. **Month**: tokens per Tuesday-to-Monday week, the first and last cut at the month's edges so the columns add up to the month. **All time**: tokens per month. Each has a bar chart, a developer table with totals, previous/next where it applies, and a CSV download. **Ranking**: developers ranked by all-time tokens, the top three marked gold, silver and bronze. Week, Month and All time also show **usage by model** per developer; usage from a 15-minute slot that used several models is shown as Mixed rather than split. |
| **Developers** | Every developer and PC: online/working status, this week's and all-time tokens, OS and Claude Code version. **Rename**, **Block**/**Allow** and **Remove** live here.                                                                                                                                                                                                                                                                                                                                                                                                                             |

A session counts as live only while its PC is still reporting (a heartbeat or activity in the last 10 minutes), so a PC switched off mid-session drops off the Live page instead of showing as running forever.

Usage is counted on the day it happened. Each PC reports exact usage per 15-minute slot, worked out from the time of each reply in Claude Code's transcript, and each report replaces that slot's previous figures, so sending it again changes nothing. A session that starts on Monday and is resumed on Wednesday puts Wednesday's tokens on Wednesday. After updating, each PC reports its last 8 weeks of transcripts once, which fills in past weeks and corrects any days filed wrongly before. Sessions from PCs still on an older extension are counted by when the server received their usage.

The page refreshes itself every 20 seconds, so it works as a wall display.

**Exports:** `/admin/export.csv` and `/admin/export` still return all-time per-developer CSV and full JSON.

---

## How the numbers are computed

### Unavailable is not zero

Claude Code omits usage categories that do not apply to a request. A metric it never reported is stored as a real SQL `NULL`, aggregated as "no contribution" rather than zero, rendered as an em dash, and left as an **empty cell** in CSV.

Arithmetic is done in JavaScript rather than with SQL `SUM()`, because SQL's null handling is close to but not identical to what is wanted here, and relying on it would make a correctness rule depend on SQLite's quirks.

### Why incremental and cumulative events are handled differently

The extension sends two differently shaped things, and this is the single most important detail in the server:

| Event         | Shape                                                                          | Server action                                                |
| ------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `usage.delta` | **Incremental** — newly counted tokens since the last delta                    | **Adds** to the session's running totals                     |
| `session.end` | **Cumulative** — the session's final totals, which already include every delta | **Overwrites** those totals, and marks the session finalised |

Adding both would roughly double every figure. Once a session is finalised, any late-arriving `usage.delta` is accepted (so the extension stops retrying it) but **not applied**, because the authoritative total already accounts for it.

This is covered by `tests/ingest.test.mjs` and, end to end against the real extension client, by `tests/integration/centralServer.test.ts` in the extension project.

### Idempotency

Every event carries a content-addressed `eventId` from the extension. The server keeps a ledger of ids it has applied, so a batch redelivered after a crash or a partial failure is recognised as duplicates and changes nothing. This is what makes the extension's retry loop safe.

### Model attribution

Tokens are attributed to a model only where a session used **exactly one** model. A multi-model session contributes its model names but not an invented split, matching the extension.

### What the totals are not

> These figures are token usage observed in Claude Code session records on the reporting machines. They are **not** a measure of Claude subscription quota and do **not** show how much of a shared plan remains.

Claude Code does not expose plan limits or remaining allowance to extensions, so neither the extension nor this server can report them. The dashboard states this where the numbers are shown, not only here.

Token categories are also not interchangeable: cache reads are priced differently from fresh input, so all four are kept separate. The combined total is for spotting trends, not for billing.

---

## API

### Device endpoints (called by the extension)

| Method | Path                                       | Auth                           |
| ------ | ------------------------------------------ | ------------------------------ |
| `POST` | `/api/devices/register`                    | Enrolment token, if configured |
| `POST` | `/api/devices/heartbeat`                   | Bearer, once approved          |
| `POST` | `/api/devices/events`                      | Bearer, required               |
| `GET`  | `/api/devices/status?deviceId=…`           | None                           |
| `POST` | `/api/sessions/start` · `/update` · `/end` | Bearer                         |
| `GET`  | `/api/usage/summary`                       | Admin Basic                    |
| `GET`  | `/api/health`                              | None                           |

Two deliberate design points:

- `/devices/status` and `/devices/heartbeat` accept an **unauthenticated** lookup by device id for a device that is still pending. A pending device has no credential, so without this it could never discover that it had been approved. Both disclose only approval status, never usage data.
- A pending or revoked device submitting events gets **403**, which the extension treats as retryable. Its events stay queued on that machine instead of being thrown away, and arrive once it is approved.

### Admin endpoints

| Method | Path                                    | Purpose                                                 |
| ------ | --------------------------------------- | ------------------------------------------------------- |
| `GET`  | `/admin/data?range=all\|30d\|7d\|today` | Everything the dashboard renders                        |
| `GET`  | `/admin/export`                         | Full JSON export                                        |
| `GET`  | `/admin/export.csv`                     | Per-developer CSV                                       |
| `POST` | `/admin/devices/<id>`                   | `approve`, `reject`, `revoke`, `setDeveloper`, `forget` |

---

## Security

**What is protected.** Device tokens are stored only as SHA-256 digests, so a copy of the database cannot be replayed against the API. Token and password comparisons are constant-time. Registration is rate-limited per source address. Static file serving is containment-checked against path traversal. Request bodies are size-bounded. Nothing logs a request body or an `Authorization` header. Revoking a device clears its credential immediately rather than waiting for the device to notice.

**What is not collected.** The server only ever receives what the extension sends: session identifiers, timestamps, project and branch names, counts and numeric token totals. There is no prompt text, assistant output, tool argument, source code or conversation content to protect, because none is transmitted.

**The limits you should know about.** Basic auth over plain HTTP means the dashboard password and device tokens cross the LAN in the clear, readable by anyone who can capture traffic on that network. That is a considered trade-off for a trusted office LAN, and it is why `claudewatch.allowInsecureHttp` has to be turned on deliberately in the extension rather than being the default.

If the network is not trusted, put the server behind a TLS-terminating reverse proxy (Caddy or nginx) with a certificate, then point `claudewatch.serverUrl` at the `https://` address and leave `allowInsecureHttp` off.

Also worth deciding before rollout: anyone with the dashboard password can see every developer's usage, so treat it as an administrative credential. And tell your developers this is running — the extension shows its own monitoring state in the status bar by design, and the server exists to aggregate, not to hide.

---

## Backup

Everything is in one SQLite file. With the server running, WAL mode means a plain copy can catch a partial write, so use the SQLite backup API or stop the service first:

```bash
sudo systemctl stop claudewatch
cp /var/lib/claudewatch/claudewatch.db /backup/claudewatch-$(date +%F).db
sudo systemctl start claudewatch
```

Or without stopping it, if the `sqlite3` CLI is installed:

```bash
sqlite3 /var/lib/claudewatch/claudewatch.db ".backup '/backup/claudewatch-$(date +%F).db'"
```

---

## Testing

```bash
npm test
```

37 tests, no network and no Claude account required:

| Area                                                                                                                         | File                    |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Incremental vs cumulative totals, finalisation guard, idempotency, null preservation, model merging, batch outcomes          | `tests/ingest.test.mjs` |
| Registration, approval, revocation, token hashing, auth enforcement, enrolment gate, path traversal, re-registration history | `tests/api.test.mjs`    |

The extension project additionally runs `tests/integration/centralServer.test.ts`, which spawns this server as a child process and drives it with the extension's **own** HTTP client and sync service. That is what verifies the two sides genuinely agree, rather than each agreeing with itself.

---

## Troubleshooting

**`CLAUDEWATCH_ADMIN_PASSWORD must be set`** — intentional. The server will not run an unprotected dashboard.

**`node:sqlite` is unavailable** — the host's Node is older than 22.5. Upgrade Node on that machine.

**A developer machine shows "Offline"** — check reachability first: `curl http://192.168.2.5:3000/api/health` from that machine. If that fails it is the network or the firewall, not ClaudeWatch. If it succeeds, check `claudewatch.serverUrl` ends in `/api` and that `claudewatch.allowInsecureHttp` is `true` for an `http://` URL.

**A device stays "pending"** — this only happens with `CLAUDEWATCH_REQUIRE_APPROVAL=true`. Press **Allow** on the Developers page. Until then it reports nothing, but its events are safely queued on that machine and arrive afterwards.

After you approve it, the device picks this up by itself: its next heartbeat is answered with a request to register again, the extension re-enrols unattended, and the queued events are delivered. Allow up to one heartbeat interval (30 seconds by default) plus the extension's two-minute re-registration throttle. Nobody needs to go back to the machine.

The one exception is a device that was enrolled with an enrolment token it no longer holds — for example one registered before the token was introduced. That device shows a prompt asking the developer to register again, because only they can supply the secret.

**A device shows "Not Authorised"** — its credential was rejected, usually because it was revoked. On that machine run **ClaudeWatch: Revoke / Re-register Device**, then register again. Queued events are retained throughout.

**A developer's row is missing or named `(unassigned)`** — no developer name was entered at registration. Fix it with **Set developer** on the Devices table, which applies to that device's history immediately.

**Usage looks roughly doubled** — this should not happen; it is exactly what the incremental-versus-cumulative handling prevents, and it is covered by tests. If you see it, please report it with the session id.
