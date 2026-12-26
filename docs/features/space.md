# 3D の空間情報（`godra space`）と、3D での操作

3D のゲームで「どこにあるか調べる → 視点を向ける → 押す → 確かめる」を行うための機能です。`space` は読み取り専用で、`--no-exec` のセッションでも、headless でも使えます。MCP では `godra_space`（`read` の権限から）です。

```sh
godra space                                  # 現在のシーンの 3D ノード全部（既定は 50 件まで）
godra space /root/Main/Enemy                 # 1 つだけ
godra space /root/Main/Level --children --type StaticBody3D
godra space --region -5,0,-5,10,3,10         # 最小の角 x,y,z と、大きさ w,h,d の領域
godra space --max 200                        # 出す件数（1〜1000。既定 50。範囲外は、その範囲に丸める）
```

`--timeout`（既定 10s）で、応答を待つ長さを変えられます。`godra space /` は `/root` と同じです。

| 項目（`--json`） | 内容 |
|---|---|
| `position` `rotation_deg` `scale` | グローバルの値（親の変換を含む） |
| `bounds` | ノードとその下をまとめた範囲（軸に沿った箱、グローバル座標）。`min` `max` `size` `center`。`bounds_from` が `mesh` なら見えているメッシュ、`collision` なら（メッシュが無いので）当たり判定の形から |
| `view.screen` | 範囲の中心の画面座標。**`click_node` が押す位置と同じ**です。背後にあるときは `null`。SubViewport の中のノードは、`view.viewport` の画面の中の座標 |
| `view.in_view` / `touches_view` / `behind` | 中心が画面の中 / 範囲の一部でも画面に入りうる（視錐台での大まかな判定） / カメラの背後 |
| `view.distance` / `turn_deg` | カメラからの距離 / 正面からの角度 `[右, 上]`（度。左と下は負） |
| `view.blocked_by` | カメラと中心の間にある、最初のコライダー |
| `camera` | いまの `Camera3D` の位置・向き・画角 |

`--region` は、原点が領域の中にあるか、自分のメッシュが領域に重なるノードを出します。値は有限の数で、絶対値は 1,000,000 以下、大きさ（w,h,d）は 0 以上です（`--type ""` や `--region ""` のような空の指定は、エラーです）。

## 大きなシーンでの上限

- 木は **1 回だけ**、反復で走ります（ノードごとに配下を走り直さないので、ノード数に比例する時間です）。見るのは **50,000 ノードまで**。超えたら打ち切って、`truncated` と `scan_truncated` が `true` になり、`notes` に書きます（そのときの `bounds` `nodes` `total` は、見た範囲だけです。`path` や `--type` で絞ってください）。
- 手前で遮るものを調べるレイは、**画面の中（`in_view`）のノードだけ、1 回の `space` で 200 回まで**です。超えた分の `blocked_by` は `null` で、`notes` に書きます。
- ブリッジに直接送るときも、`max` は 1〜1000 に丸め、`max` が数値でない・`region` が長さ 6 の有限の数でない（大きさが負・絶対値が 1,000,000 を超える）ときは `BAD_ARGS` で返します。
- 位置・範囲・カメラの変換が NaN・inf のノードは、`screen: null`・`in_view: false`・`touches_view: false` で、レイは撃ちません（`rotation_deg` も、スケールが 0 に近いときは `nan` です）。

## 視点を動かす: `input look`

`godra input look dx,dy [--steps N]` は、相対移動だけの `InputEventMouseMotion` を送ります（右と下が正）。`relative` は渡した値になり、`--steps` で合計をフレームに分けます。カーソルの位置は動かず、押したままのボタン（右ドラッグでの視点操作など）は `button_mask` に入ります。1 ピクセルで何度回るかは、ゲームの感度しだいです。小さく動かして `space` の `turn_deg` の変化を見ると、必要な量が分かります。

```sh
godra space /root/Main/Enemy                 # turn_deg [30, 5]
godra input look 100,0 --then-step 2         # 100px でどれだけ回ったかを、もう一度 space で見る
```

## 3D ノードを押す

`click_node` などの `*_node` は、3D ノードも受け付けます。範囲の中心を、いまのカメラで画面に写した位置を押します。

- 中心がカメラの背後・画面の外なら、送らずに `OFFSCREEN`。`Camera3D` が無ければ `NO_CAMERA_3D`、非表示なら `NOT_VISIBLE`。
- 手前に別のコライダーがあれば、送ったうえで `warning:` を出します。

## できないこと

- **headless ではマウスをキャプチャできません**。`Input.mouse_mode = MOUSE_MODE_CAPTURED` にしても `VISIBLE` のままです（Godot の制約）。`if Input.mouse_mode == MOUSE_MODE_CAPTURED` のときだけ視点を動かすゲームは、headless の `look` に反応しません（警告が出ます）。`start --gui` を使ってください。
- **遮るものは、物理のレイで調べます**。コライダーの無い見た目だけの壁は分かりません。上に重なった UI（Control）も見ません（`godra ui` / `godra why` で調べます）。**`Area3D` は、遮るものに数えません**（レイを `Area3D` に当てない設定です）。`input_ray_pickable` な `Area3D` が手前でクリックを受け取るゲームでは、`blocked_by` に出ません。
- **物理のレイを撃てないプロジェクトでは、`blocked_by` を調べません**。`physics/3d/run_on_separate_thread` を有効にしていると、物理フレームの外から物理の空間を借りられないので、遮蔽判定を丸ごとスキップして、`notes` に書きます。
- 遮るものから、対象の親・子孫のコライダーと、対象の範囲の中で当たったものは除きます。
- 光源・プローブ・パーティクルは、範囲に入れません。headless では、`MultiMeshInstance3D` の範囲も取れません。
- 画面の中央で狙うゲームには、`click_node` でなく、`look` で中央に合わせて `click` を送ってください。クリックの前のカーソル移動も `relative` を持つので、キャプチャ中は視点が動きます。
- 凍結中のコライダーの位置は、直前の物理フレームの値です。
