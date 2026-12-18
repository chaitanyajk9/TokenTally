# Changelog

All notable changes are listed here. Versions follow semantic versioning.

## Unreleased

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
