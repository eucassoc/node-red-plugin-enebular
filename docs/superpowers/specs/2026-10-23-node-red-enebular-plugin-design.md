# 純正Node-RED ⇄ enebular 連携プラグイン 設計書

日付: 2026-10-23
状態: 合意済み（2026-10-23）
置き場所: `~/work/node-red-plugin-enebular`（`~/work/enebular` と並びの独立リポジトリ。OSSとして公開予定）

凡例: **[決定]** ユーザーが決めたこと / **[設計者判断]** 設計者（Claude）の判断。読みながら確認してほしい箇所 / **[実装者に任せる]**

---

## 1. 目的と背景

enebularのフローを、ユーザーの手元の**純正Node-RED（エディタ・ランタイムとも無改造）**で編集し、enebular-agentの動いている機器でも**純正Node-REDで実行**できるようにする。

なぜ今やるのか:
- enebular上のクラウドエディタはHeroku上で動いていて、起動までに時間がかかる。
- ローカル版のenebular editorは、純正Node-REDとのバージョン差による不具合が多く、使いづらい。
- 開発側は、Node-REDのフォーク（`@uhuru/node-red`）とエディタを新しいNode-REDに合わせ続けるのが大変。

狙いは「Node-REDそのものは純正のまま。enebularとの橋渡しだけを、プラグインという薄い層で行う」こと。これでNode-REDが新しくなっても、enebular側の追従はプラグインだけで済む。

位置づけ: **[決定]** まずは開発チームへの提案用デモ。そのため、enebularの今の内部APIをそのまま使う。

成功の姿:
1. 手元の純正Node-REDで、enebular上のフローを一覧から選んで開き、編集してデプロイすると、enebularのフローが更新される。
2. クレデンシャル（パスワードやトークンなど）は手元にだけ保存され、フローを開くと自動で当てはまる。enebularには保存されない。
3. 手元のエディタから、agentへのバージョン作成・配信まで完結する。enebularの画面でNode-RED関連の操作をする必要がない。
4. 手元のボタン一つで、agentの機器のNode-REDが純正Node-RED＋プラグインに入れ替わる。そこへ配信したフローが、手元のクレデンシャル付きで動く。

## 2. 範囲

### やること（ゴール）
**[決定]** 手元のNode-REDエディタから次の操作ができる:
- enebularへのログイン、プロジェクトの選択
- enebularのフロー一覧と、フローを開く（手元のNode-REDに読み込む）
- 保存。手元でデプロイすると、enebularのフロー本体（source）に書き戻す
- フローのバージョン管理: バージョンの作成・一覧、各バージョンの中身の確認
- agent（エージェント実行環境）の一覧
- agentへの配信（バージョンを選んで配信）。必要なクレデンシャルの受け渡しも含む
- agentへの「純正Node-RED＋プラグイン」の導入（インストールボタン）

agent側（実行専用・一方通行）:
- agentが起動するNode-REDを純正にし、そこにagent側プラグインを加える
- 届いたクレデンシャルを復号して保存し、配信されたフローに当てはめる

### やらないこと（非ゴール）
- enebular-agent本体（`agent/` 側のソース）の改造。**[設計者判断]** agentは今の配布物のまま使う。
- enebularサーバー側の改造。新しいAPIキーや `x-source` の追加もしない（デモでは今のAPIを使う）。**[決定]**
- enebular独自のノード（`@uhuru/enebular-ai-contrib`、AIノードなど）の対応。**[決定]** 今回は不要。最初から入っていた firebase・pubnub・pi-gpio のノードも引き継がない。フローに必要なパッケージは、配信のときにagentが入れる今の仕組みに任せる。
- agentのNode-REDでエディタを使うこと。agent側は実行専用（`httpAdminRoot: false` のまま）。
- 複数人での同時編集や、フローのマージ。
- クラウド実行環境（Heroku上の実行環境）への配信。
- enebularにすでに保存されているクレデンシャルの移行。**[決定]** 次期の新enebularの開発として、開発陣と合意済み。デモは、新しく作ったフロー（クレデンシャルをenebularに持たないもの）で行う。**[設計者判断]** `credentialIds` が空でないフローを開いたときは、「enebular側のクレデンシャルは引き継がれず、保存すると参照が外れる」と警告する。保存は止めない。

