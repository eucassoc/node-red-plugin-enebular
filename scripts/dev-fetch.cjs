// Dev-only: used from the settings.js written by scripts/dev-local.sh as settings.enebular.fetch.
// Rewrites the production API base to the local fake server so the https-only client check still passes.
const port = process.env.FAKE_PORT || "8099";
module.exports = function devFetch(input, init) {
  const url = String(input instanceof Request ? input.url : input).replace(/^https:\/\/enebular\.com\/api\/v1/, `http://127.0.0.1:${port}/api/v1`);
  return fetch(url, init);
};
