# Build prompt: TokenTally (team usage tracker for Claude Code)

> Copy everything below the line into Claude Code, opened in a new empty folder
> (for example `~/Documents/TokenTally`). Work through it milestone by milestone.

---

You are building **TokenTally**, a production-quality, cross-platform system that lets a small
company track how its developers use **Claude Code**. The manager can also pause a developer or
log a PC out. It has three parts in one monorepo:

1. **TokenTally Agent**: a small background desktop app (tray icon) for **Ubuntu Linux, Windows
   and macOS**. It starts with the computer, reads Claude Code's local usage data and sends it to
   the company server. It does not need VS Code to be open.
2. **TokenTally Server**: a zero-dependency Node.js server on the office network, with a web
   dashboard for the manager.
3. **CI/CD**: GitHub Actions that test everything and build signed-if-possible installers:
   `.deb` (Ubuntu), `.msi` and `.exe` (Windows), `.dmg` (macOS).

## 0. Reference implementation (read this first)

A working predecessor exists at `/home/chaitanya/Documents/ClaudeWatch`: a VS Code extension plus
a server. Read it before designing anything, and port its proven logic instead of reinventing it:

| What | Where in ClaudeWatch | Port to |
|---|---|---|
| Transcript parsing, 15-minute usage slots, model attribution | `src/collectors/tokenCollector.ts`, `src/services/monitoringService.ts` (`scanHistory`, `collectTokens`) | Agent (Rust) |
| Safe edit of Claude Code `settings.json` (BOM, empty file, backup, atomic rename with retry, serialised writes) | `src/collectors/claudeHooksManager.ts` | Agent (Rust) |
| Hook self-repair loop | `src/services/hookGuard.ts` | Agent (Rust) |
| Offline queue, FIFO delivery, idempotent event IDs | `src/services/syncService.ts`, `src/transport/` | Agent (Rust) |
| Server: SQLite schema and migrations (`PRAGMA user_version`), `usage_slots` table and `usage_rows` view, ingest, queries, admin API, dashboard | `server/src/*.mjs`, `server/public/*` | `server/` (port and extend) |
| Tests that define correct behaviour | `tests/`, `server/tests/` | Port the relevant cases |

Behaviour that already works in ClaudeWatch, such as Tuesday-to-Monday weeks, Live, Usage, Ranking,
Usage by model and the cache-share note, must keep working in TokenTally.

## 1. Non-negotiable rules

1. **Usage metadata only, never content.** Never read, store or send prompt text, reply text,
   code, file contents, tool inputs or tool outputs. Allowed fields: token counts by type, model
   name, timestamps, session ID, project folder **name** (basename of `cwd`), git branch,
   Claude Code version, PC name, developer name and OS. Write a unit test that feeds a transcript
   containing secret-looking text and asserts that none of it reaches the outbound payload.
2. **Claude Code only.** Do not track claude.ai, the Claude desktop chat, browsers or other AI
   tools. Do not intercept network traffic or install certificates.
3. **Visible, not hidden.** The agent always shows a tray icon (or a visible status command in
   headless mode). First run shows a short notice listing exactly what is collected. Ship a
   `docs/PRIVACY.md` for developers.
4. **Never copy, share or distribute Claude login credentials** between machines or users. The
   only credential action allowed is **log out** (delete) on the local PC when the admin asks.
5. **Secrets** (device token, admin password) are stored in the OS keychain via the `keyring`
   crate, or in env vars on the server. Never put them in logs or plain config files.
6. **Do not claim** that token counts equal the Claude plan's usage limit. The UI says "tokens
   recorded", not "quota used".
7. **The server URL is fixed at build time** (see section 6). Release builds must fail if it is
   missing.

## 2. Tech stack

- **Agent:** Tauri v2 (Rust backend, a minimal web UI for setup, the status window and the notice).
  Tauri's bundler produces `.deb`, `.msi` (WiX), `.exe` (NSIS) and `.dmg` directly, and
  `tauri-apps/tauri-action` builds them in GitHub Actions. Use:
  - `tauri-plugin-autostart` (start at login)
  - `tauri-plugin-single-instance`
  - `tauri-plugin-updater` (auto-update from the company server)
  - `notify` (file watching), `reqwest` (rustls), `serde`, `keyring`, `tracing`
  - Keep the UI dependency-light: Vite with vanilla TS or Preact.
- **Agent headless mode:** the same binary with `tokentally-agent --headless`, for terminal-only
  or SSH machines (systemd user service on Linux).
- **Server:** Node.js ≥ 22.5, using built-in `node:sqlite` only. No npm runtime dependencies.
  Port it from ClaudeWatch `server/`.
- **Tests:** `cargo test` + `cargo clippy -D warnings` + `cargo fmt --check` for the agent;
  `node --test` for the server; a Playwright smoke test of the dashboard is optional.