### 失敗とみなすこと（アンチゴール）
- 平文のクレデンシャルが、一時的であってもenebularに送られる。
- Node-REDの内部（非公開）APIに頼り、Node-REDのバージョンが上がるたびに壊れる。enebular editorと同じ問題をくり返すことになる。
- 手元のNode-REDで、enebularと関係ない既存のフローがユーザーの気づかないうちに消える。
- 一時的に置いたデータ（暗号化したクレデンシャル、インストール用のファイルアセット）が、enebular上に残り続ける。

## 3. 前提と制約（調べて分かったこと）

### enebular API（`~/work/enebular/mcp-enebular` と `docs/probe-results.md` で動作確認済み）
- ログイン: `POST /api/v1/auth/login`、本文 `{email, password, policy:false}`。**`x-source: enebular-webui` ヘッダーが必須**（無いと403）。応答の `token` を `Authorization: Bearer` に付ける。401が返ったら再ログインする。デモでは、このWeb UIになりすます方法をそのまま使う。**[決定]** 提案資料には「本番では専用の `x-source` か、権限を絞ったAPIキーが必要」と書いておく。
- フローの取得: `GET /projects/:pid/flows/:fid` → `assetItem.sourceCode.flow`（あわせて `packages`、`credentialIds`）
- フローの保存: `PUT /projects/:pid/flows/:fid/source`。本文 `{flow, packages, credentialIds}` が、そのまま sourceCode として保存される。
- バージョン: 作成は `POST /projects/:pid/flows/:fid/versions` `{title, description}`（空のフローは400になる）、一覧は `GET` で同じパス。
- agentの一覧: `GET /projects/:pid/execution-environment/agent`。使うIDは `id`（`deviceId` とは別）。
- 配信: `POST /projects/:pid/execution-environment/agent/deploys/flow` `{assetId, assetVersionId, targetIds}`。配信の状態は `GET .../agent/:id/deploys`。
- 環境変数: `PUT .../agent/:id/env-variables` `{envVariables}`
- ログ: `GET .../agent/:id/logs`（最新のストリーム）。**enebularに反映されるまで30〜60秒かかる**。
- ファイルアセット: upload-info → PUT → `POST /projects/:pid/assets?type=file`。配信は `deploys/file`。`mcp-enebular/src/enebular/api.ts` の `uploadFile` が参考になる。
- フロー一覧のパスは未確認（APIの仕様書 `api.xlsx` にある `/projects/:pid/flows` 系）。**[実装者に任せる]** 実際に呼んで確かめる。バージョン単体の取得とアセットの削除のパスも同様。
- 参考実装として、`mcp-enebular/src/enebular/{client,api}.ts` はそのまま移植してよい。

