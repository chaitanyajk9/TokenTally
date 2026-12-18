# TokenTally server

Collects Claude Code usage metadata from the TokenTally agents (and the older ClaudeWatch VS Code
extension) and serves the dashboard.

- **No npm dependencies.** Node's built-in `http` and `node:sqlite` only.
- **One SQLite file** holds all data. Daily consistent backups are written while it runs.
- **Node.js 22.13 or newer.**

## Run it

```bash
TT_ADMIN_PASSWORD='a long admin password' npm start
```

Then open <http://localhost:3000>. The database is created at `./data/tokentally.db`.

For a real deployment (systemd, Docker, Windows service, launchd, HTTPS, backups, upgrades), see
[docs/DEPLOY-SERVER.md](../docs/DEPLOY-SERVER.md). For every setting, see `.env.example` in the
repository root.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Runs the server |
| `npm run dev` | Runs it and restarts on file changes |
| `npm test` | Runs the tests |
| `npm run import -- /path/claudewatch.db [--to target.db]` | Imports a ClaudeWatch database |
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
| `src/queries.mjs`, `src/projects.mjs`, `src/metrics.mjs` | Reports |
| `src/backup.mjs` | Daily backups |
| `public/` | The dashboard (plain HTML, CSS and JavaScript) |
| `scripts/import.mjs` | ClaudeWatch import |
| `tests/` | `node:test` suites |

How it fits together: [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).
