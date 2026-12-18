# Making a release

A release is built by GitHub Actions when you push a version tag. The workflow builds the
installers for Ubuntu, Windows and macOS, and a server tarball. It attaches them to a **draft**
release, so nothing reaches anyone until you publish it.

- [One-time setup](#one-time-setup)
- [Each release](#each-release)
- [Publish the update to the PCs](#publish-the-update-to-the-pcs)
- [Building locally](#building-locally)

---

## One-time setup

### 1. Keep the repository private

The installers have the server address (and the enrolment token, if you use one) built in. Anyone
who can download a release can read them. Keep the repository, its releases and its container
images **private**.

### 2. Set the repository variables

On GitHub, go to **Settings → Secrets and variables → Actions → Variables**, and add:

| Variable | Required | Example | Meaning |
|---|---|---|---|
| `TT_SERVER_URL` | **yes** | `http://192.168.2.5:3000` | The server address the agents report to. The release fails without it. |
| `TT_UPDATER_PUBKEY` | for self-update | (one long line) | Public key that checks update packages (step 4) |
| `TT_LOCKED_MODE` | no | `false` | `true`: the installers turn on locked mode where they can |
| `TT_LOCKED_HOOKS_ONLY` | no | `false` | `true`: locked mode also turns off developers' own Claude Code hooks |
| `TT_FAIL_CLOSED` | no | `false` | `true`: block prompts when the pause state is unknown |
| `TT_POLICY_MAX_AGE_HOURS` | no | `72` | How long a PC trusts the last pause state it fetched |

[ADMIN-GUIDE.md](ADMIN-GUIDE.md) explains locked mode and fail open or closed. If you are not
sure, leave them unset.

### 3. Set the repository secrets

Under **Settings → Secrets and variables → Actions → Secrets**.

| Secret | Meaning |
|---|---|
| `TT_UNINSTALL_PASSWORD` | **Required.** At least 10 characters. Needed to uninstall TokenTally, remove its pause hook or change the names on a PC (see [ADMIN-GUIDE.md](ADMIN-GUIDE.md#the-uninstall-password)). Only a salted hash of it goes into the installers. The release stops without it. |
| `TT_ENROLLMENT_TOKEN` | Shared secret new PCs send when they register. Set the same value as `TT_ENROLLMENT_TOKEN` on the server. |
| `TAURI_SIGNING_PRIVATE_KEY` | Signs update packages (step 4). Without it, PCs never update themselves. |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password for that key |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY` | Sign the macOS app with a Developer ID certificate (base64 `.p12`) |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Notarise the macOS app (`APPLE_PASSWORD` is an app-specific password) |

Without the Apple secrets, the macOS app works but people must allow it by hand the first time
(see [INSTALL-AGENT.md](INSTALL-AGENT.md#macos)). Windows code signing is not set up. Without it,
SmartScreen warns the first time.

### 4. Create the update key (once)

Self-update needs a key pair. The private key signs each update, and the agent checks the
signature with the public key before installing anything.

```bash
cd agent/ui
npm ci
npx tauri signer generate -w ~/tokentally-update.key
```

It asks for a password. Then:

- Put the **contents** of `~/tokentally-update.key` in the secret `TAURI_SIGNING_PRIVATE_KEY`,
  and the password in `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
- Put the contents of `~/tokentally-update.key.pub` (one line) in the variable
  `TT_UPDATER_PUBKEY`.
- Keep a copy of the private key and its password somewhere safe, such as the company password
  manager. **If you lose it, the PCs already installed can never update themselves again**, and
  you must reinstall them by hand. Never commit it.

---

## Each release

### 1. Set the version in three places

All three must match the tag, or the workflow stops:

- `Cargo.toml` (repository root): `version = "0.2.0"` under `[workspace.package]`
- `agent/src-tauri/tauri.conf.json`: `"version": "0.2.0"`
- `server/package.json`: `"version": "0.2.0"`

Then refresh `Cargo.lock` with `cargo check --workspace`, and add the release to `CHANGELOG.md`.

### 2. Check, commit and tag

```bash
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
(cd server && npm test)
git commit -am "Release 0.2.0"
git tag v0.2.0
git push origin main v0.2.0
```

### 3. Wait for the build

Open **Actions → Release**. It takes about 20–30 minutes. When it is done, **Releases** has a
draft `v0.2.0` with:

| File | What it is |
|---|---|
| `TokenTally_0.2.0_amd64.deb` | Ubuntu installer |
| `TokenTally_0.2.0_x64-setup.exe` | Windows, per user |
| `TokenTally_0.2.0_x64_en-US.msi` | Windows, whole machine |
| `TokenTally_0.2.0_universal.dmg` | macOS |
| `*.sig`, `TokenTally_0.2.0_universal.app.tar.gz` | Update packages and their signatures |
| `latest.json` | The update manifest the agents read |
| `tokentally-server-0.2.0.tar.gz` | The server |
| `SHA256SUMS` | Checksums of everything above |

The **Server image** workflow also pushes `ghcr.io/<owner>/tokentally-server:0.2.0`, `:0.2`
and `:latest`.

### 4. Test before publishing

Install the new version on one PC of each kind, ideally your own:

- The setup window or status shows the new version.
- `tokentally-agent status` says it is connected and the hook is installed.
- Use Claude Code for a minute, run `tokentally-agent sync`, and check the dashboard shows the
  usage.
- Uninstall on a test PC: a wrong password must stop it, the right one must remove it.
- Pause yourself on the **Controls** page, and check Claude Code shows the pause message. Then
  resume.

### 5. Publish

Edit the draft on GitHub and click **Publish release**. Publishing does **not** update any PC
by itself. Updates go out in the next step.

---

## Publish the update to the PCs

The agents fetch updates from **your server**, not from GitHub, because the repository is
private. Copy the release into the server's update folder. On the server host:

```bash
gh auth login        # once, as your own user, with an account that can read the repository
export GH_TOKEN="$(gh auth token)" TT_GITHUB_REPO=<owner>/<repo>
sudo --preserve-env=GH_TOKEN,TT_GITHUB_REPO -u tokentally \
  sh /opt/tokentally/publish-update.sh v0.2.0 /var/lib/tokentally/updates
```

This needs the GitHub CLI (`gh`, <https://cli.github.com>) on the server host. With Docker, run
the script as root on the host and give it the volume's folder, for example
`"$(docker volume inspect -f '{{.Mountpoint}}' tokentally-data)/updates"`. Then make sure the
copied files are readable by the container's user.

The script downloads the release, checks every file against `SHA256SUMS`, copies the files, and
writes `latest.json` last. Then:

- **Windows PCs with the per-user `.exe`** install the update on their own, quietly, within about
  6 hours, and restart the agent.
- **Ubuntu** and **`.msi`** PCs don't update themselves, because that needs an administrator.
  Install the new `.deb` or deploy the new `.msi` the same way as the first one.

Check the **PCs** page over the next day: the version column should move to the new version.

**To stop an update going out**, delete `latest.json` from the update folder. **To roll back**,
publish the older release again with the script. Agents never install a version older than their
own, so PCs already on the bad version need a fixed newer version.

---

## Building locally

For development, or to build an installer without GitHub:

```bash
# Ubuntu build packages, once:
sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev \
  patchelf libdbus-1-dev pkg-config

# The hook program, next to the agent:
cargo build --release -p tokentally-core --bin tokentally-hook
mkdir -p agent/src-tauri/binaries
cp target/release/tokentally-hook \
  agent/src-tauri/binaries/tokentally-hook-$(rustc -vV | sed -n 's/^host: //p')

# The installer:
cd agent/ui && npm ci && npm run build
TT_SERVER_URL=http://192.168.2.5:3000 TAURI_APP_PATH=../src-tauri \
  npm run tauri -- build --bundles deb --config '{"bundle":{"externalBin":["binaries/tokentally-hook"]}}'
```

The `.deb` is in `target/release/bundle/deb/`. A release build without `TT_SERVER_URL` fails on
purpose.
