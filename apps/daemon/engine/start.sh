#!/bin/sh
# The password and the start's ID are new at each start: the daemon puts them in this file before it starts the container.
set -a
. /engine/run/env
set +a
# A working sign-in is used in place of the server's token, which Claude Code would take first. This asks Claude Code and reads no login.
if [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && [ ! -e "$HOME/.claude/.clots-expired" ] && env -u CLAUDE_CODE_OAUTH_TOKEN timeout 20 claude auth status > /dev/null 2>&1; then
  unset CLAUDE_CODE_OAUTH_TOKEN
fi
exec opencode serve --hostname 0.0.0.0 --port 4096
