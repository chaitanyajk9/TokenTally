# Changelog

All notable changes are listed here. Versions follow semantic versioning.

## 0.1.5 (2026-12-23)

- Pause now also stops a chat that is already working: a second hook
  (PreToolUse) runs before each tool call, so while paused Claude cannot run
  commands or edit files even in a turn that started before the pause. The
  agent adds it by itself to Claude Code's settings on each PC once updated.
- The hook now reads all of what Claude Code sends it (and throws it away
  unread) before answering, so a long prompt can no longer make the pause
  check fail and let the prompt through.
- Usage counts every chat Claude Code still keeps, however old (the 56-day
  limit is gone), and chats read before project names were kept get their
  project name sent once.
- A new **Projects** page: tokens recorded per project across the team (this
  week, all time, chats, who worked on it, last used), each person's
  projects, and a picker to show one person. The Team page also lists each
  person's projects. A developer signed in to their own view sees theirs.
- Changing the PC name or your name with `setup` on a PC now reaches the
  dashboard with the next heartbeat, and the Audit page logs it ("Renamed on
  the PC"). Before, the server kept the names from the first setup.
- The setup window only asks for the PC name and your name, then closes. It
  no longer shows the server address or any other detail.
- `npm run delete-chats -- --developer NAME --project NAME [--pc NAME]
  [--dry-run]` deletes one person's chats in the projects named, with their
  usage. It backs up the database first, writes an audit line, and remembers
  the chats, so neither a later merge nor a PC can add them back (schema v7).
- `npm run rename-project -- --developer NAME --project "OLD=NEW" [--pc NAME]
  [--dry-run]` gives one person's chats in a project another name and keeps
  their tokens. It backs up the database first and writes an audit line. The
  new name stays, whatever a PC or a later merge sends (schema v8). The audit
  line names only the new names, and a deleted chat's project is not logged
  at all. `npm run find-text -- WORD …` checks that a name is gone from every
  table of the database. `--no-audit` writes no Audit line, and
  `npm run remove-audit` removes the lines these commands wrote.
- `npm run merge` can be run again at any time: chats from the old VS Code
  extension that grew since the last run are brought up to date (never chats
  this agent reports), and project names are filled in. The upgrade to
  schema v5 no longer clears project names.

## 0.1.4 (2026-12-18)

- TokenTally is now called **ClaudeWatch**: in the installers, the setup
  window, the dashboard and the docs. The installers are published as
  `claudewatch-app_<version>_…` and the Ubuntu package is `claude-watch`.
  Installed over TokenTally, each installer keeps everyone's setup: the
  `.deb` takes over the `token-tally` package without running its removal
  (no password, nothing reset), the `.msi` upgrades in place, and the `.exe`
  takes over the per-user install. The programs, data folders, keychain
  entry and `TT_`/`TOKENTALLY_` settings keep their names. See "Upgrading from
  TokenTally" in docs/INSTALL-AGENT.md.
- The server package and image are now `claudewatch-app-server`.
- The Live page shows the project each chat works in: the name of its git
  repository (work in `shop/src/api` shows as `shop`), or of its folder
  outside a repository. Only the name leaves the PC, never the folder's path,
  and the git branch is still not read. Needs this agent version; the old
  extension's workspace name is shown too.
- PCs can no longer be removed from the dashboard, so usage history is never
  deleted there. Use Block to stop a PC reporting.
- The Team page no longer says "Claude Code is paused on all their PCs" just
  because a pause was set. It now checks each PC: whether its agent reported
  the pause, and whether Claude Code was still used there more than five
  minutes after it. Each PC shows Paused here, Pause sent, Pause not
  delivered yet, Pause not applied, Still used while paused, or Cannot pause
  (old extension), and the banner says on how many PCs the pause holds.
  "Still used while paused" is a problem and shows under Needs attention.
- `npm run import -- claudewatch.db --merge` adds the usage history from the
  ClaudeWatch server to a server already in use. Claude Code deletes a chat's
  transcript 30 days after it was last used, so the agent only finds the last
  month; the merge brings back the months before. It adds only chats this
  server has never seen, joins each old PC to the agent's PC with the same
  name and developer, saves a copy of the database first, and is safe to run
  again. `--dry-run` shows what it would do, and `--rename "Old=New"` joins a
  developer name typed differently in the two systems.
- `npm run reset-password` and `npm run import` find the database from
  `TT_DB` in `server.env`, as the server does.

## 0.1.3 (2026-12-18)

- Dashboard passwords are set on the dashboard. A new server shows a "Set
  admin password" screen the first time it is opened; it asks for a one-time
  setup code that the server prints in its log, so nobody else on the
  network can claim it first. A new admin-only Settings page changes the
  admin password (the current one is needed) and turns the viewer login on,
  changes it or turns it off. Others using a changed password are signed out.
- Passwords are stored in the database only as salted scrypt hashes (schema
  v6). `TT_ADMIN_PASSWORD` and `TT_VIEWER_PASSWORD` are no longer required:
  on an existing server they are hashed into the database on the first
  start, and can then be removed from `server.env`. Everyone is signed out
  once by the upgrade.
- `npm run reset-password` on the server, for a forgotten admin password.

## 0.1.2 (2026-12-18)

- The dashboard's Developers, PCs and Controls pages are now one **Team**
  page. Each developer has a card with whether they are working now, their
  tokens today, this week and all time, and their pause state; under it,
  each of their PCs with its health, problems, tokens and sessions. Admins
  pause and resume, and approve, block, log out and remove PCs, from the
  same card. Viewers see the page without the controls. Search, and filters
  for working now, needs attention and paused. Old links to the removed
  pages open the Team page.
- The Projects page, `/admin/projects` and `/admin/projects.csv` are
  removed.
- Which project anyone works on is no longer recorded. The agent no longer
  reads the working folder or git branch from Claude Code's transcripts, the
  server ignores them from older agents and the extension, and the server's
  schema v5 deletes the folder names and branches already stored.
- The dashboard no longer redraws while someone is typing in it, so the
  Team page refreshes itself every 20 seconds like the others.

## 0.1.1 (2026-12-18)

- No user interface on the PCs. The tray icon, its menu and the status
  window are gone. The agent asks for the PC name and developer name once,
  with the privacy notice, in a window that cannot be closed until it is
  filled in, then runs in the background and starts with the computer (the
  start-at-login entry is turned back on at every start).
- Uninstall password. Set as the `TT_UNINSTALL_PASSWORD` release secret
  (required) and compiled in only as a salted PBKDF2 hash. It is needed to
  uninstall (`apt remove` asks in the terminal; the Windows `.exe` and `.msi`
  show a password window, or take `/PASSWORD=` / `UNINSTALLPASSWORD=` for
  silent removal), to remove the pause hook, and to change the names after
  setup. A wrong password stops the uninstall before anything is removed.
- Only the per-user Windows `.exe` (and macOS) update themselves, quietly.
  The `.deb` and the per-machine `.msi` are updated by installing the new
  package. `TT_ALLOW_QUIT` is removed.
- No macOS build: the release makes the Ubuntu `.deb` and the Windows
  `.msi` and `.exe` only.

- M7: documentation. Step-by-step guides for deploying the server (Ubuntu
  with systemd, Docker, Windows Server, macOS, HTTPS, backups, import),
  installing and removing the agent on each OS, releases and self-update, the
  admin's daily work, and troubleshooting; a privacy page for developers.
  Also: the per-machine MSI starts the tray at sign-in for every user; a
  second start with `--minimized` no longer pops up the window; the Controls
  page can approve, block and unblock PCs; changing a dashboard password
  signs every session out.

- M6: locked mode. Builds made with `TT_LOCKED_MODE=true` put the pause hook
  into Claude Code's managed settings as a drop-in file
  (`managed-settings.d/tokentally.json`), which developers cannot remove:
  from the .deb's postinst, the per-machine MSI, or the macOS tray ("Enable
  locked mode…"). `TT_LOCKED_HOOKS_ONLY=true` also sets
  `allowManagedHooksOnly`. Uninstalling removes the file. New commands:
  `lock`, `unlock`.

- M5: installers and releases. A `v*` tag builds the .deb, .msi, NSIS .exe
  and macOS .dmg (universal) and attaches them with the server tarball,
  `latest.json` and `SHA256SUMS` to a draft release; a second workflow pushes
  the server image to GHCR (amd64, arm64). Self-update from the company
  server (`scripts/publish-update.sh`), signed and version-checked; Linux asks
  before installing. Uninstalling removes the pause hook, the device token,
  the agent's data and autostart for each person (`uninstall-user`). The .deb
  starts the tray at login for everyone.

- M4: admin controls. Pause and resume a developer on all their PCs, with a
  message; the agent keeps the policy in `policy.json` (polled every 30 s and
  on each heartbeat) and a Claude Code UserPromptSubmit hook, which is the
  agent itself, blocks prompts while paused (exit 2), reads nothing else and
  fails open unless built with `TT_FAIL_CLOSED`. The hook entry is kept in
  Claude Code's settings.json safely (merge, BOM, backups, atomic writes) and
  put back within a minute if removed. Log out per PC runs `claude auth
  logout` and deletes the local credential if one remains, never reading it,
  and reports the result. Dashboard: PCs (health), Controls and Audit pages.
  Agent: `repair-hook` and `remove-hook` commands, tray "Repair Claude Code
  connection".

- M3: the agent. It reads Claude Code transcripts (usage metadata only:
  tokens by type, model, time, chat id, project folder name, branch, version),
  counts each reply once, adds subagent usage to the parent chat, groups usage
  into 15-minute slots, and sends it through a disk queue with retries. Tray
  app with first-run setup, privacy notice, status, "Open my dashboard" and
  "Sync now"; it starts at login. Command line: `--headless`, `setup`,
  `status`, `sync`. Device token in the OS keychain. Server: device API v1
  (`/api/v1/devices/*`) with heartbeat health, policy, commands and one-time
  dashboard links. CI runs an end-to-end check on all three systems.

- M2: server ported and renamed. TT_* settings (old names still accepted),
  login form with admin, viewer and developer roles, CSRF and Origin checks,
  login rate limit, schema v4, Projects report with CSV, import of a
  predecessor database (`npm run import`), daily backups, `/healthz`, update
  feed at `/updates/`, and the rule that a session reported by both the old
  extension and the agent is counted once (the agent takes over).

- M1: repository scaffold (agent core and Tauri crates, agent UI, server ported
  from ClaudeWatch) and CI for Linux, Windows and macOS.
