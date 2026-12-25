# Egg の待ち受け（`godra egg serve`）

iPhone の Godot が **Mac へ逆接続してくる**のを待ち受けるモードです。Godot は起動せず、WebSocket のサーバーだけを立てます。つながったあとは、ふつうのセッション（`godra ps` に出る、`-s` で指定できる、ctl ソケットがある）として、`state` / `exec` / `input` / `step` / `freeze` などが使えます。

```
godra egg serve [--port 47600] [--host <addr>] [--token <T>] [--rotate-token] [--no-exec | --allow-exec] [--no-qr] [--show-uri] [--pair-file] [--no-pair-name] [--bonjour | --no-bonjour] [--lan] [--qr-host tailscale|lan|<addr>] [--json]
```

前面で動きます。**Ctrl-C**、または別の端末から **`godra stop`**（プロジェクトの外で起動したときは `-s <id|名前>`）で止まります。

## 起動したときの表示

**初めて起動したとき**（トークンを生成して保存したとき）:

```
godra egg serve: 待ち受けを始めました（Godot は起動しません）
  接続先:   ws://100.101.102.103:47600
  トークン: 4f1c…（64 文字の hex）（生成したトークンです）
  保存: /Users/you/.local/state/godra/egg-token に保存しました。次回の起動からは同じトークンを使います（ペアリングは 1 回で済みます）。作り直すときは --rotate-token
  Egg に入れる内容: 接続先（GODRA_URL）とトークン（GODRA_TOKEN）。GODRA_KEEP_ALIVE=1 なら、切れても 2 秒ごとにつなぎ直します
  セッション: 364bf2ab egg-47600（godra ps / godra <コマンド> -s 364bf2ab / godra stop -s 364bf2ab）
  停止: Ctrl-C、または godra stop
```

**2 回目以降**（保存済みのトークンを使うとき）は、トークンの文字を画面に出しません（QR には入ります）:

```
  接続先:   ws://100.101.102.103:47600
  トークン: （保存済みのトークンを使います（前回と同じペアリングが使えます）。作り直すときは --rotate-token）
```

端末（TTY）では、このあとに **QR コード**が出ます（下の「QR コード（ペアリング）」）。

`--json` では、同じ内容を 1 行の JSON で出します（`{ ok, result: { id, name, mode: "egg", url, host, port, hostSource, tokenSource, token?, noExec, warnings, pid, pairUri? } }`）。そのあとも動き続けます。`tokenSource` は、トークンの出どころで、`"flag"`（`--token`）/ `"env"`（`GODRA_TOKEN`）/ `"saved"`（保存済みを使った）/ `"generated"`（新しく生成して、保存した）のどれかです。**トークンは、新しく生成したときだけ文字で表示します**（`token` は `tokenSource` が `"generated"` のときだけ入ります。保存済みのもの、`--token` や `GODRA_TOKEN` で自分が渡したものは、もう知っているので、画面の文字にも `token` にも出しません）。`pairUri` は、トークンの出どころに関わらず入ります（`--no-qr` のときを除く）。

**`result.pairUri` は、トークンを含みます（指定したトークンも入ります）。ログに残さないでください**（CI のログ、`tee`、画面の録画など）。`--no-qr` を付けると、`pairUri` は入りません。

## QR コード（ペアリング）

Egg に接続先とトークンを手で入れる代わりに、**iPhone のカメラで QR を読む**と、Egg が開いて接続先とトークンが入ります。

```
godra egg serve                  # 端末なら、QR を出す
godra egg serve --show-uri       # QR の下に、URI も 1 行出す
godra egg serve --no-qr          # QR を出さない
```

QR の中身は、次のペアリング URI です。`host`（`<アドレス>:<ポート>` 全体）と `token` は URL エンコードします。IPv6 のアドレスは `[...]` で囲みます。

```
godra-egg://pair?host=100.101.102.103%3A47600&token=<トークン>
godra-egg://pair?host=%5Bfe80%3A%3A1%5D%3A47600&token=<トークン>      （IPv6: [fe80::1]:47600）
```

`name`（Mac の名前）と `id`（この Mac の ID）も、**省略可**の項目として続きます（古い Egg は無視します）。

```
godra-egg://pair?host=100.101.102.103%3A47600&token=<トークン>&name=<Mac の名前>&id=<32 文字の hex>
```

| 項目 | 内容 |
|---|---|
| `name` | Mac の名前。**Bonjour の TXT の `name` と同じ値**（`os.hostname()` から `.local` と制御文字を除いたもの）です。URI には **60 文字（コードポイント）まで**。制御文字は除き、切るときはサロゲートペア（絵文字）や日本語を途中で壊しません。空になったら `name` を付けません。`encodeURIComponent` で URL エンコードします（`&` `=` `#` `%` 空白を含んでも壊れません） |
| `id` | この Mac の ID。**Bonjour の TXT の `id` と同じ値**（`<GODRA_HOME>/egg-id` の、32 文字の小文字の hex。無ければ作ります）。Egg が同じ Mac を見分けて、アドレスの一覧に足すためだけに使います。作れない・読めないときは、`id` を付けずに URI を作ります（`warnings` に 1 行。QR などは止めません） |

- **どちらも表示用・識別用で、認証には使いません**。トークンと違い、秘密ではありません。
- `--no-pair-name`（または環境変数 `GODRA_EGG_PAIR_NAME=0`）で、**`name` だけ**を外します（既定は載せる）。`id` はランダムな値で、ホスト名のような個人の情報を含まないので、外しません。環境変数は `0` / `1`（`false` / `true`、`off` / `on` も可）。**フラグが優先**です。読めない値は、起動前に `USAGE`。`godra.toml` からは変えられません。`egg pair --file` にも同じフラグと環境変数が効きます。
- **`--no-bonjour` とは独立**です。Bonjour の広告をしなくても、URI を作る（QR / `--show-uri` / `--json` / `.godraegg` を使う）ときは `name` を載せます。URI は、利用者がそれらを使ったときだけ作られ、画面・`--json`・ファイルのほかには出ません。名前（ホスト名）を URI に載せたくないときは、`--no-pair-name` を付けてください。
- `name` / `id` を載せる場所は、すべて同じです（`src/core/egg-serve.js` の `pairUri` の 1 か所）: QR、`--show-uri`、`--json` の `result.pairUri`、`.godraegg`。
- **QR だけ、入りきらないときに外します**: QR の容量は 213 バイトまでなので、長い名前（日本語は 1 文字が約 9 文字に膨らみます）やトークンで入りきらないときは、`name`、それでも入らなければ `id` の順に外した URI で QR を描き、「Mac の名前（name）を QR に載せませんでした」と 1 行出します。`--show-uri` の URI と `.godraegg` は、容量の上限がないので、完全な形のままです。

アドレスは、起動時に表示する待ち受けアドレスと同じです（`--host` が `0.0.0.0` / `::` のままだと、iPhone から届くアドレスではないので、注意を出します）。

| 状況 | 出るもの |
|---|---|
| 標準出力が **端末（TTY）**（既定） | QR だけ。URI の文字は出ません（トークンが画面に残るため） |
| `--show-uri` | QR の下に、URI を 1 行 |
| `--no-qr` | QR なし（`--show-uri` を足せば、URI だけ） |
| 端末の幅が足りない | QR を省き、「端末の幅が足りないので QR を省きました（必要: N 桁、現在: M 桁）。`--no-qr` で止められます」と表示。URI は `--show-uri` で |
| トークンが長すぎる（URI が 213 バイトを超える） | QR を省き、警告を表示。URI は `--show-uri` で |
| 標準出力が **TTY ではない**（パイプ・CI） | QR も URI も出ません（`--show-uri` を付けても。そう知らせる 1 行だけ） |
| `--json` | QR は描かず、`result.pairUri` に URI（stdout の 1 行だけ） |

**QR にも URI にもトークンが入ります。** そのため、扱いはトークンの表示と同じで、**端末への表示と、`--json` の stdout の 1 行だけ**です（保存したトークンのファイル `egg-token` は別で、下の「トークン」に書きました）。ログ・セッションのファイル・`godra ps`・`supervisor.log`・`bundle`・MCP の出力・`exec.log` のどこにも書きません。画面を人に見せたり、録画したりしたときは、`--rotate-token` でトークンを作り直してください（トークンは保存されて、再起動しても同じです。保存済みのときも、QR にはトークンが入ります）。

### 描き方

