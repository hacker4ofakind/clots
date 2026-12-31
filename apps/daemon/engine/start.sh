#!/bin/sh
# The password and the start's ID are new at each start: the daemon puts them in this file before it starts the container.
set -a
. /engine/run/env
set +a
exec opencode serve --hostname 0.0.0.0 --port 4096
