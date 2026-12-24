# iPhone の待ち受け（`godra ios serve`）

iPhone の Godot が **Mac へ逆接続してくる**のを待ち受けるモードです。Godot は起動せず、WebSocket のサーバーだけを立てます。つながったあとは、ふつうのセッション（`godra ps` に出る、`-s` で指定できる、ctl ソケットがある）として、`state` / `exec` / `input` / `step` / `freeze` などが使えます。

```
godra ios serve [--port 47600] [--host <addr>] [--token <T>] [--no-exec | --allow-exec] [--json]
```

前面で動きます。**Ctrl-C**、または別の端末から **`godra stop`**（プロジェクトの外で起動したときは `-s <id|名前>`）で止まります。

## 起動したときの表示

```
godra ios serve: 待ち受けを始めました（Godot は起動しません）
  接続先:   ws://100.101.102.103:47600
  トークン: 4f1c…（64 文字の hex）
  Egg に入れる内容: 接続先（GODRA_URL）とトークン（GODRA_TOKEN）。GODRA_KEEP_ALIVE=1 なら、切れても 2 秒ごとにつなぎ直します
  セッション: 364bf2ab ios-47600（godra ps / godra <コマンド> -s 364bf2ab / godra stop -s 364bf2ab）
  停止: Ctrl-C、または godra stop
```

`--json` では、同じ内容を 1 行の JSON で出します（`{ ok, result: { id, name, mode: "ios", url, host, port, hostSource, tokenSource, token?, noExec, warnings, pid } }`）。そのあとも動き続けます。**トークンは、生成したときだけ表示します**（`--token` や `GODRA_TOKEN` で自分が渡したものは、もう知っているので、画面に出しません）。

## 待ち受けアドレス（`--host`）

| 指定 | 待ち受け |
|---|---|
| 省略 | **Tailscale のアドレス**（`100.64.0.0/10` のネットワークインターフェース。無ければ `tailscale ip -4`）。Tailscale が無ければ **`127.0.0.1`** に戻し、「Tailscale が見つからないので 127.0.0.1 で待ち受けます。LAN から使うときは --host を指定してください」と表示します |
| `--host 100.x.y.z` | そのアドレス |
| `--host 0.0.0.0` | このマシンのすべてのネットワーク。**警告を出します**（`ws://` は暗号化されません。同じネットワークの全員が接続を試せます） |

127.0.0.1 と Tailscale 以外のアドレス（LAN のアドレスなど）にも、同じ種類の警告を出します。Tailscale の中は WireGuard で暗号化されます。ポートの既定は **47600** です。使用中なら、使用中のポート番号を含むエラー（`PORT_IN_USE`、終了コード 7）で止まります（`--port 0` で空いているポートを使います）。

## トークン

**どの host でも必須**です。`--token` > 環境変数 `GODRA_TOKEN` > 無ければ強い乱数（32 バイトの hex）を生成、の順に決めます。

- 指定するトークンは、16 文字以上 256 文字以下の、空白を含まない ASCII にしてください（弱いものは断ります）。
- **`--token` はプロセス一覧（`ps`）に見えます。環境変数 `GODRA_TOKEN` で渡すことを勧めます**（supervisor へは、ps に見えない 0600 のファイルで渡し、読んですぐ消します）。
- トークンは、起動時の画面の表示にしか出ません。セッションのファイル・`godra ps`・ログ・`bundle` には入りません。

## Egg（iPhone 側）に渡す内容

Egg のブリッジは、`GODRA_KEEP_ALIVE=1` の `bridge.gd` です。環境変数と同じ値を入れます。

| 値 | 内容 |
|---|---|
| `GODRA_URL` | 起動時に表示された接続先（`ws://<待ち受けアドレス>:<ポート>`）。ブリッジは、パスを付けずにこの URL へ接続します |
| `GODRA_TOKEN` | 表示されたトークン |
| `GODRA_KEEP_ALIVE` | `1`（切れても終わらず、2 秒ごとにつなぎ直す） |
| `GODRA_FIXED_FPS` など | 通常のセッションと同じ。`step` の `--ms` を使うなら、`--fixed-fps` の値（`GODRA_FIXED_FPS`）を合わせる |

接続の流れは、通常のセッションと同じです。ブリッジは、つないだら 1 通目に **`hello`** を送ります。

```json
{ "ev": "hello", "token": "<トークン>", "proto": 1, "godot": "4.7.stable.official", "headless": false }
```