## 3. Repository layout

```
tokentally/
  agent/                 # Tauri app
    src-tauri/           # Rust: collector, sync, hooks, control, tray, updater
    ui/                  # setup + status + notice windows
  server/                # Node server + dashboard (public/)
  docs/                  # see section 9
  scripts/               # release helpers, server install scripts
  .github/workflows/     # ci.yml, release.yml, server-image.yml
  .env.example           # every build/runtime variable, documented
  README.md
  CHANGELOG.md
```

## 4. Agent requirements

### 4.1 Setup (first run)
- Ask only for the **PC name** (default: the hostname) and the **developer name**. The server URL
  is built in.
- Register with the server and store the device token in the keychain. Device identity: a stable
  hash of the OS machine ID (`/etc/machine-id`; Windows `MachineGuid`; macOS `IOPlatformUUID`)
  plus the OS username, so reinstalling keeps the same device.
- Show the privacy notice, then minimise to the tray. Enable autostart by default.

### 4.2 Usage collection (the core; must be rock solid)
- Read Claude Code transcripts at `<config>/projects/*/*.jsonl`, where `<config>` is
  `$CLAUDE_CONFIG_DIR` or `~/.claude`. Support several OS users only if the agent runs per user
  (it does; one agent per logged-in user).
- Read incrementally with per-file byte offsets and survive truncation or rotation. Ignore
  partial last lines until they are complete.
- Count a reply only once. Claude Code can write several lines for one API message while
  streaming, so **de-duplicate by message ID / request ID**. Check how ClaudeWatch handles this,
  check it against real transcripts on this machine, and add tests.
- Bucket usage into **15-minute slots** in the reply's own timestamp (not read time), with
  `input`, `output`, `cache_creation`, `cache_read`, `messages` and `models{name: count}`. Ignore
  model names starting with `<` (e.g. `<synthetic>`).
- **History scan** on first successful contact: the last 56 days, sent as absolute slot values
  (upsert, idempotent), so a reinstall or a reopened old chat never double-counts.
- Send `usage.slots` events (≤ 200 slots each). Keep an offline queue on disk; deliver in FIFO
  order with retry and backoff; every event has an ID for server-side idempotency.
- Heartbeat every 60 s: agent version, Claude Code version (if detectable), hook status,
  logged-in status (the credentials file exists or the keychain item exists; **never read the
  secret**), last collected time, pending queue size.
- Works without Node.js on the PC.

### 4.3 Admin controls (pause, resume, log out)
- The agent polls `GET /api/v1/devices/policy` every 30 s, and also gets the policy with each
  heartbeat. It writes a small local `policy.json` (`paused`, `message`, `updatedAt`).
- **Pause** is enforced with a Claude Code `UserPromptSubmit` hook whose command is **the agent
  binary itself** (`"<agent path>" hook user-prompt-submit`). The hook:
  - reads only the local `policy.json` (no network, under 50 ms)
  - if paused: writes `Paused by your manager. <message>` to stderr and exits with code 2 (Claude
    Code blocks the prompt)
  - if not paused: exits 0
  - **fails open by default**: if the policy is unknown or older than the configured max age, it
    allows. Build-time option `TT_FAIL_CLOSED=true` flips this.
- Install and repair the hook entry in `<config>/settings.json` safely: merge, keep other keys and
  hooks, handle a BOM or an empty file, keep a backup, use atomic writes. Check it every 60 s and
  re-add it if it was removed. Report `hook_removed` to the server so the dashboard shows it.
- **Log out**: on an admin command, run `claude auth logout` if the CLI is found. Otherwise
  delete the local Claude Code credential: on Linux and Windows,
  `<config>/.credentials.json`; on macOS, the Keychain item. Verify the exact item name against
  current Claude Code docs. Report success or failure back to the server. Never read or upload
  the credential.