- 上下 2 モジュールを、1 文字（`█` `▀` `▄` とスペース）で描きます。幅は、QR の大きさ + 余白（左右 4 モジュールずつ）+ 字下げ 2 桁です（トークンが 64 文字の hex なら、バージョン 7 で 55 桁）。幅が分からない端末は、80 桁とみなします。
- **規格どおりの向き**（暗いモジュールが暗、明るいモジュールと余白が明）で読めるように、**明るい側（明るいモジュールと、余白 4 モジュール）を明るいブロックで描き、暗いモジュールは端末の背景の色のまま**にします。暗い背景の端末で、明暗が反転しません。余白が暗いと読みにくいので、余白も明るく塗ります。
- 色は、前景を白・背景を黒に**明示**して描きます（端末のテーマが明るくても、同じ向きに読めます）。`NO_COLOR` が設定されているとき（と `TERM=dumb`）は、色の指定を出さず、文字だけを描きます。その場合は、背景が暗い端末を前提にします（明るい背景の端末では明暗が反転しますが、多くの読み取りアプリは反転した QR も読めます）。
- QR は、このリポジトリの自前のエンコーダー（`src/core/qr.js`。ISO/IEC 18004、バイトモード・誤り訂正レベル M・バージョン 1〜10、依存パッケージなし）で作ります。

## 待ち受けアドレス（`--host`）

| 指定 | 待ち受け |
|---|---|
| 省略 | **Tailscale のアドレス**（`100.64.0.0/10` のネットワークインターフェース。無ければ `tailscale ip -4`）。Tailscale が無ければ **`127.0.0.1`** に戻し、「Tailscale が見つからないので 127.0.0.1 で待ち受けます。LAN から使うときは --host を指定してください」と表示します |
| `--host 100.x.y.z` | そのアドレス |
| `--host 0.0.0.0` | このマシンのすべてのネットワーク。**警告を出します**（同じネットワークの全員が接続を試せます。トークンは送られませんが、通信の内容は暗号化されません）。**proto 1（旧方式）は、既定では断ります**（下の「認証（チャレンジ応答）」） |

127.0.0.1 と Tailscale 以外のアドレス（LAN のアドレスなど）にも、同じ種類の警告を出します。

### 複数のアドレスで待ち受ける（`--lan` / `--host a,b`）

**既定は 1 つだけ**（Tailscale のアドレス。無ければ `127.0.0.1`）です。LAN のアドレスでは、**明示したときだけ**待ち受けます。LAN の `ws://` は暗号化されず、同じ Wi-Fi の人に通信の内容が見えうるためです（トークンは送られません。認証は下の「認証（チャレンジ応答）」。Tailscale は WireGuard で暗号化されます）。

| 指定 | 待ち受け |
|---|---|
| `--lan`（`GODRA_EGG_LAN=1`、`config.json` の `egg.lan`） | 既定（Tailscale。無ければ 127.0.0.1 ではなく、LAN だけ）に、**LAN のアドレスを 1 つ足す**。プライベート IPv4（`10.x` / `172.16〜31.x` / `192.168.x`）のうち、複数あれば、既定の経路（外向きの通信が使うもの）の 1 つ。見つからなければ `USAGE` |
| `--host a,b`（カンマ区切り、4 つまで） | 指定した複数のアドレスすべて（例: `--host 100.101.102.103,192.168.0.5`）。`--lan` と併せると、LAN を足す |

- **同じポート**で、アドレスごとに待ち受けます（`--port 0` なら、最初のアドレスで決まった空きのポートを、残りも使います）。
- **認証前の接続の枠（相手ごと 4 本・全体 16 本）、4KB の上限、5 秒の `hello`、認証の失敗の回数制限、トークンの検査、接続の置き換え、ping は、すべてのアドレスで共有**します（アドレスごとの別の枠にはしません。同じ相手が 2 つのアドレスにつないでも、枠は合算です）。
- `--lan` で足した LAN には、起動時に 1 行の注意を出します（「LAN の接続では、トークンは送られませんが、通信の内容は暗号化されません。信頼できる Wi-Fi でだけ使ってください」）。`godra.toml` からは変えられません（`egg.lan` は、このマシン全体の設定です）。
- 表示と `--json` の結果: `listen: [{ host, port, kind }]`（`kind` は `tailscale` / `lan` / `loopback` / `any` / `other`）。先頭は QR に入るアドレスで、`host` / `url`（従来の単数）も、これと同じです。

#### QR / `.godraegg` のアドレス（`--qr-host`）

ペアリング URI の `host=` は **1 つだけ**です（Egg が 1 つしか読まないため、URI の形は変えません）。既定は **Tailscale のアドレス**、無ければ LAN（LAN だけで待ち受けているときは LAN）、無ければ先頭です。`--qr-host tailscale|lan|<待ち受けているアドレス>` で選べます（待ち受けていないものは `USAGE`）。`egg pair --file` にも同じ `--qr-host` があります。

#### `egg push` の配信先

待ち受けが複数あるとき、`egg push` の一時 HTTP サーバーは、**端末が実際につないできた経路のアドレス**（接続の、こちら側のアドレス。session の `via`）で配ります。Tailscale でつないでいる端末には Tailscale のアドレスの URL、LAN でつないでいる端末には LAN の URL です。取れなければ、先頭のアドレスです。Tailscale の中は WireGuard で暗号化されます。ポートの既定は **47600** です。使用中なら、使用中のポート番号を含むエラー（`PORT_IN_USE`、終了コード 7）で止まります（`--port 0` で空いているポートを使います）。

## Bonjour（同じ LAN で Mac を見つけてもらう）

`egg serve` が動いている間だけ、同じ LAN の iPhone（Egg）が Mac を見つけられるよう、Bonjour（mDNS）で **`_godra-egg._tcp`**（ローカルドメイン、ポートは待ち受けのポート）を広告します。QR や手入力の代わりに、Egg が一覧から選べます。

### 広告する内容

サービス名は **`godra-<名前>`**（同じ名前が LAN にあれば、macOS が `(2)` のように自動で数字を付けます）。TXT レコードは次の 3 つだけです。

| キー | 値 |
|---|---|
| `v` | `1`（形式の版） |
| `id` | この Mac の固定の ID。32 文字の小文字の hex（Egg が受け付ける「8〜64 文字の英数字とハイフン」に収まります） |
| `name` | 表示用の名前。`os.hostname()` から、`.local` と制御文字を除き、63 バイト以内にしたもの |

- **トークンは入れません**（TXT は LAN の誰にでも読めます）。つなぐには、これまでどおり、QR / `.godraegg` / 手入力でトークンを渡します。
- **`id`** は、初回に乱数 16 バイトを hex にして `<GODRA_HOME>/egg-id` に **0600** で原子的に保存し、以降は同じ値を使います（秘密ではありません。Egg が「前に見た Mac」を見分けるためのものです）。壊れている・形が違う・他のユーザーが書き換えられる権限・シンボリックリンクのときは、警告を 1 行出して作り直します（Egg からは別の Mac に見えます）。
- 同じ ID を、ペアリング URI の `id=` にも載せます（上の「QR コード（ペアリング）」）。そのため、`egg serve` / `egg pair --file` は、広告しなくても、URI を作るときに `egg-id` を作ります（作れなければ `id` なしで続けます）。

### 広告するかどうか

既定は安全側です。**待ち受けアドレスが LAN のアドレス**（プライベート IPv4: `10.0.0.0/8`・`172.16.0.0/12`・`192.168.0.0/16`、リンクローカル `169.254.0.0/16` / `fe80::/10`、IPv6 の `fc00::/7`）**か `0.0.0.0`（`::` も同じ全アドレス）のときだけ**広告します。

| 待ち受け | 既定 |
|---|---|
| LAN のアドレス・`0.0.0.0` / `::`（複数で待ち受けているときは、**1 つでも**LAN があれば） | 広告する |
| `127.x`（ループバック） | 広告しない（mDNS は届かない）。「同じ Wi-Fi でつなぐなら `--lan`（または `--host <LAN のアドレス>`）」と 1 行出す |
| Tailscale（`100.64.0.0/10`） | 広告しない。「Tailscale では Bonjour は使えません。同じ Wi-Fi でつなぐなら `--lan`（または `--host <LAN のアドレス>`）」と 1 行出す |
| それ以外（公開アドレス・ホスト名） | 広告しない（`--bonjour` で出せる） |

| 指定 | 動き |
|---|---|
| `--no-bonjour` | 常に広告しない |
| `--bonjour` | アドレスに関係なく広告する（検証用）。届かないアドレス（127.x / Tailscale など）には、「届きません」の注意を出す |
| 環境変数 `GODRA_EGG_BONJOUR=1` / `0` | 同じ（`1` は `--bonjour`、`0` は `--no-bonjour`）。**フラグが優先**。読めない値は、起動前に `USAGE` |

