# ClaudeWatch

ClaudeWatch shows a small company how its developers use **Claude Code**.
The dashboard shows:

- tokens recorded per developer, PC, chat and model
- who is working right now
- the health of every PC

An administrator can also **pause** a developer, **resume** them, or **log a
PC out** of Claude Code.

It records **usage metadata only**: token counts, model names, times and the
name of the project (git repository) each chat works in. It never reads,
stores or sends prompts, Claude's replies, code, file contents, tool input and
output, folder paths or git branches. See
[docs/PRIVACY.md](docs/PRIVACY.md) for the full list.

The figures are *tokens recorded*. They are not your Claude plan's usage
limit or what is left of it.

## How it works

```
 Each developer's PC                                   One office server
┌──────────────────────────────────────────┐        ┌──────────────────────────┐
│ Claude Code                               │        │ ClaudeWatch server        │
│   writes transcripts ──────┐              │        │ (Node.js, one SQLite DB) │
│   runs the pause hook ◄─┐  │              │  HTTP  │                          │
│                         │  ▼              │ ─────► │  /api/v1  device API     │
│ ClaudeWatch agent (background, no window)  │ ◄───── │  /        dashboard      │
│   reads usage numbers only from           │ policy │  /updates agent updates  │
│   the transcripts, queues them on disk,   │        └────────────┬─────────────┘
│   sends them; keeps policy.json for the   │                     │
│   hook; checks the hook every minute      │              admin's browser
└──────────────────────────────────────────┘
```

- **Agent** ([agent/](agent/)): a background app for Ubuntu and Windows,
  built with Tauri and Rust. It reads token counts from Claude Code's local
  transcript files and sends them to the server. It also keeps a Claude Code
  `UserPromptSubmit` hook in place, which blocks new prompts while the
  developer is paused. It also runs headless with `--headless`.
- **Server** ([server/](server/)): Node.js 22.13 or newer, with no
  dependencies. It stores everything in one SQLite file and serves the
  dashboard. The pages are Live, Usage, Team (developers, their PCs and the
  admin controls) and Audit.
- **Releases** ([.github/workflows/](.github/workflows/)): pushing a tag
  builds the installers (`.deb`, `.msi`, `.exe`), a server tarball
  and a Docker image.

## Quick start

1. **Start the server** on a machine the PCs can reach:
   ```bash
   cd server
   npm start          # http://<server>:3000
   ```
   Open the dashboard: it asks for the setup code printed by the server, and
   for the admin password you want.
   For a lasting setup, see [docs/DEPLOY-SERVER.md](docs/DEPLOY-SERVER.md).
2. **Build the installers** with your server's address baked in. Set the
   repository variable `TT_SERVER_URL` and push a tag such as `v0.1.0`. See
   [docs/RELEASE.md](docs/RELEASE.md). **Keep the repository private:** the
   installers contain the server address.
3. **Install the agent** on each PC. Each developer enters their name once.
   See [docs/INSTALL-AGENT.md](docs/INSTALL-AGENT.md).
4. **Open the dashboard** and log in with the admin password you set. See
   [docs/ADMIN-GUIDE.md](docs/ADMIN-GUIDE.md).

## Documents

| Document | For |
| --- | --- |
| [DEPLOY-SERVER](docs/DEPLOY-SERVER.md) | Running the server: Ubuntu, Docker, Windows Server, macOS, HTTPS, backups |
| [INSTALL-AGENT](docs/INSTALL-AGENT.md) | Installing and removing the agent on each OS |
| [ADMIN-GUIDE](docs/ADMIN-GUIDE.md) | Dashboard pages, pause, resume, log out, PC health, rollout |
| [RELEASE](docs/RELEASE.md) | GitHub setup, building and publishing a release |
| [PRIVACY](docs/PRIVACY.md) | For developers: exactly what is and isn't collected |
| [TROUBLESHOOTING](docs/TROUBLESHOOTING.md) | Offline PCs, missing usage, hook removed, server unreachable |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Design, data flow, schemas and API |

## Development

```bash
# Server
cd server && npm test

# Agent (Rust 1.85+; on Linux install the Tauri system packages first, see CI)
cd agent/ui && npm ci && npm run build && cd ../..
cargo test --workspace
cargo run -p tokentally-agent -- --help

# End to end: a real server, the agent, made-up transcripts
cargo build -p tokentally-agent -p tokentally-core --bins
node scripts/e2e.mjs target/debug/tokentally-agent
```

Debug builds accept `TT_SERVER_URL` at run time. Release builds use only the
address they were built with. [CHANGELOG.md](CHANGELOG.md) lists what changed.