- **Locked mode (optional, admin rights)**: write Claude Code *managed settings* so the developer
  cannot remove the hook:
  - Linux: `/etc/claude-code/managed-settings.json`
  - Windows: `C:\Program Files\ClaudeCode\managed-settings.json`
  - macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`

  Include `allowManagedHooksOnly: true` plus the hook. Verify the paths and keys against current
  Claude Code docs.
  - The `.deb` `postinst` and the per-machine `.msi` can do this when built with
    `TT_LOCKED_MODE=true`.
  - On macOS, offer an "Enable locked mode" tray action that asks for the admin password.
  - Uninstalling removes the managed file.

### 4.4 Tray menu
- Status line ("Recording", "Paused by manager" or "Can't reach server").
- My usage today.
- Open dashboard (the developer's own view).
- Repair Claude Code connection.
- About / privacy.
- There is no Quit for normal users when monitoring is mandatory (build flag `TT_ALLOW_QUIT`,
  default false). If the process is killed, the server shows the PC as offline.

### 4.5 Auto-update
- `tauri-plugin-updater` points at `<server>/updates/latest.json`, served by the TokenTally server
  from files the admin publishes (section 5.5). Updates are signed with the Tauri updater key.

## 5. Server requirements

Port the ClaudeWatch server, rename it, and keep its schema migrations working, so an existing
ClaudeWatch database can be **imported** with `npm run import -- /path/to/claudewatch.db`. Also
keep the device API backward-compatible, so PCs still on the ClaudeWatch VS Code extension keep
reporting during rollout. **Usage for one session ID must never be counted twice**, even if the
extension and the agent both report it. Design for this and test it.

### 5.1 Runtime env vars (document all in `.env.example` and `docs/DEPLOY-SERVER.md`)
`PORT` (3000), `HOST` (0.0.0.0), `TT_DB` (path), `TT_ADMIN_PASSWORD` (≥ 12 chars, required),
`TT_VIEWER_PASSWORD` (optional, read-only role), `TT_ENROLLMENT_TOKEN` (optional),
`TT_REQUIRE_APPROVAL` (default false), `TT_BASE_PATH`, `TT_UPDATES_DIR`, `TT_BACKUP_DIR`,
`TT_BACKUP_KEEP_DAYS` (30), `TT_TRUST_PROXY` (false).

### 5.2 Dashboard pages
- **Live**: who is working now (today only), as in ClaudeWatch.
- **Usage**: week / month / all time / ranking (gold, silver, bronze), usage by model, as in
  ClaudeWatch.
- **Projects** (new): developer → project folder → chats, with tokens (by type), replies, models,
  first and last activity. Filters: today / week / month / all time / custom range; developer
  filter; CSV export. **Rows with 0 replies and 0 tokens are hidden** at every level, and so are
  projects and developers whose visible children are all hidden.
- **PCs (health)** (new): one row per PC with developer, OS, agent version, last seen, hook status
  (OK / removed / repaired), Claude Code logged in yes/no, queue backlog, paused state. Rows with
  problems are red. Flag "silent for ≥ 2 working days".
- **Controls** (admin role only): Pause / Resume per developer (applies to all their PCs), with an
  optional message; Log out per PC, with a confirm dialog; Remove PC.
- **Audit log** (new): every admin action with time, action, target and result.

### 5.3 Security
- Login form with a session cookie (HttpOnly, SameSite=Strict); two roles (admin, viewer); CSRF
  token on every POST; rate-limit login attempts.
- Strict CSP (no inline scripts or styles; ClaudeWatch already does this).
- Device API uses a per-device bearer token; validate all input sizes and timestamps (ignore
  future slots beyond 5 minutes, as ClaudeWatch does).

### 5.4 Reliability
- Daily SQLite backup (`VACUUM INTO`) to `TT_BACKUP_DIR`, keeping N days.
- `GET /healthz` for monitoring.
- Graceful shutdown.

### 5.5 Update feed
- Serve `/updates/latest.json` and installer files from `TT_UPDATES_DIR`.
- Add `scripts/publish-update.sh <version>`: download the release assets plus `latest.json` with
  `gh release download`, rewrite the URLs to the server, and copy them into `TT_UPDATES_DIR`.

## 6. Build-time configuration (server info in env vars)

| Variable | Required | Meaning |
|---|---|---|
| `TT_SERVER_URL` | yes (release) | e.g. `http://192.168.2.5:3000`; compiled into the agent (`option_env!`); release build fails if empty |
| `TT_ENROLLMENT_TOKEN` | no | Compiled in if the server requires it |
| `TT_FAIL_CLOSED` | no (false) | Pause hook blocks when policy is unknown |
| `TT_LOCKED_MODE` | no (false) | Installers write Claude Code managed settings |
| `TT_ALLOW_QUIT` | no (false) | Show Quit in the tray |
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | yes for updater | Updater signature |

- Local dev reads the same variables from `.env` (git-ignored). In debug builds only, a runtime
  override `TT_SERVER_URL` is allowed.
- In GitHub, `TT_SERVER_URL` is a **repository variable** and the enrollment token and keys are
  **secrets**. Tell the user the repo should be **private**, because installers contain the
  internal server address.

## 7. GitHub Actions

### `ci.yml` (push and PR)
- **Rust:** matrix `ubuntu-22.04`, `windows-latest`, `macos-latest` → fmt, clippy, test.
- **Server:** `node --test` on Node 22 and 24.
- **UI:** typecheck and build.
- Cache cargo and npm.

