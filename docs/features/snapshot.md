# 状態のスナップショットと差分、UI のダンプ

「いまのノードツリーを保存して、あとで比べる」「画面で何が押せるか／なぜ押せないかを知る」ための 4 つのコマンドです。
どれも **読み取り専用**（ゲームの状態を変えません。`--no-exec` のセッションでも動きます）。

| コマンド | 用途 |
|---|---|
| `godra snapshot save|ls|rm|show` | ノードツリーの保存と管理 |
| `godra diff <A> <B>` / `godra state … --diff <名前>` | 差分（追加・削除・プロパティの前 → 後） |
| `godra ui` | いま画面で操作できる Control の一覧 |
| `godra why <path>` | その Control がなぜ押せないか |

MCP では `godra_snapshot`（`action: save|ls|rm|show`）、`godra_diff`、`godra_ui`、`godra_why`、`godra_state` の `diff` 引数です。

## スナップショット

```sh
godra snapshot save before                       # /root 全体（深さ 32、最大 5000 ノード）
godra snapshot save hud /root/Main/Hud --depth 4 # 範囲を絞る
godra snapshot save hp --fields hp,position      # 保存するプロパティを指定
godra snapshot ls
godra snapshot show before [--limit 0]
godra snapshot rm before
```

- 保存先は `<state>/snapshots/<セッション id>/<名前>.json`（ファイル 0600、フォルダ 0700）。プロジェクト（ワークツリー）ごとに分かれ、セッションを止めても残ります。`ls` / `rm` / `show` と、保存済みどうしの `diff` は、ゲームが動いていなくても使えます。
- 名前は `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` だけ（`current` は「いまの状態」を指す予約語なので不可）。違えば exit 2。
- 同じ名前への保存は既定で拒否（exit 7、`EXISTS`）。上書きは `--force`。
- `state` より広く取ります。既定で、エディタに出るプロパティ（`PROPERTY_USAGE_EDITOR`）とスクリプト変数をすべて入れます（`theme_override_*` と `_` で始まる名前は除く）。グループ名は `@groups` という疑似プロパティになります。Resource は `res://…` のパス、それ以外のオブジェクトは `<クラス名>`（実行のたびに変わる ID は入れません）。godra 自身のノードは含めません。
- `--max` で打ち切ったときは `truncated: true`（テキストにも注意が出ます）。打ち切られたスナップショットを使った比較では、「削除」に見えるものが打ち切りによる可能性があります。

## 差分

```sh
godra diff before after
godra diff before current --ignore position --ignore '/root/Main/Fx'
godra diff before current --only-props hp,visible --fail-on-diff
godra state /root/Main --diff before          # state の範囲で、スナップショットといまを比べる
```

出力例:

```
before (…) → current (…)  範囲: /root
差分: 追加 1、削除 1、変更 2 ノード（プロパティ 2 件）
+ /root/Main/Extra (Node)
- /root/Main/Gone (Node)
~ /root/Main (Node)
    hp: 3 → 2
~ /root/Main/Player (Node2D)
    position: [10,20] → [15,20]
```

- `A` / `B` は保存した名前か `current`（片方だけ。`current` は、もう片方の範囲・深さ・`--fields` に合わせて取ります）。
- ノードは **パス** で同一視します（名前が変われば「削除 + 追加」）。型の変化は `@type`、グループの変化は `@groups` として出ます。
- 比べる範囲は、2 つの共通部分です（一方のルートがもう一方の配下なら、深い方の配下で、浅い方の深さまで）。重ならなければ exit 2（`SCOPE`）。
- **`--ignore <パターン>`**（何回でも）で、揺れるものを除きます。書式は 3 つ:
  - `position` — すべてのノードの、その名前のプロパティ。`*`（任意の文字列）と `?`（1 文字）が使えます（`pos*`、`global_*`）
  - `/root/Main/Player:position` — そのノード（パスのグロブ。`*` は `/` も含む）の、そのプロパティ
  - `/root/Main/Fx` — そのノードと、配下すべて（`:` を含まず `/` で始まるもの）
- `--only-props a,b` は、比べるプロパティ名を限ります（グロブ可）。
- **差分は検査ではないので、差分があっても exit 0** です。`--fail-on-diff` を付けると、差分があるとき exit 1（`DIFF`）。このとき `--json` の結果にも `code: "DIFF"` が入ります（差分の本体も出ます）。
- `--limit N`（既定 100 行、0 で無制限）はテキストの行数。`--json` は常に全部です:
  `{ same, summary:{added,removed,changed,props}, added:[{path,type}], removed:[…], changed:[{path,type,props:[{name,before,after}]}], a:{…}, b:{…}, scope, notes }`
- `state … --diff <名前>` は、`state` の位置引数（パス）で範囲を絞れます。`--depth` / `--max` / `--fields` を指定しなければ、スナップショットに合わせます。`--ignore` / `--only-props` / `--fail-on-diff` / `--limit` も使えます。

## ui — 操作できる Control の一覧

```sh
godra ui
godra ui --all
godra ui --within /root/Main/Menu
```

```
画面 1920x1080（座標は画面座標。click と同じ） 操作できる Control 3 件
/root/Main/Btn Button "Go" 中心(500,350) 200x100
/root/Main/Off Button "Off" 中心(800,350) 200x100 disabled
/root/Main/Line LineEdit placeholder="name" 中心(250,520) 300x40
（隠れている 2 件・非表示/画面外/無効な入力 5 件は --all で表示）
  /root/Main/Cover が 1 件の入力を止めています
```

