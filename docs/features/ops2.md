# デバッグ 2・運用（0.5.0）

`profile` / `leaks` / `hang-check` / `log-query` / `node` / `bundle` / `prune` と、`godot.log` のローテーション。どれも `--json` で構造化して出ます。

## 1. プロファイラ（`godra profile`）

```
godra profile run 3s                 # 起動中のゲームを 3 秒計測する（start / stop に分けてもよい）
godra profile launch --restart       # デバッガつきで起動し直す（関数ごとの時間が取れる）
godra profile start && godra step 120 && godra profile stop --top 10 --sort self
godra profile report                 # 前回の結果
```

| 取れるもの | 普通の起動 | `profile launch` |
|---|---|---|
| フレーム間隔、ノード数、オブジェクト数、静的メモリ | ○（毎フレーム） | ○ |
| process / physics の時間 | △ `Performance` の値（約 1 秒ごとに更新） | ○ フレームごと |
| script の時間、関数ごとの self / total / 回数 | × | ○（エンジンのプロファイラ） |
| draw call、primitive | GUI のときだけ | GUI のときだけ |
| GPU の時間 | × | × |

- 関数の計測は、起動のときに `--remote-debug` を足す必要があるので、動いているゲームには後から付けられません。`--godot` を代わりのスクリプトに差し替える、`coverage` と同じ方式です（Windows は未対応）。
- 関数の時間は、フレームごとの報告（total の大きい順に最大 16384 件）の合計です。godra のブリッジの関数は出しません。
- 凍結中はフレームが進まないので、`start` と `stop` の間に `godra step` を挟んでください。
- `coverage` と同時には使えません（どちらもデバッガの接続を使います）。

## 2. リーク（`godra leaks`）

- `godra leaks`: オブジェクト・ノード・リソース・孤立ノードの数（前回との差）と、孤立ノードの一覧（クラス・名前・スクリプト）。
- `godra leaks --watch 30s [--interval 500ms]`: 一度も減らずに増えたクラスを「増え続けている」とします（ツリーの中と、孤立の両方）。出して消すもの（途中で減る）は含めません。
- 止めたあとの `godra leaks`（または `--log`）: 終了時の警告（ObjectDB / RID / resources still in use）を `godot.log` から拾います。クラス名つきの一覧は、エンジンが `--verbose` のときしか出さないので、ふつうは件数だけです。
- `--fail`: 孤立ノード・増加・終了時の残りがあれば exit 1。
- 限界: ノードでない Object / RefCounted は、GDScript から列挙できないので、総数（`objects` / `resources`）の増減までです。孤立ノードは、デバッグ版の Godot でだけ取れます。

## 3. 固まりの調査（`godra hang-check`）

判定は `stopped`（SIGSTOP・デバッガ）、`main_thread_stalled`（心拍はあるがフレームが 2 秒以上進まない）、`process_stalled`（別スレッドの心拍も 3 秒以上届かない）、`supervisor_unresponsive`、`ok`。異常なら exit 1。ゲームには何も送らないので、この確認でゲームが固まり判定にかかることはありません。

- 異常なときは、全スレッドのネイティブのスタックを `hang-check-stack.txt` に保存します（macOS は `sample`、Linux は `eu-stack` か `gdb` があれば）。`--no-sample` で取りません。
- ロックや `join` で待っているスレッドを「ロック待ち」として挙げます。**疑い**であって、デッドロックの証明ではありません。
- 公式の Godot は記号の大半が削られているので、Godot 内のフレームは `Godot+0x1234`（モジュール内の位置）になります。記号つきのビルドがあれば `atos` などで解決できます。システムのライブラリは名前が出ます。
- 自動の固まり検知（`--hang-after`）は、判定はそのままで、判定の半分まで止まった時点で取ったスタックを `hang-report.txt` に足します（`--hang-after` が 4 秒以上のときだけ）。
- SIGSTOP 中のコマンドのタイムアウトには、停止していることを `hint` に添えます。

## 4. 構造化したログ（`godra log-query`）

ブリッジの Logger が、`print` / `push_warning` / `push_error` / スクリプトエラーを、レベル・発生元（ファイル:行・関数）・フレーム番号・時刻つきで `log.jsonl` に書きます（10MB で `.1` に切り替え）。

```
godra log-query --level error
godra log-query --grep "enemy" --frame 1200..1500
godra log-query --since 30s -n 20 --json
```

