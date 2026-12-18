# Installing the ClaudeWatch agent

The agent is a small program that runs on each developer PC. It reads the usage figures Claude
Code writes on that PC and sends them to the company's ClaudeWatch server. It never reads or sends
prompts, replies or code. [PRIVACY.md](PRIVACY.md) explains exactly what it records. Give that
page to every developer.

The agent has **no tray icon and no window** in daily use. It asks for two names once, right
after it is installed, and then runs in the background and starts with the computer. Removing it,
or switching off its pause hook, needs the **uninstall password** that is built into the
installers (see [RELEASE.md](RELEASE.md)).

- [Before you start](#before-you-start)
- [Ubuntu](#ubuntu)
- [Upgrading from TokenTally](#upgrading-from-tokentally)
- [Windows](#windows)
- [macOS](#macos)
- [First run: the setup window](#first-run-the-setup-window)
- [Command line](#command-line)
- [Uninstalling](#uninstalling)

---

## Before you start

- The **server must already be running** ([DEPLOY-SERVER.md](DEPLOY-SERVER.md)). The installer
  has the server address built in.
- Get the installers from the GitHub release (the repository is private, so you need access):

| PC | File | Who it installs for |
|---|---|---|
| Ubuntu 22.04 or newer | `claudewatch-app_x.y.z_amd64.deb` | The whole machine (admin) |
| Windows 10/11, one person | `claudewatch-app_x.y.z_x64-setup.exe` | The signed-in user, no admin needed |
| Windows 10/11, managed | `claudewatch-app_x.y.z_x64_en-US.msi` | The whole machine (admin) |

- **Claude Code** should already be installed on the PC. If it is installed later, the agent
  notices on its own.
- Tell the developer before you install, and give them [PRIVACY.md](PRIVACY.md). The agent also
  shows a notice the first time it starts.
- **Developers should not be administrators of their PCs.** The uninstall password stops the
  normal ways of removing ClaudeWatch, but an administrator of a PC can always delete program files
  by hand. If that happens, the dashboard shows the PC as silent.

---

## Ubuntu

### Install

```bash
sudo apt install ./claudewatch-app_0.1.0_amd64.deb
```

Use `./` so apt installs the file, not a package from the internet.

The package:

- installs `/usr/bin/tokentally-agent` and the small hook program next to it;
- starts the agent at every login, for every user (`/etc/xdg/autostart/tokentally-agent.desktop`);
- turns on **locked mode** if the installers were built with it (see
  [ADMIN-GUIDE.md](ADMIN-GUIDE.md#locked-mode)).

The developer signs out and in again, or starts **ClaudeWatch** from the app menu. The setup window
opens (see [First run](#first-run-the-setup-window)).

### Headless mode (servers, SSH-only machines)

On a machine with no desktop, run the agent as a **systemd user service**. Run these commands as
the developer, not as root:

```bash
tokentally-agent setup --pc-name build-box-1 --developer "Asha Patel"
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/tokentally.service <<'EOF'
[Unit]
Description=ClaudeWatch agent

[Service]
ExecStart=/usr/bin/tokentally-agent --headless
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now tokentally
sudo loginctl enable-linger "$USER"   # keep it running when nobody is logged in
```

Check it with `systemctl --user status tokentally` and `tokentally-agent status`.

A machine without a desktop usually has no keychain. The agent then keeps its server token in
memory only, and registers again after each restart. This is expected. The server recognises the
PC by its fixed ID, so it does not appear twice.

### Update

Ubuntu PCs do not update themselves, because installing a package needs an administrator. Install
the new `.deb` the same way as the first one: `sudo apt install ./claudewatch-app_x.y.z_amd64.deb`.
The names and history are kept, and no password is asked for an update.

---

## Upgrading from TokenTally

ClaudeWatch was called TokenTally up to version 0.1.3. Install the new version over it; do **not**
uninstall TokenTally first (that asks for the uninstall password and removes each person's setup).

- **Ubuntu:** `sudo apt install ./claudewatch-app_x.y.z_amd64.deb`. The package is now called
  `claude-watch`; it takes over the `token-tally` package, which disappears without asking for the
  password and without touching anyone's setup.
- **Windows `.msi`:** run the new `.msi`. It upgrades TokenTally in place and moves the program to
  `C:\Program Files\ClaudeWatch`.
- **Windows `.exe`:** run the new `.exe`. It takes over the per-user TokenTally install: it removes
  TokenTally's program files, shortcuts and uninstall entry, but not its data, and installs to
  `%LOCALAPPDATA%\ClaudeWatch`.
- PCs that update themselves get the new version the usual way.

Names, history, the pause hook and the server connection are kept: nobody sets anything up again.
Some things keep the old name on purpose, so existing PCs carry on: the programs
(`tokentally-agent`, `tokentally-hook`), the data folder (`~/.local/share/tokentally`,
`%LOCALAPPDATA%\TokenTally`), the keychain entry, the start-at-login entry, and the `TT_` and
`TOKENTALLY_` settings.

---

## Windows

### One PC: the `.exe` installer

Double-click `claudewatch-app_x.y.z_x64-setup.exe`. It installs for the signed-in user only and needs
no admin rights. It installs to `%LOCALAPPDATA%\ClaudeWatch`. Let it start ClaudeWatch at the end
(or start it from the Start menu). The setup window opens.

**SmartScreen:** if Windows says "Windows protected your PC", click **More info**, then
**Run anyway**. This happens because the installer is not code-signed. You can avoid it by
signing the installers (see [RELEASE.md](RELEASE.md)).

The `.exe` installs into the user's own folder. The uninstall password protects its uninstaller,
but the user can delete their own folder by hand. Use the `.msi` where that matters. The `.exe`
also cannot turn on locked mode, because that needs admin rights.

These PCs update themselves, quietly, about every 6 hours once a new version is published.

### Many PCs: the `.msi` (Group Policy, Intune, or by hand)

The `.msi` installs for the whole machine, to `C:\Program Files\ClaudeWatch`, and needs admin
rights. Standard users cannot change or delete it. It:

- starts the agent for **every user** at sign-in (a machine-wide Run entry);
- turns on **locked mode** if the installers were built with it.

Silent install from an administrator prompt:

```bat
msiexec /i claudewatch-app_0.1.0_x64_en-US.msi /qn /l*v "%TEMP%\tokentally-install.log"
```

- **Intune:** add it as a *Line-of-business app* (upload the `.msi`), assign it to the device
  group, and set the install context to *Device*.
- **Group Policy:** put the `.msi` on a share every PC can read. Then add it under
  *Computer Configuration → Policies → Software Settings → Software installation*.

Each person sees the setup window the first time they sign in.

`.msi` installs do not update themselves, because that needs an administrator. Deploy the new
`.msi` the same way as the first one.

---

## macOS

This setup has no Macs, so the release builds no macOS installer.

---

## First run: the setup window

The first time the agent starts for a person, it shows one window with:

1. **The privacy notice.** It says what is recorded and what is never recorded, the same as
   [PRIVACY.md](PRIVACY.md).
2. **PC name.** This is filled in with the computer's name. Use a name the admin will recognise,
   such as `asha-laptop`.
3. **Your name.** This is the person who uses this PC. Use the same spelling on every PC that
   person uses, so their usage adds up under one name.

They click **Agree and start**. The window says "ClaudeWatch is set up" and closes by itself after a
few seconds. From then on there is nothing to see: the agent registers with the server, adds its
pause hook to Claude Code's settings, reports usage within about a minute of each reply, and starts
at every login.

The setup window cannot be closed before it is filled in. If the PC restarts first, it appears
again at the next login.

**Changing the names later** needs the uninstall password, because the developer name decides
whose pause applies:

```bash
tokentally-agent setup --pc-name asha-laptop --developer "Asha Patel"
```

It asks for the password in the terminal.

---

## Command line

The same program has a command line, for support and for servers:

```
tokentally-agent                 run in the background (the normal way)
tokentally-agent --headless      run in this terminal (servers, no desktop)
tokentally-agent setup [--pc-name NAME] [--developer NAME]   changing names needs the password
tokentally-agent status          show what the agent is doing
tokentally-agent sync            collect and send once, then exit
tokentally-agent repair-hook     put the pause hook back in Claude Code's settings
tokentally-agent remove-hook     take it out (password)
tokentally-agent uninstall-user  remove the hook, token, data and autostart (password; uninstallers run it)
tokentally-agent lock            locked mode on (admin)
tokentally-agent unlock          locked mode off (admin)
tokentally-agent --version
```

The commands that need the uninstall password ask for it in the terminal. Scripts can give it in
the environment variable `TOKENTALLY_UNINSTALL_PASSWORD` instead.

Where the program is:

| | |
|---|---|
| Ubuntu | `/usr/bin/tokentally-agent` (on the PATH) |
| Windows `.exe` install | `%LOCALAPPDATA%\ClaudeWatch\tokentally-agent.exe` |
| Windows `.msi` install | `C:\Program Files\ClaudeWatch\tokentally-agent.exe` |

---

## Uninstalling

Uninstalling needs the **uninstall password**. Without it, nothing is removed.

It removes the agent, its pause hook from Claude Code's settings, its saved token, its data folder
and its autostart entry. Claude Code itself, its settings and the sign-in are not touched. Usage
that was already sent stays on the server. An admin can block the PC on the dashboard.

**Ubuntu** (in a terminal, as an administrator):

```bash
sudo apt remove claude-watch
```

It asks `ClaudeWatch uninstall password:`. A wrong password, or none, stops the removal, and the
package stays installed. Removing from a graphical app store fails for the same reason, because
it cannot ask. For a script:

```bash
sudo TOKENTALLY_UNINSTALL_PASSWORD='the-password' apt-get -y remove claude-watch
```

If apt says the package is not found, ask dpkg for the name: `dpkg -S /usr/bin/tokentally-agent`.
The removal cleans up for every user on the PC, and also turns off locked mode.

**Windows**

Go to **Settings → Apps → Installed apps → ClaudeWatch → Uninstall**. A small ClaudeWatch window
asks for the uninstall password. **Cancel**, or closing it, stops the uninstall before anything is
removed. Silent removal:

```bat
:: the .msi, from an administrator prompt
msiexec /x claudewatch-app_0.1.0_x64_en-US.msi /qn UNINSTALLPASSWORD=the-password

:: the per-user .exe
"%LOCALAPPDATA%\ClaudeWatch\uninstall.exe" /S /PASSWORD=the-password
```

The `.msi` uninstall also turns off locked mode.

With the per-user `.exe`, each person's copy is uninstalled separately. With the `.msi`, the
person running the uninstall gets their hook and data removed. **On a PC shared by several
people**, have each of the others run `tokentally-agent remove-hook` (it asks for the password)
before you uninstall. Otherwise their Claude Code settings keep a hook that points to a program
that is gone. Claude Code then shows a hook error before each prompt, or blocks prompts if the
installers were built with `TT_FAIL_CLOSED`.
