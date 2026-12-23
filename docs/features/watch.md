# 観測（watch / signals / focus / scenes / timers）

動いているゲームを、書き換えずに見るためのコマンドです。任意のコードは実行しないので、`--no-exec` のセッションでも使えます。
どれも `--json` と `-s <id|名前>` を受け付けます。

## 記録の番号

| 名前 | 意味 |
|---|---|
| `tick` | ゲームが進んだフレームの通し番号です。凍結中は進まず、`step N` でちょうど N 増えます |
| `frame` | `Engine.get_process_frames()`（`state` の `frames` と同じ）です。凍結中も進みます |
| `time` | 起動からの実時間（秒）です |

`step` の k 回目の `_process` と `_physics_process` は、同じ `tick` になります。実行順は process → 次のイテレーションの physics なので、`frame` は 1 つ違います。

## プロパティの監視: `watch`

```sh
godra watch /root/Main/Player.hp /root/Main/Player.position.x   # 開始（複数可。子の値は . でつなぐ）
godra watch --list                                              # 監視の一覧と現在値
godra watch --log [--limit N]                                   # 変化（tick・frame・時刻・旧値 → 新値）
godra watch --stop [<node>.<prop>...]                           # やめる（省略で全部。記録は残る）
godra watch --clear                                             # 記録を消す
```

- 毎フレーム、ゲームの `_process` の直前と physics の直前に値を比べます。1 フレームの中で変えて戻したものは、出ません（そういうものは、シグナルの記録を使います）。
- 監視はパスで持ちます。ノードが消えると `node: "missing"`、同じパスに現れると `node: "found"` を記録します。
- 凍結中に `exec` / `call` で変えた値も記録します。
- 配列と Dictionary は中身を比べます。表示する値は、`state` と同じ形に丸めます（配列は 50 件、深さ 3）。Object は、別のものに差し替わったときだけ変化とします。
- 値の取得は、そのプロパティの getter を呼びます（`state` と同じ）。

## シグナルの記録: `signals`

```sh
godra signals --on /root/Main/Player --only died --only hp_changed   # 開始（--only が無ければ全部）
godra signals --log [--limit N]                                      # いつ、どの引数で発火したか
godra signals --list
godra signals --stop [--on <node>]                                   # やめる（記録は残る）
godra signals --clear
```

- 引数は、発火した時点の値を残します。
- 接続は、ゲームが先につないだ受け手の後ろに入ります。受け手の中で別のシグナルを出すと、記録の順は「内側が先」になります。
- ノードにつなぐので、作り直されたノード（シーンの読み直しなど）には、もう一度 `--on` が必要です。
- 接続している間は、`get_signal_connection_list` の件数や、`emit` が返す `receivers` に、godra の分が 1 つ含まれます。
- `--only` を付けないと、`draw` などの頻繁なシグナルも含まれます。

## `focus`

- `focused` / `hovered`: フォーカスのある Control と、マウスの下の Control（複数のビューポートがあれば `focused_all` / `hovered_all`）。
- `windows`: 表示中の Window。`modal: true`（exclusive か Popup）は、外の入力を止めます。
- `blocking`: ほかの操作できる Control の中心を覆って、入力を止めているノードと、その相手（`blocks`、最大 10 件と `count`）。判定は `ui` / `why` と同じです。

## `scenes`

`current_scene` が別のノードになるたびに記録します（同じシーンの読み直しも含みます）。起動直後のシーンが最初の 1 件です。

## `timers`

- Timer: `time_left` / `wait_time` / `stopped` / `paused`。
- AnimationPlayer: クリップ名、再生位置、長さ、再生中かどうか。
- Tween: 数と、動いている数（`SceneTree.get_processed_tweens()`）。
- 文字の出力は、止まっている Timer / AnimationPlayer を省きます（`--all` で全部。`--json` には常に含みます）。
- `get_tree().create_timer()` の SceneTreeTimer は、Godot から列挙できないので出ません。

## 上限

| 対象 | 上限 |
|---|---|
| 監視するプロパティ | 50 |
| つなぐシグナル | 500 |
| 変化の記録 / シグナルの記録 | 各 2000 件（古いものから捨て、`dropped` に数を出します） |
| シーンの記録 | 500 件 |

`--log` は、既定で新しい方から 100 件です（`--limit 0` で全部）。

凍結していない headless のセッションは、固定 fps のまま実時間より速く回ります。毎フレーム変わる値を監視すると、数秒でバッファを使い切るので、`start --frozen` と `step` を使うと確実です。

## MCP

`godra_watch`（`action`: add | list | log | stop | clear）、`godra_signals`（on | log | list | stop | clear）、`godra_focus`、`godra_scenes`、`godra_timers`。どれも `GODRA_MCP_ALLOW_EXEC` なしで使えます。
