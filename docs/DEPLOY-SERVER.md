# Deploying the ClaudeWatch server

The server is one Node.js program with no npm packages. It keeps all its data in a single SQLite
file. It receives usage reports from the PCs and serves the dashboard.

Pick **one** of the ways below. Ubuntu with systemd is the recommended way.

- [Before you start](#before-you-start)
- [Ubuntu with systemd (recommended)](#ubuntu-with-systemd-recommended)
- [Ubuntu with PM2](#ubuntu-with-pm2)
- [Docker and Docker Compose](#docker-and-docker-compose)
- [Windows Server (NSSM service)](#windows-server-nssm-service)
- [macOS (launchd)](#macos-launchd)
- [Settings reference](#settings-reference)
- [Backup and restore](#backup-and-restore)
- [Upgrading](#upgrading)
- [Importing the old ClaudeWatch database](#importing-the-old-claudewatch-database)
  - [Adding the old history to a server already in use](#adding-the-old-history-to-a-server-already-in-use)
- [Optional: HTTPS with Caddy or nginx](#optional-https-with-caddy-or-nginx)

---

## Before you start

You need:

| | |
|---|---|
| A machine that is always on | It must be reachable from every developer PC, for example `192.168.2.5`. |
| Node.js **22.13 or newer** | Check with `node --version`. Not needed for Docker. |
| One TCP port | 3000 by default. |
| The server files | Download `tokentally-server-x.y.z.tar.gz` from the GitHub release. You can also use the `server/` folder of the repository. |

**The server address is built into the agent installers.** The address you choose here must
match the `TT_SERVER_URL` the installers were built with (see [RELEASE.md](RELEASE.md)), for
example `http://192.168.2.5:3000`. If you move the server, you must build new installers.

The dashboard has two passwords of **at least 12 characters**:

- **Admin password**: can do everything, including pause and log out.
- **Viewer password** (optional): can see the reports but change nothing.

You don't put them in a settings file. The first time you open the dashboard, it shows a
**Set admin password** screen. It asks for a **setup code**, which the server prints in its log
when it starts (for example `pm2 logs tokentally` or `journalctl -u tokentally`), so only someone
who can see the server can claim it. Turn on the viewer password later on the **Settings** page.
Both are stored in the database as salted scrypt hashes, never as text.

(`TT_ADMIN_PASSWORD` and `TT_VIEWER_PASSWORD` still work for a server set up without the
dashboard: on the first start they are hashed into the database, and after that they are ignored
and can be removed.)

---

## Ubuntu with systemd (recommended)

All commands run as an administrator (`sudo`).

### 1. Install Node.js 22 or newer

```bash
node --version          # if it prints v22.13 or later, skip to step 2
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

### 2. Create a user and folders

The server runs as its own user with no login shell. It can only write to its data folder.

```bash
sudo useradd --system --home /var/lib/tokentally --shell /usr/sbin/nologin tokentally
sudo mkdir -p /opt/tokentally /var/lib/tokentally/backups /var/lib/tokentally/updates /etc/tokentally
sudo chown -R tokentally:tokentally /var/lib/tokentally
```

| Folder | What is in it |
|---|---|
| `/opt/tokentally` | The program (owned by root, so it cannot change itself) |
| `/var/lib/tokentally` | The database, daily backups and agent update files |
| `/etc/tokentally` | The settings file with the passwords |

### 3. Put the program in place

```bash
cd /tmp
tar -xzf tokentally-server-0.1.0.tar.gz
sudo cp -r tokentally-server-0.1.0/. /opt/tokentally/
```

### 4. Write the settings file

```bash
sudo nano /etc/tokentally/server.env
```

Paste this:

```ini
PORT=3000
HOST=0.0.0.0
TT_DB=/var/lib/tokentally/tokentally.db
TT_BACKUP_DIR=/var/lib/tokentally/backups
TT_BACKUP_KEEP_DAYS=30
TT_UPDATES_DIR=/var/lib/tokentally/updates
# TT_ENROLLMENT_TOKEN=          only if the installers were built with one
# TT_REQUIRE_APPROVAL=true      approve each new PC on the dashboard
```

Only root can read the file, because it holds the passwords:

```bash
sudo chown root:root /etc/tokentally/server.env
sudo chmod 600 /etc/tokentally/server.env
```

### 5. Create the service

```bash
sudo nano /etc/systemd/system/tokentally.service
```

```ini
[Unit]
Description=ClaudeWatch server
After=network-online.target
Wants=network-online.target

[Service]
User=tokentally
Group=tokentally
WorkingDirectory=/opt/tokentally
EnvironmentFile=/etc/tokentally/server.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/index.mjs
Restart=on-failure
RestartSec=5

# Hardening: the program can only write to its data folder.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/tokentally

[Install]
WantedBy=multi-user.target
```

If `which node` prints a different path, use that path in `ExecStart`.

Start it, and make it start at boot:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tokentally
sudo systemctl status tokentally
```

### 6. Open the firewall

```bash
sudo ufw allow 3000/tcp
```

To accept only your office network, use this instead:

```bash
sudo ufw allow from 192.168.2.0/24 to any port 3000 proto tcp
```

### 7. Check it works

```bash
curl http://localhost:3000/healthz
```

This should print a short JSON answer containing `"ok":true`. Then open `http://192.168.2.5:3000` in a
browser on another PC. The first time, it asks for the setup code and a new admin password. The
code is in the log: `sudo journalctl -u tokentally | grep -A1 'setup code'`.

### Logs

```bash
sudo journalctl -u tokentally -f            # follow live
sudo journalctl -u tokentally --since today # today only
```

The log shows start-up, sign-ins, backups and errors. It never contains passwords or tokens.

---

## Ubuntu with PM2

Use this if the machine already runs Node.js programs with PM2. `server/ecosystem.config.cjs`
is ready to use; it reads the settings from `server.env` next to it.

1. Check Node.js (22.13 or newer) and install PM2:

   ```bash
   node --version
   sudo npm install -g pm2
   ```

2. Put the program in a folder, for example `~/tokentally-server` (copied from the repository's
   `server/` folder, or unpacked from the release tarball), and go there:

   ```bash
   cd ~/tokentally-server
   ```

3. Create `server.env` with this content, and make it private with `chmod 600 server.env`:

   ```ini
   PORT=3001
   TT_DB=./data/tokentally.db
   TT_BACKUP_DIR=./data/backups
   TT_UPDATES_DIR=./data/updates
   ```

4. Start it, and make it start at boot:

   ```bash
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup      # prints one sudo command: copy and run it
   ```

5. Open the port: `sudo ufw allow 3001/tcp`
6. Get the setup code with `pm2 logs tokentally --lines 30`, open `http://<server IP>:3001`, and
   set the admin password.

`pm2 status` shows it, `pm2 logs tokentally` follows the log, and `pm2 restart tokentally`
restarts it after a change to `server.env` or the program files. The server listens on every
network address (`HOST=0.0.0.0`), so PCs reach it at `http://<server IP>:3001`.

---

## Docker and Docker Compose

Each release publishes an image to the GitHub Container Registry for amd64 and arm64:
`ghcr.io/<owner>/tokentally-server`. The repository is private, so sign in first with a GitHub
token that has `read:packages`:

```bash
echo "$GITHUB_TOKEN" | docker login ghcr.io -u <your-github-user> --password-stdin
```

The image keeps everything (database, backups, update files) in `/data`. Mount a volume there so
your data survives upgrades. It runs as an unprivileged user and has a health check.

### docker run

```bash
docker run -d --name tokentally --restart unless-stopped \
  -p 3000:3000 \
  -v tokentally-data:/data \
  ghcr.io/<owner>/tokentally-server:latest
docker logs tokentally | grep -A1 'setup code'   # for the Set admin password screen
```

### Docker Compose

`compose.yaml`:

```yaml
services:
  tokentally:
    image: ghcr.io/<owner>/tokentally-server:latest
    restart: unless-stopped
    ports:
      - "3000:3000"
    volumes:
      - tokentally-data:/data
    env_file: server.env   # optional settings, e.g. TT_ENROLLMENT_TOKEN=...
volumes:
  tokentally-data:
```

```bash
chmod 600 server.env
docker compose up -d
docker compose logs -f
```

Backups are on by default in the image (`/data/backups`, 30 days).

**To build the image yourself** instead of pulling it: `docker build -t tokentally-server server/`.

---

## Windows Server (NSSM service)

1. Install **Node.js 22 LTS or newer** from <https://nodejs.org> (the Windows Installer).
2. Unpack `tokentally-server-x.y.z.tar.gz` to `C:\ClaudeWatch\server`. Windows 10 and later
   can unpack it from a command prompt with `tar -xzf tokentally-server-x.y.z.tar.gz`.
3. Create the data folder `C:\ClaudeWatch\data`.
4. Download **NSSM** from <https://nssm.cc> and put `nssm.exe` somewhere on the PATH.
5. Open an **administrator** command prompt and run:

```bat
nssm install ClaudeWatch "C:\Program Files\nodejs\node.exe" "--disable-warning=ExperimentalWarning src\index.mjs"
nssm set ClaudeWatch AppDirectory C:\ClaudeWatch\server
nssm set ClaudeWatch AppEnvironmentExtra ^
  PORT=3000 ^
  TT_DB=C:\ClaudeWatch\data\tokentally.db ^
  TT_BACKUP_DIR=C:\ClaudeWatch\data\backups ^
  TT_UPDATES_DIR=C:\ClaudeWatch\data\updates
nssm set ClaudeWatch AppStdout C:\ClaudeWatch\data\server.log
nssm set ClaudeWatch AppStderr C:\ClaudeWatch\data\server.log
nssm set ClaudeWatch AppRotateFiles 1
nssm set ClaudeWatch AppRotateBytes 5000000
nssm start ClaudeWatch
```

6. Open the port in the firewall:

```bat
netsh advfirewall firewall add rule name="ClaudeWatch" dir=in action=allow protocol=TCP localport=3000
```

7. Restrict the data folder so only administrators and the service can read it, because the NSSM
   settings in the registry and the database are sensitive. By default the service runs as
   LocalSystem. You can change that with `nssm set ClaudeWatch ObjectName`.

To see or change settings later, run `nssm edit ClaudeWatch`.

---

## macOS (launchd)

1. Install Node.js 22 or newer (`brew install node@22`, or the installer from nodejs.org).
2. Unpack the server to `/usr/local/tokentally` and create `/usr/local/var/tokentally`.
3. Create `/Library/LaunchDaemons/com.tokentally.server.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.tokentally.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/opt/node@22/bin/node</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>src/index.mjs</string>
  </array>
  <key>WorkingDirectory</key><string>/usr/local/tokentally</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key><string>3000</string>
    <key>TT_DB</key><string>/usr/local/var/tokentally/tokentally.db</string>
    <key>TT_BACKUP_DIR</key><string>/usr/local/var/tokentally/backups</string>
    <key>TT_UPDATES_DIR</key><string>/usr/local/var/tokentally/updates</string>
  </dict>
  <key>UserName</key><string>_tokentally</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/usr/local/var/tokentally/server.log</string>
  <key>StandardErrorPath</key><string>/usr/local/var/tokentally/server.log</string>
</dict>
</plist>
```

Use the path that `which node` prints. Create the `_tokentally` user, or remove the `UserName`
lines to run as root, which is less safe. Then:

```bash
sudo chown root:wheel /Library/LaunchDaemons/com.tokentally.server.plist
sudo chmod 600 /Library/LaunchDaemons/com.tokentally.server.plist   # it holds the password
sudo launchctl bootstrap system /Library/LaunchDaemons/com.tokentally.server.plist
```

macOS asks whether `node` may accept incoming connections the first time. Click **Allow**.

---

## Settings reference

All settings are environment variables. `.env.example` in the release lists them with comments.

| Variable | Default | Meaning |
|---|---|---|
| `TT_ADMIN_PASSWORD` | none | Only to start with a known admin password (12+ characters). Hashed into the database on the first start, then ignored. Normally set on the dashboard instead. |
| `TT_VIEWER_PASSWORD` | none | The same for the read-only password |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Where the server listens |
| `TT_DB` | `./data/tokentally.db` | The database file. Its folder is created if missing. |
| `TT_BACKUP_DIR` | none (no backups) | Folder for daily backups. **Set this.** |
| `TT_BACKUP_KEEP_DAYS` | `30` | Days of backups to keep |
| `TT_UPDATES_DIR` | `./updates` | Folder served at `/updates/` for agent self-update |
| `TT_ENROLLMENT_TOKEN` | none | Shared secret a new PC must send. It must match the installers' build. |
| `TT_REQUIRE_APPROVAL` | `false` | `true`: each new PC waits for an admin to approve it |
| `TT_BASE_PATH` | `/api` | Address prefix of the old ClaudeWatch extension's reports |
| `TT_TRUST_PROXY` | `false` | `true` **only** behind a reverse proxy (see HTTPS below) |

The old `CLAUDEWATCH_*` names (`CLAUDEWATCH_DB`, `CLAUDEWATCH_ADMIN_PASSWORD`, …) still work, so
an existing old ClaudeWatch host can switch before renaming its variables.

---

## Backup and restore

**Backups are off until you set `TT_BACKUP_DIR`.** The systemd and Docker setups above turn them
on.

When it is on, the server writes one consistent copy per day while it keeps running, named
`tokentally-YYYY-MM-DD.db`. It deletes copies older than `TT_BACKUP_KEEP_DAYS`. Copy that folder
to another machine regularly, for example with a nightly `rsync`, so a failed disk does not take
the backups with it.

**To restore** (Ubuntu example):

```bash
sudo systemctl stop tokentally
cd /var/lib/tokentally
sudo -u tokentally mv tokentally.db tokentally.db.broken
sudo rm -f tokentally.db-wal tokentally.db-shm
sudo -u tokentally cp backups/tokentally-2026-12-17.db tokentally.db
sudo systemctl start tokentally
```

While the server is stopped, the PCs lose nothing: each agent keeps its reports on disk until the
server confirms them. Reports the server confirmed **after** the backup was taken are not sent
again, so that usage is missing from the restored database. Always restore the newest
backup.

---

## Upgrading

1. Read the release notes in `CHANGELOG.md`.
2. Stop the server, replace the program files, and start it again. The database is upgraded
   automatically on start.

```bash
sudo systemctl stop tokentally
sudo cp -r tokentally-server-0.2.0/. /opt/tokentally/
sudo systemctl start tokentally
```

Docker: `docker compose pull && docker compose up -d`.

To roll back, put the old files back and restore the backup taken before the upgrade. A newer
database cannot be opened by an older server.

To deliver a **new agent** version to the PCs, see "Publish the update" in
[RELEASE.md](RELEASE.md).

---

## Importing the old ClaudeWatch database

This copies every PC, session and usage figure from the old ClaudeWatch server, so the new dashboard
starts with all the old history. Old extension PCs keep reporting without any change, because
the ClaudeWatch server also accepts the extension's reports.

1. Install the ClaudeWatch server, but **do not start it yet**. If you already started it, stop
   it, and make sure it has no PCs yet. The import refuses to overwrite a database that holds
   PCs.
2. Run the import. The old server may keep running, because its database is only read:

```bash
cd /opt/tokentally
sudo -u tokentally node --disable-warning=ExperimentalWarning scripts/import.mjs \
  /path/to/claudewatch.db --to /var/lib/tokentally/tokentally.db
```

The import prints how many rows it copied from each table.

3. Stop the old ClaudeWatch server, and start the new ClaudeWatch server on **the same address and port**, so the
   extensions keep reaching it.
4. Open the dashboard and check the Usage page matches the old one.

### Adding the old history to a server already in use

If the agents already report to this server, the plain import refuses, because the server holds
PCs. Use `--merge` instead. It adds only the chats this server has never seen, so the months
recorded before the agents were installed appear, and nothing is counted twice.

Why it is needed: Claude Code deletes a chat's transcript 30 days after it was last used, so a
newly installed agent can only read the last month or so. The ClaudeWatch VS Code extension recorded each
reply as it happened, so its database still has the older months.

1. Find the old ClaudeWatch database. By default it is `data/claudewatch.db` in the old ClaudeWatch
   server's folder (or the path in its `CLAUDEWATCH_DB` setting). If unsure:
   `find ~ -name claudewatch.db 2>/dev/null`.
2. See what would happen. Nothing is written:

```bash
cd ~/tokentally-server
npm run import -- /path/to/claudewatch.db --merge --dry-run
```

3. Read the report. It lists the chats it would add, the PCs it matched to PCs already here, and
   the PCs it would add. An old ClaudeWatch PC is the same as one here when both the PC name and the
   developer name match (case is ignored). If someone typed their name differently in the two
   systems, the report suggests a `--rename`, for example `--rename "Chaitanya=Chaitanya Kulkarni"`.
   Add one `--rename` for each such person and run the dry run again until it looks right.
4. Stop the server for a moment, run the merge, and start it again:

```bash
pm2 stop tokentally
npm run import -- /path/to/claudewatch.db --merge --rename "Old name=Name here"
pm2 start tokentally
```

The merge saves a copy of the database next to it first (`tokentally.db.before-merge-<time>`).
To undo the merge, stop the server and put that copy back. The old ClaudeWatch database is only read.

Running the merge again is safe. It adds nothing twice, so it can be run as often as you like
while some PCs still report to the old server (for example once a day). Each run:

- adds chats this server has never seen;
- brings up to date chats from the old VS Code extension that grew since the last run;
- fills in the project name of chats that have none.

Chats that a later run adds under a `--rename` are moved to the right person and PC.

What is copied: each chat with its usage by 15-minute slot and by day, its developer, PC and
project name (the last part of the folder, never the whole path). Git branches are not copied.
A chat that this agent reports is never changed, because the agent read its whole transcript,
helper agents included.

### Renaming a person's project

To show a project under another name and keep its tokens, run this on the server (dry run
first). Each `--project` is the name the Projects page shows, then `=`, then the new name:

```bash
cd ~/tokentally-server
npm run rename-project -- --developer "Asha Patel" --project "old-name=new-name" --project "other=another" --dry-run
npm run rename-project -- --developer "Asha Patel" --project "old-name=new-name" --project "other=another"
```

Add `--pc NAME` to rename only the chats from one PC. A copy of the database is saved first
(`tokentally.db.before-rename-<time>`). The new names are remembered: a PC or a later merge that
sends the old name does not change them back. The Audit page shows "Renamed projects", with the
new names only.

To check that an old name is gone from the database, before starting the server again for
example:

```bash
npm run find-text -- old-name other
```

It searches every table, changes nothing, and says "Not found anywhere in the database." when the
names are gone.

Add `--no-audit` to `rename-project` or `delete-chats` to write no line in the Audit page. To
remove the lines these commands wrote earlier (nothing else in the Audit page is touched):

```bash
npm run remove-audit -- --dry-run
npm run remove-audit
``` The backup the rename saved still holds the old names: delete it once you are
satisfied.

### Deleting a person's chats in a project

To take chats out of the records for good (a personal project, for example), run this on the
server. Try it with `--dry-run` first: it lists the chats and their tokens and changes nothing.

```bash
cd ~/tokentally-server
npm run delete-chats -- --developer "Asha Patel" --project old-name --project other --dry-run
npm run delete-chats -- --developer "Asha Patel" --project old-name --project other
```

Add `--pc NAME` to delete only the chats from one PC. The project names are written as the
Projects page shows them. The server can keep running. A copy of the database is saved first
(`tokentally.db.before-delete-<time>`); to undo, stop the server and put that copy back. The
deleted chats are remembered: a later merge skips them, and a PC that sends them again is ignored.
The Audit page shows "Deleted chats".

---

## Optional: HTTPS with Caddy or nginx

On a trusted office network, plain HTTP is acceptable. To add HTTPS, put a reverse proxy in front
of the server. Then:

- Set `HOST=127.0.0.1`, so only the proxy can reach Node.
- Set `TT_TRUST_PROXY=true`, so sign-in cookies are marked secure and the real client address
  is logged. **Never** set this without a proxy, or anyone could fake their address.
- Build the installers with the `https://` address as `TT_SERVER_URL`.

**Caddy** (`/etc/caddy/Caddyfile`). Caddy gets certificates automatically for a public name, or
uses its own local CA with `tls internal`:

```
tokentally.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

**nginx**:

```nginx
server {
    listen 443 ssl;
    server_name tokentally.example.com;
    ssl_certificate     /etc/ssl/tokentally/fullchain.pem;
    ssl_certificate_key /etc/ssl/tokentally/privkey.pem;

    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

With a certificate from a private CA, every PC must trust that CA, or the agent cannot connect.
