# TokenTally and your privacy

This page is for developers whose PC runs TokenTally. It says exactly what
TokenTally records, what it never touches, and what your company can do with
it.

## What TokenTally is

TokenTally is a small program that runs in the background on your PC. It
shows this notice once, when it is set up, and has no window after that. It
reads **numbers about your Claude Code usage** and sends them to your company's own TokenTally server. Your
manager sees them there on a dashboard.

TokenTally is company software. It starts with your computer, and only your
company's administrator can remove it or switch off its pause: that needs an
uninstall password.

It works only with **Claude Code**: the command-line tool and its editor
extensions. It does not look at claude.ai, the Claude desktop app, your
browser, or any other AI tool. It does not intercept network traffic and
installs no certificates.

## What is recorded

For each reply Claude Code receives, only:

| Field | Example |
| --- | --- |
| Token counts by type: input, output, cache write, cache read | `input 1,204 · output 380 · cache read 41,900` |
| Number of replies | `12` |
| Model name | `claude-opus-4-7` |
| When it happened, in 15-minute blocks | `2026-12-18 10:15–10:30` |
| The chat (session) ID | `3f2c…` (a random ID Claude Code makes) |
| Claude Code's version | `2.1.346` |

About the PC:

- the PC name and your name, as entered at setup
- the operating system and its version
- the TokenTally version
- whether Claude Code is logged in (yes or no only, see below)
- whether the pause hook is in place
- how many usage reports are waiting to be sent

It also records whether a chat is active, idle or ended, worked out from the
times above.

## What is never recorded

- **Your prompts**: what you type to Claude.
- **Claude's replies**: text, code, explanations.
- **Your code and files**: their contents and names.
- **Which project you work on**: no folder name or path, and no git branch.
  (Servers that ran an earlier version kept project folder names and
  branches; version 0.1.2 of the server deletes them.)
- **Tool use**: commands Claude ran, files it read or edited, search
  results, and anything a tool returned.
- **Chat titles and summaries.**
- **Your Claude login.** TokenTally never opens, reads, copies or sends it.
  For "logged in yes/no" it checks only whether the credential is there.
- Anything outside Claude Code.

TokenTally's reader is built so that it only ever picks the fields in the
first table out of Claude Code's files; everything else on a line is skipped
unread. An automated test feeds it transcripts full of secret-looking text
and checks that none of it reaches the data sent to the server, the agent's
own files, or the server's data export.

## Where the data goes

Only to your company's TokenTally server, at the address built into the
installer. Nothing goes to the makers of TokenTally or to any other company.
On your PC, TokenTally keeps:

- its state and a queue of reports not yet sent, in
  - Ubuntu: `~/.local/share/tokentally`
  - Windows: `%LOCALAPPDATA%\TokenTally`
  - macOS: `~/Library/Application Support/TokenTally`
- a device token proving to the server that reports come from this PC, in
  your system keychain (GNOME Keyring, Windows Credential Manager or the
  macOS Keychain), never in a plain file.

## What your company can do

| Action | What happens on your PC |
| --- | --- |
| See your usage | Your manager sees the figures above, per day, PC and chat. Ask your manager if you want to see your own. |
| **Pause** you | Claude Code shows "Paused by your manager." and the manager's message instead of sending new prompts, on all your PCs, within about a minute. Nothing else is blocked. |
| **Resume** you | Claude Code works again within about a minute. |
| **Log out** a PC | TokenTally runs `claude auth logout` on that PC, and deletes the saved Claude Code login if one is left. You log in again to continue. The login is deleted, never read or sent. |
| Remove a PC | The PC and its recorded usage are deleted from the server. |

Every pause, resume and log out is written to an audit log, with who did it
and when.

### How the pause works

TokenTally adds one entry to Claude Code's `settings.json`: a
`UserPromptSubmit` hook. Before each prompt, Claude Code runs a small
TokenTally program. That program:

- **does not read your prompt.** Claude Code passes the prompt to it, and it
  ignores it;
- reads one small file, `policy.json`, which says whether you are paused;
- answers within milliseconds, without using the network.

If TokenTally has not heard from the server for a long time (72 hours by
default), the hook lets prompts through. This is called "fail open", and it
means an outage never stops you working. Your company can build TokenTally
to "fail closed" instead. All your other settings and hooks are left
untouched.

If you remove the entry, TokenTally puts it back within a minute and the
dashboard records that it was removed. In **locked mode**, which some
companies use, the hook is in Claude Code's managed (system) settings, where
it cannot be removed.

## What the numbers mean

The figures are **tokens recorded** from Claude Code on your PCs. They are
not your Claude plan's usage limit or what is left of it. Most tokens in a
long chat are *cache reads*: Claude re-reads the conversation for every
reply. So a long chat counts many tokens per reply, even when the replies
are short.

## Seeing what TokenTally is doing

- In a terminal, `tokentally-agent status` shows the status ("Recording",
  "Paused by manager", "Can't reach server"), today's tokens and the last
  report.
- This page, and the notice shown when TokenTally was set up, list what is
  recorded.
- The log (counts and errors only, never content) is in the `logs` folder
  of the data folder listed above.

Questions about how your company uses this data go to your manager. The
company decides who can see the dashboard.
