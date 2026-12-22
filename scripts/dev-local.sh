#!/usr/bin/env bash
# Starts Node-RED (userDir /tmp/nr-local) with this plugin linked and pointed at the fake enebular server.
# Run `npm run dev:fake` in another terminal first. PLAINTEXT=1 starts without a credentialSecret.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UD="${NR_USERDIR:-/tmp/nr-local}"
NR_PORT="${NR_PORT:-1880}"
export FAKE_PORT="${FAKE_PORT:-8099}"
(cd "$ROOT" && npm run build >/dev/null)
mkdir -p "$UD/node_modules/@eucassoc"
ln -sfn "$ROOT" "$UD/node_modules/@eucassoc/node-red-plugin-enebular"
SECRET='"dev-secret"'; [ "${PLAINTEXT:-}" = "1" ] && SECRET=false
cat > "$UD/settings.js" <<JS
module.exports = {
  uiHost: "127.0.0.1",
  uiPort: $NR_PORT,
  credentialSecret: $SECRET,
  enebular: { fetch: require("$ROOT/scripts/dev-fetch.cjs") },
};
JS
exec "$ROOT/node_modules/.bin/node-red" -u "$UD" -s "$UD/settings.js" -p "$NR_PORT"