- 対象: `BaseButton`（Button / CheckBox / OptionButton / MenuButton / LinkButton …）、`LineEdit`、`TextEdit`、`Slider`、`SpinBox`、`ScrollBar`、`TabBar`、`TabContainer`、`ItemList`、`Tree`、そして `mouse_filter != IGNORE` で `focus_mode != NONE` の Control。
- 座標は **画面（ビューポート）座標** で、`godra input click x,y` の既定、`godra_state` の座標と同じです。stretch で拡大されたウィンドウでも、そのまま `click` できます。`CanvasLayer` の transform / offset も含みます（`rect` は外接矩形、`center` は中心）。
- 各行（`--json` の `controls[]`）: `path` `type` `text` `placeholder` `tooltip` `value` `center` `rect` `size` `disabled` `focus` `focusable` `mouse_filter` `visible` `onscreen` `hidden` `blocked_by` `clipped_by` `clickable` `in_subviewport` `layer` `z`。
  文字を持たない Control の上に Label を重ねた作りでは、`labels`（その Control が受ける Label の文字。行では `label="…"`）が付きます。
- **既定の一覧は「いま押せるもの」** です（表示されている・画面内・大きさあり・`mouse_filter` が IGNORE でない・ほかのノードに隠れていない）。`disabled` は押せないが見えているので、含めます。`--all` で、非表示・画面外・IGNORE・大きさ 0・隠れているものも出し、理由を行末に付けます（`隠れ:<path>` `clip:<path>` `非表示` `画面外` `mouse=IGNORE`）。
- **隠れている** = 中心の点で、自分より上に、`mouse_filter != IGNORE` の別の Control（またはモーダルの Window）がある。`blocked_by` が、その止めているノードです。上に重なるモーダルがあれば、下のものはすべて、そのモーダルが `blocked_by` になります（`--json` の `blocked_by: [{path, count}]` と、テキスト末尾の「…が N 件の入力を止めています」）。
- 重なりは、Godot の `get_global_rect` や `gui_get_hovered_control` に頼らず、親から子へ自前で走査して決めます。描画順（`CanvasLayer.layer` → `z_index`（`z_as_relative` を含む）→ ツリーの順）で最上位を取り、親の `clip_contents` と、Control の `_has_point`、`get_mouse_filter_with_override`（`mouse_behavior_recursive`）も見ます。自分の子が上に乗っているだけなら（間が PASS なら）、入力は自分まで届くので、隠れているとは見なしません。
- **`SubViewport` の中** の Control は、`in_subviewport: true` を付けて一覧に含めますが、**座標は SubViewport 内のもの** で、画面座標へは変換しません。隠れているかの判定も、同じ SubViewport の中だけです。
- **埋め込みの `Window`**（AcceptDialog、PopupPanel など）: 開いている間、その枠が上に重なる Control として入力を止めます（`exclusive` なら、その中以外すべて）。中の Control は `in_window: true` で、座標は Window 内のもの。画面座標にするには `window_origin` を足します。
- 既知の限界: `show_behind_parent` による描画順、`Camera2D` 以外の `follow_viewport` の CanvasLayer、Control 以外（Node2D の Area2D など）への入力は扱いません。

## why — なぜ押せないか

```sh
godra why /root/Main/Under
```

```
/root/Main/Under Button: 押せません
  ✗ [COVERED] 上に重なる Control /root/Main/Cover（Panel、mouse_filter=stop）に隠れています（中心の点で最上位）
```

押せない理由を、すべて列挙します（重なれば複数出ます）。`ui` と同じ判定を使います。押せるときは「押せるはずです」。診断なので、押せなくても exit 0 です。

| code | 意味 |
|---|---|
| `NOT_CONTROL` | Control ではない（GUI の入力を受けない） |
| `INVISIBLE` | 自分が `visible=false` |
| `PARENT_HIDDEN` | 親（CanvasItem / CanvasLayer / Window）が非表示。`node` に、その親のパス |
| `DISABLED` | `disabled=true`（BaseButton）、`editable=false`（LineEdit / TextEdit / Range） |
| `MOUSE_IGNORE` | `mouse_filter=IGNORE`（親の `mouse_behavior_recursive=DISABLED` によるものも） |
| `ZERO_SIZE` | 大きさが 0 |
| `GUI_DISABLED` | 所属するビューポートが `gui_disable_input=true` |
| `OFFSCREEN` | 中心が画面の外 |
| `CLIPPED` | 親の `clip_contents` で、中心が切り取られている |
| `COVERED` | 上に重なる Control / Window がある。`node` と `type` に、そのパスと型 |
| `MODAL` | モーダルの Window が入力を止めている |
| `IN_SUBVIEWPORT` | SubViewport の中（画面座標へ変換できず、`click_node` も使えない） |
| `IN_WINDOW` | Window の中（情報。座標は Window 内のもの） |

`--json` は `{ path, type, clickable, reasons:[{code, level: block|info, message, node?, type?}], row }`。

## 使い方の例

```sh
# 変更前後の差を見る（揺れる位置は除く）
godra snapshot save before
godra input click_node /root/Main/Start --then-step 5
godra diff before current --ignore position --ignore 'global_*'

# CI の表明として: 何も変わらないこと
godra diff baseline current --ignore position --fail-on-diff

# 押せないとき
godra ui                       # 押せるものの座標
godra why /root/Main/Start     # なぜ押せないか
```


## シナリオの中で使うとき

スナップショットはセッション（プロジェクトごと）に残り、`stop` では消えません。シナリオを 2 回流すと、同じ名前の `snapshot save` は `EXISTS`（exit 7）になるので、シナリオの中では `snapshot save <名前> --force` と書きます。
