#!/bin/sh
# ClaudeWatch .deb post-installation. In a build made with TT_LOCKED_MODE=true,
# put the pause hook into Claude Code's managed settings
# (/etc/claude-code/managed-settings.d/tokentally.json), where developers
# cannot remove it. Other builds do nothing here.
set -e

case "$1" in
  configure) ;;
  *) exit 0 ;;
esac

if [ -x /usr/bin/tokentally-agent ]; then
  /usr/bin/tokentally-agent lock --if-built-locked || \
    echo "ClaudeWatch: could not turn on locked mode; the pause hook stays in each person's settings." >&2
fi
exit 0
