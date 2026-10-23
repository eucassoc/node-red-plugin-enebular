# 純正Node-RED ⇄ enebular 連携プラグイン Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 純正Node-REDのエディタからenebularのフローを開く・保存・バージョン管理・agentへ配信でき、agentの機器の純正Node-REDへ手元のクレデンシャルを安全に受け渡す、1つのnpmパッケージを作る。

**Architecture:** 1つのパッケージを、設定 `enebular.role`（`"local"` が既定、`"agent"`）で2つの役割に切り替える。local役は `RED.httpAdmin` にエンドポイントを生やし、enebularの内部APIを叩き、手元のクレデンシャル保管庫を管理する。エディタ側はサイドバーのタブ1枚。agent役はプラグイン読み込み時（＝ `flows_cred.json` 読み込みより前）に鍵の用意・受け取り・`flows_cred.json` 書き出しを行う。フローを手元に入れるときは、ランタイムから自分自身の管理API `POST /flows` を、エディタの `Authorization` ヘッダーを転送して呼ぶ（クレデンシャルをブラウザに通さない）。

**Tech Stack:** Node.js >=22.9、TypeScript（`tsc` → `dist/`、CommonJS）、vitest、純正 `node-red@5.0.9`（結合テスト用devDependency。peerは `>=4.0.0`）、Node標準の `crypto` のみ（暗号ライブラリは追加しない）。エディタ側は素のJS（`plugin/enebular.html`）。

**Spec:** `docs/superpowers/specs/2026-10-23-node-red-enebular-plugin-design.md`

## Global Constraints

- リポジトリ: `~/work/node-red-plugin-enebular`、パッケージ名 `node-red-plugin-enebular`（仮）、ライセンス Apache-2.0。
- 使ってよいのはNode-REDの公開の拡張点だけ: `package.json` の `node-red.plugins`、プラグインに渡る `RED`（`httpAdmin`、`auth.needsPermission`、`events`、`settings`、`nodes.getCredentials`、`log`）、管理HTTP API（`/flows`）、エディタの公開API（`RED.sidebar`、`RED.nodes`、`RED.events`、`RED.notify`）。`@node-red/*` の内部モジュールを `require` しない。
- enebular API: ベース `https://enebular.com/api/v1`、全リクエストに `x-source: enebular-webui`、ログイン `POST /auth/login {email,password,policy:false}` → `token`、401で1回だけ再ログイン。`https` 以外は拒否。
- フロー保存の本文は `{flow, packages, credentialIds: []}`。送る前にすべてのノードから `credentials` プロパティを消す。
- 手元の保存先は `<userDir>/.enebular/`（ディレクトリ0700、ファイル0600）: `config.json`、`credentials/<flowId>.json`、`credentials/<flowId>/agents/<agentId>.json`、`agents.json`（公開鍵）、`backups/<ISO時刻>.json`。
- 手元の暗号化の鍵は `RED.settings.get("credentialSecret")`、なければ `RED.settings.get("_credentialSecret")`。どちらも `false` なら平文で保存し、サイドバーに警告を出す。
- agentとのやりとりの決まった書式（標準出力の1行）: `[enebular-plugin] pubkey <base64 SPKI DER>`、`[enebular-plugin] cred-ack <flowId> <sentAt>`、`[enebular-plugin] install-ok <version>`、`[enebular-plugin] install-fail <reason>`。
- 環境変数: 目印 `ENEBULAR_PLUGIN=1` を常に残す。クレデンシャルは `ENEBULAR_PLUGIN_CRED`。消すときは「今の一式からこの名前だけを除いたもの」を送り、一式を空にしない。
- 受け取りの確認の待ち時間は既定5分、ログのポーリング間隔は15秒。時間切れでも必ず消す。
- インストール用アセットは成功・失敗にかかわらず削除する。`exec.maxTime` は1800秒。
- agentに入れる `node-red` は `5.0.9` に固定する。

## Review Focus

1. **adminAuthを有効にした手元のNode-RED** — フローを開く操作は、ユーザーのトークンで `POST /flows` を通すこと（401にならない）。→ Task 8 の結合テスト `open works with adminAuth`。
2. **数字だけのノードID（例 `"1234"`）を含むフロー** — 保存したときに、ノードの並び順やIDが変わらないこと。→ Task 4 の `stripCredentials keeps order and numeric ids`。
3. **enebularのセッション切れの最中の保存** — 401 → 再ログイン → 1回だけ再送し、二重に保存しないこと。→ Task 1 の `retries once after 401`。
4. **公開鍵がまだログに出ていないagentへの配信** — フローは配信するが、クレデンシャルは送らずに「agentの準備中」と出し、何も残さないこと。→ Task 5 の `skips handoff without pubkey`。
5. **agentの再起動中に、古い `ENEBULAR_PLUGIN_CRED` が再び届く** — `sentAt` が保管済みのもの以下なら無視し、ackも出さないこと。→ Task 6 の `ignores replayed bundle`。

