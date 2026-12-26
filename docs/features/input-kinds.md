# 入力の種類（`godra input`）

`godra input` は、ゲームに「実際のユーザー操作と同じ形のイベント」を送ります。キー・アクション・文字に加えて、マウス（クリック、ダブルクリック、長押し、ドラッグ、ホイール、ホバー）、タッチ（タップ、スワイプ、ピンチ、マルチタッチ）、ゲームパッド（ボタン、スティック）を送れます。すべて `seq`（JSON の配列）と MCP の `godra_input` / `godra_input_seq` からも使えます。

## 共通の約束

- **座標は、画面（ビューポート）座標です**。`godra state` の `position` / `global_position` / `size` と同じ数字をそのまま使えます。godra が `root.get_final_transform()` で、ウィンドウのピクセルに直して送ります（stretch の拡大やレターボックスの平行移動を含みます）。ウィンドウのピクセルをそのまま渡すときだけ `--space window` を付けます。
- **座標がウィンドウの外**にあるときは、イベントは送ったうえで、`warning:` を出します（exit 0。`click` と同じ）。
- **時間**: `--at 3f`（送る時刻。既定は今）、`--hold 2f|200ms`（押している長さ。既定 1f、`long_press` だけ 30f）。ms は `--fixed-fps`（既定）のときだけ使えます。
- **凍結中**は、キューに積まれて `queued N ev (use step)` と返ります。`--then-step N` を付けるか、`godra step N` で進めます。複数フレームにまたがる種類は、最後のイベントまで進める必要があります（出力の `[last +Nf]`、または JSON の `span` が、最後のイベントまでのフレーム数です。`step` は `span + 1` 以上）。足りないと、残りのイベントは次の `step` で届きます。
- **`relative`**（`InputEventMouseMotion` / `InputEventScreenDrag`）は、直前に送った位置との差で、送る時点に決めます（画面座標の差。拡大の影響を受けません）。
- 不正な値（NaN・範囲外・未知の種類・ノードのパスの形・その種類に無い項目）は、ゲームに送る前に **exit 2** で止まります（メッセージは日本語）。

## 種類の一覧

| 種類 | 使い方 | 送るイベント | 主なオプション |
|---|---|---|---|
| `key` | `key Space` | `InputEventKey` | `--hold` |
| `action` | `action jump` | `InputEventAction` | `--hold` |
| `text` | `text "hello"` | `InputEventKey`（unicode） | |
| `click` | `click 120,80` | motion → `MouseButton` 押下 → 解放 | `--button 1..9`、`--hold`、`--space` |
| `double_click` | `double_click 120,80` | click → 1 フレームあけて、2 回目の押下（`double_click=true`）→ 解放 | `--button`、`--hold` |
| `long_press` | `long_press 120,80 --hold 1s` | click と同じ。既定の長さが 30f | `--hold` |
| `mouse_move` | `mouse_move 120,80` | `MouseMotion` だけ（ホバー） | |
| `look` | `look 120,-30 --steps 10` | 相対移動だけの `MouseMotion`（視点の操作。右と下が正）。カーソルは動かさない。[space.md](space.md) | `--steps`（既定 1。合計をフレームに分ける）、`--space` |
| `drag` | `drag 100,100 300,200 --steps 8` | motion → 押下 → 途中の motion を 1 フレームに 1 つ（`--steps` 個、`button_mask` つき）→ 終点で解放 | `--steps`（既定 5）、`--button`、`--hold`（終点で離すまで） |
| `scroll` | `scroll 300,200 down --amount 3` | motion → `MOUSE_BUTTON_WHEEL_*` の押下と解放（同じフレーム）、`factor` = `--amount` | 方向は `up|down|left|right`、`--amount`（既定 1。小数可） |
| `touch` | `touch 120,80` | `ScreenTouch` 押下 → 解放 | `--index`（指の番号）、`--hold` |
| `touch_down` / `touch_move` / `touch_up` | `touch_down 100,100 --index 1` | `ScreenTouch` 押下 / `ScreenDrag` / `ScreenTouch` 解放 | `--index`。多点は、これを `seq` や `--at` で重ねる |
| `swipe` | `swipe 300,400 300,100 --steps 6` | 押下 → `ScreenDrag`（`relative` つき）を `--steps` 個 → 解放 | `--steps`（既定 5）、`--index` |
| `pinch` | `pinch 400,300 --from 100 --to 300` | 下の「pinch」 | `--from` `--to`（2 点間の距離、必須）、`--steps`（既定 8）、`--angle`、`--mode` |
| `joy_button` | `joy_button 0 --device 1` | `InputEventJoypadButton`（押下 → 解放） | `--device`（既定 0）、`--hold` |
| `joy_axis` | `joy_axis 0 -1.0 --hold 30f` | `InputEventJoypadMotion`（値を送り、`--hold` のあと 0 に戻す） | `--device`、`--hold` |
| `seq` | `seq file.json` | 上のどれでも | |

