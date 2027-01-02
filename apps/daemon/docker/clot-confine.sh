#!/bin/sh
# Runs a worker's command so that it, and everything it starts, can change nothing in the Clot's main checkout:
#   sh clot-confine.sh COMMAND [ARGUMENT…]
#   sh clot-confine.sh --check      whether the kernel can do it
# The kernel's Landlock holds it to that, whatever program does the writing. Landlock only knows what is allowed, so every
# other folder is named. The checkout's .git is among them: a worktree's commits are written there. So this keeps a worker's
# work out of the checkout's files; it is no wall against a hostile one, which could leave a git hook for the next git command
# (that runs as the same user, with the token the worker has too).
REPO=/workspace/repo
FILE=write-file,truncate
ALL=$FILE,remove-dir,remove-file,make-char,make-dir,make-reg,make-sock,make-fifo,make-block,make-sym,refer

if ! setpriv --no-new-privs --landlock-access "fs:$ALL" true 2>/dev/null; then
  [ "$1" = --check ] && exit 1
  # An older kernel: the worker runs as it did before, and the daemon's log says so.
  exec "$@"
fi
[ "$1" = --check ] && exit 0
[ -d "$REPO" ] || exec "$@"

# Puts each rule before the command, which stays the last of the arguments.
set -- -- "$@"
for place in /* /workspace/* /workspace/.[!.]* "$REPO/.git"; do
  # A link could lead into the checkout; where it leads is named by itself.
  [ -L "$place" ] && continue
  case $place in /workspace | "$REPO") continue ;; esac
  if [ -d "$place" ]; then set -- --landlock-rule "path-beneath:$ALL:$place" "$@"
  elif [ -f "$place" ]; then set -- --landlock-rule "path-beneath:$FILE:$place" "$@"; fi
done
exec setpriv --no-new-privs --landlock-access "fs:$ALL" "$@"