---

## File Structure

```
package.json            node-red.plugins.enebular = "plugin/enebular.js"; files: dist, plugin, installer
tsconfig.json  vitest.config.ts  LICENSE  README.md
plugin/enebular.js      CJS: module.exports = require("../dist/index.js").default
plugin/enebular.html    エディタ側（サイドバー）。素のJS
src/index.ts            (RED) => void。役割を見て local/agent を起動
src/enebular/client.ts  EnebularClient（mcp-enebularから移植）
src/enebular/api.ts     ルート関数群
src/crypto/nrcred.ts    Node-RED互換の aes-256-ctr 暗号化・復号
src/crypto/sealed.ts    X25519 + HKDF-SHA256 + AES-256-GCM の封筒
src/store/files.ts      .enebular/ の読み書き（権限付き）
src/store/vault.ts      クレデンシャル保管庫、機器ごとの上書き、合成
src/flow/sanitize.ts    クレデンシャル除去、ノード比較
src/ops/queue.ts        直列キュー
src/local/session.ts    ログイン状態（config + client）
src/local/flows.ts      開く・保存・バージョン
src/local/handoff.ts    公開鍵の収集、送る、ack待ち、消す
src/local/deploy.ts     配信ジョブ（状態のポーリング → handoff）
src/local/install.ts    インストーラの組み立て → アセット登録 → 配信 → 確認 → 削除
src/local/routes.ts     httpAdmin のエンドポイント
src/agent/boot.ts       agent役の起動処理
installer/install.sh    インストール用スクリプトの本体（テンプレート）
test/**                 vitest。test/helpers/fakeFetch.ts、test/helpers/nodered.ts（実プロセス）
```

---

### Task 1: リポジトリの土台と enebular クライアント

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `LICENSE`（Apache-2.0）, `.gitignore`, `plugin/enebular.js`, `src/enebular/client.ts`, `src/enebular/api.ts`, `test/helpers/fakeFetch.ts`
- Test: `test/enebular/client.test.ts`, `test/enebular/api.test.ts`

**Interfaces:**
- Produces:
  - `class EnebularClient { constructor(cfg: {baseUrl: string; email: string; password: string}, fetchImpl?: typeof fetch); request<T>(method: string, path: string, body?: unknown, query?: Record<string,string>): Promise<T> }`、`class EnebularHttpError { status; body }`、`class EnebularAuthError`
  - `api.ts`: `listProjects(c)`, `listFlows(c, pid)`, `getFlow(c, pid, fid) -> {flow: Node[]; packages: Record<string,string>; credentialIds: string[]; updatedAt?: string}`, `putFlowSource(c, pid, fid, src: {flow; packages})`, `listVersions(c, pid, fid)`, `getVersion(c, pid, fid, vid) -> {flow: Node[]}`, `createVersion(c, pid, fid, title, description) -> {id}`, `listAgents(c, pid) -> AgentRef[]`, `getAgent(c, pid, aid) -> {envVariables?: Record<string,string>; ...}`, `putAgentEnv(c, pid, aid, env)`, `getAgentLogs(c, pid, aid) -> {message: string; timestamp: number}[]`, `deployFlow(c, pid, {assetId, assetVersionId, targetIds})`, `getAgentDeploys(c, pid, aid)`, `uploadFileAsset(c, pid, {name, data: Buffer, destPath, exec: {args: string; maxTime: number}}) -> {assetId}`, `deployFile(c, pid, {assetId, assetVersionId, targetIds})`, `deleteAsset(c, pid, aid)`
  - `type Node = Record<string, unknown> & {id: string; type: string}`