### enebular-agent（github.com/enebular/enebular-runtime-agent、2025-08時点のソースを確認）
- agentは `node-red/` ディレクトリを `cwd` にして、`./node_modules/.bin/node-red -s .node-red-config/settings.js` を直接起動する（`npm start` ではない。`agent/src/enebular-agent.js:156`）。設定 `NODE_RED_COMMAND` があれば、そちらが優先される。中身はフォーク版の `@uhuru/node-red` 3.0系。`userDir` は `.node-red-config`。agentに同梱されているNode.jsは22.17.1で、Node-RED 4の条件を満たす。
- 配信を受けると、パッケージをダウンロードする → `flows.json` を書き込む → パッケージに `cred` があれば `flows_cred.json` を書き込む（`.config.runtime.json` の `_credentialSecret` を使い、aes-256-ctrで暗号化。これは純正Node-REDと同じ形式）→ フローが使うパッケージを `.node-red-config/package.json` の `enebular-agent-dynamic-deps` に入れ、`cwd=.node-red-config` で `npm install` する（ノードは `userDir/node_modules` に入るので、純正Node-REDでもそのまま読み込める）→ Node-REDを再起動する。
- 環境変数の消し方に注意。agentは、届いた環境変数の一式に含まれていない名前だけを消す。一式が空や `null` で届くと、`Object.keys(...obj)` という不具合（`node-red-controller.js` 657行目付近）のせいで消せない可能性がある。また、agentは環境変数を自分の `process.env` にも入れるため、その間にファイルアセットの `exec` で動くスクリプトからも見えてしまう。
- 環境変数が変わったときにNode-REDが再起動するのは、フローが有効で動いているときだけ。
- 起動に成功したかどうかは、標準出力に `Started flows` が出るかで判断している。純正Node-REDも同じ文言を出す。
- 環境変数は、Node-REDを起動するときの `process.env` に入る。値が変わるとNode-REDが再起動する。
- Node-REDの標準出力は、agentのログとしてenebularに送られる。enebular上のログで読める。
- ファイルアセットには `fileTypeConfig.exec`（配信の後に実行する。引数・環境変数・最大時間を指定できる）がある。
- agentを入れたときの標準のパス: `/home/enebular/enebular-runtime-agent/`。ファイルアセットの置き場は `ENEBULAR_ASSETS_DATA_PATH`。
- 試験環境: `~/work/enebular/demo/lima/enebular-gw.yaml`（Lima上のDebian 12。agentを導入済み）

### Node-RED
- **[設計者判断]** 対象は、純正Node-REDの最新安定版（4.x以降）。使うのは公開されている拡張の仕組みだけ。具体的には、プラグインの仕組み（`package.json` の `node-red.plugins`）、`RED.httpAdmin`、ランタイムのイベント、エディタ側の `RED.sidebar` などの公開API、管理API（`/flows`）。
- 手元のNode-REDは、一度に一つのフローの集まり（flows.json）しか持てない。

## 4. 全体の形

```
[手元PC] 純正Node-RED ＋ プラグイン（エディタ側UI ＋ ランタイム側）
     │  enebular 内部API（JWT, x-source: enebular-webui）
     ▼
[enebular] フロー / バージョン / agent一覧 / 配信 / 環境変数 / ファイルアセット / ログ
     │  AWS IoT（agentの既存の経路）
     ▼
[機器] enebular-agent（無改造） ── 起動 ──▶ 純正Node-RED ＋ プラグイン（agent側の役割）
```

**[設計者判断]** npmパッケージは一つにまとめ、手元用とagent用の役割を設定で切り替える。agentでは、インストール用スクリプトが書く `settings.js` が役割を「agent」にする。パッケージ名は仮に `node-red-plugin-enebular`（**[実装者に任せる]** 公開するときの名前は、商標を含めて提案のあとに決める）。ライセンスは **[設計者判断]** Apache-2.0（Node-REDと同じ）。

## 5. 手元側の動き

### 5.1 ログインと保管
- エディタのサイドバーに「enebular」タブを追加する。ここでメールアドレス・パスワードを入れてログインし、プロジェクトを選ぶ。
- **[設計者判断]** ログイン情報とプロジェクトIDは、Node-REDの `userDir` の中にあるプラグイン専用のファイル（例: `.enebular/config.json`、パーミッションは600）に保存する。パスワードは、Node-REDの `credentialSecret` と同じ鍵で暗号化して保存する。ブラウザ側には返さない。
- enebularとの通信はすべてランタイム側で行う。エディタからは `RED.httpAdmin` に追加したエンドポイントを呼ぶ。これらのエンドポイントにはNode-REDの管理者権限（`RED.auth.needsPermission`）を求める。

