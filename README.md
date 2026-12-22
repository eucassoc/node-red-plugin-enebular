# @eucassoc/node-red-plugin-enebular

純正 Node-RED と enebular をつなぐ Node-RED プラグイン。一般社団法人エンドユーザーコンピューティング協会（EUCA）が開発・公開しています。株式会社ウフルの公式製品ではありません。
A Node-RED plugin that bridges stock Node-RED with the enebular IoT platform, developed and published by the End User Computing Association (EUCA). It is not an official product of Uhuru Corporation.

- [日本語](#日本語)
- [English](#english)

---

## 日本語

### ご利用にあたって
- このプラグインは EUCA が開発・公開しているもので、enebular を提供する株式会社ウフルの公式製品ではありません。「enebular」の名称は、対応するサービスを示すために使っています。
- このプラグインを使って enebular を利用する場合も、**enebular 利用規約が適用されます**。
- ウフルは、このプラグインの動作、サポート、API の互換性を保証しません。enebular の API は予告なく変わることがあります。
- **インストーラで Node-RED を入れ替えた実行環境は、ウフルのサポート対象外です。** 元に戻す手順は下の「元に戻す」にあります。
- このプラグインへのお問い合わせは、[GitHub Issues](https://github.com/eucassoc/node-red-plugin-enebular/issues) で EUCA が受け付けます。ウフルのサポートへは問い合わせないでください。
- メールアドレスとパスワードは enebular へのログインにだけ使い、EUCA や第三者のサーバーには送りません。

### できること
- 手元の純正 Node-RED のサイドバー「enebular」から、ログイン、プロジェクト選択、フロー一覧、フローを開く。
- 手元でデプロイすると enebular のフローに保存する（クレデンシャルは取り除いて送り、手元の `.enebular/` に暗号化して保存）。
- バージョンの作成・一覧・中身の確認。
- 実行環境の一覧、バージョンの配信、クレデンシャルの受け渡し（実行環境の公開鍵で暗号化して環境変数で一時的に送り、受け取りを確かめたら、または5分たったら消す）。
- 機器ごとのクレデンシャル（ボタン「device values」）。
- 実行環境の Node-RED を純正 Node-RED 5.0.9 ＋ このプラグインに入れ替える「install」ボタン。

### 必要なもの
- 手元: Node-RED 4 以上、Node.js 22.9 以上。`settings.js` に `credentialSecret` を設定することを強く勧めます（未設定でも動きますが、`.enebular/` が平文になり、サイドバーに警告が出ます）。
- 実行環境: enebular-agent（v2.18 系、標準のパス `/home/enebular/enebular-runtime-agent`）、Node.js 22.9 以上。
- **前提条件（実行環境側）: `node-red/` ディレクトリが実行環境の実行ユーザーの持ち物であること。** enebular のファイルアセットの `exec` は root ではなく実行環境の実行ユーザー（標準では `enebular`）で動きます。標準の導入では `node-red/` が `root` の持ち物のため、そのままではインストーラが書き込めず、`install-fail node-red not writable by enebular` で止まります。導入の前に機器で次を実行してください:

  ```sh
  sudo chown -R -h enebular:enebular /home/enebular/enebular-runtime-agent/node-red
  ```

  元に戻すとき（標準の導入時の持ち主に戻す。先に下の「元に戻す」を済ませてください）:

  ```sh
  sudo chown -R -h root:root /home/enebular/enebular-runtime-agent/node-red
  sudo chown -R -h enebular:enebular /home/enebular/enebular-runtime-agent/node-red/.node-red-config
  ```

### 手元への導入
Node-RED のユーザーディレクトリで npm から入れて、Node-RED を再起動します（`node-red` には依存しないので、2つ目の Node-RED は入りません。対応する版は `package.json` の `node-red.version`（`>=4.0.0`）で示しています）。

```sh
cd ~/.node-red && npm install @eucassoc/node-red-plugin-enebular
node-red                                          # 再起動
```

ソースから入れるときは tarball を作ります。

```sh
git clone https://github.com/eucassoc/node-red-plugin-enebular.git && cd node-red-plugin-enebular
npm install && npm run build && npm pack          # eucassoc-node-red-plugin-enebular-0.1.0.tgz
cd ~/.node-red && npm install /path/to/eucassoc-node-red-plugin-enebular-0.1.0.tgz
```

### 他の人との同時編集（競合の検出）
フローを開いたとき、と保存に成功するたびに、enebular 上のフローの目印（ハッシュ。クレデンシャルを除き、ノードの順序を無視）を `.enebular/baselines.json` に記録します。保存の前に enebular 上のフローを読み直し、目印が変わっていて、しかも手元と違うときは**競合**として、何も保存せず 409 `conflict` を返します。サイドバーには「enebularの内容を開き直す」（手元のフローは先にバックアップ）・「手元の内容で上書き」（確認あり。他の人の変更は失われます）・「キャンセル」（「enebular に保存されていません」の警告と再試行ボタンが残ります）が出ます。配信（deploy）の途中の再保存で競合したときも同じ選択肢です。enebular 上が手元と同じ内容なら警告なしで進み、目印がまだ無い（古い版からの更新）ときは、その時点の enebular の内容を目印にして進みます。

### 使い方
表示言語は Node-RED の言語設定（ユーザー設定 → 言語）に従います（日本語・英語）。以下のボタン名は英語表示のものです（日本語表示では「ログイン」「開く」「作成」「デプロイ」などになります）。

1. サイドバーの「enebular」タブでメールアドレスとパスワードを入れて「log in」し、プロジェクトを選ぶ。
2. フロー一覧から「open」。enebular のフローは**新しいタブとして追加**され、手元のフロー（とそのクレデンシャル）はそのまま残ります。追加したタブが前面に出ます。開いているフローのタブには、タブ名の前に enebular のロゴが付きます（表示だけで、タブ名は変えないので enebular には保存されません）。
   - どのタブ・設定ノードがその enebular のフローかを `.enebular/flow-tabs.json`（ID だけ）に記録します。enebular に保存するとき・バージョンを作るとき・配信するときは、**そのタブと、タブ内のノードが使う設定ノード・サブフロー**だけを送り、手元の他のタブは送りません。タブ内で新しく追加した設定ノードも含まれます。新しく作ったタブや手元のタブは、そのままでは含まれません。
   - enebular のフローは一度に1つだけ開きます。別の enebular のフローを開くと、今開いているフローのタブは閉じます（enebular に保存していない変更は失われます。開く前の確認で知らせます）。同じフローをもう一度「open」すると（競合のときの「enebularの内容を開き直す」も同じ）、そのフローのタブだけを enebular の内容で置き換えます。どちらの場合も、手元のフローと、それが使っている設定ノードは残します。
   - 開いているフローは、フロー一覧で「開いています」と表示し、「フロー」の下に「プロジェクト名/フロー名」で出します。
   - 手元のタブを enebular のフローに入れるには、そのタブを表示して、「開いています」の下の「enebular のフローに入れる」を押します。外すときは「enebular のフローから外す」です（タブはエディタに残ります。最後の1つは外せません）。どちらも、そのあとすぐ enebular に保存するので、先に Node-RED でデプロイしておきます。タブ内のノードが使う設定ノードは、一緒に入り、外したタブだけが使っていた設定ノードは enebular に送られなくなります（エディタには残ります）。
   - 「フロー」の見出しの右の「new」で、enebular に空のフローを作り（名前を聞きます。初期値は「Node-RED 日時」）、そのフロー名の空のタブで開きます。開いていた enebular のフローのタブは、別のフローを開くときと同じく閉じます。
   - フロー一覧の各行の「delete」で、enebular 上のフローを削除します（確認あり。enebular 上のフローとそのバージョンは元に戻せません）。開いているフローを削除したときは、そのタブはエディタにふつうのタブとして残し、結び付きを外します。このプラグインがそのフローのために手元に持っていたもの（タブの記録、目印、クレデンシャル、デバイス固有の値）は消します。
   - 手元に、enebular のフローと同じ ID の**別の**ノードがあるときは、手元のフローを置き換えないよう、何もせずに 409 `ids in use` で止めます（まったく同じノードなら共有します）。
   - タブを持たない enebular のフロー（空のフローなど）は、フロー名の新しいタブを作ってそこに置きます。
   - enebular のフローのタブをすべて削除してデプロイすると、enebular には保存せず、結び付きを外します。
   - 0.1.1 までに開いたフロー（エディタ全体がそのフローだった）は、enebular 上のタブを手がかりに同じ扱いになります。
   - 念のため、開く直前のエディタのフローを `.enebular/backups/` に平文の JSON で保存します（`GET /flows` の中身なのでクレデンシャルは含みません）。「restore previous flows」で最新のバックアップに戻せます（全体デプロイ。enebular のフローとの結び付きは外れます）。
3. 普通に編集して Node-RED の「デプロイ」→ enebular に保存されます。クレデンシャルは enebular に送られません。
4. 「Versions」の見出しをクリックして開き（初期状態は閉じています）、「create」（タイトルは30文字まで。enebular の制限）。
5. 実行環境一覧で、プラグインのない実行環境に「install」。インストーラ（ファイルアセット）を配信し、`install-ok` と公開鍵（`pubkey`）を確かめ、指紋を表示します。ファイルアセットは成功・失敗にかかわらず削除します。
   - **導入の最後に、環境変数を変えて実行環境の Node-RED を再起動させます。実行環境がこの変更で再起動するのはフローが動いているときだけです。** フローが動いていない実行環境では、先に何かフローを配信してから「install」してください。
   - すでにプラグインがある実行環境には「プラグインを更新」が出ます。同じインストーラのジョブを再実行します（実行環境側の Node-RED が再起動されます）。プラグインのバージョンが分かるときは、一覧に `v…` で表示します。
6. 必要なら「device values」で、その実行環境だけのパスワードなどを入れる。
7. 実行環境を選んで「deploy」。今のNode-REDで最後にデプロイした内容を配信します（enebular に未保存なら先に保存し、直近のバージョンと同じならそれを、違えば「Node-RED 日時」のバージョンを作ります）。エディタに未デプロイの変更があるときは、先にNode-REDでデプロイするよう案内します。過去のバージョンに戻すときは、バージョンの「このバージョンを配信」を使います。配信のあと、クレデンシャルを暗号化して受け渡します。クレデンシャルが何も入っていないフローでは受け渡しを省き（環境変数の変更も再起動も待ちもなし）、「認証情報なし」と表示して完了します。
8. 実行環境の鍵が変わると（再導入など）赤い「key changed」と、固定済みの指紋・今の指紋が出ます。その実行環境にはクレデンシャルを送りません。理由が分かっていれば「forget key」で両方の指紋を確かめてから固定済みの鍵を消すと、次の更新で今の鍵を固定します。
- プロジェクトを切り替えても、開いているフローはそのまま開いています。「フロー」の下に「開いています」と「プロジェクト名/フロー名」で出し続け、Node-RED でデプロイすると、そのフローのプロジェクトに保存します。実行環境へのデプロイとデバイス固有の値は、実行環境一覧が選んだプロジェクトのものなので、開いているフローのプロジェクトを選んでいるときだけ使えます。

### 途中で止まったときの後始末
インストーラのファイルアセット、`NRPE_PLUGIN_CRED`、`NRPE_PLUGIN_RESTART` は、作る**前に** `.enebular/pending-cleanup.json`（平文。ID と変数名だけで秘密は含みません）に記録し、片付けが済んだら消します。手元の Node-RED が作業の途中で止まった場合は、起動（またはログイン）後に enebular を使う最初の要求のときに、共有キューを通して片付けます（`NRPE_PLUGIN=1` は残し、環境変数の一式を空にしません）。結果は Node-RED のログ（`[enebular] cleanup: ...`）に出ます。失敗したものは記録を残し、1分後以降の次の要求でやり直します。

### 実行環境上のクレデンシャルについて
フローのクレデンシャルを一度受け渡したあとは、その実行環境で、そのフローのノードのクレデンシャルは**受け渡しのたびに置き換わるか消えます**。受け取った一式に無いノード（前回の一式にあったノード、またはそのフローファイルにあるノード）の値は消えます。実行環境で直接入れた値や、enebular の `cred` 付きの配信で届いた値も同じです。値を残したいときは、サイドバーの「デバイス固有の値」に入れてください。
複製したフローがノード ID を共有している場合は、安全側に倒します。あるフローの受け渡しで ID の値を置き換えた・消したあと、その ID は、もう一方のフローの受け渡しが届くまで、そのフロー側の値で上書きされません（意図した動作です）。持ち主の記録（`agent-owners.json`）は、ID がフローファイルにも保管庫にも無くなると消えます。

### 環境変数（実行環境）
- `NRPE_PLUGIN=1` … 目印。常に残します（環境変数の一式を空にしないため）。
- `NRPE_PLUGIN_CRED` … 暗号化したクレデンシャル。受け取りを確かめたら（または時間切れで）消します。
- `NRPE_PLUGIN_RESTART` … 導入後の再起動用。すぐに消します。
- **enebular は `ENEBULAR_` で始まる環境変数名を受け付けません（HTTP 400）。** そのため接頭辞は `NRPE_` です。

### 注意
- このプラグインは、enebular の Web 画面が使っている API（公開 API ではありません）を、ウフルの許諾を得て、利用者本人のアカウントで使っています。すべての要求に `x-source: enebular-webui` を付けます。API は予告なく変わることがあり、そのときはこのプラグインが動かなくなることがあります。
- 実行環境の状態（`install-ok`、`pubkey`、`cred-ack`）は実行環境のログでしか確かめられません。enebular のログは 30〜60 秒遅れて届き、**行が欠けることがあります**（通しの確認で実際に起きました。`docs/e2e-results.md`）。導入の完了はファイル配信の状態でも確かめますが、`pubkey` と `cred-ack` はログだけが頼りです。`cred-ack` が届かなかった場合も、時間切れでクレデンシャルの環境変数は必ず消します（機器側にはすでに保存されていることが多いです）。
- 実行環境一覧の API（`GET .../execution-environment/agent`）が返すのは `id`、`deviceId`、`identifier`、`connectionId`、`title` だけです（確認済み）。接続状態や今のフローは含まれないため、一覧には出していません。
- 実行環境の Node-RED は純正 5.0.9 に入れ替わります。enebular 独自のノード（`@uhuru/enebular-ai-contrib` など）や、最初から入っていた firebase・pubnub・pi-gpio などのノードは引き継ぎません。
- **元に戻す:** 入れ替えた実行環境はウフルのサポート対象外です。元に戻すには、機器で `installer/rollback.sh` を実行環境の実行ユーザーで実行し、実行環境を再起動します（`sudo -u enebular bash rollback.sh && sudo systemctl restart enebular-agent-enebular`）。スクリプトは **`node_modules` を含むバックアップのうち最も古いもの**（`node-red/.enebular-backup-*`）を選びます。失敗した実行のバックアップには `node_modules` がないためです。今の実行環境は消さずに `node-red/.enebular-rolledback-*` へ移します。使ったバックアップは `node-red/.enebular-restored-*` に名前を変えます。今の `node-red/package.json` が `@eucassoc/node-red-plugin-enebular`（名前を変える前の `node-red-plugin-enebular` も含みます）に依存していなければ（すでに戻した後など）「`rollback-fail not a plugin runtime`」で何もせずに止まるので、2回実行しても安全です。詳しくは `docs/e2e-results.md`。

### enebular への提案
1. 外部ツール向けの正式な API（API キー、または専用の `x-source`）。
2. `ENEBULAR_` で始まる環境変数名の制限を文書にする（今は 400 「要求の形式が正しくありません」だけ）。
3. 実行環境からの状態の通知を、ログ以外の確かな経路で（たとえば実行環境のシャドウや状態 API に任意のキーを書ける）。ログは行が欠けることがあるため。
4. ログの取得 API（`.../logs/filter?startTime&endTime`）を公式にし、欠けた行を取り直せるようにする。
   - 実測: 実行環境のジャーナルには `cred-ack` が 11:41:14 (UTC) にあるのに、enebular の `logs/filter` には、その分の行が通常約60行のところ 17 行（11:45 は 18 行、11:46 は 8 行）しかありません。欠けた行は機器のジャーナルには残っています。Node-RED の再起動の前後の数十秒の行が（遅れるのではなく）失われ、受け渡しのたびに再起動が起きるため、確認の行がその間に落ちます。
   - **提案: enebular-agent が Node-RED の標準出力をバッファし、再起動をまたいで送り切るようにする。**
   - このリポジトリの対策: 実行環境側のプラグインは、起動後 30・60・120 秒に、その起動で出した `pubkey` と `cred-ack` をもう一度出します。5分のタイムアウトのあとは +2・+5・+10 分にログを読み直し、後から届いた確認は「完了（確認が遅れて届きました）」と表示します。
5. ファイルアセットの `exec` を実行するユーザーと、`node-red/` の持ち主をそろえる（または権限のある実行方法を用意する）。
6. 失敗したファイル配信を実行環境が自動で3回までやり直すこと、ファイルアセットを消しても機器上のファイルは残ることを文書にする。
7. バージョンのタイトルの上限（30文字）を文書にする。

---

## English

### Before you use it
- This plugin is developed and published by EUCA. It is not an official product of Uhuru Corporation, the provider of enebular. The name "enebular" is used only to identify the service it works with.
- **The enebular Terms of Service apply** when you use enebular through this plugin.
- Uhuru does not guarantee this plugin's behaviour, support or API compatibility. The enebular API may change without notice.
- **An execution environment whose Node-RED was replaced by the installer is not supported by Uhuru.** See "To roll back" below for how to undo it.
- Questions about this plugin are handled by EUCA through [GitHub Issues](https://github.com/eucassoc/node-red-plugin-enebular/issues). Please do not contact Uhuru's support about it.
- Your email address and password are used only to log in to enebular. They are never sent to EUCA or any third-party server.

### What it does
- From the "enebular" sidebar of a stock Node-RED: log in, pick a project, list flows, open a flow.
- A local deploy saves the flow to enebular. Credentials are stripped before sending and kept only in `.enebular/`, encrypted.
- Create, list and inspect versions.
- List execution environments, deploy a version, and hand credentials over: they are sealed to the execution environment's public key, sent briefly as an env variable, and removed when the execution environment acknowledges them or after 5 minutes.
- Per-device credential values (the "device values" button).
- An "install" button that replaces the execution environment's Node-RED with stock Node-RED 5.0.9 plus this plugin.

### Requirements
- Local: Node-RED >= 4 and Node.js >= 22.9. Set `credentialSecret` in `settings.js`. Without it the plugin still works, but `.enebular/` is stored in plain text and the sidebar shows a warning.
- Execution environment: enebular-agent v2.18.x at the standard path `/home/enebular/enebular-runtime-agent`, Node.js >= 22.9.
- **Precondition (execution environment): the execution environment's run user must own `node-red/`.** enebular runs file-asset `exec` scripts as the execution environment's run user (`enebular` by default), not as root. On a standard execution environment install `node-red/` is owned by `root`, so the installer stops with `install-fail node-red not writable by enebular`. Run this on the device before installing:

  ```sh
  sudo chown -R -h enebular:enebular /home/enebular/enebular-runtime-agent/node-red
  ```

  To revert to the standard ownership (roll back the runtime first, see below):

  ```sh
  sudo chown -R -h root:root /home/enebular/enebular-runtime-agent/node-red
  sudo chown -R -h enebular:enebular /home/enebular/enebular-runtime-agent/node-red/.node-red-config
  ```

### Install (local)
Install it from npm in your Node-RED user directory, then restart Node-RED. It does not depend on `node-red`, so no second Node-RED is installed; the supported range is declared as `node-red.version` (`>=4.0.0`) in `package.json`:

```sh
cd ~/.node-red && npm install @eucassoc/node-red-plugin-enebular
node-red                                          # restart
```

To install from source, build a tarball:

```sh
git clone https://github.com/eucassoc/node-red-plugin-enebular.git && cd node-red-plugin-enebular
npm install && npm run build && npm pack          # eucassoc-node-red-plugin-enebular-0.1.0.tgz
cd ~/.node-red && npm install /path/to/eucassoc-node-red-plugin-enebular-0.1.0.tgz
```

### Concurrent edits (conflict detection)
When a flow is opened, and after every successful save, a fingerprint of the enebular flow (hash; credentials removed, node order ignored) is stored in `.enebular/baselines.json`. Before each save the enebular flow is read again; if its fingerprint changed **and** it differs from the local flows, that is a conflict: nothing is saved and the route answers 409 `conflict`. The sidebar offers "reopen from enebular" (local flows are backed up first), "overwrite with local" (with a confirmation; the other person's changes are lost) and "cancel" (a "not saved to enebular" warning with a retry button stays). The re-save inside "deploy" gives the same choices. If enebular already holds the same flows as local, the save goes on without a warning; with no fingerprint yet (older install), the current enebular flow becomes the baseline at the first save.

### Usage
The sidebar follows the Node-RED editor language (User Settings -> Language): English and Japanese are included. Button names below are the English ones.

1. In the "enebular" sidebar tab, "log in" with your email and password, then pick a project.
2. "open" a flow. The enebular flow is **added as new tab(s)**; your local flows (and their credentials) stay as they are, and the added tab is brought to the front. The open flow's tabs show the enebular logo before their name (display only: the tab name is not changed, so nothing extra is saved to enebular).
   - Which tabs and config nodes are that enebular flow is recorded in `.enebular/flow-tabs.json` (ids only). Saving to enebular, creating a version and deploying send **only those tabs and the config nodes and subflows their nodes use**; your other tabs are never sent. A config node you add while editing the tab is included; a new or local tab is not, until you add it.
   - One enebular flow is open at a time. Opening another enebular flow closes the open flow's tabs (changes not saved to enebular are lost; the confirmation before opening says so). Opening the same flow again (also "reopen from enebular" after a conflict) replaces only that flow's tabs with the content on enebular. Either way, your own flows and the config nodes they use stay.
   - The flow list marks the open flow as "open now", and "Flows" shows it as "project name/flow name".
   - To add a local tab to the enebular flow, show that tab and press "add to the enebular flow" under "open now". "remove from the enebular flow" takes a tab out (it stays in the editor; the last tab cannot be removed). Either way the flow is saved to enebular right after, so deploy in Node-RED first. Config nodes used by the tab's nodes come along; config nodes only the removed tab used are no longer sent to enebular (they stay in the editor).
   - "new" at the right of the "Flows" heading creates an empty flow on enebular (it asks for a name; the default is "Node-RED" and the date and time) and opens it as an empty tab named after the flow. The tabs of the enebular flow that was open are closed, as when opening another flow.
   - "delete" on a row of the flow list deletes that flow on enebular (with a confirmation; the flow and its versions on enebular cannot be restored). If it is the open flow, its tabs stay in the editor as ordinary tabs and the editor is unbound from it. What this plugin kept locally for the flow (its tabs record, fingerprint, credentials and device values) is removed.
   - If the editor has a **different** node with the same id as a node of the enebular flow, nothing is changed and the route answers 409 `ids in use`, so that your flows are not replaced (an identical node is shared).
   - An enebular flow without a tab (an empty flow, for example) is placed on a new tab named after the flow.
   - If you delete every tab of the enebular flow and deploy, nothing is saved to enebular and the editor is unbound from that flow.
   - A flow opened by 0.1.1 or earlier (when the whole editor was that flow) is handled the same way, using the tabs enebular has for it.
   - As a safety net, the editor's flows right before "open" are backed up in `.enebular/backups/` as plain JSON (they come from `GET /flows`, so they hold no credentials). "restore previous flows" puts the newest backup back (full deploy) and unbinds the enebular flow.
3. Edit as usual and use Node-RED's own "Deploy". The flow is saved to enebular; credentials are never sent there.
4. Click the "Versions" header to expand it (collapsed by default), then "create" a version. Titles are limited to 30 characters by enebular.
5. In the execution environment list, click "install" on an execution environment without the plugin. The installer is deployed as a file asset. The plugin confirms `install-ok` and the execution environment's `pubkey`, then shows the key fingerprint. The file asset is deleted whether the install succeeds or fails.
   - **The install ends by restarting the execution environment's Node-RED through an env change, and the execution environment honours that change only while a flow is running.** On an execution environment with no running flow, deploy any flow first, then click "install".
   - An execution environment that already has the plugin gets an "update plugin" button. It runs the same installer job again (Node-RED on the device restarts). When the plugin version is known it is shown as `v…` in the list.
6. Optionally, enter per-device values ("device values") for that execution environment.
7. Pick execution environments, then "deploy". This deploys what was last deployed in this Node-RED (it is saved to enebular first if needed; the newest version is reused when it is the same, otherwise a "Node-RED <date time>" version is created). If the editor has undeployed changes, it asks you to deploy in Node-RED first. To go back to an older version, use "deploy this version" on that version. Credentials are handed over, encrypted, after the deploy. A flow without any credential value skips the handoff (no env change, no restart, no wait) and shows "no credentials".
8. When an execution environment's key changes (for example after a reinstall), the execution environment shows a red "key changed" badge with the pinned and the current fingerprint, and credentials are not delivered to it. If you know why it changed, "forget key" shows both fingerprints for confirmation and removes the pinned key; the next refresh pins the current one.
- Switching to another project keeps the open flow open. It stays shown under "Flows" as "open now" with "project name/flow name", and a Node-RED deploy saves it to its own project. Deploying to execution environments and device values work only while the open flow's project is selected, because the execution environment list is the selected project's.

### Cleanup after an interrupted job
The installer asset, `NRPE_PLUGIN_CRED` and `NRPE_PLUGIN_RESTART` are recorded in `.enebular/pending-cleanup.json` **before** they are created (plain JSON with ids and variable names only, no secrets), and each record is cleared once its cleanup succeeded. If the local Node-RED stops mid-job, the first request that talks to enebular after the restart (or after a login) sweeps the records through the shared queue: the asset is deleted and the variables are removed, keeping `NRPE_PLUGIN=1` so the env set is never empty. The outcome goes to the Node-RED log (`[enebular] cleanup: ...`); failed items keep their record and are retried on a later request, at most once a minute.

### Credentials on the execution environment
Once credentials have been handed over for a flow, the credentials of that flow's nodes on that execution environment are **replaced or removed at every handoff**: a node that is not in the received set (a node of the previous set, or any node of the flow file) loses its values. This includes values set directly on the device and values that arrive in an enebular `cred` package. To keep a value, enter it under "device values" in the sidebar.
Duplicated flows that share node ids fail closed: after one flow's handoff replaced or removed an id, the other flow's vault value for that id is not overlaid until that flow's own bundle arrives (intended). The owner records (`agent-owners.json`) are dropped when an id is in neither the flow file nor any vault entry.

### Execution environment env variables
- `NRPE_PLUGIN=1` marks an execution environment with the plugin. It is always kept, so the env set is never empty.
- `NRPE_PLUGIN_CRED` holds the sealed credentials. It is removed after the ack, or after the timeout.
- `NRPE_PLUGIN_RESTART` triggers a restart after an install and is removed right away.
- **enebular rejects env names starting with `ENEBULAR_` (HTTP 400)**, so this plugin uses the `NRPE_` prefix.

### Caveats
- The plugin uses the API behind the enebular web UI (not a public API) with your own account, with Uhuru's permission. Every request carries `x-source: enebular-webui`. The API may change without notice, and the plugin may then stop working.
- Execution environment state (`install-ok`, `pubkey`, `cred-ack`) is visible only through execution environment logs. enebular delivers them 30–60 s late and **can drop lines**; this happened during the e2e run (see `docs/e2e-results.md`). Install completion is also confirmed from the file-deploy status, but `pubkey` and `cred-ack` depend on logs alone. When a `cred-ack` never arrives, the credential env variable is still removed after the timeout; by then the device usually has stored the credentials already.
- The execution environment list API (`GET .../execution-environment/agent`) returns only `id`, `deviceId`, `identifier`, `connectionId` and `title` (verified), with no connection status or current flow, so the execution environment rows show neither.
- The execution environment's Node-RED becomes stock 5.0.9. enebular-specific nodes (such as `@uhuru/enebular-ai-contrib`) and the preinstalled firebase, pubnub and pi-gpio nodes are not carried over.
- **To roll back:** an execution environment whose Node-RED was replaced is not supported by Uhuru. To roll back, run `installer/rollback.sh` on the device as the execution environment run user, then restart the execution environment: `sudo -u enebular bash rollback.sh && sudo systemctl restart enebular-agent-enebular`. The script picks **the oldest `node-red/.enebular-backup-*` that contains `node_modules`**, because backups from failed runs have none. It moves the live runtime aside into `node-red/.enebular-rolledback-*` instead of deleting it, and renames the backup it used to `node-red/.enebular-restored-*`. It refuses with `rollback-fail not a plugin runtime` and changes nothing when the live `node-red/package.json` does not depend on `@eucassoc/node-red-plugin-enebular` or on its old name `node-red-plugin-enebular` (for example after a rollback), so running it twice is safe. Details are in `docs/e2e-results.md`.

### Proposals for enebular
1. An official API for external tools (API keys or a dedicated `x-source`).
2. Document the restriction on env names starting with `ENEBULAR_`. Today the only feedback is a 400 "要求の形式が正しくありません。" ("the request format is invalid").
3. A reliable non-log channel for execution environment status, for example letting a device write arbitrary keys to the execution environment shadow or a state API, because logs can drop lines.
4. Make the time-window log API (`.../logs/filter?startTime&endTime`) official, with a way to re-fetch lost lines.
   - Evidence: the execution environment's journal has `cred-ack` at 11:41:14 UTC, but enebular's `logs/filter` holds only 17 of the usual ~60 lines for that minute (18 at 11:45, 8 at 11:46). The lost lines are still in the device journal. Lines in the tens of seconds around a Node-RED restart are lost, not delayed, and every handoff causes a restart, so the ack falls into the loss window.
   - **Proposal: enebular-agent should buffer Node-RED's stdout and flush it across restarts.**
   - Mitigations here: the agent-side plugin prints its `pubkey` and the `cred-ack` of that boot again at 30, 60 and 120 s after boot; after the 5-minute timeout the local side reads the logs again at +2, +5 and +10 min and shows a late confirmation as "done (confirmation arrived late)".
5. Align the user that runs file-asset `exec` with the owner of `node-red/`, or provide a privileged execution path.
6. Document that the execution environment retries a failed file deploy automatically, 3 runs in total, and that deleting a file asset leaves the file on the device.
7. Document the 30-character limit on version titles.

## License
Apache-2.0