- [ ] **Step 1: 土台を作る。** `package.json` の `engines.node` は `>=22.9`、`peerDependencies.node-red` は `>=4.0.0`、devDependencies は `node-red@5.0.9`、`typescript`、`vitest`、`@types/node`。scripts は `build`（`tsc`）、`test`（`vitest run`）、`prepack`（`npm run build`）。`node-red.plugins.enebular` には `plugin/enebular.js` を指定する。
- [ ] **Step 2: 落ちるテストを書く。** `~/work/enebular/mcp-enebular/test/client.test.ts` を移植する。加えて `retries once after 401` を書く: 1回目は401、再ログインの後は200になるように仕込み、`PUT` がちょうど2回、`login` が2回呼ばれることを確かめる。2回目も401なら `EnebularAuthError`。`rejects non-https baseUrl` も書く（`http://` を渡すとコンストラクタが例外を出す）。
- [ ] **Step 3: 実行して落ちることを確かめる。** `npx vitest run test/enebular` → FAIL
- [ ] **Step 4: 実装する。** `client.ts` は `mcp-enebular/src/enebular/client.ts` を移植し、`x-source` を `enebular-webui` に固定する。`api.ts` は、確認済みのルートを `mcp-enebular/src/enebular/api.ts` と `docs/probe-results.md` から移植する。まだ確かめていないルート（`listProjects`、`listFlows`、`getVersion`、`deleteAsset`、`getAgent` の `envVariables`）は、`~/work/enebular/api.xlsx` の該当シートから候補のパスを取って実装する。それぞれに `// UNVERIFIED: confirm in Task 10` を付ける。`api.test.ts` では、各関数のメソッド・パス・本文を fakeFetch で確かめる。
- [ ] **Step 5: 実行して通ることを確かめる。** `npx vitest run test/enebular` → PASS
- [ ] **Step 6: コミット** `feat: scaffold package and port enebular client`

### Task 2: 暗号（Node-RED互換と封筒）

**Files:**
- Create: `src/crypto/nrcred.ts`, `src/crypto/sealed.ts`
- Test: `test/crypto/nrcred.test.ts`, `test/crypto/sealed.test.ts`

**Interfaces:**
- Produces:
  - `encryptNr(secret: string, obj: object): string`、`decryptNr(secret: string, s: string): object`。形式は Node-REDの `flows_cred.json` の `$` と同じ（鍵 = sha256(secret)、iv 16バイトのhex32文字 + base64暗号文、aes-256-ctr）
  - `generateKeyPair(): {publicKey: string /*base64 SPKI DER*/; privateKey: string /*base64 PKCS8 DER*/}`（x25519）
  - `fingerprint(publicKey: string): string`（sha256の先頭16hex）
  - `seal(publicKey: string, plaintext: Buffer, aad: string): string`、`open(privateKey: string, sealed: string, aad: string): Buffer`。`sealed` は `base64(JSON {v:1, epk, iv, ct, tag})`。鍵 = HKDF-SHA256(ECDH(eph, pub), salt=epk, info="enebular-plugin/v1")

- [ ] **Step 1: 落ちるテストを書く。** `nrcred roundtrip`。`decrypts real node-red file`: devDependencyの `node-red` を起動したときにできる `.config.runtime.json` と `flows_cred.json` をテストの中で作って読む。または、純正の `credentials.js` と同じ手順で作った既知のベクトルを固定値として置く。`seal/open roundtrip`、`open fails with wrong aad`、`open fails with other private key`。
- [ ] **Step 2: 実行して落ちることを確かめる。** `npx vitest run test/crypto` → FAIL
- [ ] **Step 3: `crypto` 標準モジュールで実装する。**（`diffieHellman`、`hkdfSync`、`createCipheriv("aes-256-gcm")`）
- [ ] **Step 4: 実行して通ることを確かめる。** → PASS
- [ ] **Step 5: コミット** `feat: node-red compatible cred crypto and sealed boxes`

### Task 3: 手元の保存先と保管庫

**Files:**
- Create: `src/store/files.ts`, `src/store/vault.ts`
- Test: `test/store/vault.test.ts`

**Interfaces:**
- Consumes: `encryptNr/decryptNr`（Task 2）
- Produces:
  - `class LocalStore { constructor(userDir: string, secret: string | false); readJson<T>(rel: string): T | undefined; writeJson(rel: string, v: unknown): void; get plaintext(): boolean }`。`secret` がある場合は `{"$": encryptNr(...)}` で保存し、0600で書く。
  - `type Creds = Record<string /*nodeId*/, Record<string, unknown>>`
  - `class Vault { constructor(store: LocalStore); getShared(flowId): Creds; setShared(flowId, c: Creds): void; getOverride(flowId, agentId): Creds; setOverride(flowId, agentId, c: Creds): void; listOverrides(flowId): string[] /*agentIds*/; resolveFor(flowId, agentId): Creds }`。`resolveFor` は項目ごとに上書き（ノード単位ではない）。値が空文字の上書きは「上書きなし」とみなす。
  - `type AppConfig = {email?: string; password?: string; projectId?: string; openFlowId?: string; openFlowTitle?: string}`。`config.json` に保存する。

