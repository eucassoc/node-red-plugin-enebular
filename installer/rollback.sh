#!/usr/bin/env bash
# enebular-plugin rollback: puts back the original agent Node-RED runtime from the oldest installer backup.
# Run on the device as the agent run user (it must own node-red/), for example:
#   sudo -u enebular bash rollback.sh                 # agent root /home/enebular/enebular-runtime-agent
#   sudo -u enebular AGENT_ROOT=/path bash rollback.sh
# then restart the agent (sudo systemctl restart enebular-agent-<user>).
# Nothing is deleted: the live runtime is moved aside into node-red/.enebular-rolledback-<time>-<pid>/.
# Idempotent: it refuses unless the live runtime is the plugin's (node-red/package.json depends on
# @eucassoc/node-red-plugin-enebular, or node-red-plugin-enebular from before the rename), and the backup it used is renamed to node-red/.enebular-restored-<time>-<pid>/
# so a second run never picks it (or the next backup) again.
set -euo pipefail

say() { echo "[enebular-plugin] $*"; }
STEP="init"
NR=""
ASIDE=""
on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    # A failure after the live runtime was moved aside: put it back so the agent always has a node_modules.
    if [ -n "$ASIDE" ] && [ ! -e "$NR/node_modules" ] && [ -d "$ASIDE/node_modules" ]; then mv "$ASIDE/node_modules" "$NR/node_modules" || true; fi
    say "rollback-fail $STEP"
  fi
  exit "$rc"
}
trap on_exit EXIT

STEP="agent root not found"
ROOT="${AGENT_ROOT:-/home/enebular/enebular-runtime-agent}"
NR="$ROOT/node-red"
CFG="$NR/.node-red-config"
[ -f "$NR/package.json" ] || exit 1

STEP="node-red not writable by $(id -un 2>/dev/null || echo "uid $(id -u)")"
for p in "$NR" "$NR/node_modules" "$NR/package.json" "$NR/package-lock.json" "$CFG" "$CFG/settings.js"; do
  if [ -e "$p" ] && [ ! -w "$p" ]; then exit 1; fi
done

STEP="not a plugin runtime"
grep -qE '"(@eucassoc/)?node-red-plugin-enebular"[[:space:]]*:' "$NR/package.json" || exit 1

# The oldest backup that CONTAINS node_modules and package.json. Backups made by failed or retried runs can lack
# node_modules (the run stopped before the swap); names sort by time (.enebular-backup-YYYYMMDD-HHMMSS-pid).
STEP="no backup with node_modules"
B=""
for d in "$NR"/.enebular-backup-*; do
  [ -d "$d" ] || continue
  if [ -d "$d/node_modules" ] && [ -f "$d/package.json" ]; then B="$d"; break; fi
done
[ -n "$B" ] || exit 1
say "rollback from $(basename "$B")"

# Move the live runtime aside first (never rm).
STEP="move aside"
ASIDE="$NR/.enebular-rolledback-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$ASIDE"
for f in package.json package-lock.json; do
  if [ -f "$NR/$f" ]; then cp -p "$NR/$f" "$ASIDE/$f"; fi
done
if [ -f "$CFG/settings.js" ]; then cp -p "$CFG/settings.js" "$ASIDE/settings.js"; fi
if [ -e "$NR/node_modules" ]; then mv "$NR/node_modules" "$ASIDE/node_modules"; fi

STEP="restore"
mv "$B/node_modules" "$NR/node_modules"
cp -p "$B/package.json" "$NR/package.json"
if [ -f "$B/package-lock.json" ]; then cp -p "$B/package-lock.json" "$NR/package-lock.json"; else rm -f "$NR/package-lock.json"; fi
if [ -f "$B/settings.js" ]; then
  mkdir -p "$CFG"
  cp -p "$B/settings.js" "$CFG/settings.js"
else
  rm -f "$CFG/settings.js" # did not exist originally (the current one is kept in $ASIDE)
fi

STEP="mark backup used"
USED="$NR/.enebular-restored-$(date +%Y%m%d-%H%M%S)-$$"
mv "$B" "$USED"

STEP="finish"
say "rollback-ok $(basename "$B") (previous runtime kept in $(basename "$ASIDE"); used backup renamed to $(basename "$USED"))"