### 5.2 フローを開く
- 一覧からフローを選ぶと、ランタイムがenebularからフローを取得する。手元の保管庫にそのフロー用のクレデンシャルがあれば、ノードIDで突き合わせて付け加える。そのうえで、管理APIと同じ公開の手段（ランタイムの `flows` API、またはエディタの公開API）で、手元のNode-REDに「全体置き換え」でデプロイする。
- **[設計者判断]** 手元のNode-REDは、一度に一つのenebularフローと結びつける（「今開いているフロー」をサイドバーに表示する）。別のフローを開くと、手元のフローは全部置き換わる。そのため、
  - 開く前に、今のフローをバックアップする（`.enebular/backups/` に、時刻付きのファイルで保存する）
  - 未保存の変更がある、またはどのenebularフローとも結びついていないフローがある場合は、確認ダイアログを出す
- 足りないノード（パッケージ）があるときは、Node-REDの標準の警告（未知のノード）が出るのに任せる。**[実装者に任せる]** パレット管理から入れるよう案内する文言を出すかどうか。

### 5.3 保存（デプロイ）
- **[決定]** 手元のNode-REDで「デプロイ」すると、それがenebularへの保存になる。
- ランタイムのデプロイ完了のイベントを受けて、次のことを行う:
  1. 今のフロー一式（クレデンシャルを除く）を `PUT .../source` で送る。`packages` には、使っている純正以外のノードのモジュール名とバージョンを入れる（agentが配信のときに入れるため）。`credentialIds` は `[]`。
  2. クレデンシャルは、手元の保管庫（`.enebular/credentials/<flowId>.json`。`credentialSecret` と同じ鍵で暗号化）にだけ保存する。
- 送る前にフローから資格情報を必ず取り除く（Node-REDの `flows` APIはクレデンシャルを返さないが、念のためノードの `credentials` プロパティを消してから送る）。
- 保存に失敗したら、サイドバーとNode-REDの通知で知らせる。手元のデプロイは成功したままなので、「enebularへの保存に失敗、再送ボタン」を出す。**[設計者判断]**
- **[決定]**（ユーザー決定 2026-10-23）同じenebularフローを複数の人がこのプラグインで編集することがあるため、衝突を検出する。以前の「同時編集は考えない」という決定はこれで置き換える。
  - 基準（ベースライン）: フローを開いたとき、と保存に成功するたびに、enebular上のフロー（クレデンシャルを除き、ノードをidで並べ替えて正規化。`sameFlow` と同じ正規化）のハッシュを、フローIDごとに `.enebular/baselines.json`（平文）へ保存する。再起動しても残る。
  - 保存（`PUT .../source`）の前、と配信（deploy-current）の途中の再保存の前に、enebular上のフローを読み戻す。ハッシュが基準と違い、**かつ** 手元のフローと `sameFlow` でもない場合は競合とする。PUTはせず、`ConflictError` を出し、ルートは 409 `{error:"conflict"}` を返す。
  - 読み戻した内容が手元と同じ（同じ変更を他の人がした）なら、基準を更新して警告なしで進む。基準がまだ無い（古い版からの更新）ときは、その時点のenebularの内容を基準にして進む（情報ログを出す）。
  - サイドバーの選択肢: 「enebularの内容を開き直す」（`/open` の流れ。手元のフローは先にバックアップ）、「手元の内容で上書き」（他の人の変更が失われる旨を確認してから `force:true` で保存）、「キャンセル」（何も保存せず、サイドバーに「enebularに保存されていません」の警告と再試行を残す）。配信では、競合したジョブが理由 `conflict` で失敗し、ダイアログに同じ選択肢を出す。