### `release.yml` (tag `v*.*.*`, plus `workflow_dispatch`)
- Uses `tauri-apps/tauri-action`, with env from `vars.TT_SERVER_URL` and the secrets.
- **ubuntu-22.04:** `.deb`. Install `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev
  patchelf`. Building on 22.04 keeps it compatible with Ubuntu 22.04 and 24.04.
- **windows-latest:** `.msi` (WiX, per-machine) and `.exe` (NSIS, per-user).
- **macos-latest:** `.dmg`, universal (`--target universal-apple-darwin`).
- Optional signing, only if the secrets exist:
  - Apple: `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
    `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`, with notarisation.
  - Windows: `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD`.
  - Without them, unsigned builds still succeed, and the docs explain the Gatekeeper and
    SmartScreen steps.
- Also build the **server package** (`tokentally-server-<version>.tar.gz` with an install script
  and systemd unit) and `SHA256SUMS`.
- Create a **draft** GitHub Release with all assets and `latest.json`.

### `server-image.yml` (tag)
- Build and push a Docker image of the server to GHCR (multi-arch amd64/arm64).

All workflows: pinned action versions, least-privilege `permissions:`, no secrets printed.

## 8. Tests and acceptance criteria

- **Collector:** golden tests on sample transcripts covering streaming duplicates, a reopened old
  chat, a slot boundary at :00/:15, `<synthetic>` models, a truncated last line, a file that
  shrinks, a BOM in `settings.json`, and the **no-content-leak** test.
- **Server:** port the ClaudeWatch tests, plus:
  - Projects-report hiding rules.
  - Pause, resume and logout flows and the audit log.
  - Role permissions and CSRF.
  - Importing a ClaudeWatch DB.
  - No double count when the extension and the agent both report one session.
- **End-to-end (CI, Linux):** start the server, run the agent headless against a temp
  `CLAUDE_CONFIG_DIR` with fixture transcripts, and check that the dashboard API shows the right
  totals. Pause → the hook binary exits 2; resume → it exits 0.
- **Done means:**
  - All workflows green.
  - Installers install, autostart, show the tray, and record usage on a fresh Ubuntu 24.04,
    Windows 11 and macOS 14+.
  - Uninstall removes the autostart entry, the hook and managed settings, and keeps nothing
    secret behind.

## 9. Documentation to write (plain English, step by step, per OS)

- `README.md`: what it is, how it works (a diagram), quick start.
- `docs/DEPLOY-SERVER.md`:
  - Ubuntu with systemd (recommended): user, folders, env file at
    `/etc/tokentally/server.env`, firewall (`ufw allow 3000/tcp`), logs, upgrade, backup and
    restore.
  - Docker / Docker Compose.
  - Windows Server (NSSM service).
  - macOS (launchd).
  - Importing the old ClaudeWatch database.
  - Optional HTTPS with Caddy or nginx.
- `docs/INSTALL-AGENT.md`:
  - Ubuntu: `sudo apt install ./tokentally_x.y.z_amd64.deb`; GNOME tray needs the AppIndicator
    extension; headless mode with a systemd user service.
  - Windows: `.exe` for one user; `.msi` for all users and mass deployment
    (`msiexec /i tokentally.msi /qn`, GPO or Intune); SmartScreen note.
  - macOS: open the `.dmg`, drag to Applications; first-run Gatekeeper steps if unsigned; allow
    login item; locked mode.
  - Uninstall steps for each OS.
- `docs/RELEASE.md`:
  - One-time GitHub setup: variables and secrets list, how to generate the Tauri updater key
    (`npx tauri signer generate`).
  - The release flow: tag → draft release → test → publish → `scripts/publish-update.sh`.
- `docs/ADMIN-GUIDE.md`: dashboard pages, pause, resume, log out, PC health, what "fail open"
  means, rollout from the ClaudeWatch extension.
- `docs/PRIVACY.md`: written for developers; exactly what is and isn't collected.
- `docs/TROUBLESHOOTING.md`: PC shows offline, connected but no usage, hook removed, server
  unreachable.

## 10. How to work

1. Read the ClaudeWatch reference first. Write `docs/ARCHITECTURE.md` (components, data flow,
   event schema, DB schema, API list) and **show it to me before writing code**.
2. Then build in milestones, keeping tests green and committing after each:
   - **M1:** repo scaffold + CI.
   - **M2:** server port + import + Projects report.
   - **M3:** agent collector + sync + setup (headless first, then tray).
   - **M4:** pause, resume and log out + hook + PC health + audit log.
   - **M5:** installers + release workflow + updater.
   - **M6:** locked mode.
   - **M7:** docs.
3. When a fact about Claude Code (file paths, hook format, managed settings keys, credential
   locations, transcript fields) matters, verify it against the current official docs or real
   files on this machine. Don't guess. Note where you verified it.
4. Ask me before making product decisions that are not covered here.