- ブリッジが読み込まれる前（エンジンの起動中、メインシーンのメンバーの初期化）の出力は入りません。`godra logs` には出ます。
- `log.jsonl` が無いとき（古いセッション）は `godot.log` から組み立てます。その場合 `--frame` / `--since` は使えません。
- `godra logs` の出力は変わりません。

## 5. ノードの編集（`godra node`）

```
godra node add /root/Main Sprite2D --name Marker --set position=100,200 --set modulate=red
godra node set /root/Main/Player position:x=300 visible=false
godra node rm /root/Main/Marker
```

`--no-exec` のセッションでも使えるので、任意のコードにあたるものは断ります。

- `add` できるのは、組み込みの `Node` のクラスだけ（シーン、スクリプトのクラス、`Editor*` は不可）。
- `script`、Object / Resource / RID / Callable / Signal の型のプロパティ、読み取り専用のプロパティには書けません。`a:b` の形は、ベクトルや色などの成分だけです。
- 値は型ごとに自分で読みます（`str_to_var` は使いません）。`Vector2` は `x,y`、`Color` は名前・`#rrggbb`・`r,g,b[,a]`、配列と辞書は JSON。
- `set` は、全部の値（成分の名前を含む）を確かめてから書きます。型付きの配列の要素の型のように、書いて初めて分かる失敗のときは、先に書いた分を元に戻します。
- 現在のシーンと、`/root` 直下（autoload）の `rm` には `--force` が必要です。godra のブリッジは変えられません。
- スクリプトのプロパティに setter があれば、そのゲームのコードは動きます。
- MCP（`godra_node`）は `gated`（`GODRA_MCP_ALLOW_EXEC=1` のときだけ）です。

## 6. バグ報告の 1 ファイル（`godra bundle -o bug.zip`）

入るもの: ログ（`godot.log`、`log.jsonl`、`supervisor.log` など、各 4MB まで）、`hang-report.txt`、環境（godra / Node / Godot / OS）、`ps`、状態のツリー、入力の記録、`record` 中の step、保存済みのスクリーンショット（最新 3 枚）、GUI なら今の画面、`manifest.json`（入れたもの・入れていないもの・注意）。

既定で入れない・伏せる: `user://`、`exec.log`、打った文字（印字できるキー）、式やコマンドの引数、状態の中の文字列のプロパティと `_godra_state`。ホームフォルダのパスは `~` にします。`--include-userdata` で全部入れます（`user://` は 100MB まで）。入力の記録に残る式や呼び出しの引数の中の、秘密らしい名前の値は、そのときも伏せます。

ログ、状態のツリー、`user://` のテキストのうち、キー名が `key` `token` `secret` `password` `passwd` `auth` `credential` を含む値は、`--include-userdata` を付けても `<redacted>` にします（`--show-secrets` でそのまま入れます）。名前で分からない秘密と、バイナリのファイルの中身は残ります。

**伏せられないもの**: ログにゲームが print した内容と、画面に写っている文字はそのままです（`--no-shot` で画像を外せます）。添付の前に確かめてください。zip は 0600 で作ります。

## 7. 自動の掃除とローテーション

- `godot.log` が 20MB を超えると、直前のぶんを `godot.log.1` に残して空にします（`GODRA_LOG_MAX`、0 で無効）。2 秒ごとの確認で、コピーと切り詰めの間の数行は失われることがあります。`godra logs --since <mark>` の mark は、切り替えをまたぐと使えません。
- 自動の掃除は**既定で無効**です。`GODRA_AUTO_CLEAN=1`（または `cleanup.auto`）にすると、`start` のあと 1 日 1 回、**止まっているセッション**の次のものを消します。手動は `godra prune [--dry-run]`。

| 対象 | 既定の上限 | 環境変数 |
|---|---|---|
| ログ、ハングのレポート、shots / monkey / unit / leaks / profile、起動時のユーザーデータのコピー | 30 日 | `GODRA_KEEP_DAYS` |
| スクリーンショットの枚数（セッションごと） | 500 枚 | `GODRA_KEEP_SHOTS` |
| スナップショット | 90 日 | `GODRA_SNAPSHOT_KEEP_DAYS` |
| 上の記録の合計 | 1GB | `GODRA_KEEP_BYTES` |

消さないもの: `exec.log`（監査の記録）、セーブステート、隔離したユーザーデータ、journal、起動中のセッション。`config.json` では `{"cleanup": {"auto": false, "days": 7}, "logs": {"max": "50M"}}` の形でも指定できます（`godra config` の一覧には出ません）。`godra clean` の動きは変えていません。
