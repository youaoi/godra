# 画面まわり（crop / annotate / color / film / matrix / textcheck / demo / store）

| コマンド | 内容 | headless |
|---|---|---|
| `crop <node>` | ノードの矩形で切り抜いて撮る | 不可 |
| `annotate` | 矩形と名前を重ねて撮る | `--wireframe` だけ可 |
| `color <x,y \| node>` | 点の色、ノードの平均色・最多色 | 不可 |
| `film` | 連番撮影（GIF / MP4 / 連番 PNG） | 不可 |
| `matrix` | 大きさ × ロケール × テーマで一括撮影 | 不可 |
| `textcheck` | 文字の切れ・はみ出し・重なり | 可 |
| `demo <scenario>` | シナリオを再生しながら 1 本に録る | 不可 |
| `store <scenario>` | 言語 × 大きさごとのストア用画像 | 不可 |

撮影するコマンドは、`godra start --gui` のセッションが必要です（GUI の貸出の仕組みをそのまま使います）。headless のときは `WRONG_MODE`（exit 4）です。

## 例

```sh
godra start --gui --frozen
godra crop /root/Main/Btn -o btn.png --pad 8
godra annotate -o ann.png                       # 押せる Control の矩形と名前
godra annotate --wireframe layout.svg            # 矩形と名前だけの SVG（headless 可）
godra color 100,200                              # ビューポート座標（click と同じ）
godra color /root/Main/Panel --json
godra film --frames 30 --interval 2f -o move.gif
godra film 1,1,10 -o frames/                     # step の列。撮る → 1f 進める → 撮る → …
godra matrix --sizes 390x844,1290x2796 --locales ja,en --themes default,res://dark.tres \
      --safe-area 120,0,80,0 --show-safe-area -o shots/
godra textcheck --locales ja,en --sizes 390x844 --fail-on-issue
godra demo play.scenario.json -o demo.mp4
godra store store.scenario.json --locales ja,en --sizes 1290x2796 -o store/
```

## 座標と画像の大きさ

- 座標は、`click` や `ui` と同じ「ビューポート座標」です。`color --pixel` だけは、撮った画像のピクセル座標です。
- `crop` / `color` / `film` の画像は、`shot` と同じで、stretch の黒帯を含みません。
- `matrix` と `store` の画像は、ウィンドウの大きさそのもの（黒帯は黒で塗ったもの）です。ストアが求める大きさに、そのまま合わせられます。
- `crop` の対象は、Control か、`get_rect()` を持つ Node2D（Sprite2D など）です。SubViewport / Window の中のノードには対応していません。

## shot の inline（画像をファイルに保存せず、そのまま返す）

別のプログラムが、ctl ソケットの `shot` を直接呼んで、画面を静止画で取るための引数です。`godra shot`（CLI）と MCP の `godra_shot` は、今までどおり PNG をファイルに保存します（inline は出しません）。

| 引数 | 内容 |
|---|---|
| `inline` | `true` のときだけ、ファイルに保存せず、画像を base64 で返します（`path` は要らず、あっても保存しません）。既定は `false` |
| `format` | `"png"`（既定）か `"jpeg"`（`"jpg"` も可）。それ以外は `BAD_ARGS`。`inline` でなくても `"jpeg"` なら、JPEG で `path` に保存します（応答は今までと同じ `{path, width, height}`） |
| `quality` | JPEG の品質。0.3〜0.95 に丸めます（既定 0.7。数でないときも既定）。PNG では使いません |
| `maxWidth` | 画面が大きければ、この幅に縮めます（縦横比は保ちます。拡大はしません）。inline では bilinear で縮め、上限は 1920（指定なしも 1920）。保存する形（inline でない）は、今までどおり Lanczos |
| `node` | 指定した Control の範囲だけを撮ります（`godra shot --node` と同じ）。文字列のときだけ使います（`null` などは、指定なし） |

結果（inline）:

```json
{"format":"jpeg","data":"/9j/4AAQ…","width":320,"height":240,
 "view":{"x":0,"y":0,"width":640,"height":480},"drawn":1234,"frozen":false}
```

- `view`: 画像が写している範囲を、**入力と同じ座標系**（`godra input` の既定の画面（ビューポート）座標。`godra state` の座標と同じ）で表した矩形です。全画面なら画面全体（`0,0` から画面の大きさ）、`node` を指定したときはその Control の矩形です。stretch で窓の大きさが基準の大きさと違うときも、縮小したときも、`view` は縮小前の画面座標のままです。画像上の位置を入力の座標にするには、`view.x + 画像の x / width * view.width` のように、`view` と画像の大きさの比で直します。
- `drawn`: 撮った時点の `Engine.get_frames_drawn()`。撮るたびに増えるので、画面が新しくなったか、同じ画面を撮り直していないかの目安になります。
- `frozen`: ゲームの時間が止まっているか（`godra freeze` 中は `true`）。凍結中も描画は続くので、`drawn` は増えます。
- 大きさの上限: 画像のバイト数が 9 MiB を超えるとき（大きい縦長の窓の PNG など）は、`TOO_LARGE` で断ります（`maxWidth` を小さくするか、`format: "jpeg"` にします）。ブリッジ⇔supervisor の ws は 1 通 16 MiB までです。1920×1080 のノイズ（圧縮されにくい最悪の画面）でも、PNG が約 6 MB（base64 で約 8 MB）で収まります。
- ブリッジの応答は、どのコマンドでも、送信バッファ（16 MiB）までです。超える応答（巨大な `exec` の結果など）は、黙って落として呼び出し側を待たせず、`TOO_LARGE` の小さなエラー（応答が大きすぎて送れません）で返します。
- 画面の画像を取れないとき（窓が最小化されている・大きさが 0 などで、ビューポートの画像が `null` か空）は、応答が返らなくならないよう、`ENCODE_FAILED` で返します。保存する形（inline でない）で `path` が文字列でないときは `BAD_ARGS` です。
- 失敗の応答（`NODE_NOT_FOUND` など）に、プロジェクトや状態フォルダの絶対パスは入れません。headless のセッションは、今までと同じ `WRONG_MODE`（exit 4）です。Egg への接続（`egg serve` 自身）の `shot` は、まだ使えません。

