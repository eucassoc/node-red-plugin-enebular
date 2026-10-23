# E2E results (Task 10) — 2026-10-23

Environment:
- enebular.com (production API `https://enebular.com/api/v1`), the demo project only.
- Agent `0bc630c9-…` (enebular-agent v2.18.x, awsiot port) on the Lima VM `enebular` (Debian 12, aarch64, Node.js 22.17.1).
- Local Node-RED 4.1.11 on 127.0.0.1:1891 with the plugin, and mosquitto 2.1.2 on the Mac (port 1883) with password authentication for the test. The repo's demo broker config was not changed.
- Times are in UTC. No credential values appear in this document.

## State before the run
- The agent was running `mcp_demo` v5 (asset version `d052…`, status deployed). Env keys: `MQTT_HOST`, `MQTT_PORT`, `DEMO_HTTP_BASE`.
- `node-red/` used the fork `@uhuru/node-red` ^3.0.2-n.1, owned by root:root (12303 entries). `node-red/.node-red-config` was owned by enebular:enebular (115 entries).

## Results by step
| Brief step | Result | Time |
|---|---|---|
| 3.1 Create the flow (mqtt-broker with user/password, mqtt in → debug) | OK (`nrpe-e2e-…`) | — |
| 3.2 Open → edit → deploy → create version | OK | open 2.8 s, edit and local deploy 2.1 s, save to enebular 0.6 s, version 0.5 s |
| 3.3 Install → `install-ok`, `pubkey`, fingerprint | OK on the 5th attempt (see "Failures and fixes") | 67 s from click to "done": upload and deploy 4 s, installer exec 25–30 s (npm install of node-red 5.0.9), restart and pubkey about 30 s |
| 3.4 Deploy → `cred-ack` | Deploy OK. The ack line was printed on the device but **never reached the enebular logs**, so the job ended "incomplete" and the credential env variable was removed after the 5-minute timeout (as designed) | deploy done 16 s after the request |
| 3.5 MQTT connects with the shared password | OK: the agent connected as user nrpe 21 s after the deploy request (agent journal plus mosquitto log) | 21 s |
| 3.6 Per-device value with another password, deploy again | OK: the broker now accepts only the new password. After the deploy the agent's old password was rejected (three "Connection failed" lines). After the handoff of the per-device value it connected (21 s after the request). The ack was lost again, so the job was "incomplete" and the credential was removed after the timeout. After that removal-triggered restart the agent reconnected with its stored credentials | 21 s |
| 4 Leftovers | OK (see "Cleanup checks") | |
| Restore mcp_demo v5 | OK twice (before 3.4 and after 3.6): "Started flows" about 6 s after the deploy request, and `GET /demo/api/state` and `GET /demo` on port 1880 answer 200. The flow uses only core node types, so nothing was missing under Node-RED 5.0.9 | about 6–9 s |

Log delay: lines usually appear in `logs/filter` 30–60 s after they are printed. During one install the latest available event was 4–5 minutes old.

