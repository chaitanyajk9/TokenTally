# ClaudeWatch admin guide

This guide is for the people who run ClaudeWatch: who sign in to the dashboard, pause developers,
and look after the PCs. To set it up, see [DEPLOY-SERVER.md](DEPLOY-SERVER.md) and
[INSTALL-AGENT.md](INSTALL-AGENT.md).

- [Signing in](#signing-in)
- [The dashboard pages](#the-dashboard-pages)
- [What the numbers mean](#what-the-numbers-mean)
- [Pausing and resuming a developer](#pausing-and-resuming-a-developer)
- [Logging a PC out of Claude Code](#logging-a-pc-out-of-claude-code)
- [Approving, blocking and removing PCs](#approving-blocking-and-removing-pcs)
- [PC health](#pc-health)
- [Fail open, fail closed](#fail-open-fail-closed)
- [Locked mode](#locked-mode)
- [The uninstall password](#the-uninstall-password)
- [Moving from the ClaudeWatch VS Code extension](#moving-from-the-claudewatch-vs-code-extension)
- [The audit log](#the-audit-log)

---

## Signing in

Open the server address in a browser, for example `http://192.168.2.5:3000`.

| Password | Can |
|---|---|
| Admin | See everything, pause and resume, log PCs out, approve and block PCs, change the passwords |
| Viewer (optional) | See Live, Usage, Team and Audit, without the controls. Change nothing. |

Developers have no dashboard access and nothing to click on their PCs: the agent runs in the
background with no window after its one-time setup.

### Passwords

**The first time** the dashboard is opened, it shows **Set admin password**. Type the **setup
code** from the server's log (with PM2: `pm2 logs tokentally --lines 30`) and choose a password of
at least 12 characters. The code makes sure only someone who can see the server sets it.

**To change them**, open **Settings** (admins only):

- **Admin password:** type the current one and the new one twice. Anyone else logged in as admin
  is signed out.
- **Viewer password:** turn the viewer login on, change it, or turn it off. Anyone logged in with
  the old viewer password is signed out.

Passwords are stored only as salted scrypt hashes, never as text, so nobody can read them from the
database. Every change is in the audit log.

**Forgot the admin password?** On the server, in the server folder, run
`npm run reset-password`. It removes the admin password and signs everyone out; the dashboard then
shows the Set admin password screen again, with a new setup code in the server's log. Usage data
and the viewer password are not touched.

---

## The dashboard pages

| Page | What it shows |
|---|---|
| **Live** | Who is using Claude Code today, in which project (the git repository's name), and whether each session is working or idle |
| **Usage** | Tokens recorded per developer by week (Tuesday to Monday), month or all time, a ranking, and usage by model |
| **Team** | One card per developer: whether they are working now, tokens today, this week and all time, and whether they are paused. Under it, each of their PCs with its health (see [PC health](#pc-health)), tokens and sessions. Admins also get the controls here: **Pause** and **Resume** per developer; **Approve**, **Block**, **Unblock** and **Log out** per PC. Viewers see the page without the controls. Search by name, or show only who is working now, who needs attention, or who is paused. |
| **Audit** | Every admin action and its result |
| **Settings** (admin) | Change the admin password; turn the viewer login on, change it or turn it off |

ClaudeWatch records the name of the project each chat works in (the git repository's folder
name, shown on the Live page), but not folder paths or git branches.

---

## What the numbers mean

ClaudeWatch shows **tokens recorded**: the token counts Claude Code wrote on each PC, added up.
It is **not** your plan's quota or limit. Anthropic does not publish how quota is worked out,
and it may count things differently. Use ClaudeWatch to compare people, PCs and weeks with
each other, not to predict when a limit will be reached.

The four token types are:

| Type | Meaning |
|---|---|
| Input | New text sent to the model |
| Output | Text the model wrote |
| Cache write | Context stored for reuse |
| Cache read | Stored context reused. Usually the biggest number, and much cheaper than input. |

Work done by Claude Code's helper agents (subagents) counts under the chat that started them.

---

## Pausing and resuming a developer

A pause stops one developer sending **new prompts** to Claude Code, on every PC they use.

1. Open **Team**.
2. Find the developer, optionally type a message (up to 300 characters), and click **Pause**.
3. Confirm.

Within about a minute, each of their PCs picks up the pause. When they next send a prompt, Claude
Code refuses it and shows:

> Paused by your manager. *your message*

A reply that is already being written finishes, and nothing else on the PC changes. To lift the
pause, click **Resume**. That also takes effect within about a minute.

**Things to know:**

- The pause is per **developer name**, so it covers every PC registered under that name.
  Spelling counts, but upper and lower case don't.
- It works only on PCs running the **ClaudeWatch agent**. PCs that still run the old ClaudeWatch
  extension cannot be paused. The Team page marks them.
- If a PC is switched off, it picks up the pause when it next starts.
- The pause works through a hook in Claude Code's settings. A developer could remove it, but
  the agent puts it back within a minute, and the Team page shows "Pause hook was removed and put
  back". [Locked mode](#locked-mode) stops this entirely.
- A reply that is already running when you pause finishes; the pause blocks the next prompt.
- The Team page shows whether the pause holds, not only that you set it. The banner says
  "Claude Code is paused on all their PCs" only when every PC has reported it paused and no
  usage was recorded after it. Each PC shows its own state under **Pause hook**: *Paused here*,
  *Pause sent, waiting for the PC*, *Pause not delivered yet* (the PC has not reported since:
  switched off, or the agent is not running), *Pause not applied*, or *Still used while paused*.
- *Still used while paused* means a reply was recorded on that PC more than 5 minutes after the
  pause. Check on that PC that the agent is running (`tokentally-agent status`), that the hook
  is in place, and restart Claude Code there: a Claude Code window opened before the agent was
  installed may not have the hook yet.

---

## Logging a PC out of Claude Code

This signs Claude Code out on one PC. Use it when a PC changes hands, a laptop is lost, or
someone leaves.

1. Open **Team**, find the PC under its developer, and click **Log out**. Confirm.
2. The button changes to "Log out waiting", then "Logging out…".
3. The result appears on the **Audit** page, and under the PC: "Last log out …: done" or
   "failed".

On the PC, the agent runs Claude Code's own `claude auth logout`, and then deletes Claude Code's
saved sign-in (`~/.claude/.credentials.json`, or the macOS Keychain item). The developer must
sign in to Claude Code again to use it. ClaudeWatch keeps running.

ClaudeWatch **never** reads, copies or sends anyone's Claude sign-in. It can only delete it on that
PC, when you ask. If the PC is switched off, the log out happens when it next starts.

A log out does not stop someone signing in again. To keep someone out, **pause** them as well.

---

## Approving, blocking and removing PCs

**New PCs** join on their own when the agent is installed. If the server runs with
`TT_REQUIRE_APPROVAL=true`, a new PC shows "Waiting for approval" on **Team** instead. Click
**Approve** or **Block**. If the installers were built with an enrolment token, only they can
register at all.

**Block** stops a PC reporting usage. Its usage so far is kept. A blocked PC cannot register
again until you click **Unblock**.

PCs are never removed from the dashboard, so usage history is never lost. Block a retired PC to
stop it reporting and to keep it from being flagged.

---

## PC health

The **Team** page shows every PC under its developer. A PC with a problem has a red row, with
the problem written under it, and its developer's card has a red edge. **Needs attention**
shows only those, and PCs waiting for approval. The problems are:

| Problem | What to do |
|---|---|
| Silent for N working days / Never reported | The PC is off, the agent is not running, or it can't reach the server. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md#a-pc-is-offline-or-silent). |
| Pause hook removed | Someone removed the hook and the agent could not put it back. Ask them to run `tokentally-agent repair-hook`, or use locked mode. |
| Pause hook could not be installed | The agent cannot write Claude Code's settings file, usually because the file is broken. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md#hook-removed-or-could-not-be-installed). |
| N events lost (queue full) | The PC was offline so long that its backlog filled up, and the oldest reports were dropped. |
| N events waiting to be sent | The PC is collecting but cannot send. Check its connection to the server. |
| Paused, but this PC runs the old extension | Install the ClaudeWatch agent on that PC. |
| Pause / Resume not applied on this PC | The PC reported in but did not pick up the change. Check its version, and that it can reach the server. |
| Paused, but Claude Code was still used on this PC after the pause | The pause is not working there. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md#a-pause-is-not-applied-or-someone-is-blocked-by-mistake). |
| Last log out failed | The detail is on the Audit page. Try again, or sign out by hand on the PC. |

Warnings (yellow) need no action: "Waiting for approval", "Pause hook was removed and put
back", and "Pause not delivered yet" (it arrives when the PC next reports; if the PC is on and
in use, check that the agent is running).

---

## Fail open, fail closed

The pause depends on each PC knowing whether its developer is paused. A PC asks the server every
30 seconds and remembers the answer. If the PC cannot reach the server:

- **Fail open** (the default): the PC keeps using the last answer for up to 72 hours
  (`TT_POLICY_MAX_AGE_HOURS`), then lets prompts through. Someone working offline is never
  blocked by mistake. Someone paused stays paused for those 72 hours.
- **Fail closed** (`TT_FAIL_CLOSED=true` at build time): when the answer is missing or too old,
  prompts are blocked until the PC reaches the server again. This is safer for control, but a
  server outage then stops everyone.

Both settings are built into the installers (see [RELEASE.md](RELEASE.md)).

---

## Locked mode

Normally the pause hook lives in each developer's own Claude Code settings, where they can edit
it. **Locked mode** puts it in Claude Code's **managed settings** instead. That is a system file
only an administrator can change, and Claude Code always obeys it.

| PC | How locked mode is turned on |
|---|---|
| Ubuntu `.deb` | Automatically on install, if built with `TT_LOCKED_MODE=true` |
| Windows `.msi` | Automatically on install, if built with `TT_LOCKED_MODE=true` |
| Windows `.exe` | Not possible: it installs without admin rights |
| Any, by hand | `sudo tokentally-agent lock` (Windows: an administrator prompt) |

When locked, the Team page shows the hook as "locked". Uninstalling the `.deb` or `.msi` turns
locked mode off.

`TT_LOCKED_HOOKS_ONLY=true` goes further. It also turns off every hook and plugin hook the
developers set up themselves. Only use it if your company policy requires it, and tell the
developers first.

---

## The uninstall password

The installers have an **uninstall password** built in (the `TT_UNINSTALL_PASSWORD` secret, see
[RELEASE.md](RELEASE.md)). Only a salted hash of it is inside the program. It is needed to:

- uninstall ClaudeWatch: `apt remove` on Ubuntu, and **Uninstall** in Windows settings, for both
  the `.exe` and the `.msi` (see [INSTALL-AGENT.md](INSTALL-AGENT.md#uninstalling));
- take the pause hook out (`tokentally-agent remove-hook`);
- change the PC or developer name after setup. Otherwise a paused developer could rename
  themselves to get around the pause.

Updates never ask for it.

Keep it in the company password manager, and give it only to the people who install and remove
PCs. To change it, change the secret and make a new release. PCs keep the old password until they
get the new version.

**What it can't do:** an administrator of a PC can always delete program files by hand, and a
person can delete their own folder under the per-user Windows `.exe`. The protection is only as
strong as the PC's user accounts, so developers should be standard users. If ClaudeWatch is removed
anyway, the PC stops reporting and the **Team** page shows it as silent after two working days.

---

## Moving from the ClaudeWatch VS Code extension

The ClaudeWatch app replaces the ClaudeWatch VS Code extension. The old extensions keep working against
the ClaudeWatch server, so you can switch one PC at a time.

1. **Move the server.** Import the old database and run ClaudeWatch on the same address and port
   (see [DEPLOY-SERVER.md](DEPLOY-SERVER.md#importing-the-old-claudewatch-database)). Nothing
   changes on the PCs, and all old history is kept.
2. **Install the agent** on each PC (see [INSTALL-AGENT.md](INSTALL-AGENT.md)). Use the same
   developer name as before, so their history lines up.
3. **Nothing is counted twice.** While both run on one PC, the agent takes over each chat from the
   extension, and the extension's figures for that chat are replaced by the agent's. This works
   when both report the same computer name, which they do on the same PC. The agent's figures
   also include helper-agent (subagent) usage, so a developer's totals can go up slightly after
   the switch. That is the more accurate number.
4. **Remove the extension** from VS Code on that PC when you are ready. Until then it is
   harmless.
5. On the **Team** page, the System column shows which PCs still run the old extension. The old
   extension PC entries stop reporting and become silent. Block them once the agent is
   reporting, so they stop being flagged.

**Old history missing after installing the agent?** Claude Code keeps a chat's transcript for 30
days, so an agent installed on a PC that had the ClaudeWatch VS Code extension only finds the last month. If the server
was not moved with the plain import, add the older months with the merge (see
[DEPLOY-SERVER.md](DEPLOY-SERVER.md#adding-the-old-history-to-a-server-already-in-use)).

---

## The audit log

The **Audit** page records every admin action: sign-ins, pauses and resumes, log outs and their
results, approvals, blocks, removals and refused registrations. It shows the time, who did it
(admin, viewer, or the PC), the action, the target and the result. Entries cannot be edited or
deleted from the dashboard.
