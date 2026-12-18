# ClaudeWatch architecture

Status: **approved 2026-12-18**. Section 11 records the decisions.
Every Claude Code fact this design depends on is listed in section 2 with where it was verified.

---

## 1. Components and data flow

```
 Developer PC (one agent per logged-in OS user)                 Office server
 ┌───────────────────────────────────────────────┐            ┌──────────────────────────────┐
 │ Claude Code ──writes──► ~/.claude/projects/    │            │ tokentally-server (Node 22+) │
 │   │                      <slug>/<sid>.jsonl    │            │  node:sqlite (WAL)           │
 │   │                      <slug>/<sid>/subagents│            │                              │
 │   │                                            │  HTTPS/HTTP│  /api/v1/devices/*  (agent)  │
 │   │ UserPromptSubmit hook                      │  bearer    │  /api/devices/*   (legacy    │
 │   ▼                                            │  token     │      ClaudeWatch VS Code extension)  │
 │ tokentally-agent hook user-prompt-submit       │◄──────────►│  /admin/*, /auth/* (web UI)  │
 │   reads policy.json only, exit 0 / exit 2      │            │  /updates/*  (update feed)   │
 │                                                │            │  /healthz                    │
 │ tokentally-agent (background or --headless)    │            │                              │
 │   collector ─► state.json ─► queue/ ─► sync ───┼──events───►│  ingest ─► usage_slots       │
 │   heartbeat (60 s) ────────────────────────────┼──────────► │  devices (health)            │
 │   policy poll (30 s) ◄─────────────────────────┼─policy,cmds│  developer_policy, commands  │
 │   hook guard (60 s) ─► ~/.claude/settings.json │            │  audit, web_sessions         │
 │   logout command ─► `claude auth logout`       │            │  daily VACUUM INTO backup    │
 └───────────────────────────────────────────────┘            └──────────────────────────────┘
                                                                   ▲  browser (admin / viewer)
```

The data flows in one direction. The agent reads **usage metadata** from transcripts, turns it
into absolute per-15-minute slot figures, queues them on disk, and sends them. The server stores
the slots. Every report is idempotent, so the dashboard can always be recomputed from what the
server holds. Control flows the other way, through the policy endpoint. The agent never opens a
listening port.

---

## 2. Claude Code facts this design relies on

| # | Fact | Verified where |
|---|---|---|
| F1 | Transcripts are at `<config>/projects/<project>/<session-id>.jsonl`. `<project>` is the cwd with non-alphanumerics replaced by `-`, and is truncated with a hash appended past 200 chars. | code.claude.com/docs/en/sessions.md; 13 files on this PC |
| F2 | **Subagent transcripts** are at `<config>/projects/<project>/<session>/subagents/agent-*.jsonl`, in the same format, deleted along with the parent. | code.claude.com/docs/en/claude-directory.md (folder); filename pattern only seen on this PC |
| F3 | Subagent usage is **not** repeated in the parent transcript. Their lines carry the parent's `sessionId` and `isSidechain: true`. | This PC: 2 subagent files, 55 messages, 6.6M tokens, 0 message IDs overlapping with the parent |
| F4 | Claude Code writes 1–6 lines per API message, and each line repeats the **identical** `usage`. Dedup by `message.id` is correct. `requestId` maps 1:1 to `message.id` when present. | This PC: 5,347 message IDs, 0 with differing usage across lines, 0 requestIds mapping to >1 message.id (Claude Code 2.1.301–2.1.346). Matches old ClaudeWatch's note (2.1.199). |
| F5 | `<synthetic>` replies have all-zero usage and no `requestId`. | This PC: 2 lines |
| F6 | `CLAUDE_CONFIG_DIR` moves settings, session history (transcripts) and `.credentials.json`, and changes the macOS Keychain entry key. | code.claude.com/docs/en/settings.md, claude-directory.md, authentication.md |
| F7 | Transcripts are kept for `cleanupPeriodDays`, **default 30**. A 56-day history scan therefore usually finds ≤ 30 days. | code.claude.com/docs/en/claude-directory.md |
| F8 | Hook shape is `hooks.<Event>[].hooks[] = {type:"command", command, timeout}`. `UserPromptSubmit` has **no matcher support** (a matcher is ignored). `timeout` is in seconds, default 30 for this event. | code.claude.com/docs/en/hooks.md |
| F9 | `UserPromptSubmit` exit 2 **blocks the prompt** and shows stderr to the user. By default the block message ends with `Original prompt: …`; JSON `hookSpecificOutput.suppressOriginalPrompt: true` hides it. Exit 0 stdout is **added to Claude's context**, so the hook must print nothing on success. Any other exit code or a timeout lets the prompt through, unless `onFailure: "block"` is set (Claude Code ≥ 2.1.295). | code.claude.com/docs/en/hooks.md |
| F10 | On Windows, hooks run under Git Bash, or PowerShell when Git Bash is absent. Exec form (`command` + `args`) avoids quoting problems with paths that contain spaces. | code.claude.com/docs/en/hooks.md |
| F11 | Managed settings paths: Linux `/etc/claude-code/managed-settings.json`; Windows `C:\Program Files\ClaudeCode\managed-settings.json`; macOS `/Library/Application Support/ClaudeCode/managed-settings.json`. A **`managed-settings.d/*.json` drop-in folder** next to it is merged too. Managed `hooks` cannot be removed from other files. | code.claude.com/docs/en/managed-settings.md |
| F12 | `allowManagedHooksOnly: true` blocks **all** user, project and local hooks, other plugins' hooks, and agent-frontmatter hooks, and disables `/goal`. | code.claude.com/docs/en/managed-settings.md |
| F13 | Credentials: Linux and Windows use `<config>/.credentials.json` (mode 0600). macOS uses the Keychain, falling back to `<config>/.credentials.json` when the Keychain refuses. **The Keychain item name is not documented.** | code.claude.com/docs/en/authentication.md; Linux file present on this PC |
| F14 | `claude auth logout` exists in the CLI (`claude auth --help` lists login, logout and status). The docs present `/logout` as the general route. | Local CLI 2.1.199 help; authentication.md |
| F15 | Transcript lines also contain content-derived fields (`ai-title`, `last-prompt`, `message.content`, `wireToolInputs`, …). **These are never deserialised** (see 4.2). | This PC (line-type census) |