- [ ] **Step 1: 落ちるテストを書く。** `writes 0600 files under 0700 dir`、`encrypted at rest`（ファイルの中身にパスワードの文字列が含まれない）、`plaintext when secret is false`、`resolveFor merges per field`（共通 `{n1:{user:"a",password:"p"}}` ＋ 上書き `{n1:{password:"q"}}` → `{n1:{user:"a",password:"q"}}`）、`empty override value falls back`。
- [ ] **Step 2: 実行して落ちることを確かめる。** → FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 実行して通ることを確かめる。** → PASS
- [ ] **Step 5: コミット** `feat: local store and credential vault`

### Task 4: フローの開く・保存・バージョン（ランタイム側のロジック）

**Files:**
- Create: `src/flow/sanitize.ts`, `src/ops/queue.ts`, `src/local/session.ts`, `src/local/flows.ts`
- Test: `test/flow/sanitize.test.ts`, `test/ops/queue.test.ts`, `test/local/flows.test.ts`

**Interfaces:**
- Consumes: Task 1 の `api.*`、Task 3 の `Vault`、`LocalStore`
- Produces:
  - `stripCredentials(flow: Node[]): Node[]`（新しい配列。順番を保ち、`credentials` キーを消す）、`sameFlow(a: Node[], b: Node[]): boolean`（クレデンシャルを除いたうえで、IDでそろえて深く比べる）
  - `class SerialQueue { run<T>(fn: () => Promise<T>): Promise<T> }`
  - `class Session { constructor(store: LocalStore, fetchImpl?); login(email, password): Promise<void>; logout(): void; client(): EnebularClient /*未ログインなら例外*/; config(): AppConfig; setProject(pid): void; setOpenFlow(fid, title): void }`
  - `class FlowService { constructor(s: Session, v: Vault, q: SerialQueue); openPayload(fid): Promise<{flows: Node[]; warnings: string[]}>; save(fid, flows: Node[], packages: Record<string,string>, credsOf: (id: string) => Record<string, unknown> | undefined): Promise<void>; listVersions(fid); getVersion(fid, vid); createVersion(fid, title, description, localFlows: Node[]): Promise<{id: string}> }`
  - `openPayload` は、保管庫の共通の値をノードに `credentials` として付けて返す。`credentialIds` が空でなければ `warnings` に `"enebular-side credentials are not carried over"` を入れる。
  - `createVersion` は、まず `getFlow` で読み戻し、`sameFlow(remote, localFlows)` が偽なら `Error("enebular flow differs from local; save first")` を投げ、作成しない。
  - 保存とバージョン作成は、どちらも `q.run` を通す。

- [ ] **Step 1: 落ちるテストを書く。**
  - `stripCredentials keeps order and numeric ids`: 入力は `[{id:"1234",type:"tab"},{id:"a",type:"mqtt-broker",credentials:{password:"x"}}]`。出力のIDの並びが `["1234","a"]` で、`credentials` がないこと。
  - `save sends packages and empty credentialIds`: fakeFetchで、PUTの本文が `{flow:[...credentialsなし], packages:{"node-red-contrib-x":"1.0.0"}, credentialIds:[]}` であること。保管庫には、`credsOf` から返ったものだけが入ること。
  - `createVersion refuses when remote differs`: POST versions が呼ばれないこと。
  - `queue serializes`: 2つの仕事が重ならないこと。
  - `openPayload merges vault creds`。
- [ ] **Step 2: 実行して落ちることを確かめる。** → FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 実行して通ることを確かめる。** → PASS
- [ ] **Step 5: コミット** `feat: open/save/version logic with serialized ops`

### Task 5: クレデンシャルの受け渡しと配信ジョブ

**Files:**
- Create: `src/local/handoff.ts`, `src/local/deploy.ts`
- Test: `test/local/handoff.test.ts`, `test/local/deploy.test.ts`