`godra.toml` と `config.json` からは変えられません（リポジトリに入るファイルで、LAN への広告を変えさせないためです）。`--bonjour` と `--no-bonjour` はいっしょに使えません。

### 仕組みと、止まり方

新しい依存は足さず、OS の道具を子プロセスとして動かします。

| OS | コマンド |
|---|---|
| macOS | `dns-sd -R "godra-<名前>" _godra-egg._tcp local <ポート> v=1 id=<id> name=<名前>` |
| Linux | `avahi-publish-service "godra-<名前>" _godra-egg._tcp <ポート> v=1 id=<id> name=<名前>`（無ければ「広告できません（… が見つかりません）」を 1 行出して続ける） |
| Windows | 広告しない（1 行出す） |

- 引数は**シェルを通さず**、配列のまま `spawn` に渡します。名前に `"` `;` `$()` などが入っても、コマンドとして読まれません。
- 広告は、**待ち受けが始まってから**始めます。広告に失敗しても（コマンドが無い・すぐ落ちる・ID を保存できない）、**`serve` は止めません**。理由は、画面の `Bonjour:` の行と、`--json` の `bonjour.reason` に出ます。
- 子の `dns-sd` が途中で終わったら、**1 回だけ**やり直し、だめなら 1 行出して諦めます（`serve` は続きます）。
- **`serve` が終わるときは、子も必ず止めます**: Ctrl-C（SIGINT）・SIGTERM・SIGHUP・`godra stop`・supervisor が落ちたとき（前面のプロセスが、supervisor の終了を見て止めます）。止める合図を受けた時点で SIGTERM を送り、終わるのを待ち（2 秒で SIGKILL）、`process` の終了処理でも、念のため止めます。前面の `godra egg serve` 自体を `kill -9` で殺した場合だけは、OS が子を止めないので、`dns-sd` が残ることがあります（`dns-sd` は、その `godra egg serve` の子として `ps` に出ます）。

### 画面と `--json`

```
  Bonjour: 広告中（godra-MacBook-Pro。_godra-egg._tcp、ポート 47600）
  Bonjour: Tailscale では Bonjour は使えません。同じ Wi-Fi でつなぐなら `--lan`（または `--host <LAN のアドレス>`）
```

`--json` の結果には `bonjour` が入ります（トークンは入りません）。

```json
{ "advertised": true, "name": "godra-MacBook-Pro", "id": "fb74ceaa0973b8332565f8a3a9ae5bb1", "displayName": "MacBook-Pro", "service": "_godra-egg._tcp" }
{ "advertised": false, "name": null, "id": null, "reason": "Tailscale では Bonjour は使えません。…" }
```

`name` は広告するサービス名（`godra-…`）、`displayName` は TXT の `name` です。

### 注意（見えるもの）

- 広告すると、**同じ LAN の誰にでも**、Mac の**ホスト名**（`name`。mDNS の仕組みで、`<ホスト名>.local` も見えます）・待ち受けのポート・`id` が見えます。トークンは見えませんが、「ここで godra が待ち受けている」ことは分かります。カフェなどの共有の Wi-Fi では、`--no-bonjour` を付けてください。
- 認証前の接続の制限（4KB・5 秒・相手ごとの上限）と、認証の失敗の制限は、Bonjour で見つけた接続にも、そのまま効きます。

### 確かめ方（macOS）

```
dns-sd -B _godra-egg._tcp local                      # 一覧（Add / Rmv）
dns-sd -L "godra-<名前>" _godra-egg._tcp local       # ポートと TXT（v / id / name）
```

どちらも終わらないので、Ctrl-C で止めてください。`egg serve` を止めると、一覧から消えます（`Rmv`）。

## トークン

**どの host でも必須**です。次の順に決めます。

1. `--token`
2. 環境変数 `GODRA_TOKEN`
3. **保存済みのトークン**（前回までに生成して、保存したもの）
4. どれも無ければ、強い乱数（32 バイトの hex）を**生成して、保存**

つまり、トークンを指定しなければ、**再起動しても同じトークン**を使います。iPhone（Egg）は、一度ペアリング（QR を読む）すれば、`egg serve` を止めて、また起動しても、読み直さずに使えます。

- **指定したトークン（`--token` / `GODRA_TOKEN`）は、保存しません**。保存済みのトークンも、書き換えません（保存済みが無ければ、ファイルも作りません）。
- 指定するトークンは、**24 文字以上** 256 文字以下の、空白を含まない ASCII にしてください。24 文字未満は `USAGE`（終了コード 2）で断ります。認証の証明（proof。下の「認証（チャレンジ応答）」）が盗聴されたとき、短いトークンはオフラインで総当たりされるためです。**指定をやめれば**、強い乱数（32 バイトの hex。64 文字）を生成して保存します（生成するトークンは、これまでどおりです）。
- **`--token` はプロセス一覧（`ps`）に見えます。環境変数 `GODRA_TOKEN` で渡すことを勧めます**（supervisor へは、ps に見えない 0600 のファイルで渡し、読んですぐ消します）。

### 保存先と権限

- 保存先は、godra のホーム（環境変数 `GODRA_HOME`。既定は `~/.local/state/godra`）の直下の **`egg-token`** です。**1 台の Mac に 1 つ**で、プロジェクトごとではありません（`egg serve` はプロジェクトの外でも動くため）。
- ディレクトリは **0700**、ファイルは **0600**（自分だけが読み書きできます）。中身は、トークンの 1 行（64 文字の hex）だけです。
- 以前の名前（`ios-token`）のファイルが残っていて、`egg-token` が無いときは、起動時に **`egg-token` へ自動で引き継ぎます**（同じファイルの名前を変えるだけなので、中身も権限 0600 もそのまま。ペアリングは、やり直さずに使えます。引き継いだことは、起動時の画面に 1 行（`注意:`、`--json` では `warnings`）出します）。両方あるときは `egg-token` だけを使い、`ios-token` には触りません。
- 書き込みは、一時ファイルに書いてから、原子的に公開します（途中の中身を、ほかの起動が読むことはありません）。
- トークンの文字が出るのは、起動時の画面（文字の表示、QR、`--show-uri`、`--json` の `token` と `pairUri`）と、この保存先のファイルだけです。
- **同時に 2 つの `egg serve` を起動しても、トークンは割れません。** ファイルは「無ければ作る」（先に作られていたら、それを読む）ので、片方が生成して保存し、もう片方は保存済みを使います。
- 読むときに、次のどれかなら、**警告（`注意:`、`--json` では `warnings`）を出して、新しいトークンに作り直します**（古いトークンは、ほかの人に読まれたかもしれないので、捨てます。iPhone は、ペアリングし直します）: 権限が緩い（グループ・他者が読める）／短すぎる・空・64 文字の hex ではない（壊れている）／通常のファイルではない（シンボリックリンクなど）。
- 書き込めない（読み取り専用など）ときは、警告を出して、生成したトークンをその起動だけで使います（保存されません）。`chmod` が効かないファイルシステムで、作ったあとも権限が緩いままのときも、警告を出します（Windows では、権限は確かめません）。
- トークンの入っていない場所に置くため、**`godra ps`、セッションのファイル、`supervisor.log`、`exec.log`、`bundle`（`--include-userdata` / `--show-secrets` でも）、`data export`、MCP の出力のどれにも出ません**（これらは、`sessions/` と `data/` の中だけを見ます。`godra clean --all` / `prune` も、このファイルには触れません）。バックアップや、ホームのフォルダを丸ごとコピーするときは、このファイルが入ることに注意してください。

### 作り直す（`--rotate-token`）

```
godra egg serve --rotate-token
```

保存済みのトークンを捨てて、**新しく生成して保存**します（新しいトークンを、画面に出します）。**これまでのペアリングは、無効になります**（iPhone は、QR を読み直します）。**端末をなくしたとき・トークンを人に見せてしまったとき**は、これで無効にします。

- `--token` / `GODRA_TOKEN` で指定したトークンとは、いっしょに使えません（`USAGE`、終了コード 2。指定したトークンは、保存しないため）。
- 保存は、**待ち受けが始まってから**です。同じプロジェクトで既に動いている（`ALREADY_RUNNING`）、ポートが使用中（`PORT_IN_USE`）などで始まらなかったときは、保存済みのトークンは、そのままです。
- いま動いている `egg serve` のトークンは、動いている間は変わりません（止めて、起動し直したときに、新しいものになります）。

## Egg（iPhone 側）に渡す内容