## Failures and fixes (in order)
1. **Version title over 30 characters gives HTTP 400** ("Exceeded number of characters"). The first installer title was 41 characters. Fix d067fab: titles are checked before sending, and the installer title is 25 characters.
2. **`node-red/` is owned by root on a standard agent install**, but exec assets run as `enebular`, so the installer's backup mkdir got "Permission denied". The agent retried the failed deploy itself, 3 runs within 2 s. Fix 2bd652c: an up-front check prints `install-fail node-red not writable by <user>`. Precondition B (chown, see below) was applied on the VM. Idempotent re-runs are covered by tests (R12).
3. **`GET …/logs` returns only the newest log stream.** Fix 43756d5 (R11): use `GET …/logs/filter?startTime&endTime` and follow `nextToken`. Polls start 60 s before the send/start time.
4. **`logs/filter` wraps agent-internal lines as JSON** (`{"module","context","level","message"}`), so install-ok was never matched. Fix 434b5dc: unwrap the inner message.
5. **Lost log lines (enebular's log pipeline).** These lines were printed on the device (journalctl has them) but never appeared in `logs/filter`, even 10 minutes later:
   - 07:36:59–07:37:28: during an installer run, including `install-ok`.
   - about 07:58:12–08:03:36: after the credential env change restarted Node-RED, including `pubkey`, `cred-ack` and "Connected to broker".
   - about 08:05:02–08:10:15: the same pattern on the second deploy.

   - **Evidence from a live run (agent journal versus enebular, 2026-10-23, UTC).** The agent's journal shows `[enebular-plugin] cred-ack <flowId> <sentAt>` at 11:41:14, but `logs/filter`, read about 15 minutes later, holds only 17 of the usual ~60 lines for the minute 11:41, 18 for 11:45 and 8 for 11:46 (about 60 per minute normally). The missing lines are all still in the device journal. Lines in the tens of seconds around a Node-RED restart are lost, not delayed, and every handoff causes such a restart, so the ack falls into the loss window.
   - Mitigations in this repo: the agent plugin prints its `pubkey` and any `cred-ack` of this boot again at 30, 60 and 120 s after boot; after a 5-minute timeout the local side reads the logs again at +2, +5 and +10 min and shows a late ack as "done (confirmation arrived late)".

   Fix e055afe: install completion also uses the file-deploy record (`deployed` / `deployFail`; the installer exits 0 only after install-ok). The verified failure status `deployFail` is now recognized for flow deploys too. **`pubkey` and `cred-ack` detection still depends on logs only.** No second signal was built; it is listed as a proposal for enebular. The design keeps a lost ack safe: the credential env variable is removed on timeout, and the device had already stored the credentials.
6. **enebular rejects env names starting with `ENEBULAR_` (HTTP 400 "要求の形式が正しくありません。", "the request format is invalid")**, verified with `ENEBULAR_PLUGIN` and `ENEBULAR_PLUGIN_X`. `NRPE_*`, `XENEBULAR_*` and lowercase `enebular_*` are accepted. Fix d226a60 (R13): the variables are renamed to `NRPE_PLUGIN`, `NRPE_PLUGIN_CRED` and `NRPE_PLUGIN_RESTART`.
7. **Incident: the agent's demo flow stopped running.** The first successful install wrote a settings.js without `flowFile`. The agent's original settings.js has `flowFile: 'flows.json'`. While I probed the env names (step 6), env changes restarted the agent's Node-RED 5.0.9, and it then used an empty `flows_lima-enebular.json`. mcp_demo stopped, although enebular still showed it as deployed and running. Fix 7be599f: the installer writes `flowFile: "flows.json"`. Recovery: install again with the fixed installer, then redeploy mcp_demo v5. Node-RED 5 also rewrote `.config.nodes.json`; the previous file is `.config.nodes.json.backup`.
8. Other observations:
   - Deleting a file asset on enebular does not remove the file from the device (`ports/awsiot/assets/enebular-plugin/enebular-plugin-installer.sh` stays).
   - An env change always restarts the agent's Node-RED. That makes two restarts per credential handoff (send, then remove), on top of the restart from the deploy itself.
   - On this VM the Lima networking makes the agent's MQTT connections appear in the Mac's mosquitto log as coming from 127.0.0.1.

## Leftovers found and cleaned
- From the stopped first run: no installer asset and no file deploy of it. Its install failed on the 41-character title, and its finally block deleted the asset. The e2e flow `nrpe-e2e-2026-10-23T06-12-50-308Z` was reused, then deleted.
- During this run, two installer assets were left by install jobs I abandoned by restarting the local Node-RED. I deleted both (only the title `enebular-plugin-installer.sh`, type file).
- I added env probe variables (`NRPE_PROBE`, `NRPE_PLUGIN_X`, `enebular_plugin`, `XENEBULAR_PLUGIN`) during step 6 and removed them all.

## Cleanup checks (final)
- Agent env keys: `MQTT_HOST`, `MQTT_PORT`, `DEMO_HTTP_BASE`, `NRPE_PLUGIN`. There is no `NRPE_PLUGIN_CRED`. `NRPE_PLUGIN=1` is the plugin's permanent marker.
- File assets: no installer in the project.
- Flow sources: every flow in the project, current source and all versions, contains neither test password nor a `"credentials"` key. This was checked before the e2e flow was deleted, and the e2e flow's versions are gone with it.
- No `nrpe-e2e-*` resources are left on enebular.
- Kept on the device, by design:
  - `node-red/.enebular-backup-*`: 4 directories. The oldest, `…-162530-…`, holds the original `@uhuru/node-red` runtime.
  - `.node-red-config/.enebular/`: the agent key and an encrypted credential file for the deleted e2e flow (`credentials/<e2e flow id>.json`). The test passwords are not stored there in plain text. Remove it with `sudo rm /home/enebular/enebular-runtime-agent/node-red/.node-red-config/.enebular/credentials/<e2e flow id>.json` (the only file there whose id is not a current flow) if wanted.
  - The installer file in `ports/awsiot/assets/enebular-plugin/`.
- The local Node-RED and the test mosquitto are stopped. The demo broker config is unchanged and was not running before or after.

## How to restore the demo
- Redeploy the demo flow: deploy `mcp_demo` v5 (asset version `d052…`, the v5 entry in the flow's version list) to the agent from enebular. This already works under the swapped Node-RED 5.0.9.
- Roll back the Node-RED swap (not done; recorded here) with `installer/rollback.sh` from this repo. It picks **the oldest `node-red/.enebular-backup-*` that contains `node_modules`**. Backups made by failed or retried installer runs have no `node_modules`, and on this VM the oldest usable one holds `@uhuru/node-red`. The script:
  - checks writability before changing anything;
  - moves the live runtime aside into `node-red/.enebular-rolledback-*` (nothing is deleted);
  - handles a missing `package-lock.json` or `settings.js`;
  - puts `node_modules` back if the restore fails.

  Copy the script to the device, then:
  ```sh
  sudo -u enebular bash rollback.sh          # AGENT_ROOT=/path to override /home/enebular/enebular-runtime-agent
  sudo systemctl restart enebular-agent-enebular
  ```
  It prints `[enebular-plugin] rollback-ok <backup>` or `rollback-fail <step>`. Node-RED 5 rewrote `.node-red-config/.config.nodes.json`; the old runtime rebuilds it, and the previous copy is `.config.nodes.json.backup`. Then remove `NRPE_PLUGIN` from the agent env if wanted, and redeploy mcp_demo v5.
- Revert precondition B (ownership):
  ```sh
  sudo chown -R -h root:root /home/enebular/enebular-runtime-agent/node-red
  sudo chown -R -h enebular:enebular /home/enebular/enebular-runtime-agent/node-red/.node-red-config
  ```
  Do the rollback first: after the revert, the agent user can no longer write `node-red/`, and the rollback script would stop with `rollback-fail node-red not writable by enebular`.

## Proposals for enebular
See README, "Proposals for enebular". In short:
- an official API and `x-source`;
- document the reserved `ENEBULAR_` env prefix;
- buffer and flush Node-RED stdout across restarts in enebular-agent (lines printed in the tens of seconds around a restart are lost: 17 of ~60 lines at 11:41 UTC, 18 at 11:45, 8 at 11:46, while the device journal has them all);
- a reliable non-log status channel for agents, because `pubkey` and `cred-ack` currently depend on logs, which can drop lines;
- an official, re-fetchable log window API;
- exec user versus `node-red/` owner;
- document deploy retries and that asset files stay on the device;
- document the version title limit.