**Interfaces:**
- Consumes: `seal`, `fingerprint`（Task 2）、`Vault.resolveFor`（Task 3）、`Session`、`SerialQueue`（Task 4）、`api.*`（Task 1）
- Produces:
  - `parsePluginLines(logs: {message: string; timestamp: number}[]): {pubkey?: string; acks: {flowId: string; sentAt: number}[]; install?: {ok: boolean; detail: string}}`（最新のものを採る）
  - `class AgentKeys { constructor(store: LocalStore); get(agentId): {publicKey: string; fingerprint: string; firstSeen: string} | undefined; refresh(s: Session, agentId): Promise<...|undefined> }`。最初に見た鍵を `agents.json` に保存する。違う鍵が出てきたら、置き換えずに `keyChanged: true` を返す（TOFU）。
  - `class Handoff { constructor(s, vault, keys, opts?: {timeoutMs?: number /*300000*/; pollMs?: number /*15000*/; now?: () => number; sleep?: (ms) => Promise<void>}); send(flowId, agentId): Promise<"acked" | "timeout" | "no-pubkey" | "key-changed" | "flow-disabled"> }`
    - 手順: 鍵を確かめる → `bundle = seal(pub, JSON {flowId, sentAt, creds: resolveFor(flowId, agentId)}, aad=agentId)` → `getAgent().envVariables` に `ENEBULAR_PLUGIN=1` と `ENEBULAR_PLUGIN_CRED=bundle` を足して `putAgentEnv` → ログで `cred-ack <flowId> <sentAt>` を待つ → **どの結果でも、`finally` の中で** `ENEBULAR_PLUGIN_CRED` を除いた一式（`ENEBULAR_PLUGIN=1` は残す）を `putAgentEnv` する。
    - バンドルが8000バイトを超えたら `Error("credential bundle too large")`（設計書6章の注意。分割は今回は作らない）。
  - `class DeployService { constructor(s, q, handoff, opts?); start(fid, versionId, agentIds: string[]): string /*jobId*/; job(jobId): {state: "deploying"|"handoff"|"done"|"failed"; perAgent: Record<string, {deploy: string; cred: string}>} }`。`deployFlow` → `getAgentDeploys` をポーリングして完了を確かめる → agentごとに `handoff.send`。全体を `q.run` に通す。

- [ ] **Step 1: 落ちるテストを書く。** 偽の時計と偽のsleepを使う。
  - `acked path removes env`: PUT env が2回呼ばれ、2回目の一式に `ENEBULAR_PLUGIN_CRED` がなく、`ENEBULAR_PLUGIN` が `"1"` であること。
  - `timeout still removes env`
  - `skips handoff without pubkey`: PUT env が0回で、結果が `"no-pubkey"`。
  - `key-changed blocks send`
  - `existing user env vars are preserved`（`FOO=bar` が両方のPUTに残る）
  - `bundle too large`
  - `deploy job runs handoff per agent with its own overrides`: agent AとBで、`open` した平文が違うこと。
- [ ] **Step 2: 実行して落ちることを確かめる。** → FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 実行して通ることを確かめる。** → PASS
- [ ] **Step 5: コミット** `feat: credential handoff and deploy jobs`

### Task 6: agent役の起動処理

**Files:**
- Create: `src/agent/boot.ts`
- Test: `test/agent/boot.test.ts`

**Interfaces:**
- Consumes: `generateKeyPair`, `open`, `encryptNr`, `decryptNr`（Task 2）、`LocalStore`, `Vault`（Task 3）
- Produces: `bootAgent(opts: {userDir: string; flowFile: string /*既定 "flows.json"*/; secret: string | false; env: NodeJS.ProcessEnv; agentId: string; print: (line: string) => void}): void`。**同期で**動かす（プラグインの読み込みの中で、`flows_cred.json` が読まれる前に終える）。
  - 手順:
    1. `.enebular/agent-key.json` がなければ鍵ペアを作る。
    2. `print("[enebular-plugin] pubkey " + pub)` を出す。
    3. `env.ENEBULAR_PLUGIN_CRED` があれば `open(priv, bundle, aad=agentId)` で開く。`sentAt` が、そのフローで最後に受け取った `sentAt`（`.enebular/agent-state.json`）より大きいときだけ、保管庫に入れる。入れたら `cred-ack` を出す。小さいか同じなら無視して、ackも出さない。
    4. `flowFile` のノードIDに当たる値だけを保管庫から取り出す。
    5. 既存の `flows_cred.json` の値に保管庫の値を重ねて、`{"$": encryptNr(secret, ...)}`（`secret===false` なら平文）で書き出す。
  - `agentId` は、agentが渡す環境変数から取れればそれを使う。**[実装者は Task 10 で確認]** 取れなければ、公開鍵の指紋で代わりにする。その場合、Task 5 の `aad` も指紋にする。
  - 失敗しても例外を投げない。`print("[enebular-plugin] error <msg>")` を出して、Node-REDの起動を止めない。

- [ ] **Step 1: 落ちるテストを書く。** 一時的な userDir を使う。
  - `creates key once and prints pubkey each boot`
  - `stores bundle and acks`
  - `ignores replayed bundle`（同じ `sentAt` をもう一度渡すと、ackが出ず、保管庫も変わらない）
  - `writes flows_cred readable by node-red`: devDependencyの `node-red` を、その userDir と `credentialSecret` で実際に起動する（`test/helpers/nodered.ts` の `startNodeRed({userDir, settings}) -> {port, stop}`）。そのあと `RED` の管理APIで、ノードのクレデンシャルの `has_password: true` を確かめる。
  - `bad bundle does not throw`