Still to verify, at the milestone that needs it:
- The macOS Keychain item name and how it changes when `CLAUDE_CONFIG_DIR` is set. Needs a real Mac (M4).
- Whether exec-form hooks work on the oldest Claude Code version we support (M4).
- ~~Whether Tauri's updater can update a `.deb` install~~: it can, with an administrator password (see 4.9).

---

## 3. Repository layout

```
tokentally/
  agent/
    core/              # crate tokentally-core: collector, state, queue, api, hooks, policy,
                       #   logout, identity, locked-mode. NO Tauri/webkit dependency, so
                       #   `cargo test -p tokentally-core` runs anywhere, fast.
    src-tauri/         # crate tokentally-agent: the binary (CLI dispatch, background app, setup and password windows, updater)
    ui/                # Vite + vanilla TS: first-run setup with the privacy notice, uninstall password
    fixtures/          # golden transcripts (synthetic, no real content)
  server/              # Node ≥ 22.5, zero runtime deps
    src/  public/  tests/  scripts/import.mjs
  docs/  scripts/  .github/workflows/  .env.example  README.md  CHANGELOG.md
  Cargo.toml           # workspace: agent/core, agent/src-tauri
```

The agent is split into two crates for testability and CI speed. One binary still ships.

---

## 4. Agent

### 4.1 Binary entry points (one executable)

| Command | Purpose | Starts Tauri? |
|---|---|---|
| `tokentally-agent` | Background app. Shows the setup window on first run only. | yes |
| `tokentally-agent --headless` | Same services, no UI. Setup prompts in the terminal. | no |
| `tokentally-agent status` | Visible status for headless or SSH machines (rule 3) | no |
| `tokentally-agent hook user-prompt-submit` | The pause hook. Must finish in < 50 ms. | **no** (dispatched before anything else, including single-instance) |
| `tokentally-agent repair` | Reinstall the Claude Code hook | no |
| `tokentally-agent locked-mode enable\|disable` | Run as root/admin by installers | no |
| `tokentally-agent uninstall-cleanup` | Called by uninstallers. Removes the hook entry, autostart, keychain token and local state. | no |

The CLI is dispatched in `main()` before `tauri::Builder`, so the hook never loads a webview and
the single-instance plugin never intercepts it.

**Windows risk:** the Tauri exe is a GUI-subsystem binary. Claude Code spawns hooks with piped
stdio, so stderr and the exit code should still work. CI on `windows-latest` will run the hook
through Git Bash and through PowerShell. If that fails, we ship a ~200 KB console sidecar
`tokentally-hook.exe` built from the same core crate. This deviates only on Windows.

### 4.2 Collector (the core)

**Discovery.** The agent watches `<config>/projects` recursively with `notify`, plus a full
rescan every 60 s as a safety net (notify misses events on some filesystems). It reads:
- `projects/*/*.jsonl`: the session ID is the file stem.
- `projects/*/<sid>/subagents/*.jsonl`: the session ID is `<sid>` (F2, F3). **See open question Q1.**

**Minimal parse (no-content guarantee).** Each line is deserialised with serde into a struct that
has *only* these fields: `type`, `timestamp`, `cwd`, `sessionId`, `version`, `requestId`,
`message.id`, `message.model`, and `message.usage.{input_tokens, output_tokens,
cache_creation_input_tokens, cache_read_input_tokens, output_tokens_details.thinking_tokens}`.
Every other field, including `message.content` and `gitBranch`, is skipped by serde and never
allocated. `cwd` is used only to name the project: the folder name of the git repository it is
in (the nearest folder above it holding `.git`, but not the home folder or above it), else its
own folder name. Only that name is sent (`project` on `usage.slots`); the path stays in memory.
*Changed 2026-12-18: 0.1.2 stopped reading the folder; 0.1.4 reads it again for the project
name only, for the Live page. The git branch is still not read.* The no-content-leak test feeds
lines that contain secret-looking strings in content, tool inputs, titles and the cwd path, and
asserts that none of them, nor the path or branch, appear in the serialised queue files or the
HTTP body, and that the project name does.

**Incremental read, per file.** The cursor is `{offset, size, head_fp, seen_ids, file_slots}`.
- `head_fp` is a SHA-256 of the first 1 KiB, set once the file reaches 1 KiB. The file is treated
  as replaced (re-read from 0, `seen_ids` cleared, `file_slots` rebuilt) if `size < cursor.size`
  **or** `head_fp` changed.