### 5.3.1 機器ごとのクレデンシャル
**[決定]** 機器ごとに違うクレデンシャルを使えるようにする。ただし、画面の操作は複雑にしない。
**[設計者判断]** 形:
- 基本は「フロー共通の値」。手元のNode-REDで普通にノードを編集して入れた値がこれになる。何もしなければ、すべてのagentに同じ値が届く（今まで通りの使い方）。
- agentの一覧の各行に「この機器用の値」ボタンを置く。押すと、そのフローの中で、クレデンシャルを持つノードとその項目（ノードの型の定義 `credentials` から取る。`password` 型は伏せ字で表示）の一覧が出る。上書きしたい項目にだけ値を入れる。入れなかった項目は共通の値を使う。
- 上書きした値は `.enebular/credentials/<flowId>/agents/<agentId>.json` に保存する（共通の値と同じ方法で暗号化する）。上書きがあるagentは、一覧に印を付ける。
- 配信のときは、agentごとに「共通の値＋そのagentの上書き」を合わせたものを、そのagentの公開鍵で暗号化して送る（暗号化はもともとagentごとなので、送る手順は変わらない）。
- 手元のNode-REDで動くのは、常に共通の値。

### 5.4 バージョン
- サイドバーに、開いているフローのバージョン一覧（タイトル・説明・作成日時）を表示する。
- 「バージョンを作成」: タイトルと説明を入力し、`POST .../versions` を呼ぶ。手元にenebularへの未保存の変更があれば、先に保存する。
- **[設計者判断]** 保存・バージョン作成・配信は、手元のランタイムの中で一つの列に並べて順番に実行する（同時に走らせない）。バージョンを作る直前に、enebular上のフロー本体を読み戻し、手元のフロー（クレデンシャルを除く）と同じかを比べる。違っていたら、作らずに知らせる。配信はバージョンIDを指定するので、配信のあとの保存は、配信中のagentには影響しない。
- 「中身を確認」: バージョンのフローを読み取り専用で見られるようにする。**[実装者に任せる]** 見せ方。たとえばJSONの表示や、ノード一覧と今のフローとの差分（`mcp-enebular/src/flow/diff.ts` が参考になる）。
- そのバージョンに戻す操作は範囲外とする。**[設計者判断]** ただし、中身をJSONとして取り出し、Node-REDの読み込みに使えるようにしておく。

### 5.5 agent一覧と配信
- サイドバーにagentの一覧を表示する（名前・接続の状態・今のフロー・そのagentにプラグインが入っているか）。
- 「配信」: バージョンとagent（複数可）を選ぶ → `deploys/flow` を呼ぶ → 配信の状態をポーリングして表示する。
- 配信が終わったら、6章の手順でクレデンシャルを受け渡す。プラグインが入っていないagentには、配信の前に警告を出す（クレデンシャルが届かないため）。

### 5.6 インストールボタン
- agentごとに「純正Node-RED＋プラグインを導入」ボタンを置く。押すと:
  1. インストール用のシェルスクリプトをファイルアセットとして登録する（`exec: true`）。
  2. そのagentに配信する。
  3. スクリプトの終了と、新しいNode-REDの起動を確かめる（ログ、または配信の状態で）。
  4. **終わったら（成功でも失敗でも）、そのファイルアセットをenebularから削除する。**
- スクリプトがすること（agentの機器上、agentの実行ユーザーで）:
  - `node-red/` の `package.json` の依存を `node-red`（純正）と `node-red-plugin-enebular` だけにして、`npm install` する。enebular独自のノードは外す。終わったら、agentが起動する `node-red/node_modules/.bin/node-red` があることを確かめる。`.node-red-config/package.json`（`enebular-agent-dynamic-deps`）には手を付けない。
  - `NODE_RED_COMMAND` が独自のものに設定されていたら、何もせずエラーで終わり、理由をログに出す。
  - `.node-red-config/settings.js` を、純正Node-RED向けに書き直す。`httpAdminRoot: false`、役割はagent。`credentialSecret` は設定しない（純正Node-REDも `.config.runtime.json` の `_credentialSecret` を使うので、そのまま引き継がれる）。
  - 元に戻せるよう、元の `package.json`、`package-lock.json`、`settings.js` をバックアップする。`node_modules` は新しいものを別の場所に作ってから入れ替える（作っている間も、agentが起動する `.bin/node-red` を消さないため）。
  - **[設計者判断]** プラグイン本体はnpmに公開せず、`npm pack` した tarball をインストール用のファイルアセットに同梱する（スクリプトと tarball を一つにまとめる。たとえば自己展開形式のシェルスクリプトにする）。`node-red` 本体は、機器がnpmレジストリから取る。公開の名前が決まる前でもデモができる。
  - **[設計者判断]** 試験の対象は、Limaの Debian 12（aarch64）で、agent v2.18系を標準のパスに入れたもの。Raspberry Pi などの実機は、標準のパスで同じ構成なら動く想定で、通しの確認は対象外とする。npmでの導入には時間がかかるので、`maxTime` は長め（例: 30分）にする。
  - Node-REDを再起動させる。**[実装者に任せる]** 方法。候補は「スクリプトが終わったあと、手元から環境変数を更新して、agentに再起動させる」。
