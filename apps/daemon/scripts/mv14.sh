#!/usr/bin/env bash
# Runs the backup-and-restore case of tests/setup-integration.test.ts (MV-14) in a disposable Linux container, for a host
# that is not Linux or has no sqlite3. From the repository root, with the Clot image built:
#
#   docker volume create clots-mv14
#   docker run --rm -v "$PWD:/repo:ro" -v clots-mv14:/var/lib/docker/volumes/clots-mv14/_data \
#     -v /var/run/docker.sock:/var/run/docker.sock node:22-bookworm bash /repo/apps/daemon/scripts/mv14.sh
#   docker volume rm clots-mv14
#
# The container talks to the host's Docker, so the folder it works in is a volume mounted at the path Docker knows it by:
# the backup script's own `docker run -v` then finds it. It makes and removes containers named clot-mvhome and clot-mvwork.
set -euo pipefail

apt-get update -qq
apt-get install -y -qq sqlite3 docker.io >/dev/null

work=/var/lib/docker/volumes/clots-mv14/_data
mkdir -p "$work/repo" "$work/home"
tar -C /repo --exclude=node_modules --exclude=.next --exclude=.next-e2e --exclude=data --exclude=.git --exclude=.env --exclude=.turbo -cf - . | tar -C "$work/repo" -xf -
cd "$work/repo"
corepack enable
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --filter '@clots/daemon...' --reporter=silent
HOME="$work/home" CLOTS_DOCKER_TESTS=1 pnpm --filter @clots/daemon exec vitest run tests/setup-integration.test.ts -t MV-14
