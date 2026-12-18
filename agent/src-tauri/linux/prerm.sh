#!/bin/sh
# ClaudeWatch .deb pre-removal. On remove or purge (not upgrade):
#
# 1. A build with an uninstall password needs it, or removal stops here (this
#    script fails, so dpkg keeps the package installed). It is asked for on
#    the terminal, or taken from TOKENTALLY_UNINSTALL_PASSWORD:
#      sudo apt remove claude-watch
#      sudo TOKENTALLY_UNINSTALL_PASSWORD='...' apt-get -y remove claude-watch
# 2. Clean up for every person on this PC: the pause hook in Claude Code's
#    settings, the device token in their keyring (when their session is
#    running), the agent's data and any start-at-login entry.
set -e

case "$1" in
  remove|purge|deconfigure) ;;
  *) exit 0 ;;
esac

AGENT=/usr/bin/tokentally-agent
[ -x "$AGENT" ] || exit 0

# Reads the password from the terminal without showing it.
ask_password() {
  ( exec </dev/tty ) 2>/dev/null || return 0
  printf 'ClaudeWatch uninstall password: ' >/dev/tty
  old=$(stty -g </dev/tty 2>/dev/null || true)
  stty -echo </dev/tty 2>/dev/null || true
  IFS= read -r TOKENTALLY_UNINSTALL_PASSWORD </dev/tty || true
  [ -n "$old" ] && stty "$old" </dev/tty 2>/dev/null || true
  printf '\n' >/dev/tty
  export TOKENTALLY_UNINSTALL_PASSWORD
}

if ! "$AGENT" check-uninstall-password --no-prompt >/dev/null 2>&1; then
  [ -n "${TOKENTALLY_UNINSTALL_PASSWORD:-}" ] || ask_password
  if ! "$AGENT" check-uninstall-password --no-prompt; then
    echo "ClaudeWatch was NOT removed: it needs the uninstall password from your administrator." >&2
    echo "Run the removal in a terminal to be asked for it." >&2
    exit 1
  fi
fi

# runuser keeps the environment (not the command line, which anyone can see),
# so each person's uninstall-user gets the password from there.
getent passwd | while IFS=: read -r user _pw uid _gid _gecos home _shell; do
  [ "$uid" -ge 1000 ] 2>/dev/null || [ "$uid" = 0 ] || continue
  [ "$uid" = 65534 ] && continue
  [ -d "$home" ] || continue
  [ -e "$home/.claude" ] || [ -e "$home/.local/share/tokentally" ] || continue
  bus="/run/user/$uid/bus"
  if [ -S "$bus" ]; then
    runuser -u "$user" -- env HOME="$home" DBUS_SESSION_BUS_ADDRESS="unix:path=$bus" \
      "$AGENT" uninstall-user >/dev/null 2>&1 || true
  else
    runuser -u "$user" -- env HOME="$home" \
      "$AGENT" uninstall-user >/dev/null 2>&1 || true
  fi
done

# Locked mode: take ClaudeWatch's managed settings file out (only if it is ours).
"$AGENT" unlock >/dev/null 2>&1 || true

# Stop the background apps that are still running.
pkill -x tokentally-agent 2>/dev/null || true
exit 0