- Only bytes up to the last `\n` are consumed. A partial last line waits for the next poll.
- A UTF-8 BOM at offset 0 is stripped.
- Corrupt lines are skipped and counted in the logs, never fatal.

**Counting rules.**
- Only `type == "assistant"` lines that have `message.usage` count.
- The dedup key is `message.id`, falling back to `requestId`. A line with neither is **not
  counted**, which is the conservative choice inherited from old ClaudeWatch (F4).
- Models starting with `<` (`<synthetic>`) are ignored entirely: they are not counted as replies
  and not listed as a model (F5). This changes old ClaudeWatch slightly; it counted them as messages.
- The slot is `floor(timestamp / 15 min)` in UTC, using the reply's own timestamp. A missing or
  unparseable timestamp falls back to the file's mtime (rare; logged).
- A slot holds `{start, lastAt, input, output, cache_creation, cache_read, thinking, messages,
  models: {name: count}}`.

**Absolute values.** Each file keeps its own `file_slots`. A session's slot is the sum over its
files (main transcript plus subagents). Whenever a session slot changes, the agent queues its
**absolute** value. If a file is replaced, slots that disappear are sent as zeros. A
re-read, reinstall or reopened chat therefore never double-counts.

**Debounce.** Files are read every 5 s, but each session's changed slots are emitted at most once
every 60 s, with a forced flush when the agent shuts down. This keeps a day offline from producing
thousands of events.

**History scan.** This runs after the first successful contact, once per `HISTORY_SCAN_VERSION`.
It reads every transcript (main and subagent) with mtime in the last 56 days from offset 0, then
sends absolute slots in chunks of ≤ 200, oldest first. Live collection continues from the scan's
cursors.

**Local state.** `state.json` holds the cursors and the per-session slots of the last 56 days.
Older slots are pruned. It is written atomically (tmp file + rename with retry, as in old ClaudeWatch).

State directory:
- Linux: `$XDG_DATA_HOME/tokentally` (`~/.local/share/tokentally`)
- Windows: `%LOCALAPPDATA%\TokenTally`
- macOS: `~/Library/Application Support/TokenTally`

### 4.3 Queue and sync

- The queue is a `queue/` folder with one file per event, named by a zero-padded sequence number.
  Each file is written tmp-then-rename. Delivery is FIFO by sequence. The limit is 20,000 events;
  when it is full the oldest event is dropped, logged and reported in the heartbeat.
- `eventId = sha256(deviceId | kind | sessionId | canonical payload)[..32]`, which is
  content-addressed as in old ClaudeWatch. The server dedups on it.
- Events are sent in batches of ≤ 100.
- Retry behaviour, ported from `syncService.ts`:
  - Backoff with full jitter, from 2 s up to 5 min.
  - 401/403: the events stay queued and the agent re-registers (rate-limited to once per 2 min).
  - Any other 4xx: the events are dropped.
  - 5xx: retried, and dropped after 12 attempts.
  - Network errors: retried indefinitely.

### 4.4 Identity and secrets

- `deviceId` is a UUIDv8 built from `HMAC-SHA256(key="tokentally-device-v1", machine_id ‖ 0x00 ‖
  os_username)`, so the raw machine ID never leaves the PC.
  - Linux reads `/etc/machine-id`.
  - Windows reads `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`.
  - macOS reads `IOPlatformUUID` via `ioreg`.
  - Reinstalling yields the same device.
- The device token is stored with `keyring`: Secret Service on Linux desktops, Credential Manager
  on Windows, Keychain on macOS.
