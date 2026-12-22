#!/usr/bin/env bash
# enebular-plugin installer: self-extracting. The base64 tarball of @eucassoc/node-red-plugin-enebular follows the __PAYLOAD__ line.
# Delivered as an enebular file asset with exec; the agent runs it with cwd=<assets>/<destPath>/ and logs stdout/stderr.
set -euo pipefail

say() { echo "[enebular-plugin] $*"; }

STEP="init"
NR=""
BACKUP=""
STAGING=""
MOVED_NM=0     # original node_modules was moved into the backup
INSTALLED_NM=0 # staging node_modules was moved into place
FINISHED=0

rollback() {
  [ -n "$BACKUP" ] && [ -d "$BACKUP" ] || return 0
  if [ "$INSTALLED_NM" = 1 ]; then rm -rf "$NR/node_modules" || true; fi
  if [ "$MOVED_NM" = 1 ] && [ -d "$BACKUP/node_modules" ]; then mv "$BACKUP/node_modules" "$NR/node_modules" || true; fi
  # Restore what existed; remove what the install created (files that did not exist originally).
  for f in package.json package-lock.json; do
    if [ -f "$BACKUP/$f" ]; then cp -p "$BACKUP/$f" "$NR/$f" || true; else rm -f "$NR/$f" || true; fi
  done
  rm -rf "$NR/.node-red-config/settings.js" || true
  if [ -f "$BACKUP/settings.js" ]; then cp -p "$BACKUP/settings.js" "$NR/.node-red-config/settings.js" || true; fi
}

on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$FINISHED" = 0 ]; then
    rollback
    [ -n "$STAGING" ] && rm -rf "$STAGING" || true
    say "install-fail $STEP"
  fi
  exit "$rc"
}
trap on_exit EXIT

# 1. Preconditions
STEP="custom NODE_RED_COMMAND"
if [ -n "${NODE_RED_COMMAND:-}" ]; then exit 1; fi

STEP="node not found"
command -v node >/dev/null 2>&1 || exit 1
STEP="node too old"
NODE_V="$(node -v)"
NODE_V="${NODE_V#v}"
NODE_MAJOR="${NODE_V%%.*}"
NODE_REST="${NODE_V#*.}"
NODE_MINOR="${NODE_REST%%.*}"
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 9 ]; }; then exit 1; fi

STEP="agent root not found"
SELF_DIR="$(cd "$(dirname "$0")" && pwd -P)"
AGENT_ROOT_FOUND=""
# AGENT_ROOT (override), else ENEBULAR_ASSETS_DATA_PATH three levels up, else this script's directory four levels up
# (the asset lands in <assets>/<destPath>/). The first source that is set is authoritative.
if [ -n "${AGENT_ROOT:-}" ]; then candidates=("$AGENT_ROOT")
elif [ -n "${ENEBULAR_ASSETS_DATA_PATH:-}" ]; then candidates=("$ENEBULAR_ASSETS_DATA_PATH/../../..")
else candidates=("$SELF_DIR/../../../.."); fi
for c in "${candidates[@]}"; do
  if [ -f "$c/node-red/package.json" ]; then AGENT_ROOT_FOUND="$(cd "$c" && pwd -P)"; break; fi
done
[ -n "$AGENT_ROOT_FOUND" ] || exit 1
NR="$AGENT_ROOT_FOUND/node-red"
CFG="$NR/.node-red-config"

# The agent runs exec assets as its run user (not root): every path the swap writes must be writable by it.
STEP="node-red not writable by $(id -un 2>/dev/null || echo "uid $(id -u)")"
for p in "$NR" "$NR/node_modules" "$NR/package.json" "$NR/package-lock.json" "$CFG" "$CFG/settings.js"; do
  if [ -e "$p" ] && [ ! -w "$p" ]; then exit 1; fi
done

# 2. Backup
STEP="backup"
BACKUP="$NR/.enebular-backup-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$BACKUP"
for f in package.json package-lock.json; do
  if [ -f "$NR/$f" ]; then cp -p "$NR/$f" "$BACKUP/$f"; fi
done
if [ -f "$CFG/settings.js" ]; then cp -p "$CFG/settings.js" "$BACKUP/settings.js"; fi

# 3. Stage: extract the payload and install into a separate directory
STEP="extract"
STAGING="$NR/.enebular-staging"
rm -rf "$STAGING"
mkdir -p "$STAGING"
sed -n '/^__PAYLOAD__$/,$p' "$0" | tail -n +2 | { base64 -d 2>/dev/null || base64 -D; } > "$STAGING/plugin.tgz"
[ -s "$STAGING/plugin.tgz" ] || exit 1
cat > "$STAGING/package.json" <<'JSON'
{"dependencies":{"node-red":"5.0.9","@eucassoc/node-red-plugin-enebular":"file:./plugin.tgz"}}
JSON

STEP="npm install"
(cd "$STAGING" && npm install --omit=dev --no-audit --no-fund)

STEP="verify"
[ -e "$STAGING/node_modules/.bin/node-red" ] || exit 1
VERSION="$(sed -n 's/.*"version"[^"]*"\([^"]*\)".*/\1/p' "$STAGING/node_modules/@eucassoc/node-red-plugin-enebular/package.json" | head -n 1)"
[ -n "$VERSION" ] || exit 1

# 4. Swap (same filesystem: instant)
STEP="swap"
if [ -e "$NR/node_modules" ]; then
  mv "$NR/node_modules" "$BACKUP/node_modules"
  MOVED_NM=1
fi
mv "$STAGING/node_modules" "$NR/node_modules"
INSTALLED_NM=1
cp "$STAGING/package.json" "$NR/package.json"
rm -f "$NR/package-lock.json"
if [ -f "$STAGING/package-lock.json" ]; then cp "$STAGING/package-lock.json" "$NR/package-lock.json"; fi

# 5. settings.js (the dynamic-deps .node-red-config/package.json is left alone)
STEP="settings"
mkdir -p "$CFG"
rm -f "$CFG/settings.js"
cat > "$CFG/settings.js" <<'JS'
module.exports = { userDir: __dirname, flowFile: "flows.json", httpAdminRoot: false, enebular: { role: "agent" }, logging: { console: { level: "info" } } }
JS

# 6. Done. Announce success first; the cleanup after it is best-effort. All backups are kept
# (the first one is the only copy of the original pre-plugin runtime).
STEP="finish"
FINISHED=1
say "install-ok $VERSION"
rm -rf "$STAGING" || true
exit 0