ノードのパスで指す `*_node` もあります。ノードの中心（画面座標）を、いま計算して使います（`--at` で遅らせても、位置は送った時点のものです）。

| 種類 | 使い方 |
|---|---|
| `click_node` / `double_click_node` / `long_press_node` / `mouse_move_node` | `click_node /root/Main/PlayButton` |
| `scroll_node` | `scroll_node /root/Main/List down --amount 2` |
| `drag_node` | `drag_node /root/Main/Card /root/Main/Slot`（A の中心から B の中心へ） |

`disabled` のボタン、`mouse_filter=IGNORE` の Control は、送ったうえで警告します。見えないノード（`NOT_VISIBLE`）、Control / Node2D / Node3D でないもの（`NOT_CLICKABLE`）、無いもの（`NODE_NOT_FOUND`）はエラーです。

3D ノードは、範囲の中心をいまのカメラで画面に写した位置を指します。画面に無ければ `OFFSCREEN` のエラー、手前に別のコライダーがあれば警告です（[space.md](space.md)）。

## seq / MCP での項目名

`seq` の各要素は `{ "kind": "<種類>", … }` で、項目は種類ごとに決まっています（未知の項目はエラー）。

| 種類 | 項目 |
|---|---|
| `key` / `action` / `text` | `key` / `action`（`strength`） / `text` |
| `click`・`double_click`・`long_press`・`mouse_move` | `x`, `y`, `space`, `button`（`mouse_move` は `button` なし） |
| `*_node`（`drag_node` 以外） | `path`, `button`（`scroll_node` は `direction`, `amount`） |
| `look` | `dx`, `dy`, `space`, `steps` |
| `drag` | `x`, `y`, `x2`, `y2`, `space`, `button`, `steps` |
| `drag_node` | `path`, `path2`, `button`, `steps` |
| `scroll` | `x`, `y`, `space`, `direction`, `amount` |
| `touch` 系 | `x`, `y`, `space`, `index` |
| `swipe` | `x`, `y`, `x2`, `y2`, `space`, `index`, `steps` |
| `pinch` | `x`, `y`, `space`, `from`, `to`, `steps`, `angle`, `mode` |
| `joy_button` | `index`（ボタン番号）, `device` |
| `joy_axis` | `axis`, `value`, `device` |
| すべて | `at`, `hold`（`"3f"` / `"200ms"` / 数値 / `{ "f": 3 }` / `{ "ms": 200 }`） |

MCP の `godra_input` は、`kind` と `value`（種類ごとの引数を空白で区切った文字列。例: `drag` なら `"100,100 300,200"`、`joy_axis` なら `"0 -0.5"`）に、`steps` `amount` `from` `to` `mode` `angle` `index` `device` `button` `space` `at` `hold` `thenStep` を付けます。`godra_input_seq` は、上の seq と同じ配列を `events` に渡します。

### 上限

- `steps` は 1〜1000、`look` の `dx` `dy` は絶対値 1,000,000 以下、`text` は 10,000 文字まで（CLI は範囲外を `USAGE` で断ります。ブリッジに直接送られたときは、`steps` を 1〜1000 に丸めて警告し、`dx` `dy` と `text` が範囲外・`steps` が数値でないときは `BAD_ARGS` で返します）。
- **1 回の `input`（`seq` なら全体）が積むイベントは、展開後で 50,000 個まで**です（`look` の `steps: 1000` を 1,000 件並べる、のような送り方を断ります）。`text` の 10,000 文字は 20,000 個になるので、それより大きい値にしてあります。超えたら CLI は `USAGE`、ブリッジは `TOO_MANY_EVENTS` です。
- ブリッジの待ち行列（まだ送っていないイベント）も、合計 100,000 個までです。凍結したまま `step` せずに積み続けると、ここで `TOO_MANY_EVENTS` になります（`godra step` で進めると空きます）。

