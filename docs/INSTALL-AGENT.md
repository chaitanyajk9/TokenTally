# Installing the TokenTally agent

The agent is a small program that runs on each developer PC. It reads the usage figures Claude
Code writes on that PC and sends them to the company's TokenTally server. It never reads or sends
prompts, replies or code. [PRIVACY.md](PRIVACY.md) explains exactly what it records. Give that
page to every developer.

- [Before you start](#before-you-start)
- [Ubuntu](#ubuntu)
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
| Ubuntu 22.04 or newer | `TokenTally_x.y.z_amd64.deb` | The whole machine |
| Windows 10/11, one person | `TokenTally_x.y.z_x64-setup.exe` | The signed-in user, no admin needed |
| Windows 10/11, managed | `TokenTally_x.y.z_x64_en-US.msi` | The whole machine (admin) |
| macOS 11 or newer (Intel and Apple silicon) | `TokenTally_x.y.z_universal.dmg` | The whole machine |

- **Claude Code** should already be installed on the PC. If it is installed later, the agent
  notices on its own.
- Tell the developer before you install, and give them [PRIVACY.md](PRIVACY.md). The agent also
  shows a notice the first time it starts.

---

## Ubuntu

### Install

```bash
sudo apt install ./TokenTally_0.1.0_amd64.deb
```

Use `./` so apt installs the file, not a package from the internet.

The package:

- installs `/usr/bin/tokentally-agent` and the small hook program next to it;
- starts the agent at every login, for every user (`/etc/xdg/autostart/tokentally-agent.desktop`);
- turns on **locked mode** if the installers were built with it (see
  [ADMIN-GUIDE.md](ADMIN-GUIDE.md#locked-mode)).

Sign out and in again, or start **TokenTally** from the app menu. The setup window opens the
first time.

### The tray icon on GNOME

Ubuntu's own desktop shows tray icons through the **AppIndicator extension**. It is on by default
in Ubuntu. If you don't see the icon:

```bash
sudo apt install gnome-shell-extension-appindicator
gnome-extensions enable ubuntu-appindicators@ubuntu.com
```

Then sign out and in. On other desktops (KDE, XFCE, Cinnamon) the tray works without extras.

Even without an icon, the agent still runs and reports. You can check it with
`tokentally-agent status`.

### Headless mode (servers, SSH-only machines)

On a machine with no desktop, run the agent without a window as a **systemd user service**.
Run these commands as the developer, not as root:

```bash
tokentally-agent setup --pc-name build-box-1 --developer "Asha Patel"
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/tokentally.service <<'EOF'
[Unit]
Description=TokenTally agent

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

When a new version is published, the tray menu shows **Install update x.y.z…**. Click it, and
enter your password when Ubuntu asks for administrator rights. You can also install the new `.deb`
the same way as the first one.

---

## Windows

### One PC: the `.exe` installer

Double-click `TokenTally_x.y.z_x64-setup.exe`. It installs for the signed-in user only and needs
no admin rights. It installs to `%LOCALAPPDATA%\TokenTally`. Let it start TokenTally at the end
(or start it from the Start menu). The setup window opens, and once the names are saved the agent
starts at every sign-in.

**SmartScreen:** if Windows says "Windows protected your PC", click **More info**, then
**Run anyway**. This happens because the installer is not code-signed. You can avoid it by
signing the installers (see [RELEASE.md](RELEASE.md)).

The `.exe` installer cannot turn on locked mode, because that needs admin rights. Use the `.msi`
for locked mode.

### Many PCs: the `.msi` (Group Policy, Intune, or by hand)

The `.msi` installs for the whole machine, to `C:\Program Files\TokenTally`, and needs admin
rights. It:

- starts the agent for **every user** at sign-in (a machine-wide Run entry);
- turns on **locked mode** if the installers were built with it.

Silent install from an administrator prompt:

```bat
msiexec /i TokenTally_0.1.0_x64_en-US.msi /qn /l*v "%TEMP%\tokentally-install.log"
```

- **Intune:** add it as a *Line-of-business app* (upload the `.msi`), assign it to the device
  group, and set the install context to *Device*.
- **Group Policy:** put the `.msi` on a share every PC can read. Then add it under
  *Computer Configuration → Policies → Software Settings → Software installation*.

Each person still sees the setup window the first time they sign in. The PC name is filled in;
they type their own name and click **Save**.

### Update

Windows PCs update on their own once a new version is published. The agent checks about every
6 hours, downloads the update, checks its signature, and installs it quietly.

---

## macOS

### Install

1. Open `TokenTally_x.y.z_universal.dmg` and drag **TokenTally** to **Applications**.
2. Open TokenTally from Applications.
3. **Gatekeeper:** if the app is not signed and notarised, macOS refuses to open it the first
   time. To open it anyway:
   - **macOS 15 and newer:** try to open it once. Then go to **System Settings → Privacy &
     Security**, scroll down to the message about TokenTally, click **Open Anyway**, and confirm.
   - **macOS 14 and older:** right-click (or Control-click) the app, choose **Open**, then
     **Open**.

   Signing and notarising the release removes this step (see [RELEASE.md](RELEASE.md)).
4. The setup window opens. Once the names are saved, TokenTally sets itself to start at every
   login. macOS may show a "Background Items Added" notice; that is expected.

The icon appears in the menu bar at the top right.

### Locked mode on macOS

A `.dmg` cannot run an installer script, so locked mode is turned on from the menu: click the
menu-bar icon, choose **Enable locked mode…**, and enter an administrator password. This item is
there only if the installers were built with locked mode.

### Update

Like Windows, macOS PCs update on their own.

---

## First run: the setup window

The first time the agent starts, it shows:

1. **The privacy notice.** It says what is recorded and what is never recorded, the same as
   [PRIVACY.md](PRIVACY.md).
2. **PC name.** This is filled in with the computer's name. Use a name the admin will recognise,
   such as `asha-laptop`.
3. **Developer name.** This is the person who uses this PC. Use the same spelling on every PC that
   person uses, so their usage adds up under one name.

Click **Save**. The agent registers with the server, adds its pause hook to Claude Code's
settings, and starts reporting. The window then shows the status: connected or not, the last
report, tokens recorded today, and whether the Claude Code hook is in place.

Closing the window does **not** stop the agent. It keeps running in the tray. Click the tray
icon, or start TokenTally again, to show the window. **Change names** in the window lets you
correct the names later.

The tray menu:

| Item | What it does |
|---|---|
| Open my dashboard | Opens your own usage on the server in the browser. No password is needed, because the link is for this PC's developer only and expires after 60 seconds. |
| Sync now | Sends the latest figures straight away |
| Repair Claude Code connection | Puts the pause hook back if it was removed |
| Status and privacy… | Shows the window |
| Check for updates / Install update | Only when self-update is configured |

There is no Quit item, because monitoring is company policy. Admins can enable one in the build
with `TT_ALLOW_QUIT`.

---

## Command line

The same program has a command line, for scripts, servers and support:

```
tokentally-agent                 start the tray app (the normal way)
tokentally-agent --headless      run without a window (servers, terminals)
tokentally-agent setup [--pc-name NAME] [--developer NAME]
tokentally-agent status          show what the agent is doing
tokentally-agent sync            collect and send once, then exit
tokentally-agent repair-hook     put the pause hook back in Claude Code's settings
tokentally-agent remove-hook     take it out
tokentally-agent uninstall-user  remove the hook, token, data and autostart (uninstallers)
tokentally-agent lock            locked mode on (admin)
tokentally-agent unlock          locked mode off (admin)
tokentally-agent --version
```

Where the program is:

| | |
|---|---|
| Ubuntu | `/usr/bin/tokentally-agent` (on the PATH) |
| Windows `.exe` install | `%LOCALAPPDATA%\TokenTally\tokentally-agent.exe` |
| Windows `.msi` install | `C:\Program Files\TokenTally\tokentally-agent.exe` |
| macOS | `/Applications/TokenTally.app/Contents/MacOS/tokentally-agent` |

---

## Uninstalling

Uninstalling removes the agent, its pause hook from Claude Code's settings, its saved token, its
data folder and its autostart entry. Claude Code itself, its settings and your sign-in are not
touched. Usage that was already sent stays on the server. An admin can remove the PC on the
dashboard.

**Ubuntu**

```bash
sudo apt remove token-tally
```

If apt says the package is not found, ask dpkg for the name: `dpkg -S /usr/bin/tokentally-agent`.
The removal cleans up for every user on the PC, and also turns off locked mode.

**Windows**

Go to **Settings → Apps → Installed apps → TokenTally → Uninstall**. For the `.msi`, you can
also run `msiexec /x TokenTally_0.1.0_x64_en-US.msi /qn` as admin. The `.msi` uninstall also
turns off locked mode.

With the per-user `.exe`, each person uninstalls their own copy. With the `.msi`, the person
running the uninstall gets their hook and data removed. **On a PC shared by several people**, ask
each of the others to run `tokentally-agent remove-hook` once before you uninstall. Otherwise
their Claude Code settings keep a hook that points to a program that is gone. Claude Code then
shows a hook error before each prompt, or blocks prompts if the installers were built with
`TT_FAIL_CLOSED`.

**macOS**

Dragging the app to the Bin does not run any clean-up, so run these first in Terminal:

```bash
/Applications/TokenTally.app/Contents/MacOS/tokentally-agent uninstall-user
sudo /Applications/TokenTally.app/Contents/MacOS/tokentally-agent unlock   # only if locked mode was on
```

Then quit TokenTally if it is still running (Activity Monitor), and drag
**Applications → TokenTally** to the Bin.