（QR を読むと、`GODRA_URL` と `GODRA_TOKEN` に当たる値が入ります。手で入れるときは、次の表のとおりです。）

Egg のブリッジは、`GODRA_KEEP_ALIVE=1` の `bridge.gd` です。環境変数と同じ値を入れます。

| 値 | 内容 |
|---|---|
| `GODRA_URL` | 起動時に表示された接続先（`ws://<待ち受けアドレス>:<ポート>`）。ブリッジは、パスを付けずにこの URL へ接続します |
| `GODRA_TOKEN` | 表示されたトークン |
| `GODRA_KEEP_ALIVE` | `1`（切れても終わらず、2 秒ごとにつなぎ直す） |
| `GODRA_FIXED_FPS` など | 通常のセッションと同じ。`step` の `--ms` を使うなら、`--fixed-fps` の値（`GODRA_FIXED_FPS`）を合わせる |

## 認証（チャレンジ応答。proto 2）

**トークンは `ws://` に流れません**。サーバー（`egg serve`）とブリッジが、お互いにトークンを知っていることを HMAC で証明し合います（相互認証）。同じ `id` を名乗る偽の Mac（Bonjour で見つけた相手）には、トークンが渡りません（渡るのは、その接続だけの `proof` で、トークンそのものではありません）。

### 流れ

1. 接続したら、サーバーが **`challenge`** を送ります（接続ごとに新しい `nonce`。`crypto.randomBytes(16)` の hex = 32 文字）。

   ```json
   { "ev": "challenge", "v": 2, "nonce": "<32 文字の小文字の hex>" }
   ```

2. ブリッジは **`cnonce`**（16 バイトの乱数の hex。`Crypto.generate_random_bytes(16)`）を作り、**`hello`** を送ります。**`token` は載せません**。

   ```json
   { "ev": "hello", "proto": 2, "cnonce": "<32 文字の hex>", "proof": "<64 文字の hex>", "godot": "4.7.stable.official", "headless": false }
   ```

   `proof = hex(HMAC-SHA256(key = トークンの UTF-8 のバイト列, msg = "godra-egg/v2 client|" + nonce + "|" + cnonce))`

3. サーバーは `proof` を、`crypto.timingSafeEqual`（長さを先に比べる）で確かめます。通れば **`welcome`** を返して、そのあと `ready` を待つ、これまでの流れに進みます。

   ```json
   { "ev": "welcome", "proof": "<64 文字の hex>" }
   ```

   `proof = hex(HMAC-SHA256(key = トークンの UTF-8 のバイト列, msg = "godra-egg/v2 server|" + nonce + "|" + cnonce))`

4. ブリッジは `welcome` の `proof` を、**定数時間**（手書きの XOR の集計。`==` は使いません）で確かめます。**確かめられるまで、サーバーからのコマンドは実行せず、`ready` も送りません**。

- ラベル（`client|` と `server|`）が向きごとに違うので、片方の proof を、もう片方として使い回せません（反射攻撃）。`nonce` は接続ごとに新しく、別の接続の proof は通りません（使い回し）。
- 失敗は、これまでどおり close **4401**（理由は固定の `unauthorized`）です。proof が違う・形式が不正（`cnonce` / `proof` が小文字の hex の 32 / 64 文字でない）・`ev` が `hello` でない・**proto 2 の `hello` に `token` が載っている**（平文のトークンは受理しません。proof が正しくても拒否）、のどれも同じ応答です。
- 認証前の制限は、proto 2 でも**そのまま**働きます: 4KB の上限、5 秒の `hello` の期限（4408）、失敗 10 回 / 分での拒否（4429。拒否中の相手には、`challenge` も送りません）、認証前の接続の枠、失敗の知らせ。
- `hello` の `godot` / `headless` は、これまでどおり型を確かめ、不正な型は `null` にします（切り詰めも同じ）。
- `nonce` / `cnonce` / `proof` は、ログ・`session.json`・`--json`・`exec.log`・close の理由に残しません（`proof` はトークンから導かれる値です）。`session.json` の `hello` は `{ godot, headless, proto }` だけです（proto 2 のときは `proto: 2`）。

### ブリッジが、相手を確かめられなかったとき

| 状況 | ブリッジの振る舞い |
|---|---|
| `welcome` の `proof` が違う・形が違う・5 秒以内に来ない・`welcome` の前に別のメッセージが来た・`challenge` の形が不正 | **偽のサーバーかもしれません**。接続を閉じ、**自動の再接続を止め**（4401 と同様）、`Engine.set_meta("godra_pair_state", "server_unverified")` を立て、シグナル **`server_unverified`** を出し、`push_warning` を 1 回出します。**`retry_pairing(url, token)`** で再開できます。トークンは、どこにも送られていません |
| 4401 を受けた（トークン違い） | これまでどおり（`"rejected"` / `pairing_rejected(4401)`）。`server_unverified` とは別の状態です |

### 旧方式（proto 1）との互換

proto 1（`hello` に `token` を載せて平文で送る旧方式）は、旧版のブリッジと、同じマシンの Godot（`godra start`）のために残してあります。

**サーバー（`egg serve`）**: `challenge` は、proto 1 の旧ブリッジが無視できる形（`id` の無い、未知の `ev`）で送るので、旧ブリッジは壊れません。`hello` の `proto` が 2 でなければ、proto 1 として扱い、リスナーの種類で受けるかを決めます。

| リスナー | 既定 |
|---|---|
| `127.0.0.1` / `::1`（loopback）、Tailscale（`100.64.0.0/10`） | **受ける**（受けたら、起動中 **1 回だけ**警告を 1 行出す: ログと、`egg serve` の画面） |
| LAN（プライベート IPv4・リンクローカル・ULA）、`0.0.0.0` / `::`、ほかのアドレス | **断る**（close 4401。`hello` の中身は見ません。画面に「proto 1 の接続を断りました。Egg を更新してください」と出します） |

| 指定 | 動作 |
|---|---|
| `--legacy-auth` | LAN などでも proto 1 を受ける（トークンが平文で流れることを、承知のうえで） |
| `--no-legacy-auth` | loopback・Tailscale でも proto 1 を断る（proto 2 だけ） |
| 環境変数 `GODRA_EGG_LEGACY_AUTH=allow\|deny`、`config.json` の `egg.legacyAuth` | 上と同じ。フラグが優先。`godra.toml` からは変えられません（このマシン全体の設定です） |

ローカルのセッション（`godra start` が起動する Godot とブリッジ。`src/supervisor` の通常の経路）は、**変わりません**（`challenge` を使わず、これまでどおり proto 1）。

**ブリッジ**: `challenge` を **2 秒**待ち、来なければ（proto 2 に未対応のサーバー）:

- 接続先が **loopback**（`127.x.x.x` / `::1` / `localhost`）のときだけ、proto 1 の `hello`（トークン入り）で続けます。
- **それ以外（LAN / Tailscale など）では、トークンを送らず、接続を閉じます**。自動の再接続は続けます（サーバーが更新されれば、つながります）。`godra_pair_state` は `"server_unsupported"`、シグナル `server_unsupported`（最初の 1 回）、`push_warning` を出します。proto 2 のブリッジが、`challenge` に応じない相手にトークンを送る道は、loopback だけです（ダウングレード耐性）。
- 同じマシンの supervisor に逆接続する Godot（`godra start`。`GODRA_HB_PORT` がある）は、`challenge` を待たず、すぐ proto 1 で続けます（loopback のときだけ）。
- `GODRA_EGG_PROTO2_ONLY=1` を付けると、loopback でも proto 1 に戻りません（厳しい側にだけ働きます。検証用）。

### 何が防げて、何が防げないか

防げるもの:

- **トークンの盗聴**: トークンは `ws://` に流れません。同じ Wi-Fi の人が通信を見ても、トークンは取れません（proof は、`nonce` と `cnonce` ごとに変わり、使い回せません。24 文字以上のトークンなら、proof から総当たりでトークンを割り出すのは現実的ではありません）。
- **偽の Mac へのトークンの流出**: Bonjour で同じ `id` を名乗る偽の Mac は、トークンを知らないので、正しい `welcome` を返せません。ブリッジは `server_unverified` で止まります。偽の Mac に渡るのは、`hello`（`cnonce` と `proof`）だけです。
- **旧方式へのダウングレード**: proto 2 のブリッジは、`challenge` に応じない相手に、loopback 以外ではトークンを送りません。

**防げないもの**:

- **認証後の通信は `ws://` のままです**。暗号化も、改ざんの検出もありません。同じネットワークの人は、`state` の内容・`exec` の式と結果・スクリーンショットなどを読めます。
- **能動的な中間者**（通信の途中に入って、メッセージを書き換えたり、認証のあとの接続を乗っ取ったりする人）は、防げません。認証（proof）は接続の最初にだけ行い、メッセージごとの MAC はありません。認証後の乗っ取り・盗聴は、このプロトコルの範囲の外です。
- 盗聴された proof を使って、トークンを**オフラインで総当たり**される危険は、トークンが短いと残ります（だから、指定するトークンは 24 文字以上です）。
- TLS（`wss://`）や、メッセージごとの MAC は、別の設計項目です（今回は入れていません）。信頼できないネットワークでは、Tailscale（WireGuard で暗号化）を使ってください。

## Egg（iPhone 側）の接続の流れ

ブリッジは、つないだら `challenge` を待ち、上の「流れ」のとおり `hello`（proto 2）を送ります。そのあと、シーンの準備ができたら **`{ "ev": "ready", "scene": "res://main.tscn" }`** を送ります（`welcome` を確かめたあとだけ）。`ready` を受けるまでは、コマンドを転送しません（「接続しましたが、まだ準備中です」）。`hello` の各値は型を確かめます（`godot` は 64 文字まで）。旧版のブリッジの `hello`（proto 1）は、次の形です（上の「旧方式（proto 1）との互換」）。

```json
{ "ev": "hello", "token": "<トークン>", "proto": 1, "godot": "4.7.stable.official", "headless": false }
```

### つなぎ直し

- ブリッジが切れても、supervisor は終了せず、待ち受けを続けます（`godra ps` では `status` が `waiting`、つながると `connecting` → `ready`）。
- 再接続は、もう一度 `challenge` → `hello`（正しい proof）→ `welcome` → `ready` を送るだけで、**同じセッション**に差し替わります（proto 1 の旧ブリッジは、`hello`（正しいトークン）→ `ready`）。
- 古い接続が切れたことに supervisor がまだ気づかないうちに新しい接続が来ても（携帯回線の切り替えなど）、**正しい新しい接続を優先**して、古い接続を閉じます。古い接続に送って返事を待っていたコマンドは、すぐ `DEAD`（終了コード 6）で失敗します（「接続が切り替わりました。もう一度実行してください」）。
- supervisor は約 15 秒ごとに WebSocket の ping を送ります。pong が返らない接続（回線が黙って死んだ）は、次の周期で閉じます。Godot の `WebSocketPeer` は自動で pong を返すので、Egg 側で何もする必要はありません（`_process` で `poll()` し続けること）。

### 切断中のコマンド

つながっていない間に `godra state` などを実行すると、固まらずにすぐ次のエラーになります。

```
godra: NOT_CONNECTED: iPhone が接続していません（待ち受け中）
  hint: Egg を開いて、接続先 ws://… とトークンを設定してください。GODRA_KEEP_ALIVE=1 なら、つなぎ直します
```

終了コードは `DEAD`（6）です。コマンドの実行中に切れたときも、`DEAD`（「ゲームとの接続が切れました」）です。

## ペアリングが無効になったとき

トークンが**変わった**とき、iPhone の Egg が持っている古いトークンは、**ペアリングが無効**です。トークンが変わるのは、`--rotate-token` で作り直したとき、`--token` / `GODRA_TOKEN` で**別のトークンを指定した**とき、保存済みのトークンが壊れていた（権限が緩い・形が不正など）ため作り直したとき、保存先（`<GODRA_HOME>/egg-token`）を消したときです。指定しなければ保存済みのトークンを使うので、`egg serve` を止めて起動し直しただけでは、変わりません。このとき、サーバーは理由を **WebSocket の close フレームのコード**で伝えます。ブリッジ（`bridge/bridge.gd`、`GODRA_KEEP_ALIVE=1`）は、コードを見て、古いトークンで試し続けるのをやめ、アプリ（Egg）に知らせます。

### close コード（サーバー → Egg）

認証に失敗した接続は、`terminate()` ではなく、次のコードと**固定の理由の文字列**を付けた close フレームで閉じます。理由に、トークンのヒントや内部の情報は入りません（「トークンが違う」以外の情報は返しません。トークンが 1 文字違いでも、短くても、`hello` の形が不正でも、同じ応答です）。

| コード | 理由の文字列 | いつ | Egg の振る舞い |
|---|---|---|---|
| **4401** | `unauthorized` | `hello` の proof（proto 1 ではトークン）が違う、または `hello` の形が不正（JSON でない、`ev` が `hello` でない、proof の形式が不正、proto 2 の `hello` に `token` がある、など）。**proto 1 を、そのリスナーでは受けない**（LAN など）ときも、同じ 4401（`hello` の中身は見ません） | **ペアリングが無効**。自動の再接続を止める（下の「ブリッジの振る舞い」） |
| **4408** | `hello timeout` | 接続してから 5 秒以内に `hello` が来なかった | 一時的。つなぎ直す（間隔を伸ばす） |
| **4429** | `too many failures` | 同じ相手（IP）の失敗が 1 分に 10 回に達して、その相手を拒否している間（1 分間）。`hello` は読まずに、接続した時点で返します | 一時的。つなぎ直す（間隔を伸ばす） |
| （なし） | | 認証前の `maxPayload`（4KB）を超えた、壊れたフレーム、認証前の接続が多すぎる | close フレームは送りません（今までどおり、すぐ切ります）。コードは取れず、回線切れと同じ扱いです |

- close フレームを送ったあと、相手が閉じ返さなければ、**1 秒**で強制的に切ります（接続が居座りません）。close フレームのあとに来たフレームは読みません（失敗を数え直しません）。
- 失敗の回数制限（1 分に 10 回で 1 分間拒否）と、認証前の `maxPayload`（4KB）は、今までどおりです。認証前の接続数の上限は、下の「安全」にあります（全体 16 本に加えて、**相手（IP）ごとに 4 本**）。上限を超えた接続は、HTTP の upgrade の前に TCP のまま切るので、close フレーム（コード）は届きません。
- 4401 は、**トークンが違うことだけ**を伝えます。トークンが合っているかを推測する手がかりは、増えません（4429 は、トークンを見る前の判定で、トークンの正誤とは関係がありません）。
- 通常のセッション（`godra start`）は、今までどおり、認証に失敗した接続を理由なしで切ります（この仕組みは `godra egg serve` だけです）。

### ブリッジの振る舞い（`bridge/bridge.gd`、`GODRA_KEEP_ALIVE=1` のとき）

接続が閉じたとき、`WebSocketPeer.get_close_code()` を見ます（close フレームを受けたときだけコードが入ります。回線切れ・つながらなかったときは `-1`）。

| 閉じたときのコード | 振る舞い |
|---|---|
| **4401**（サーバーが閉じた） | **自動の再接続を止めます**（古いトークンで、2 秒ごとに試し続けません）。`push_warning` を **1 回**出し、シグナル **`pairing_rejected(code: int)`** を出し、`Engine.set_meta("godra_pair_state", "rejected")` を立てます。そのまま待ち、**`retry_pairing(url, token)`** が呼ばれたら再開します |
| **4408 / 4429** | つなぎ直しますが、**間隔を伸ばします**: 5 秒 → 10 秒 → 30 秒（30 秒が上限。続くたびに次の段へ）。サーバー側の拒否は 1 分続くので、4429 は 30 秒まで伸びて構いません |
| それ以外（コードなし＝回線切れ、`1001` など） | **今までどおり 2 秒ごと**につなぎ直します（待ちが伸びていたら、2 秒に戻します） |

- **間隔が 2 秒に戻る条件**: つないだあと、**1.5 秒以上、閉じられずに開いたまま**だったとき（サーバーは、認証に失敗したら、すぐ閉じます。開き続けた＝ `hello` が通りました）。そのあと閉じたときも、4408 / 4429 でなければ 2 秒に戻ります。
- 間隔は、**実時間**で数えます（`--fixed-fps` でも、秒は秒です）。最初の接続が通らなかったときだけ、待たずにもう一度つなぎます（今までどおり）。
- `GODRA_KEEP_ALIVE` が無いとき（ふつうの `godra start`）は、今までどおり、切れたら Godot が終わります（4401 でも同じです）。

### Egg のアプリが知る方法（シグナルとメタ）

ブリッジは、autoload の名前 **`GodraBridge`**（`/root/GodraBridge`）のノードです。