- **Headless Linux has no Secret Service.** There, the token is kept in the kernel keyring
  (`keyring`'s `linux-native` backend), which does not survive a reboot. On any token loss the
  agent re-registers automatically and receives a fresh token: registration always rotates the
  token, and the stable `deviceId` keeps the history. The token is never written to a plain file
  (rule 5).
- The OS username and full paths are never sent. Registration sends:
  - PC name, developer name and hostname
  - OS (`platform`, `osRelease`, `arch`)
  - agent version and Claude Code version (from the transcript `version` field, which is more
    accurate than the CLI on PATH: this PC has CLI 2.1.199 but transcripts show 2.1.346)

### 4.5 Heartbeat and policy

- **Heartbeat** (every 60 s): `{agentVersion, claudeCodeVersion, hookStatus, hookStatusAt,
  loggedIn, lastCollectedAt, queuedEvents, droppedEvents, paused}`. The response carries
  `policy` and pending `commands`.
- **Policy poll** (every 30 s): `GET /api/v1/devices/policy` returns `{paused, message, updatedAt,
  commands[]}`. The agent writes `policy.json = {paused, message, updatedAt, fetchedAt}`
  atomically, so the hook always reads either the old file or the new one, never a torn one.
- **loggedIn** (never reads the secret, rule 1/4):
  - Linux and Windows: does `<config>/.credentials.json` exist?
  - macOS: that file **or** `security find-generic-password -s <item>` returns exit 0. The command
    is run without `-w`, so it outputs attributes only, and that output is discarded.

### 4.6 Pause hook

The settings entry in `<config>/settings.json` uses the exec form: Claude Code spawns the
program directly with `args`, with no shell, so paths with spaces and Windows paths need no
quoting (F10):

```json
{ "hooks": { "UserPromptSubmit": [ { "hooks": [ {
    "type": "command",
    "command": "/usr/bin/tokentally-agent",
    "args": ["hook", "user-prompt-submit"],
    "timeout": 10
} ] } ] } }
```

- The entry has no `matcher` (F8).
- There is no marker key. The docs do not say whether Claude Code tolerates unknown keys in a
  hook entry, so our entry is recognised by its program (`tokentally-agent…`) and first
  argument (`hook`). Only such entries are ever replaced or removed.
- `--data-dir <dir>` is added to `args` only when the agent's data folder was moved with
  `TOKENTALLY_DATA_DIR`, which the hook process would not see.
- With `TT_FAIL_CLOSED=true` the entry also gets `"onFailure": "block"` (Claude Code
  ≥ 2.1.295), so a crash or timeout blocks too (F9).
- A Claude Code too old to know `args` would start the program bare. The program then sees
  `CLAUDE_PROJECT_DIR` and a non-terminal stdin, and acts as the hook instead of starting the app.

Hook behaviour (`policy.rs`, `cli::hook`):
1. It **does not read stdin.** Stdin contains the prompt text, and rule 1 forbids reading it.
2. It reads `policy.json` and nothing else: no network, no keychain, no async runtime.
   Installers ship it as its own program, `tokentally-hook` (core crate, no window libraries),
   next to the agent, and the entry points at it: about 1 ms per prompt, against about 40 ms for
   the Tauri binary, which loads webkit and GTK even for the hook. Without it (development
   builds) the entry runs `tokentally-agent hook …`, which dispatches the hook before anything
   else in `main`.
3. If the policy is paused and fresh (`now - fetchedAtMs < TT_POLICY_MAX_AGE_HOURS`): it prints
   `Paused by your manager. <message>` to stderr and exits 2, which blocks the prompt and shows
   the message.
4. If the policy is missing, unreadable or stale: it exits 0, unless the build has `TT_FAIL_CLOSED`.
5. If not paused: it exits 0 with **no stdout** (F9: stdout would be added as context).

**Hook guard** (every 60 s and on "Repair Claude Code connection"; `hook.rs`, `control.rs`):
- The settings file is edited safely:
  - BOM stripped, empty file treated as `{}`, key order kept
  - an unparseable file, or one whose `hooks` is not an object, is refused (never overwritten)
  - the original bytes are backed up to `<data>/backups/settings-<ts>.json`, keeping the last 10
  - writes are atomic, renaming with retry on sharing violations; the file's mode is kept
  - only the agent's own thread writes, so writes are serialised
  - foreign entries, groups and events are preserved; an event or group is removed only when
    removing our entry left it empty
- Status values: `ok`, `repaired` (it was removed and we put it back; shown for 24 h),
  `removed` (removed and the repair failed), `failed` (never installed: settings unreadable),
  and `locked` (present via managed settings, M6).
- Every change is reported in the next heartbeat. The dashboard shows it, and `hook.removed`,
  `hook.repaired` and `hook.failed` go into the audit log.
- `tokentally-agent repair-hook` and `remove-hook` do the same from the command line; the
  uninstallers run `remove-hook`.
- There is no "admin removed, don't repair" flag as in old ClaudeWatch, because monitoring is
  mandatory. Repairs are rate-limited to once per minute.

### 4.7 Log out (admin command)

1. Look for the `claude` CLI on PATH, then in known install folders (`~/.local/bin`,
   `~/.claude/local`, npm global). If found, run `claude auth logout` (F14) with a 30 s timeout.
2. Verify: the credentials file is gone, and on macOS the Keychain item is gone.
3. If the CLI is missing, or the verification fails:
   - Linux and Windows: delete `<config>/.credentials.json`.
   - macOS: run `security delete-generic-password -s <item>` and delete the fallback file.
4. Send `POST /api/v1/devices/commands/{id}/result {ok, detail}`. `detail` is a fixed, short
   message such as "logged out via CLI" or "credentials file not found". The credential is never
   read or sent.

Commands are executed at most once: the agent records completed command IDs in `state.json`.

### 4.8 Locked mode (M6, `locked.rs`)

- `tokentally-agent lock` (run as root or admin) writes **`managed-settings.d/tokentally.json`**
  rather than `managed-settings.json`, so a company's own managed settings are never
  overwritten (F11). The file holds the same exec-form hook entry, pointing at the installed
  `tokentally-hook`.
- Facts it relies on (code.claude.com/docs/en/managed-settings and hooks):
  - Claude Code reads `managed-settings.json`, then every `*.json` in `managed-settings.d/` in
    alphabetical order, and ignores hidden files. The atomic write's temporary file is hidden.
  - A drop-in that is not valid JSON stops Claude Code from starting, so only complete files
    are put in place.
  - A file the developer cannot read is skipped, so it is written `0644` (folder `0755`).
  - Managed hook entries are added to user and project hooks. A user cannot remove them, and a
    user-level `disableAllHooks` does not switch them off.
- `allowManagedHooksOnly: true` is written **only if the build sets `TT_LOCKED_HOOKS_ONLY=true`**,
  because it switches off every developer's own hooks and plugins and disables `/goal` (F12, Q5).
- `lock --if-built-locked` does nothing unless the build has `TT_LOCKED_MODE=true`, so the
  installer scripts are the same for every build.
- How it is applied:
  - The `.deb` `postinst` runs `lock --if-built-locked`; `prerm` (remove or purge) runs `unlock`.
  - The per-machine MSI runs `lock --if-built-locked` as SYSTEM after installing files, and on
    uninstall (not upgrade) `uninstall-user` as the person, then `unlock` as SYSTEM.
  - The per-user NSIS installer has no administrator step, so it cannot lock. Use the MSI.
  - On macOS there is no installer step, so an administrator runs
    `sudo /Applications/ClaudeWatch.app/Contents/MacOS/tokentally-agent lock` (and `unlock`).
  - `unlock` removes the file only if it holds a ClaudeWatch hook.
- While locked, the hook guard reports `locked` and removes its user-level copy, which would
  otherwise run the hook twice.

### 4.9 Background app, autostart, updates, uninstall password

- **No tray icon, no status window** (`app.rs`, changed 2026-12-18 at the owner's request). The
  app runs in the background. Its only window is the first-run setup: the privacy notice and the
  two names. That window is not created at start (`"create": false`); it is built from the
  config only while setup is missing. It cannot be closed before setup is saved, and it closes
  itself a few seconds after. With no window left, `ExitRequested` without an exit code is
  prevented, so the app keeps running until sign-out. Rule 3 (visible) is met by the first-run
  notice, `tokentally-agent status` and docs/PRIVACY.md.
- **Autostart:**
  - Windows (per-user `.exe`) and macOS: `tauri-plugin-autostart` registers "TokenTally" (HKCU
    Run key or a LaunchAgent) with `--minimized`. It is turned back on at every start, so
    switching it off lasts only until the app is started once more.
  - The `.deb` (`/etc/xdg/autostart/tokentally-agent.desktop`) and the per-machine MSI (an HKLM
    Run value) start it for everyone, so no per-person entry is made.
  - Debug builds never register autostart.
- **Uninstall password** (`protect.rs`): `TT_UNINSTALL_PASSWORD` (build time, a release secret)
  is hashed by `build.rs` with PBKDF2-HMAC-SHA256 (200,000 rounds, a per-build salt), and only
  `TT_UNINSTALL_HASH` is compiled in. It is required by `uninstall-user`, `remove-hook` and
  `setup` once set up (the developer name decides whose pause applies). It comes from
  `--password` (the MSI's UNINSTALLPASSWORD property), `TOKENTALLY_UNINSTALL_PASSWORD`, a terminal
  prompt, or, on Windows without a terminal, a small password window (`password_window.rs`, a
  second short-lived Tauri app that gives up after 10 minutes). A wrong password costs 2 s.
  Without a built-in hash nothing is asked. This stops the normal ways to switch ClaudeWatch off;
  it cannot stop an administrator of the PC deleting files, which the Team page then shows as a
  silent PC.
- **Updates** (`updates.rs`): `tauri-plugin-updater` reads `<TT_SERVER_URL>/updates/latest.json`.
  - Its settings are added to the app's config at start (`Context::config_mut`), because they
    depend on the build-time server address: the public key (`TT_UPDATER_PUBKEY`), the endpoint,
    `requireSignedVersion: true` (a replayed manifest cannot downgrade), and permission to use
    plain http when the server is http. Integrity comes from the signature, not the transport.
  - Without `TT_UPDATER_PUBKEY` the build does not update itself.
  - Only installs a person may change update themselves: the per-user Windows `.exe` (quiet
    mode; the program is under `%LOCALAPPDATA%`) and macOS. The `.deb` and the per-machine MSI
    need an administrator, so they are updated the way they were installed.
  - Checks run 2 minutes after start and every 6 hours. The agent is stopped first, so its state
    is saved, and the app restarts into the new version.
- **Release** (`.github/workflows/release.yml`): a `v*` tag builds the installers with the Tauri
  CLI directly (no third-party release action), attaches them to a draft release, adds the
  server tarball, then `scripts/make-latest-json.mjs` writes `latest.json` (URLs on the
  company server) and `SHA256SUMS`. The admin runs `scripts/publish-update.sh vX.Y.Z` on the
  server host to copy the signed packages into `TT_UPDATES_DIR`, `latest.json` last.
- **Uninstall:** each installer runs `tokentally-agent uninstall-user` for the people on the PC:
  the hook entry, the keychain token, the agent's data folder (named files only) and the
  autostart entry are removed. Each first needs the uninstall password, and a failure stops the
  uninstall before any file is removed:
  - `.deb` `prerm` (remove, purge, deconfigure; never upgrade): checks with
    `check-uninstall-password --no-prompt`, asks on `/dev/tty` if needed, fails without the right
    password (dpkg keeps the package). The password reaches each person's `uninstall-user`
    through the environment that `runuser` keeps, never on a command line.
  - NSIS `NSIS_HOOK_PREUNINSTALL` (not during updates): `uninstall-user` shows the password window;
    `/PASSWORD=` on the command line is handed over in the environment; a non-zero exit aborts.
  - MSI: a deferred, impersonated custom action with `Return="check"` and `HideTarget="yes"`
    (not during upgrades); a failure rolls the uninstall back.
  - macOS: dragging the app to the bin cannot be stopped (no Macs in this deployment).

---

## 5. Event schema

The envelope is unchanged from old ClaudeWatch, so the server needs only one ingest path:

```json
POST /api/v1/devices/events
{ "deviceId": "uuid", "sentAt": "ISO", "events": [
  { "eventId": "32 hex", "kind": "usage.slots", "createdAt": "ISO", "payload": { … } } ] }
→ 200 { "accepted": n, "duplicates": [ids], "rejected": [ids] }
```

| kind | payload | server effect |
|---|---|---|
| `usage.slots` | `{sessionId, firstAt, lastAt, slots:[{start, lastAt, totals:{inputTokens, outputTokens, cacheCreationInputTokens, cacheReadInputTokens, thinkingTokens}, messages, models:{name:count}}]}` (≤ 200 slots) | Upsert each slot (absolute), then recompute the session totals from the slots. `project` (the agent) or `workspace` (the extension) is stored in `sessions.workspace` as a name only (the last part of a path); the newest wins. `gitBranch` is ignored. |
| `session.activity` (new) | `{sessionId, state: "working"\|"idle"\|"ended", at}` | Updates **only** `sessions.state` and `updated_at`, never token columns. It drives the Live page. The agent sends `working` on the first new reply after a quiet spell, `idle` after 10 min with none, and `ended` after 60 min. |
| legacy `session.start`, `usage.delta`, `session.update`, `session.end` | as in old ClaudeWatch | Unchanged, for extension PCs |

Limits:
- Strings are truncated (session ID ≤ 200, model ≤ 120).
- Token values must be integers in 0 … 10⁹ per slot.
- `slots.length` ≤ 500 is accepted (the agent sends ≤ 200).
- Slot `start` must sit on a 15-minute boundary, and nothing dated more than 5 minutes in the
  future is accepted (as in old ClaudeWatch).

---

## 6. Never counting a session twice (extension and agent on the same PC)

During rollout one PC can run both the ClaudeWatch VS Code extension (a random device UUID) and the agent
(a hashed UUID). Both read the same transcript, and both may report the same session ID.

**The rules:**
1. A slot row is keyed by `(session_id, start)` regardless of device, and is replaced, never added
   to. Two reporters therefore cannot sum into one slot.
2. Each session has **one owner device** (`sessions.device_id`).
3. **The agent takes over.** When an *agent* device sends `usage.slots` for a session owned by an
   *extension* device, and both devices report the same hostname (case-insensitive):
   - Ownership moves to the agent in one transaction.
   - The extension's slots for that session are deleted, and the session's legacy `usage_ledger`
     rows are left in place (`usage_rows` already ignores ledger rows for any session that has
     slots).
   - The agent always reads a file from offset 0 the first time, so its report covers the whole
     transcript. Its slots also include subagent usage, which the extension never saw.
4. After that, any event from the extension for that session (`usage.slots`, `usage.delta`,
   `session.start`, `session.end`) is **acknowledged and ignored**: it is recorded in `events` so
   the extension stops retrying, but nothing is applied.
5. If the hostnames differ, the agent's event for that session is rejected (old ClaudeWatch's
   current rule), and the extension's figures stand. Nothing is counted twice either way.
6. An agent never loses a session to an extension.

Tests cover all of the above:
- extension-first then agent
- agent-first then extension
- interleaved retries
- a legacy delta plus session.end after takeover
- a hostname mismatch
- the dashboard totals in every case, which must equal one transcript's true total

`sessions.totals` (used by "all time" rollups) are recomputed from slots after every slots event,
so they also follow the owner's figures.

---

## 7. Server database (SQLite, `PRAGMA user_version`)

Versions 0–3 are old ClaudeWatch's migrations, ported unchanged. That is why an old ClaudeWatch database
opens and upgrades in place. **Version 4** (ClaudeWatch) adds:

```sql
-- devices: who reports, and their health
ALTER TABLE devices ADD COLUMN client_kind TEXT NOT NULL DEFAULT 'extension'; -- 'extension' | 'agent'
ALTER TABLE devices ADD COLUMN agent_version TEXT;
ALTER TABLE devices ADD COLUMN hook_status TEXT;          -- ok | repaired | removed | locked
ALTER TABLE devices ADD COLUMN hook_status_at TEXT;
ALTER TABLE devices ADD COLUMN logged_in INTEGER;         -- NULL = unknown
ALTER TABLE devices ADD COLUMN last_collected_at TEXT;
ALTER TABLE devices ADD COLUMN dropped_events INTEGER;
CREATE INDEX idx_devices_token ON devices (token_hash);

-- pause is per developer (applies to all of their PCs); key = lower(trim(developer_name))
CREATE TABLE developer_policy (
  developer_key TEXT PRIMARY KEY, developer_name TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0, message TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);

-- one-shot commands for a PC (log out)
CREATE TABLE device_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, kind TEXT NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  delivered_at TEXT, completed_at TEXT, ok INTEGER, detail TEXT);

-- dashboard logins (token stored hashed)
CREATE TABLE web_sessions (
  token_hash TEXT PRIMARY KEY, role TEXT NOT NULL, csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  developer_key TEXT);                                    -- only for the developer self-view (Q3)

-- audit: target and result
ALTER TABLE audit ADD COLUMN target TEXT;
ALTER TABLE audit ADD COLUMN result TEXT;                 -- ok | failed | pending

CREATE INDEX idx_slots_session ON usage_slots (session_id);
```

**Version 5** (2026-12-18) stops keeping which project anyone works on:

```sql
UPDATE sessions SET workspace = NULL, git_branch = NULL;  -- the columns stay, unused
DROP INDEX IF EXISTS idx_sessions_workspace;
```

**Version 6** (2026-12-18) adds `settings (key PRIMARY KEY, value, updated_at, updated_by)` for
the dashboard password hashes and the session key.

- `usage_slots.models` currently holds a JSON array. New rows store a `{name: count}` object, and
  readers (`rowModel`) accept both forms.
- The **import** (`npm run import -- /path/to/claudewatch.db`):
  1. Refuses if the target database already holds devices.
  2. Copies the source with `VACUUM INTO` (consistent even while the old ClaudeWatch server is running).
  3. Opens it, which runs migrations v0→v6.
  4. Prints the counts.

  The source file is opened read-only and never modified.
- The **merge** (`npm run import -- /path/to/claudewatch.db --merge [--dry-run] [--rename "A=B"]`,
  `scripts/merge.mjs`) adds an old history to a database already in use:
  1. Copies and migrates the source as above, into a temporary folder.
  2. Maps each source device to a target device with the same PC name and developer key, or adds
     it as a new device. Developer names take the target's spelling; `--rename` joins names
     typed differently. A device added by an earlier run whose developer is renamed later is
     folded into the matching device.
  3. Adds each session the target does not have, with its `usage_slots` and `usage_ledger` rows.
     Sessions the target has are left alone. `workspace` and `git_branch` are not copied.
  4. Saves a copy of the target (`<db>.before-merge-<time>`) and writes everything in one
     transaction, with an `import.merge` audit entry. `--dry-run` stops before step 4.

---

## 8. Server API

### Device API, agent (`/api/v1`, bearer token unless noted)
| Method & path | Notes |
|---|---|
| `POST /api/v1/devices/register` | No auth. Rate-limited, enrollment token checked. The old ClaudeWatch approve/pending/revoked logic is reused. Sets `client_kind='agent'`. Rotates the token on every call. |
| `POST /api/v1/devices/heartbeat` | Health fields (4.5). The response includes `policy`, `commands` and `features`. |
| `GET  /api/v1/devices/policy?deviceId=` | `{paused, message, updatedAt, commands:[{id, kind, createdAt}]}`. Delivering a command sets `delivered_at`. |
| `POST /api/v1/devices/events` | The envelope in section 5 |
| `POST /api/v1/devices/commands/{id}/result` | `{ok, detail}`. Completes the command and updates its audit row. |
| `POST /api/v1/devices/self-link` | Only if Q3 = A. Returns a one-time URL (valid for 60 s) for the developer's own view. |

### Device API, legacy ClaudeWatch VS Code extension (`${TT_BASE_PATH}`, default `/api`)
These routes are unchanged:
- `/devices/register`, `/devices/heartbeat`, `/devices/events`, `/devices/status`
- `/sessions/start|update|end`, `/usage/summary`, `/health`

They store `client_kind='extension'`, and the takeover rules in section 6 apply.

### Web
| Path | Role |
|---|---|
| `GET /login`, `POST /auth/login {password}`, `POST /auth/logout`, `GET /auth/me` | The password decides the role. `/auth/me` returns `{role, csrfToken}`. Login answers 409 until an admin password exists. |
| `GET /setup`, `POST /auth/setup {code, password}` | None. Only while no admin password is stored; the code is printed in the server log. Afterwards `/setup` redirects to `/login` and the POST answers 409. |
| `GET /` + static dashboard | Any logged-in role; otherwise a redirect to `/login` (or `/setup` before the first password) |
| `GET /admin/dashboard` (Live and Usage, as in old ClaudeWatch) | viewer+ |
| `GET /admin/team` (developers with pause state and PCs with health, for the Team page) | viewer+ |
| `GET /admin/pcs` | viewer+ |
| `GET /admin/controls` (the same as `/admin/team`, kept for scripts) | admin |
| `GET /admin/audit?limit&before` | viewer+ |
| `POST /admin/developers/pause {developer, message}`, `POST /admin/developers/resume {developer}` | admin |
| `POST /admin/devices/{id} {action: logout\|approve\|reject\|revoke\|setDeveloper}` | admin |
| `GET /admin/export`, `GET /admin/export.csv` | viewer+ |
| `GET /admin/settings`, `POST /admin/settings/password {role, current?, password}`, `POST /admin/settings/viewer/remove` | admin. Changing the admin password needs the current one. |
| `GET /healthz` | None. Returns `{ok, db, version, uptimeS}`, and 503 if the DB check fails. |
| `GET /updates/latest.json`, `GET /updates/<file>` | None. Served from `TT_UPDATES_DIR` with a containment check. |

### Security
- **Cookie:** `tt_session`, HttpOnly, SameSite=Strict, `Secure` when the request is HTTPS
  (directly or via `TT_TRUST_PROXY`). It lasts 12 h, sliding. The database stores only an
  HMAC-SHA-256 of the cookie, keyed by a random key in `settings`. Changing a password deletes
  the other sessions of that role.
- **Passwords** *(changed 2026-12-18)*: set on the dashboard, not in the environment. Stored in
  `settings` as `scrypt$16384$8$1$salt$hash` (16-byte salt, 32-byte key, constant-time check).
  The first admin password needs a one-time setup code (8 characters from a 32-letter alphabet,
  in memory only, printed in the server log), so whoever reaches the dashboard first on the LAN
  cannot claim it. `npm run reset-password` deletes the admin password and every session.
  `TT_ADMIN_PASSWORD` / `TT_VIEWER_PASSWORD`, when set, are hashed into an empty `settings` on
  start and ignored afterwards.
- **CSRF:** every POST under `/admin` and `/auth` requires the `x-csrf-token` header to match the
  session's token, **and** an `Origin` header matching the server's host.
- **Login rate limit:** 5 failures per 15 minutes per IP (the real client IP comes from
  `X-Forwarded-For` only when `TT_TRUST_PROXY=true`). Password comparisons are constant-time.
- **Startup checks:** `TT_ADMIN_PASSWORD` / `TT_VIEWER_PASSWORD`, if set, must be ≥ 12 characters
  and differ. Passwords set on the dashboard must be ≥ 12 characters and differ too.
- **CSP:** old ClaudeWatch's strict CSP (no inline script or style) is kept, and the login page is a
  static file like the rest.
- **Logs:** never include request bodies, Authorization headers or cookies.

---

## 9. Dashboard pages

| Page | Source | Notes |
|---|---|---|
| **Live** | old ClaudeWatch `liveSessions`, ported | Today only. Agent sessions get their working/idle state from `session.activity`. Each card shows the chat's project name (`sessions.workspace`). |
| **Usage** | old ClaudeWatch `periodUsage` and `renderUsage`, ported | Week, Month, All time, Ranking and Usage by model. Weeks run Tuesday to Monday. The cache-share note is kept. Wording is always "tokens recorded". |
| **Team** (viewer+) | `/admin/team`, plus the dashboard data for usage | One card per developer: working now, tokens today, this week and all time, and the pause state. Under it, a table of their PCs: OS, ClaudeWatch and Claude Code versions, online or last seen, hook status, logged in, backlog, all-time tokens and sessions, with problems and warnings written under the row. A PC is flagged "silent ≥ 2 working days" when the last event is ≥ 2 weekdays (Mon–Fri) old. PCs with no developer name get their own card. Search and filters (working now, needs attention, paused) work without reloading. Admins also get Pause/Resume with an optional message per developer, and per PC Approve/Block (pending), Block (approved), Unblock (blocked) and Log out, each risky one with a confirm dialog. There is no Remove: usage history is never deleted from the dashboard (*changed 2026-12-18*). *Changed 2026-12-18: this replaces the Developers, PCs and Controls pages, and the Projects page was removed.* |
| **Audit log** (new) | `audit` | Time, actor (`admin` / `viewer` / device name), action, target and result. Paginated. |

---

## 10. Build-time and runtime configuration

**Agent (compile time)**

Values are read with `option_env!`. `build.rs` **fails a release build when `TT_SERVER_URL` is
empty**. Debug builds also accept a runtime `TT_SERVER_URL` override.

| Variable | Default | Notes |
|---|---|---|
| `TT_SERVER_URL` | required in release | The server address, compiled in |
| `TT_ENROLLMENT_TOKEN` | — | Compiled in if the server requires it |
| `TT_FAIL_CLOSED` | false | The pause hook blocks when the policy is unknown |
| `TT_LOCKED_MODE` | false | Installers write Claude Code managed settings |
| `TT_UNINSTALL_PASSWORD` | required in release (secret) | Hashed by build.rs; only `TT_UNINSTALL_HASH` is compiled in |
| `TT_POLICY_MAX_AGE_HOURS` | **72** (new, Q4) | After this long without a successful policy fetch, the hook fails open |
| `TT_LOCKED_HOOKS_ONLY` | **false** (new, Q5) | Adds `allowManagedHooksOnly` to the managed settings |
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | — | Updater signature |

**Server (runtime):**
- the variables in build prompt §5.1, with the `TT_` names
- `TT_BASE_PATH` is the legacy extension API prefix (default `/api`)
- `CLAUDEWATCH_*` names are accepted as fallbacks, so an existing old ClaudeWatch systemd unit keeps
  working

---

## 11. Decisions (approved 2026-12-18)

| # | Question | Decision |
|---|---|---|
| Q1 | Subagent usage | **Counted** under the parent session. Figures are higher than old ClaudeWatch's for the same period; the admin guide explains why. |
| Q2 | Extension and agent on one PC | **The agent takes over** a session when the hostname matches (section 6). |
| Q3 | Developer's own view | **One-time link**: the tray asks the server for a 60-second link, which opens a `developer` role session that sees only that developer's Usage. | *Changed 2026-12-18: the agent has no UI, so nothing on the PC asks for the link any more. The server endpoint remains.*
| Q4 | Policy max age | **72 h** (`TT_POLICY_MAX_AGE_HOURS`) |
| Q5 | `allowManagedHooksOnly` | **Behind its own build flag**, `TT_LOCKED_HOOKS_ONLY`, default off. Locked mode installs only the managed hook. |
| Q6 | Linux updates | If Tauri can't update a `.deb`: an **"update available, download the `.deb`" notice**. No AppImage. |