- **[実装者に任せる]** 機器にnpmやNode.jsのバージョンが足りない場合の扱い。純正Node-REDの最新版が必要とするNode.jsのバージョンと、agentに同梱されているNode.jsを確かめ、足りなければスクリプトをエラーで終わらせて、理由をログに出す。
- 「元に戻す」ボタンは、あれば望ましい（バックアップから戻す、同じ仕組みのスクリプト）。**[設計者判断]** 優先度は低い。

## 6. クレデンシャルの受け渡し（手元 → agent）

**[決定]** クレデンシャルは手元からagentへ、手間なく移せるようにする。途中でenebular（とその奥のMQTTなど）を一時的に通すのはよい。ただし、不要になったら**すぐにenebularから削除する**。

**[設計者判断]** 方式:
1. **鍵の準備**: agent側プラグインは、初めて起動したときに鍵ペアを作る（X25519など。Node.jsの `crypto` だけで足りるもの）。秘密鍵は `userDir` の中に600で保存し、機器の外には出さない。公開鍵とその指紋は、起動のたびに標準出力に決まった書式で出す（例: `[enebular-plugin] pubkey <base64>`）。この出力は、agentのログとしてenebularに届く。
2. **公開鍵の取得**: 手元のプラグインは、agentのログからその行を読み、agentごとに公開鍵を保存する（初めて見たときに指紋をサイドバーに表示する。TOFU方式）。ログに出るまで30〜60秒かかるので、インストールの直後は「agentの準備中」と表示する。
3. **送る**: 配信のあと、手元のプラグインはそのフローのクレデンシャル（ノードIDをキーにしたもの。5.3.1の機器ごとの上書きを合わせたもの）を、agentの公開鍵で暗号化する（ECIES相当の方式。一時的な鍵＋AES-GCM）。それを、決まった名前の環境変数（例: `NRPE_PLUGIN_CRED`。値は暗号文＋フローID＋送った日時）として `PUT .../env-variables` で送る。このとき、既存の環境変数は保ったまま足す。
4. **受け取る**: agentが環境変数を受け取ってNode-REDを再起動すると、agent側プラグインが起動の途中でそれを復号し、自分の保管庫（`userDir` 内のファイル。機器の秘密鍵で暗号化する）に保存する。そのうえで、受け取ったことを標準出力に出す（例: `[enebular-plugin] cred-ack <flowId> <送った日時>`）。
5. **消す**: 手元のプラグインは、ログで受け取りを確かめたら、すぐに環境変数からその値を消す。一定時間（**[実装者に任せる]** 例: 5分）たっても受け取りが確かめられない場合も、消してから失敗と表示する。消すと、agentはもう一度Node-REDを再起動する。デモではこれを受け入れる。
6. **当てはめる**: agent側プラグインは、フローが始まる前に、保管庫のクレデンシャルをノードIDで突き合わせて当てはめる。agentの配信は `flows.json` を上書きするが、保管庫は別のファイルなので消えない。
   - enebular側のエディタは廃止予定なので、enebularから `cred` 付きのフローが配信される場合は考えない。**[決定]** `flows_cred.json` に値があっても、プラグインの保管庫の値で上書きしてよい。
   - **[決定]** 一度受け渡した（受け取りが確認された）フローについては、受け渡しのたびに、そのフローのノードのクレデンシャルは受け取った一式で置き換わるか消える。前回の一式にあったノードと、そのフローファイルにあるノードのうち、新しい一式に無いものは消す（空の一式なら全部消える）。機器で直接入れた値や、enebular の `cred` 付きの配信で届いた値も同じ。`flows_cred.json` を書き換えられたときだけ受け取りを返す。
   - **[実装者に任せる]** 当てはめ方。候補は (a) agent用の `settings.js` で、純正の `localfilesystem` を包むストレージモジュールを指定し、`getCredentials` で保管庫と合わせる、(b) agent側プラグインが起動の途中で `flows_cred.json` を書き出す。Node-REDの非公開の内部に頼らない方を選ぶ。(a) はインストール用スクリプトで `settings.js` を書けるので、実現しやすい。