```gdscript
var bridge := get_node_or_null("/root/GodraBridge")
if bridge:
    bridge.pairing_rejected.connect(func(code: int): show_pairing_invalid(code))   # シグナル（code は 4401）
    bridge.server_unverified.connect(func(): show_server_unverified())              # 偽のサーバーかもしれない（接続先を確かめてもらう）
match Engine.get_meta("godra_pair_state", ""):                                      # メタ（アプリを開いたあとに確かめる）
    "rejected": show_pairing_invalid(4401)
    "server_unverified": show_server_unverified()
    "server_unsupported": show_server_outdated()                                    # 自動の再接続は続いている
```

| 名前 | 内容 |
|---|---|
| シグナル `pairing_rejected(code: int)` | 4401 を受けたときに 1 回。ブリッジのノードから出ます。アプリの画面が出来る前に起きたときのために、メタも確かめてください |
| シグナル `server_unverified()` | サーバーを確かめられなかったとき（`welcome` の proof が違う・来ない、など。偽のサーバーかもしれない）に 1 回。自動の再接続は止まります |
| シグナル `server_unsupported()` | サーバーが proto 2 に未対応で（`challenge` が 2 秒来ない）、loopback 以外なので、トークンを送らずに閉じたとき。最初の 1 回だけ。自動の再接続は続きます |
| メタ `Engine.get_meta("godra_pair_state", "")` | `"rejected"`（4401）/ `"server_unverified"`（サーバーを確かめられなかった）/ `"server_unsupported"`（サーバーが proto 2 に未対応）。`retry_pairing` を呼ぶと消えます（`server_unsupported` は、`welcome` を確かめられたときにも消えます）。受け入れられても `"ok"` などは入れません（無いのが通常の状態です） |

### `retry_pairing(url, token)`（新しいペアリング情報で再開する）

```gdscript
# 新しい QR を読んだら（godra-egg://pair?host=…&token=…）、URL（ws://host:port）とトークンを渡す
bridge.retry_pairing("ws://100.101.102.103:47600", new_token)
```

- `GODRA_URL` / `GODRA_TOKEN` を、渡した値に更新します（`OS.set_environment`。ブリッジは、つなぐたびに環境変数を読み直し、proof も新しいトークンで作ります）。環境変数に頼らず、アプリがメモリにだけ持っている値を渡せます（URL とトークンは引数で渡すだけで、ほかに保存しません）。
- `godra_pair_state` のメタを消し、待ちを 0 にして、**すぐにつなぎ直します**。開いている接続があれば、閉じる合図だけ送って手放し、**閉じ終わるのを待たずに**、新しい接続をすぐ作ります（4401 以外のとき、たとえば別の Mac に切り替えるときにも使えます）。回線の切り替え直後の「半開」の TCP は、相手から close の返事が来ず、閉じ終わるまで数十秒かかることがあるためです。
- `GODRA_KEEP_ALIVE=1` のときだけ使えます（無いときは `push_warning` を出して何もしません）。
- 渡した情報でもまた 4401（または `server_unverified`）なら、もう一度止まって、シグナルとメタが立ちます（何度でも繰り返せます）。
- **起動時に `GODRA_URL` が空**だと、ブリッジは動き出しません（autoload の読み込み時に環境変数を読みます）。最初のペアリングでは、アプリが `GODRA_URL` / `GODRA_TOKEN` / `GODRA_KEEP_ALIVE` を環境変数に入れてから Godot を起動してください。`retry_pairing` は、いったん動き出したブリッジが、4401 で止まったあとに再開するためのものです。

### Mac の画面に出る知らせ

認証に失敗した接続があると、`godra egg serve` を動かしている端末に、次の 1 行が出ます（**stderr**。端末でも、パイプでも、`--json` でも同じです。`--json` の stdout の 1 行の JSON は壊れません）。

```
godra egg serve: 認証に失敗した接続がありました（相手: 100.101.102.103）。Egg のトークンが古いかもしれません。QR を読み直してください
```

- **同じ相手につき 1 分に 1 回まで**です（画面が埋まりません）。4401 と 4408 のどちらも数えます（4429 は、すでに知らせた相手への拒否なので、出しません）。サイズ超過・壊れたフレームは、出しません。
- 出すのは**相手のアドレスだけ**です。トークンも、相手が送った値（proof など）も、出しません。
- proto 1 を、そのリスナーでは受けないために断ったときは、別の 1 行です（同じく、同じ相手につき 1 分に 1 回まで）: `godra egg serve: proto 1（トークンを平文で送る旧方式）の接続を断りました（相手: …）。Egg を更新してください（…--legacy-auth）`。ログには `auth failed: peer=… code=4401 why=legacy`。
- proto 1 を受けたときの警告は、**起動中に 1 回だけ**です（`godra egg serve: 注意: proto 1 のブリッジ（トークンを平文で送る旧方式）の接続を受け入れました。Egg を更新すると、トークンは送られなくなります（--no-legacy-auth で拒否できます）`。ログにも 1 行）。
- ログ（`supervisor.log`）には、同じ条件で `auth failed: peer=<アドレス> code=<コード>` を 1 行残します（トークンは残しません）。セッションのファイルには書きません。

## 安全

- **認証前の接続**は、受け取るサイズを 4KB までに絞り、`hello` が 5 秒以内に来なければ切ります。HTTP の upgrade が済まない接続も 5 秒で切ります。認証後は、今までと同じ 16MB までです。
- **トークンは `ws://` に流れません**（チャレンジ応答。上の「認証（チャレンジ応答。proto 2）」）。サーバーもトークンを知っていると、ブリッジが確かめます（相互認証）。**認証後の通信は `ws://` のままで、暗号化も、メッセージごとの検証もありません**（能動的な中間者による認証後の乗っ取り・盗聴は防げません。LAN では、信頼できる Wi-Fi でだけ使ってください）。
- 認証に失敗した接続は、**close コード 4401（理由は `unauthorized` の固定の文字列）だけ**を返して、すぐ閉じます（トークンのヒントも、nonce も proof も返しません。詳しくは次の「ペアリングが無効になったとき」）。proof の比較は `timingSafeEqual` です（長さは、バイト数で先に比べます）。
- proto 1（トークンを平文で送る旧方式）は、LAN・全アドレスのリスナーでは、既定で断ります（`--legacy-auth` で受けられます）。
- 同じ相手（IP）の認証の失敗が **1 分に 10 回**続くと、その相手を **1 分間**拒否します（正しい proof でも拒否します）。proto 2 でも、proto 1 でも同じです。
- **認証前の接続**（TCP の接続から、`hello` が通る・閉じるまで。HTTP の upgrade が済まないものも含みます）は、**相手（IP）ごとに同時 4 本まで**、全体で 16 本までです。1 台が `hello` を送らずに接続を持ち続けても、ほかの相手（正規の iPhone）の枠は使い切れません。超えた接続は、upgrade の前に TCP のまま切ります。認証が通れば枠は戻ります（Egg の再接続は 2 秒に 1 本で、古い接続が開いたままでも、通常の利用では上限に当たりません）。**拒否中（4429）の相手**は、全体の枠を使わず、同時に 2 本までです（理由の 4429 を返す分だけ許し、残りは TCP のまま切ります）。
- 上限は、環境変数 **`GODRA_EGG_MAX_PRE_AUTH_PER_IP`**（1〜64 の整数。既定 4）で変えられます。NAT の内側から、同じ IP で多くの端末をつなぐときなどに、増やしてください（不正な値は、起動前に `USAGE`）。全体の 16 本は、固定です。
- ブリッジから来る内容は信頼しません。`hello` / `ready` / 返事の型を確かめ、表示に使う値は切り詰めます。
- `--no-exec` を付ける（または `GODRA_NO_EXEC=1` / `exec.disable`、`--profile strict`）と、このセッションへの `exec` と `step` の `--until` / `--report` は拒否されます（`EXEC_DISABLED`、終了コード 4）。`--allow-exec` で、その起動だけ外せます。`godra.toml` が安全設定を緩められない決まりは、`start` と同じです（`GODRA_TRUST_PROJECT=1` が無い限り）。
- 待ち受けは、操作が無くても自動では止まりません（`ttl` は効きません）。使わないときは止めてください。

## セッション

- プロジェクト（`project.godot` のある場所）の中で起動すると、そのプロジェクトのセッションになります。`godra state` などを `-s` なしで使えます。同じプロジェクトで `godra start` したセッションが動いているときは、`ALREADY_RUNNING`（終了コード 7）です。
- セッションの `listen`（`{ host, port }`）は、**先頭のアドレス**（従来と同じ形）で、`listeners`（`[{ host, port, kind }]`）が全部です。つながっている間は `via`（端末がつないできた、こちら側のアドレス）も入ります。
- プロジェクトの外では、ポートで決まる別のセッション（名前は `egg-<ポート>`）になります。`-s <id|名前>` で指定してください。
- `godra ps` の `mode` は `egg` です。