## film / demo

- 凍結中の `film` は `step` で進めるので、同じ結果になります。表示時間は 60fps 換算です。実行中は実時間で待ち、実際の間隔を表示時間にします。
- `demo` は、シナリオの `start` に `--gui` を足して実行します。`step N` と `input … --then-step N` は、`--every`（既定 6）フレームずつに分けて撮ります。ほかの step は、実行のあとに 1 枚撮ります。最後の画面は `--hold`（既定 1.5s）のあいだ止めます。
- GIF は依存なしで自前で書きます（全体で 256 色。超えるときは減色します）。同じ画面が続くと、表示時間をまとめます。
- MP4 は、`ffmpeg` が PATH にあるときだけです。無いときは、同じ名前の `.gif` と `<名前>_frames/`（連番 PNG）を書き、出力にその旨を出します（exit 0）。
- 撮れるのは `film` で 600 枚までです。

## matrix / store / textcheck の組み合わせ

- 大きさ: ウィンドウの枠を外して `window_set_size` します。枠のある窓は画面の大きさに丸められますが、枠を外すと画面より大きくできます（macOS、Godot 4.7 で確認）。指定どおりにならなかったときは、結果に `warning` が付きます。
- ロケール: `TranslationServer.set_locale`。自動翻訳の Control は切り替わります。`_ready` で `tr()` した結果を代入しているコードは、切り替わりません。
- テーマ: `res://` の Theme を `root.theme`（と、テーマを持つ現在のシーンのルート）に設定します。個別のノードに付けたテーマは、そのままです。
- セーフエリア `上,右,下,左`（ウィンドウのピクセル）: Godot には OS のセーフエリアを差し替える手段がないので、エミュレーションです。`root` の meta `godra_safe_area`（ビューポート座標の `Rect2`）を置き、`textcheck` は外にはみ出した文字を指摘し、`--show-safe-area` は外側を赤く塗ります。ゲームが `DisplayServer.get_display_safe_area()` を読む場合、この値は反映されません。
- `matrix` / `textcheck` は、終わったら大きさ・ロケール・テーマを元に戻します（全画面や最大化の状態は戻しません）。
- `store` は、組み合わせごとに起動し直します（シナリオの `start` が必要。終わりは必ず止めます）。起動したあとに大きさやロケールを変えてから、step を実行します。シナリオの `shot` step は、`<出力>/<ロケール>/<WxH>[_テーマ]/<-o のファイル名>` に撮り直します（`--compare` などは無視します）。`shot` step が無ければ `final.png` を 1 枚撮ります。
- `--no-exec`（または設定 `exec.disable`）では、`demo` / `store` は exec 系の step を拒否し、`start` に `--no-exec` を足します。MCP では、`GODRA_MCP_ALLOW_EXEC=1` でないと常にそうします。

## textcheck の検査

| kind | level | 内容 |
|---|---|---|
| `truncated_width` / `truncated_lines` | error | Label / Button / RichTextLabel の文字が、切れる・省略される・行が出ない |
| `below_minimum` | error | 実寸が最小サイズより小さい |
| `offscreen` | error | 画面の外にはみ出している |
| `clipped` | error | 親の `clip_contents` で切れている |
| `outside_parent` | warn | 親の矩形からはみ出している |
| `overlap` | warn | 兄弟と重なっている（文字どうし、または文字の上に描かれる兄弟）。ボタン（`BaseButton`）と、`mouse_filter = IGNORE` の `Label` の重なりは、文字を重ねる意図した配置として数えません（`--strict` で数えます） |
| `outside_safe_area` | warn | `--safe-area` の外 |
| `scrollable` | info | スクロールすれば読める |

`--locales` は `TranslationServer` の翻訳を切り替えます。翻訳が 1 つも読み込まれていないプロジェクト（独自の i18n を使うゲームなど）では表示が変わらないので、そのことを `note:`（`--json` は `notes`）で知らせます。翻訳を読み込んでいても `tr()` を通さずに文字を出すゲームは、検出できません。

限界: 判定は矩形の比較なので、意図した重なりも出ます。いとこ（親が違うノード）どうしの重なりは調べません。ScrollContainer の中は、はみ出しを調べません。`ItemList` / `Tree` / `TabBar` の項目の文字は対象外です。

## headless で撮れない理由

`--headless` は描画が dummy で、SubViewport の `get_image()` も空になります（Godot 4.7 で確認: `texture_2d_get` の `Parameter "t" is null`）。
`--headless` に `--rendering-driver` を足すと、Godot は macOS の表示ドライバに切り替わり、窓が開きます。これは GUI の貸出を通さずに窓を出すことになるので、使っていません。
代わりの方法:

- レイアウトの確認: `textcheck` と `annotate --wireframe` は headless で動きます。
- 画像が必要なとき: `godra start --gui`。Linux の CI では、`xvfb-run` の下で `--gui` を使う方法が考えられます（未確認）。