- **[設計者判断]** 環境変数の一式が空にならないよう、プラグインは目印の変数（例: `NRPE_PLUGIN=1`）を常に一つ残す。消すときは、「今の一式からクレデンシャルの変数だけを除いたもの」を送る（agentの、一式が空のときの不具合を避けるため）。
- フローが無効になっているagentでは再起動が起きず、受け渡しが進まない。その場合は送る前に警告を出す。
- 送っている間は、ファイルアセットの `exec`（インストールボタンを含む）を同時に動かさない（暗号文がスクリプトの環境変数に見えるため。暗号文なので漏れてもすぐ困ることはないが、避ける）。

注意（実装者が確かめること）:
- 環境変数の大きさの上限（AWS IoTのシャドウの上限は8KB程度）。超える場合は分割するか、代わりの経路としてファイルアセット（`exec` なし。受け取りの確認後に削除する）を使う。
- 環境変数の名前は、agentのものやユーザーのものとぶつからないようにする。
- 暗号文に送った日時とフローIDを含め、古いものを再び受け取っても無視する。

## 7. 安全面
- 平文のクレデンシャルは、手元のNode-REDのランタイムと、agentの機器の中にしか存在しない。
- 手元に保存するもの（enebularのパスワード、クレデンシャルの保管庫）は、Node-REDの `credentialSecret` を使って暗号化する。`credentialSecret` が `false` のときは、暗号化されないことをサイドバーで警告する。
- プラグインのHTTPエンドポイントは、Node-REDの管理者の認証の後ろに置く。ブラウザにenebularのトークンやパスワードを返さない。
- enebularへの通信は `https` だけにする。

## 8. 試し方
- **[設計者判断]** 単体テストは、enebular APIをにせもの（`fetch` を差し替える。`mcp-enebular/test/helpers/fakeFetch.ts` の方式）にして書く。暗号の往復、クレデンシャルの付け外し、パッケージの抽出、受け渡しの手順（受け取りを確かめたら消す、時間切れでも消す）を試す。
- 結合テストは、手元で純正Node-REDを `node-red-node-test-helper` か実際のプロセスとして立ち上げ、プラグインを読み込ませて試す。
- 通しの確認は、Limaのagent機器（`enebular-gw.yaml`）と、デモ用のenebularプロジェクトを使う。手元で開く → 編集・デプロイ → バージョン作成 → インストール → 配信 → agentで、クレデンシャルを使うノード（例: MQTTブローカーのユーザー名・パスワード）が動く → enebular上に環境変数・ファイルアセットが残っていない。

## 9. 実装者に任せること（まとめ）
- フロー一覧・バージョン単体の取得・アセットの削除の、実際のAPIのパス
- サイドバーの画面の作り（タブの中の構成、見た目）
- バージョンの中身の見せ方
- agentの再起動のさせ方、Node.jsのバージョンを確かめる方法
- agent側のクレデンシャルの当てはめ方（6章の (a)/(b)）
- 受け取りを待つ時間、ポーリングの間隔
- 言語（**[設計者判断]** の初期値はTypeScriptで書き、ビルドしたJSを公開する。ただしNode-REDのエディタ側のファイル（HTML/JS）は素のJSで書く）