- [ ] **Step 2: 実行して落ちることを確かめる。** → FAIL
- [ ] **Step 3: 実装する。** `test/helpers/nodered.ts` も作る（`node_modules/.bin/node-red -u <userDir> -s <settings.js> -p 0` で起動する。ポートは標準出力の `Server now running at` から読む）。
- [ ] **Step 4: 実行して通ることを確かめる。** → PASS
- [ ] **Step 5: コミット** `feat: agent boot (keys, receive, write flows_cred)`

### Task 7: インストーラ

**Files:**
- Create: `installer/install.sh`, `src/local/install.ts`
- Test: `test/installer/install.sh.test.ts`, `test/local/install.test.ts`

**Interfaces:**
- Consumes: `api.uploadFileAsset`, `deployFile`, `deleteAsset`, `getAgentLogs`, `putAgentEnv`, `getAgent`（Task 1）、`parsePluginLines`（Task 5）、`SerialQueue`
- Produces:
  - `buildInstaller(pkgDir: string): Promise<Buffer>`。`npm pack --pack-destination <tmp>` で自分自身を tarball にする。`install.sh` の末尾の `__PAYLOAD__` の行のあとに、tarball を base64 で付ける（自己展開形式）。
  - `class InstallService { start(agentId): string /*jobId*/; job(id): {state: "uploading"|"deploying"|"waiting"|"restarting"|"done"|"failed"; detail?: string} }`
    - 手順: `uploadFileAsset({name: "enebular-plugin-installer.sh", destPath: "enebular-plugin", exec: {args: "", maxTime: 1800}})` → `deployFile` → ログで `install-ok` / `install-fail` を待つ（最長35分）→ 成功なら、環境変数に `ENEBULAR_PLUGIN=1` を足す（すでにある場合は `ENEBULAR_PLUGIN_RESTART=<時刻>` を足し、次の更新で外す）。これでagentにNode-REDを再起動させる → ログで `pubkey` を待つ → **`finally` で必ず `deleteAsset`**。
  - `install.sh` の決まりごと（bash、`set -euo pipefail`）:
    - `AGENT_ROOT` は、`ENEBULAR_ASSETS_DATA_PATH` から3つ上のディレクトリ（`.../ports/awsiot/assets` → ルート）。上書き用に環境変数 `AGENT_ROOT` も受け付ける（テスト用）。`NR="$AGENT_ROOT/node-red"`。
    - `NODE_RED_COMMAND` が空でなければ、`install-fail custom NODE_RED_COMMAND` を出して終了コード1で終わる。
    - `node -v` のメジャーバージョンが22より小さい、または22.9より前なら、`install-fail node too old` を出して終わる。
    - バックアップ先は `$NR/.enebular-backup-<日時>/`（`package.json`、`package-lock.json`、`.node-red-config/settings.js`）。
    - `$NR/.enebular-staging/` に `package.json`（`{"dependencies":{"node-red":"5.0.9","node-red-plugin-enebular":"file:./plugin.tgz"}}`）と、展開した `plugin.tgz` を置き、`npm install --omit=dev --no-audit --no-fund` を実行する。
    - `staging/node_modules/.bin/node-red` があることを確かめる。そのうえで、`$NR/node_modules` → `backup/node_modules`、`staging/node_modules` → `$NR/node_modules` の順に `mv` で入れ替える（同じファイルシステムの中なので、一瞬で終わる）。`package.json` もコピーする。
    - `.node-red-config/settings.js` を、`module.exports = { userDir: __dirname, httpAdminRoot: false, enebular: { role: "agent" }, logging: { console: { level: "info" } } }` で書き直す。
    - `.node-red-config/package.json`（dynamic deps）には触らない。
    - 最後に `[enebular-plugin] install-ok <version>` を出す。途中で失敗したら、バックアップから戻し、`install-fail <step>` を出す（`trap` を使う）。

- [ ] **Step 1: 落ちるテストを書く。**
  - `install.sh.test.ts`: 一時ディレクトリに偽のagentの構成（`node-red/package.json`、`node-red/node_modules/.bin/node-red`、`.node-red-config/settings.js`、`.node-red-config/package.json`）を作る。`PATH` の先頭に偽の `npm` を置く（`.bin/node-red` を作るだけのもの）。そのうえで次を確かめる。
    - `swaps node_modules and writes settings`
    - `keeps dynamic deps package.json untouched`
    - `refuses custom NODE_RED_COMMAND`
    - `rolls back when npm fails`（偽の `npm` が終了コード1を返すと、元の `node_modules` と `settings.js` に戻っていて、`install-fail` が出ている）
  - `install.test.ts`:
    - `deletes asset on success`
    - `deletes asset on failure and timeout`
    - `buildInstaller payload extracts to a valid tarball`
