#!/bin/sh
# TokenTally .deb pre-removal. On remove or purge (not upgrade), clean up for
# every person on this PC: the pause hook in Claude Code's settings, the
# device token in their keyring (when their session is running), the agent's
# data and any start-at-login entry.
set -e

case "$1" in
  remove|purge|deconfigure) ;;
  *) exit 0 ;;
esac

AGENT=/usr/bin/tokentally-agent
[ -x "$AGENT" ] || exit 0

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
    runuser -u "$user" -- env HOME="$home" "$AGENT" uninstall-user >/dev/null 2>&1 || true
  fi
done

# Locked mode: take TokenTally's managed settings file out (only if it is ours).
"$AGENT" unlock >/dev/null 2>&1 || true

# Stop the tray apps that are still running.
pkill -x tokentally-agent 2>/dev/null || true
exit 0