## まだ iPhone では使えないもの

通常のセッションと違い、Godot は Mac ではなく iPhone で動いているので、次のものは、そのままでは使えません（コマンド自体は、ブリッジへ転送されます）。

- `userdir`（`--snapshot` / `--diff`）: `user://` は iPhone の側にあり、Mac から読めません。`WRONG_MODE`（終了コード 4）で断ります（ブリッジが返す場所を、Mac で走査しません）。
- `shot`（と、それを使う GIF / 動画 / 画像の比較）: 画像は、指定したパスに「ゲームの側（iPhone）」で保存されてしまい、Mac から読めません。`shot` は `WRONG_MODE`（終了コード 4）で断ります。
- `logs`: `godot.log` は Mac に無いので、読めません（`NO_SESSION`）。`bundle` には supervisor のログだけが入ります。
- `hang-check` / 固まりの自動判定: 別スレッドの心拍（UDP）が無いので、`no_heartbeat` と出ます。自動判定もしません。コマンドのタイムアウトは、通常どおり効きます。
- Godot を作り直すもの（`start --restart`、`save` / `restore` / `rewind`、`profile launch`、`coverage`、`debug start`）。
- ブリッジにファイルのパスを渡して、ゲームの側で書き出させるもの（時間の記録の保存など）: Mac のパスは、iPhone では書けません。

## Egg を Mac から操作する（`push` / `play` / `stop` / `ls` / `scenario`）

`egg serve` が動いていて、Egg がつながっていれば、Mac から Egg を操作できます。端末の `EggRunner`（`/root/EggRunner` のノード）のメソッドを、`godra call` と同じ経路（ctl の `call`）で呼ぶだけの薄いコマンドです。

```
godra egg push [<プロジェクトのパス>] [--name <名前>] [--play] [--scene res://x.tscn] [--timeout 5m] [--host <addr>] [--godot <path>] [--preset <名前>] [--include <glob,…>] [--show-url] [--session <id|名前>]
godra egg play <名前> [--scene res://x.tscn]
godra egg stop
godra egg ls
godra egg scenario ls | pull <名前> [--out <ファイル>] [--force] | push <ファイル> [--name <名前>] | rm <名前> | play <名前> [--speed 1.0] | record start <名前> --project <p> --scene <s> | record stop
```

- 動いている `egg serve`（`godra ps` の `mode` が `egg`）が 1 つなら、`--session`（`-s`）は省略できます。複数あるときは、いまのプロジェクトのものを使い、決められなければ `AMBIGUOUS`（終了コード 2）です。
- `--json` に対応します。失敗は、終了コードで分かります（下の表）。
- `--timeout`（`push` 以外）は、端末への 1 回の呼び出しの待ち時間です（既定 10 秒）。
- これらは、端末のメソッドを呼ぶので、`call` と同じ **exec 扱い**です。`--no-exec` で起動した `egg serve` では、`EXEC_DISABLED`（終了コード 4）で断ります（メッセージに「`godra egg serve --allow-exec` で起動し直してください」と出ます）。呼び出しは `exec.log` に残ります（1 回きりの URL と、大きなシナリオの JSON は、`<url>` / `<json N bytes>` に置き換えて残します）。
- 端末の返事が `{ "ok": false, "error": "…" }` のとき（名前が無い、など）は、`error` をそのまま表示して、終了コード 1（`EGG_FAILED`）です。
- **端末が答えないとき**（`NOT_CONNECTED` / `DEAD` / `TIMEOUT`）は、「Egg を前面にして、待機の画面にしてください」というヒントを添えます。ゲームのウィンドウが外れている間、端末のエンジンは動かないので、Mac からは、つながっていないように見えます。
- これらのコマンドは、MCP の tool には出していません（Mac から端末へ書き込む操作のため）。

### `push`: プロジェクトを端末に入れる

```
godra egg push ~/games/mygame --play
```

1. **端末の確認**: `status()` を呼んで、つながっているかを先に確かめます（書き出しに時間をかけたあとで分かるより早い）。
2. **pck の書き出し**: `godot --headless --export-pack` で、プロジェクトを pck にします。Godot は `GODRA_GODOT`（`--godot`）か、いつもの探し方（`PATH`、`/Applications/Godot.app`）で見つけます。取り込み（`.godot`）がまだ無いプロジェクトは、先に `--import` します。
   - Godot の `--export-pack` は、プロジェクトの直下の `export_presets.cfg` を読みます（無いと、エラーを出したうえで、終了コード 0 で終わります）。**プロジェクトに書き込まない**ために、プロジェクトの直下を symlink で貼った一時フォルダを作り、そこに一時のプリセット（`godra-egg`。iOS 向け、`all_resources`）を置いて、書き出します。プロジェクトに増えるのは、Godot がいつも作る `.godot`（と `.uid`）だけです。
   - 一時のプリセットは、`*.json` `*.csv` `*.txt` `*.cfg` `*.ini` `*.xml` `*.yaml` `*.yml` `*.dat` `*.bin` も含めます（resource ではないデータのファイル。`export_presets.cfg` は除く）。足りないときは `--include '*.foo,*.bar'`（既定の分に足されます）。
   - プロジェクトのプリセットを使いたいとき（除外の設定など）は、`--preset <名前>`（プロジェクトの `export_presets.cfg` にある名前）。
   - Godot の HOME は、一時フォルダの中です（利用者の Godot のエディタ設定を読まず、書き換えません）。
   - ファイルができなかったときは、`EXPORT_FAILED`（終了コード 1）です。Godot のログの末尾をヒントに付けます。
3. **一時的な HTTP サーバー**を立てて、`install_start(name, pck_url, project_url, sha256)` を呼びます。`sha256` は pck のものです（64 桁の hex）。端末が URL から取りに行きます。
4. **`install_status(name)` を 0.5 秒おきに見て**、`ready` を待ちます（進捗は stderr に出します。`--json` のときは出しません）。端末がアプリの切り替えなどで一時的に黙っても（`NOT_CONNECTED` など）、期限まで待ちます。`error` なら `INSTALL_FAILED`（終了コード 1）、期限（`--timeout`、既定 5 分）を過ぎたら `TIMEOUT`（終了コード 5）です。
5. `--play` があれば、`play(name, scene)` を呼びます（`--scene` は `--play` といっしょに）。

名前（`--name`）の既定は、プロジェクトのフォルダ名です（使えない文字は `-` にします）。1〜64 文字で、`/ \ : * ? " < > |`・制御文字・先頭の `.` は使えません（日本語は使えます）。端末の保存先は `user://projects/<名前>/` です。

出力（`--json`）は `{ name, session, bytes, sha256, preset, state: "ready", played, served, durationMs, scene?, warnings? }` です。**URL と乱数のパスは、画面にも `--json` にも出しません**。`--show-url` を付けたときだけ、stderr に出し、`--json` では `urls` に入れます。

#### 使い捨ての HTTP サーバーの安全の条件

外に開く窓なので、次を守ります（`src/core/egg-http.js`。`test/m45.test.mjs` が 1 つずつ確かめています）。

| 条件 | 内容 |
|---|---|
| 待ち受けアドレス | `egg serve` の待ち受けアドレス（`godra ps` の `listen`。Tailscale か 127.0.0.1）と同じ。**`0.0.0.0` / `::` にはしません**。`egg serve` が全アドレスのときは、`--host <このマシンのアドレス>` が要ります（`USAGE`）。ポートは、空きを自動で選びます |
| 1 回限りのパス | URL は `http://<host>:<port>/<乱数>/game.pck`（と `/project.godot`）。乱数は 32 バイト（base64url）で、起動のたびに作り直します。それ以外のパスは、理由も返さず、すべて **404** です（乱数違い、乱数なし、`..`、エンコード、クエリ、末尾の `/`、GET 以外） |
| 配るのは 2 つだけ | 一時フォルダに作った `game.pck` と `project.godot`（プロジェクトのコピー）だけ。リクエストのパスから、ファイルの場所は作りません（トラバーサルの余地が無い） |
| 1 回ずつ | 各ファイルは 1 回しか取れません（取得中の 2 本目、取得後の 2 回目は 404）。**途中で切れたときだけ**、期限の中でやり直せます。2 つとも配り終えたら、閉じます |
| 期限 | `--timeout`（既定 5 分）で、取られなくても閉じます。`push` が終わる・失敗する・中断される（SIGINT / SIGTERM / SIGHUP）ときも、閉じます |
| sha256 | pck の sha256 を計算して、`install_start` に渡します（端末が、取った pck と照合する約束です） |
| 一時ファイル | `0700` の一時フォルダ（`mkdtemp`、`godra-egg-push-*`）に置き、終了時（SIGINT などを含む）に消します |
| そのほか | 同時の接続は 8 本まで。ヘッダは 4KB まで。10 秒で完了しないリクエストは切ります |

