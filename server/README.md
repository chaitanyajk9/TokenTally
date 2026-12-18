# ClaudeWatch server

Collects Claude Code usage metadata from the ClaudeWatch agents (and the older ClaudeWatch VS Code
extension) and serves the dashboard.

- **No npm dependencies.** Node's built-in `http` and `node:sqlite` only.
- **One SQLite file** holds all data. Daily consistent backups are written while it runs.
- **Node.js 22.13 or newer.**

## Run it

```bash
npm start
```

Then open <http://localhost:3000> and set the admin password. The setup code it asks for is
printed by the server. Forgot the password later? `npm run reset-password`. The database is created at `./data/tokentally.db`.

For a real deployment (systemd, Docker, Windows service, launchd, HTTPS, backups, upgrades), see
[docs/DEPLOY-SERVER.md](../docs/DEPLOY-SERVER.md). For every setting, see `.env.example` in the
repository root.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Runs the server |
| `npm run dev` | Runs it and restarts on file changes |
| `npm test` | Runs the tests |
| `npm run import -- /path/claudewatch.db [--to target.db]` | Imports an old ClaudeWatch database into a new server |
| `npm run import -- /path/claudewatch.db --merge [--dry-run] [--rename "A=B"]` | Adds an old ClaudeWatch history to a server in use |
| `npm run init-db` | Creates or upgrades the database, then exits |

## Layout

| Path | |
|---|---|
| `src/index.mjs` | HTTP server and routes |
| `src/config.mjs` | Settings from environment variables |
| `src/db.mjs` | Schema and migrations |
| `src/agentApi.mjs` | Agent API (`/api/v1/devices/…`) |
| `src/deviceApi.mjs`, `src/ingest.mjs` | Registration and event ingest (agent and extension) |
| `src/web.mjs`, `src/auth.mjs` | Dashboard sign-in, sessions, CSRF |
| `src/adminApi.mjs`, `src/controlsApi.mjs` | Dashboard data, PCs, controls, audit |
| `src/queries.mjs`, `src/metrics.mjs` | Reports |
| `src/backup.mjs` | Daily backups |
| `public/` | The dashboard (plain HTML, CSS and JavaScript) |
| `scripts/import.mjs`, `scripts/merge.mjs` | Import and merge of an old ClaudeWatch database |
| `tests/` | `node:test` suites |

How it fits together: [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).
