#!/usr/bin/env bash
# One backup archive in ~/clots-backups, named by date; keeps the 7 newest. Run as the clots user.
set -euo pipefail
umask 077

IMAGE=clots-clot:dev
ENGINE_IMAGE=clots-engine:dev
KEEP=7
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [ ! -f data/clots.db ]; then
  echo "No data/clots.db yet; nothing to back up."
  exit 0
fi

dest=$HOME/clots-backups
mkdir -p "$dest"
today=$(date +%F)
work=$(mktemp -d "$dest/.work.XXXXXX")
trap 'rm -rf "$work" "$dest/.$today.tar.gz.part"' EXIT

# A change that moves something between the database, the memory volumes and the data folders must not be caught half-way: the
# daemon counts such moves and marks the ones under way. A copy that overlaps one is thrown away and made again.
moves() {
  sqlite3 data/clots.db "SELECT coalesce((SELECT value FROM state WHERE key = 'setup:moving'), ''), coalesce((SELECT value FROM state WHERE key = 'setup:moves'), '0')"
}

# The engine's database, when a Clot runs on it: before the daemon's, which may then name a session the copy lacks but never the other way
# round. Its logins are taken out inside the engine's container, so none is ever in a file here.
copy_engine() {
  grep -qx clots-engine-data <<< "$(docker volume ls --format '{{.Name}}')" || return 0
  if [ "$(docker inspect -f '{{.State.Running}}' clots-engine 2>/dev/null || true)" = true ]; then
    docker exec clots-engine node /opt/clots/backup.mjs > "$work/engine.db"
  elif docker image inspect "$ENGINE_IMAGE" >/dev/null 2>&1; then
    docker run --rm --network none -v clots-engine-data:/engine/data "$ENGINE_IMAGE" node /opt/clots/backup.mjs > "$work/engine.db"
  else
    echo "The engine's volume is there but its image is not: its sessions are not in this backup." >&2
  fi
}

copy_all() {
  copy_engine
  # The online backup API: consistent while the daemon runs in WAL mode.
  sqlite3 data/clots.db ".backup '$work/clots.db'"
  # Only the copy is marked, never the live database. The daemon that first opens a restored copy sees it, and holds back every
  # project change that was approved and unfinished: the copy cannot say what was published, cancelled or declined after it was made.
  sqlite3 "$work/clots.db" "INSERT OR REPLACE INTO state (key, value) VALUES ('project:restored', '1')"

  if [ -d rulebook ]; then cp -a rulebook "$work/rulebook"; fi

  # The icons the user uploaded for their Clots (the conversation itself is in the database above).
  if [ -d data/icons ]; then cp -a data/icons "$work/icons"; fi

  # The Clapboards the Clots published (every kept version) and the files they handed over. The image cache is not kept: it refills itself.
  if [ -d data/clapboards ]; then cp -a data/clapboards "$work/clapboards"; fi
  if [ -d data/files ]; then cp -a data/files "$work/files"; fi

  # The skills the user taught (per Clot and for every Clot).
  if [ -d data/skills ]; then cp -a data/skills "$work/skills"; fi

  # What was imported from the user's Claude Code setup: the plugin copies, updates waiting for a yes, and project memories not yet written into their Clot.
  if [ -d data/plugins ]; then cp -a data/plugins "$work/plugins"; fi
  if [ -d data/plugins-held ]; then cp -a data/plugins-held "$work/plugins-held"; fi
  if [ -d data/import/memory ]; then mkdir -p "$work/import" && cp -a data/import/memory "$work/import/memory"; fi

  # The configuration is gitignored and the Clots edit it, so it is kept too. It names .env keys and holds no secret; .env itself is not backed up here.
  if [ -f clots.config.json ]; then cp -a clots.config.json "$work/clots.config.json"; fi

  # Each Clot's home volume holds its session transcripts, and its memory volume (root's) its memory. The work volumes are left out:
  # they are clones GitHub already holds. So is the Claude sign-in's volume (clots-claude-home): its refresh
  # token is replaced several times a day, so a backed-up one is dead. Sign in again after a restore.
  # A Clot's .credentials.json (its short-lived copy of the sign-in) is mode 600 and owned by the
  # container's user, so the volume is read as root, and the archive is handed back to this user.
  # The npm and tool caches are left out too: they refill themselves and one npm install made a
  # home tar ten times bigger. A running Clot can write while tar reads; GNU tar then exits 1
  # ("file changed as we read it") with a usable archive, so only an exit above 1 fails the run.
  uid=$(id -u)
  gid=$(id -g)
  # A failing `docker volume ls` stops the script (set -e) instead of looking like "no volumes".
  all_volumes=$(docker volume ls --format '{{.Name}}')
  while read -r vol; do
    [ -n "$vol" ] || continue
    docker run --rm -v "$vol:/v:ro" -v "$work:/out" --user 0 --entrypoint sh "$IMAGE" \
      -c "tar cf /out/$vol.tar --exclude=./.npm --exclude=./.cache -C /v .; rc=\$?; [ \$rc -le 1 ] && chown $uid:$gid /out/$vol.tar"
  done < <(grep -E '^clot-.*-(home|memory)$' <<< "$all_volumes" || true)
}

for attempt in 1 2 3 4 5; do
  before=$(moves)
  if [[ $before == "|"* ]]; then
    copy_all
    [ "$(moves)" = "$before" ] && break
    echo "A change moved something while it was being copied; copying again."
    rm -rf "${work:?}"/*
  fi
  if [ "$attempt" = 5 ]; then
    echo "Changes kept moving things, so no new backup was written; the last one is kept." >&2
    exit 1
  fi
  sleep "${BACKUP_RETRY_SECONDS:-20}"
done

# Write under a temp name, then rename, so a failed run never leaves a half archive.
tar czf "$dest/.$today.tar.gz.part" -C "$work" .
mv -f "$dest/.$today.tar.gz.part" "$dest/$today.tar.gz"
echo "Wrote $dest/$today.tar.gz"

shopt -s nullglob
archives=("$dest"/????-??-??.tar.gz)
extra=$(( ${#archives[@]} - KEEP ))
if [ "$extra" -gt 0 ]; then
  rm -f -- "${archives[@]:0:extra}"
  echo "Removed $extra old archive(s)."
fi
