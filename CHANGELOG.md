# Changelog

All notable changes are listed here. Versions follow semantic versioning.

## Unreleased

- M2: server ported and renamed. TT_* settings (old names still accepted),
  login form with admin, viewer and developer roles, CSRF and Origin checks,
  login rate limit, schema v4, Projects report with CSV, import of a
  predecessor database (`npm run import`), daily backups, `/healthz`, update
  feed at `/updates/`, and the rule that a session reported by both the old
  extension and the agent is counted once (the agent takes over).

- M1: repository scaffold (agent core and Tauri crates, agent UI, server ported
  from ClaudeWatch) and CI for Linux, Windows and macOS.