そのあと、シーンの準備ができたら **`{ "ev": "ready", "scene": "res://main.tscn" }`** を送ります。`ready` を受けるまでは、コマンドを転送しません（「接続しましたが、まだ準備中です」）。`hello` の各値は型を確かめます（`godot` は 64 文字まで）。

### つなぎ直し

- ブリッジが切れても、supervisor は終了せず、待ち受けを続けます（`godra ps` では `status` が `waiting`、つながると `connecting` → `ready`）。
- 再接続は、もう一度 `hello`（正しいトークン）→ `ready` を送るだけで、**同じセッション**に差し替わります。
- 古い接続が切れたことに supervisor がまだ気づかないうちに新しい接続が来ても（携帯回線の切り替えなど）、**正しい新しい接続を優先**して、古い接続を閉じます。古い接続に送って返事を待っていたコマンドは、すぐ `DEAD`（終了コード 6）で失敗します（「接続が切り替わりました。もう一度実行してください」）。
- supervisor は約 15 秒ごとに WebSocket の ping を送ります。pong が返らない接続（回線が黙って死んだ）は、次の周期で閉じます。Godot の `WebSocketPeer` は自動で pong を返すので、Egg 側で何もする必要はありません（`_process` で `poll()` し続けること）。

### 切断中のコマンド

つながっていない間に `godra state` などを実行すると、固まらずにすぐ次のエラーになります。

```
godra: NOT_CONNECTED: iPhone が接続していません（待ち受け中）
  hint: Egg を開いて、接続先 ws://… とトークンを設定してください。GODRA_KEEP_ALIVE=1 なら、つなぎ直します
```

終了コードは `DEAD`（6）です。コマンドの実行中に切れたときも、`DEAD`（「ゲームとの接続が切れました」）です。

## 安全

- **認証前の接続**は、受け取るサイズを 4KB までに絞り、`hello` が 5 秒以内に来なければ切ります。HTTP の upgrade が済まない接続も 5 秒で切ります。認証後は、今までと同じ 16MB までです。
- トークンが違う接続は、理由を返さずにすぐ閉じます。比較は `timingSafeEqual` です（長さは、バイト数で先に比べます）。
- 同じ相手（IP）の認証の失敗が **1 分に 10 回**続くと、その相手を **1 分間**拒否します（正しいトークンでも拒否します）。認証前の接続は、同時に 16 本までです。
- ブリッジから来る内容は信頼しません。`hello` / `ready` / 返事の型を確かめ、表示に使う値は切り詰めます。
- `--no-exec` を付ける（または `GODRA_NO_EXEC=1` / `exec.disable`、`--profile strict`）と、このセッションへの `exec` と `step` の `--until` / `--report` は拒否されます（`EXEC_DISABLED`、終了コード 4）。`--allow-exec` で、その起動だけ外せます。`godra.toml` が安全設定を緩められない決まりは、`start` と同じです（`GODRA_TRUST_PROJECT=1` が無い限り）。
- 待ち受けは、操作が無くても自動では止まりません（`ttl` は効きません）。使わないときは止めてください。

## セッション

- プロジェクト（`project.godot` のある場所）の中で起動すると、そのプロジェクトのセッションになります。`godra state` などを `-s` なしで使えます。同じプロジェクトで `godra start` したセッションが動いているときは、`ALREADY_RUNNING`（終了コード 7）です。
- プロジェクトの外では、ポートで決まる別のセッション（名前は `ios-<ポート>`）になります。`-s <id|名前>` で指定してください。
- `godra ps` の `mode` は `ios` です。

## まだ iPhone では使えないもの

通常のセッションと違い、Godot は Mac ではなく iPhone で動いているので、次のものは、そのままでは使えません（コマンド自体は、ブリッジへ転送されます）。

- `shot`（と、それを使う GIF / 動画 / 画像の比較）: 画像は、指定したパスに「ゲームの側（iPhone）」で保存されてしまい、Mac から読めません。`shot` は `WRONG_MODE`（終了コード 4）で断ります。
- `logs`: `godot.log` は Mac に無いので、読めません（`NO_SESSION`）。`bundle` には supervisor のログだけが入ります。
- `hang-check` / 固まりの自動判定: 別スレッドの心拍（UDP）が無いので、`no_heartbeat` と出ます。自動判定もしません。コマンドのタイムアウトは、通常どおり効きます。
- Godot を作り直すもの（`start --restart`、`save` / `restore` / `rewind`、`profile launch`、`coverage`、`debug start`）。
- ブリッジにファイルのパスを渡して、ゲームの側で書き出させるもの（時間の記録の保存など）: Mac のパスは、iPhone では書けません。