- [ ] **Step 2: 実行して落ちることを確かめる。** → FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 実行して通ることを確かめる。** → PASS
- [ ] **Step 5: コミット** `feat: agent installer and install job`

### Task 8: プラグインの入口と httpAdmin のエンドポイント

**Files:**
- Create: `src/index.ts`, `src/local/routes.ts`
- Test: `test/integration/local.int.test.ts`

**Interfaces:**
- Consumes: ここまでのすべてのサービス
- Produces:
  - `default function (RED): void`。`RED.plugins.registerPlugin("enebular", {type: "enebular", onadd})`。`RED.settings.enebular?.role === "agent"` なら `bootAgent` を同期で呼び（`userDir = RED.settings.userDir`、`flowFile = RED.settings.flowFile || "flows.json"`、`print = console.log`）、エンドポイントは作らない。それ以外ならlocal役として次のエンドポイントを作る。すべて `RED.auth.needsPermission("flows.write")`（GETは `flows.read`）の後ろに置き、エラーは `{error: string}` で返す。
  - エンドポイント（接頭辞 `/enebular`）:
    - `GET /status` → `{loggedIn, email, projectId, openFlow: {id, title} | null, plaintext: boolean}`（パスワードとトークンは返さない）
    - `POST /login {email, password}`、`POST /logout`、`GET /projects`、`POST /project {projectId}`
    - `GET /flows` → enebularのフロー一覧
    - `POST /open {flowId}` → (1) 今のフローを `GET <admin>/flows` で取り、`backups/` に保存する (2) `openPayload` (3) `POST <admin>/flows`（ヘッダー `Node-RED-Deployment-Type: full`、`Node-RED-API-Version: v1`、受け取ったリクエストの `Authorization` をそのまま付ける。本文は、クレデンシャル付きのノードの配列）(4) `setOpenFlow` → `{warnings}`。`<admin>` は `http(s)://127.0.0.1:<RED.settings.uiPort><httpAdminRoot>`。
    - `POST /save {flows, packages}` → `FlowService.save(openFlowId, flows, packages, id => RED.nodes.getCredentials(id))`
    - `GET /versions`、`GET /versions/:vid`、`POST /versions {title, description, flows}`
    - `GET /agents` → 一覧に `{hasPlugin: boolean /*公開鍵を知っているか*/, overrides: boolean, fingerprint?}` を足したもの
    - `POST /agents/:aid/overrides/fields {nodes: {id, type, name, defs: Record<string, {type: "text"|"password"}>}[]}` → `{fields: {nodeId, nodeName, type, field, isPassword, set: boolean}[]}`（値は返さない。`defs` はエディタが `RED.nodes.getType(type).credentials` から作る）、`PUT /agents/:aid/overrides {values: Creds}`
    - `POST /deploy {versionId, agentIds}` → `{jobId}`、`GET /jobs/:id`
    - `POST /agents/:aid/install` → `{jobId}`

- [ ] **Step 1: 落ちる結合テストを書く。** `test/helpers/nodered.ts` で、このパッケージを読み込んだ純正Node-REDを起動する（`settings.js` の `nodesDir` にリポジトリのパスを指定する。または userDir の `node_modules` にシンボリックリンクを張る）。enebularの代わりに、テストの中で立てた偽のHTTPSサーバー、または `fetchImpl` を差し込む口（`RED.settings.enebular.fetch`。テスト専用で、文書には書かない）を使う。
  - `status hides secrets`
  - `open replaces flows and sets credentials`（そのあと `GET /credentials/mqtt-broker/<id>` で `has_password: true`）
  - `open writes a backup`
  - `open works with adminAuth`（`adminAuth` を有効にして、トークン付きで呼ぶ）
  - `save strips credentials`
  - `endpoints require permission`（adminAuth を有効にして、トークンなしなら401）
  - `agent role registers no endpoints`
- [ ] **Step 2: 実行して落ちることを確かめる。** `npx vitest run test/integration` → FAIL
- [ ] **Step 3: 実装する。**
- [ ] **Step 4: 実行して通ることを確かめる。** → PASS
- [ ] **Step 5: コミット** `feat: plugin entry and admin endpoints`

### Task 9: エディタのサイドバー