## pinch

`pinch cx,cy --from D1 --to D2` は、中心 `(cx,cy)` の両側に 2 点（距離 D1）を置き、`--steps` 個の段階で距離を D2 まで変えます。

- `--mode both`（既定）: `InputEventMagnifyGesture`（1 段階に 1 つ、`factor` = その段階の距離 ÷ 直前の距離。全段階の積が `D2/D1`）と、2 点の `ScreenTouch`（指 0 と指 1）/ `ScreenDrag` の両方を送ります。どちらか一方だけを処理するゲームも、そのまま動きます。**両方を処理するゲームは、二重に反応します**。
- `--mode touches`: 2 点のタッチだけ（実機の指の操作に近い）。
- `--mode gesture`: `MagnifyGesture` だけ（トラックパッドのピンチに近い）。
- `--angle 90`: 2 点を結ぶ線の向き（度。既定 0 = 水平）。

## タッチとマウスの関係（`emulate_mouse_from_touch`）

Godot の既定（プロジェクト設定 `input_devices/pointing/emulate_mouse_from_touch = true`）では、**最初に触れた指のタッチは、マウスのイベントにも変換されて届きます**（`ScreenTouch` の押下 → 左ボタンの押下、`ScreenDrag` → `MouseMotion`（`button_mask` = 左）、解放 → 左ボタンの解放）。godra が余計に送っているのではなく、Godot の `Input` が行う変換です。

- `touch` / `swipe` / `pinch` で、`_input` には、`InputEventScreenTouch` と `InputEventMouseButton` の両方が届きます。マウスのクリックとタッチの両方を処理するゲームでは、二重に反応しないか、確かめてください。
- マルチタッチの 2 本目以降の指は、マウスに変換されません。
- ゲーム側がタッチを使うためにこの設定を切っていれば（`false`）、マウスのイベントは届きません。

## SubViewport の中のノード

`*_node` は、`SubViewport` の中のノードも指せます。

| 状況 | 動き |
|---|---|
| `SubViewportContainer` の子（`stretch` あり・なし、`stretch_shrink` も可） | コンテナ内の位置（`stretch` なら `× stretch_shrink`）に直し、コンテナの画面座標 → ウィンドウ座標へ。**実際のマウス操作と同じ経路**で、コンテナが SubViewport に転送します。ルートのノードと SubViewport の中のノードを、1 つの `drag_node` でつなぐこともできます |
| コンテナの無い `SubViewport` | ルートの入力は届かないので、`SubViewport.push_input(event, true)` でローカル座標のまま直接送ります。警告が出ます。`Input` の押下状態（`Input.is_mouse_button_pressed` など）には反映されません。`drag_node` は、始点と終点が同じ SubViewport のときだけ |
| コンテナが **非表示** / **`mouse_filter=IGNORE`** / ルートの外にある | `SUBVIEWPORT_UNREACHABLE`（exit 1）。理由と hint を返します。コンテナの子の SubViewport は、ホバー（Button の押下など）をルート側のマウス位置で決める仕様のため、`push_input` で直接送っても反応しません（実際のマウス操作でも届かない状態です） |
| `SubViewport.gui_disable_input = true` | `VIEWPORT_INPUT_DISABLED`（exit 1） |
| `Window`（`Popup` など）の中のノード | `NOT_IN_ROOT_VIEWPORT`（exit 1）。未対応です。画面座標を調べて `x,y` で指してください |

注意:

- コンテナ経由のときは、その位置の一番上の Control に届きます。コンテナの上に別の Control が重なっていると、そちらが受けます（重なりの検出はしていません）。
- 座標指定の `click x,y` などは、これまでどおりルートのビューポートの座標です。SubViewport の中の座標を直接指す方法は、`*_node` を使ってください。

## 注意

- `pinch` の `MagnifyGesture` は、`Input.parse_input_event` に渡すと、Godot 4.7 では `_input` に 2 回届きます。godra は、ルートのビューポートに直接渡して、1 回だけ届くようにしています。
- 終了時（セッションの停止）に、押したまま（解放が未送信）のボタン・キー・タッチ・軸は、すべて解放してから終わります。
- 実時間（`--realtime`）で起動したセッションでは、`ms` 指定は使えません（`NO_FIXED_FPS`）。フレーム（`3f`）で指定してください。
- 確認は headless で行っています。GUI（`--gui`）でも同じ経路で送ります。