- URL は HTTP です（暗号化されません）。Tailscale（WireGuard で暗号化）か 127.0.0.1 なら問題ありませんが、ほかのアドレスを使うと、ゲームのデータがそのネットワークに見えます（`注意:` を出します）。
- 乱数のパスは、**取得の権利**を守るものです。URL を知っている人は、1 回だけ取れます（取られたあとは使えません）。URL は、`exec.log` にも残しません。
- `project.godot` は、pck とは別のファイルなので、sha256 では守られません（端末が内容を検査してください）。

### `play` / `stop` / `ls`

- `egg play <名前> [--scene res://x.tscn]`: 同梱の `alpha` / `beta`、または入れたプロジェクトを再生します（実行中なら入れ替える）。
- `egg stop`: 再生中のゲームを止めます。
- `egg ls`: `status()` を読みやすくします（実行中のもの、プロジェクト、シナリオ、取り込みの状態）。「実行中」は `current`（プロジェクト名）で決まります。`playing` / `replaying` はシナリオの再生中で、ゲームの実行中ではありません（`[シナリオ再生中]` と出します）。`--json` では、`status()` の返事そのままです。

### `scenario`

端末の中で再生するシナリオ（`{"egg":1,"name":…,"project":"alpha","scene":"res://main.tscn","seed":123,"events":[{"f":12,"type":"touch",…}]}`）の操作です。godra の `*.scenario.json`（`godra run`）とは別物で、**変換はしません**（`"godra": 1` のファイルを `push` しようとすると `USAGE` で断ります）。

- `scenario ls`: 端末のシナリオの名前。
- `scenario pull <名前> [--out <ファイル>] [--force]`: `scenario_get` の返す文字列を、**そのまま**書きます。`--out` が無ければ標準出力へ。既存のファイルは `--force` なしでは上書きしません（`EXISTS`、終了コード 7）。
- `scenario push <ファイル> [--name <名前>]`: ファイルの JSON を、**ctl の引数として直接**渡します（`--arg` に載せないので、シェルの引数の長さの制限に当たりません。1MB 近くても通ります。上限 8MB）。端末が検証して整形して保存します。名前の既定は、JSON の `name`、無ければファイル名です。送る前に、JSON として読めること・`"godra"` のシナリオでないことを確かめます。
- `scenario rm <名前>`、`scenario play <名前> [--speed 1.0]`（0 より大きく 100 以下）、`scenario record start <名前> --project <p> --scene <s>` / `record stop`。

`call` の決まり（返す配列は先頭 50 件・入れ子 3 段まで、など）が、端末のメソッドの返事にも当てはまります。文字列は切れません。

## AirDrop 用のファイル（`.godraegg`）

QR の代わりに、ペアリング情報を**ファイルで iPhone に送る**方法です（AirDrop など）。Egg が `.godraegg` を開くと、接続先とトークンが入ります。

- 中身は、QR と同じペアリング URI（`godra-egg://pair?host=…&token=…&name=…&id=…`。`name` と `id` は省略可）の **1 行**です（UTF-8、改行なし、4096 バイト以内。`name`（60 文字）と `id`（32 文字）を載せても、最悪でも 1500 バイトほどで、余裕があります）。拡張子は `.godraegg`、名前は `godra-egg.godraegg` です。**トークンを含む秘密**です。
- **既定では書き出しません**。`egg serve --pair-file` か `egg pair --file` を付けたときだけです。

```
godra egg serve --pair-file     # 待ち受けと同時に作る。止める（Ctrl-C / godra stop / SIGTERM）と消える
godra egg pair --file [--out <フォルダ>] [--force] [--host <addr> | --qr-host tailscale|lan|<addr>] [--port N]   # 保存済みのトークンで、ファイルだけ作る
```

- どちらも、`0700` の一時フォルダ（`mkdtemp`）の中に `0600` で作ります。**画面と `--json` には、パスだけを出します**（中身もトークンも出しません。ログにも残しません）。`egg serve --json` の結果には `pairFile`（パス）が入ります。
- `egg serve --pair-file` のファイルは、`egg serve` が終わるとき（`godra stop`、Ctrl-C、SIGTERM、SIGHUP）に消えます。SIGKILL などで消せなかった残骸（`godra-egg-pair-<pid>-*`、持ち主のプロセスが居ないもの）は、次の `egg serve --pair-file` の起動で掃除します。
- `egg pair --file` は、`--out` が無ければ新しい一時フォルダ（`godra-egg-pairfile-*`）に作り、**消し方（`rm -r …`）を表示します**（消すのは自分です）。`--out` のフォルダが無ければ `0700` で作ります。既存のファイルは `--force` なしでは上書きしません（`EXISTS`、終了コード 7）。
- `egg pair --file` が使うのは、**保存済みのトークン**（`<GODRA_HOME>/egg-token`）です。作りません。無いときは、`NO_TOKEN`（終了コード 2）で「先に `godra egg serve` を」と案内します。接続先は、動いている `egg serve` のものです（無ければ、`--host` / `--port`、または既定の決め方。その旨を表示します）。`--token` / `GODRA_TOKEN` で指定したトークンで `egg serve` を動かしているときは、そのトークンはファイルに入りません。
- 送り終えたら消してください。ファイルを受け取った端末（や、AirDrop の履歴）には、トークンが残ります。トークンが漏れた疑いがあるときは、`egg serve --rotate-token` で作り直します。

## Egg 側（`EggRunner`）が満たすこと

`/root/EggRunner` は、次のメソッドを、**同期で**、JSON にできる辞書・配列・文字列で返します（`call` の決まり: coroutine 不可、返す配列は先頭 50 件・入れ子 3 段まで、既定のタイムアウトは 10 秒）。失敗は `{ "ok": false, "error": "…" }`（または `call` の失敗）にします。

| メソッド | 返事 |
|---|---|
| `status()` | `{ current, scene, playing, recording, projects: […], scenarios: […], installing: { name, state, error } }` |
| `install_start(name, pck_url, project_url, sha256)` | すぐ返る。`sha256` は 64 桁の hex（必須）。接続先の Mac のホスト以外の URL は拒否する |
| `install_status(name)` | `{ state: "queued" \| "downloading" \| "ready" \| "error", bytes, error }` |
| `play(name, scene = "")` / `stop_game()` / `list_projects()` | 同梱の `alpha` / `beta`、または入れたもの |
| `scenario_list()` / `scenario_get(name)`（JSON の文字列）/ `scenario_put(name, json)` / `scenario_delete(name)` / `scenario_play(name, speed = 1.0)` / `scenario_record_start(name, project, scene)` / `scenario_record_stop()` | |

**注意**: 実行中のプロジェクトと同じ名前で `install_start` すると、そのゲームは止まります（入れ替えるため）。`install_start` の `sha256` は必須で、`scenario_put` は端末が検証して、不正なら `{ "ok": false, "error": … }` を返します（Mac はその `error` をそのまま出します）。`status()` の形は `{ current, scene, playing, recording, replaying, projects, scenarios, installing }` です。

`projects` と `scenarios` の要素は、名前の文字列でも、`{ "name": … }` の辞書でも、読めます。`install_start` に渡す URL のホストは、`egg serve` の待ち受けアドレス（`--host` を付けたときは、その値）です。

## 終了コード（Egg の操作）

| コード | 意味 |
|---|---|
| 0 | 成功 |
| 1 | 端末の失敗（`ok: false`。`EGG_FAILED`）、書き出しの失敗（`EXPORT_FAILED`）、取り込みの失敗（`INSTALL_FAILED`）、`call` の失敗（`METHOD_NOT_FOUND` など） |
| 2 | 使い方の誤り（`USAGE`）、プロジェクト・Godot が見つからない、`NO_TOKEN`、`AMBIGUOUS` |
| 3 | `egg serve` が動いていない（`NO_SESSION`） |
| 4 | `--no-exec` のセッション（`EXEC_DISABLED`）、egg でないセッション（`WRONG_MODE`） |
| 5 | 期限（`TIMEOUT`） |
| 6 | 端末がつながっていない・切れた（`NOT_CONNECTED` / `DEAD`） |
| 7 | 既存のファイルがある（`EXISTS`） |