**Files:**
- Create: `plugin/enebular.html`
- Test: 手動（組み込みブラウザで確認する。手順は Step 3）

**Interfaces:**
- Consumes: Task 8 のエンドポイント
- Produces: `RED.plugins.registerPlugin("enebular", {onadd})` の中で `RED.sidebar.addTab({id: "enebular", label: "enebular", name: "enebular", iconClass: "fa fa-cloud", content})`

- [ ] **Step 1: 画面を作る。** サイドバーは上から次の区画にする。
  - ログイン（未ログインのときだけ）
  - プロジェクトの選択
  - 「開いているフロー」とフロー一覧（「開く」）
  - バージョン（一覧、「作成」、「中身」は JSON を `RED.editor.editJSON` か読み取り専用のダイアログで表示し、「コピー」も付ける）
  - agent一覧（状態、プラグインの印、指紋、上書きの印、「この機器用の値」「導入」）
  - 「配信」（バージョンとagentを選ぶダイアログ。進み具合は `GET /jobs/:id` を2秒ごとに取って表示する）

  `plaintext: true` なら、上部に警告の帯を出す。
- [ ] **Step 2: 保存をつなぐ。**
  - `RED.events.on("deploy", ...)` で、開いているフローがあれば `POST /save` を呼ぶ。本文は `{flows: RED.nodes.createCompleteNodeSet({credentials: false}), packages}`。`packages` は、各ノードの型について `RED.nodes.registry.getNodeSetForType(type)` の `module` と `version` を集めたもの（`node-red` と `node-red-node-*` のうち純正に同梱されているものは除く）。
  - 失敗したら、`RED.notify` で「enebularへの保存に失敗」と「再送」ボタンを出す。
  - 「開く」の前に、`RED.nodes.dirty()` が真なら確認ダイアログを出す。開いたあとは `location.reload()` する。
  - 「この機器用の値」では、`RED.nodes.getType(type).credentials` から項目の一覧を作って `POST` する。入力欄は、`password` の項目なら `type=password` にする。
- [ ] **Step 3: 手動で確かめる。** `npx node-red -u /tmp/nr-local`（このパッケージを `npm link` しておく）を起動し、組み込みブラウザで `http://127.0.0.1:1880` を開く。偽のenebular（Task 8 の偽サーバーを `npm run dev:fake` で単体で起動できるようにする）を相手に、ログイン → 開く → 編集 → デプロイ → バージョン作成 → 中身の確認、が通ることを確かめる。画面のスクリーンショットを残す。
- [ ] **Step 4: コミット** `feat: editor sidebar`

### Task 10: 本物のenebularとLimaのagentで通しの確認

**Files:**
- Modify: `src/enebular/api.ts`（`UNVERIFIED` を確かめて直す）、`README.md`（日本語と英語。導入、使い方、デモでの割り切り＝`x-source` のなりすまし、提案事項）
- Create: `docs/e2e-results.md`

- [ ] **Step 1: まだ確かめていないAPIを確かめる。** `scripts/probe.ts` で、デモ用のプロジェクトに対して `UNVERIFIED` の付いたルートを1つずつ呼ぶ。分かった形を `api.ts` に反映し、`UNVERIFIED` を消す。`agentId` を agent の環境変数から取れるか（Task 6）も、ここで確かめる。
- [ ] **Step 2: agentを用意する。** `limactl start enebular` で起動し、agentが接続していることを確かめる。
- [ ] **Step 3: 通しで確かめる。**
  1. 新しいフロー（mqtt-broker の設定にユーザー名とパスワード ＋ mqtt in → debug）をenebularに作る。
  2. 手元で開く → 編集 → デプロイ → バージョン作成。
  3. agentで「導入」→ `install-ok` と `pubkey` が出て、指紋が表示される。
  4. 配信 → `cred-ack`。
  5. agentのログで、MQTTに接続できたことを確かめる（デモの mosquitto に認証を設定しておく）。
  6. 「この機器用の値」で別のパスワードを入れて、もう一度配信 → 古いパスワードでは接続できず、新しいパスワードで接続できる。
- [ ] **Step 4: 何も残っていないことを確かめる。** `getAgent().envVariables` に `ENEBULAR_PLUGIN_CRED` がないこと。ファイルアセットの一覧にインストーラがないこと。enebularのフローの `sourceCode` に `credentials` を含む文字列（入れたパスワード）がないこと。
- [ ] **Step 5: 結果を書く。** `docs/e2e-results.md` に結果を書く（かかった時間、ログが届くまでの遅れ、うまくいかなかったこと）。
- [ ] **Step 6: コミット** `docs: e2e results and README`
