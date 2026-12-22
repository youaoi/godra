# 表明（expect）と画像の比較（shot --compare）

ゲームの状態を「こうなっているはず」と書いて、外れたら exit 1 で落とす機能です。シナリオ（`godra run`）や CI の step から、そのまま使えます。

- `godra expect '<式>'` … GDScript の式が真であることを表明する（任意コードを評価する）
- `godra expect node <path> …` … 式を評価しない、安全なノード検査
- `godra shot --compare <基準.png>` … スクリーンショットを基準画像と比べる

## godra expect '<式>'

```
godra expect '<GDScript の式>' [--timeout 5s] [--frames N] [--message <文>]
```

```sh
godra expect 'get_tree().current_scene.hp == 3'
godra expect 'get_tree().current_scene.score >= 100' --timeout 5s
godra expect '$Player.position.x > 200' --frames 120 --message 'プレイヤーが右へ進むはず'
```

- 式が真なら exit 0（`OK: …`）。偽なら exit 1、コードは `ASSERT_FAILED`。式と評価値（と `--message`）を日本語で出します。
- 「真」は GDScript の `bool()` で見ます。`null`・`0`・空文字・空の配列は偽です。
- 文法エラーは `COMPILE_ERROR`（exit 1、`1 行目: …` と行番号つき）。待たずに、すぐ返します。
- 評価中の実行時エラー（`null` のメソッド呼び出しなど）は、待たないときは `RUNTIME_ERROR`（exit 1）。待っている間のエラーは「まだ満たされていない」として扱い、最後の評価エラーを、失敗の表示に添えます（ノードがまだ現れていない、のような場合に、待ち続けられます）。

### 待つ（`--timeout` / `--frames`）

`--timeout`（実時間）と `--frames`（フレーム数）のどちらかを付けると、式が満たされるまで待ちます。両方なら、先に来たほうで打ち切ります。待たない既定は「いま 1 回だけ見る」です。

| ゲームの状態 | 待ち方 |
|---|---|
| 凍結していない | 毎フレーム見て、満たされたらすぐ返す。期限は実時間（`--timeout`）かフレーム数（`--frames`） |
| 凍結中（`start --frozen` / `freeze`） | step で 1 フレームずつ進めながら見る。満たされた時点で止まり、凍結したままになる。`--timeout` は、ゲームの時間（60fps で 100ms = 6 フレーム）で数える |

凍結中に満たされなかったときも、上限のフレーム数だけ進んでいます（`凍結中なので 7 フレーム進めました` のように出ます）。

### 安全性

`exec` と同じく、任意のコードを評価します。

- `start --no-exec`（または `GODRA_NO_EXEC=1` / `config.json` の `exec.disable`）のセッションでは、拒否します（`EXEC_DISABLED`、exit 4）。
- 実行したものは、`exec.log` に記録されます。
- MCP の `godra_expect` では、`code` だけが `GODRA_MCP_ALLOW_EXEC=1`（または `config.json` の `mcp.allowExec`）のときだけ使えます。

## godra expect node

```
godra expect node <path> [--exists | --missing | --visible | --hidden
                          | --prop <名前> --eq <値> [--approx 0.01]
                          | --text <文字列>
                          | --count <N> --group <名>]
                         [--timeout 5s] [--frames N] [--message <文>]
```

検査は 1 つだけ指定します。`<path>` は `/` から始まる絶対パス（`godra find` で探せます）。式を評価しないので、`--no-exec` のセッションでも使えて、`exec.log` にも残りません。

| 検査 | 意味 |
|---|---|
| `--exists` / `--missing` | ノードがある / ない |
| `--visible` / `--hidden` | 親を含めて表示されている（`is_visible_in_tree()`）/ いない。失敗時は、自分の `visible` と、親を含めた表示の両方を出す |
| `--prop <名前> --eq <値>` | プロパティの値が `<値>` に等しい。`position:x` のような入れ子の指定もできる |
| `--text <文字列>` | `text` プロパティが完全一致する（Label / Button など） |
| `--count <N> --group <名>` | グループ `<名>` のノードが、`<path>` の下（`<path>` 自身を含む）に N 個。`<path>` を省略すると `/root`（全体） |

```sh
godra expect node /root/Main/Title --text 'Hello'
godra expect node /root/Main/Player --prop position --eq '10,20'
godra expect node /root/Main/Speed --prop value --eq 1.5 --approx 0.01
godra expect node /root/Main/Panel --hidden
godra expect node --group enemies --count 3
godra expect node /root/Main/Result --exists --timeout 5s
```

失敗すると、実際の値を出します。

```
godra: ASSERT_FAILED: 表明に失敗しました: node /root/Main hp == 4
  /root/Main の hp は 3 でした（期待: 4）
```

### `--eq` の値の読み方

実際の値（`godra state` と同じ形に直したもの）と、次の順に比べます。

1. 文字列どおりに一致する（実際の値が文字列のとき）
2. JSON として読んで一致する（`3`・`true`・`"abc"`・`[10, 20]`）。数値は `--approx`（既定 0.00001）の範囲で等しければ一致
3. 実際の値が配列（`Vector2` など）なら、`10,20` の形も読める
4. 実際の値が色（`#rrggbb`）なら、`#ff0000` の形も読める（アルファが 1 のとき）

負の値は `--eq=-1` の形で渡してください（`--eq -1` はオプションと区別できません）。

## godra shot --compare

```
godra shot --compare <基準.png> [--tolerance 0.01] [--pixel-tolerance 2]
           [--mask x,y,w,h]... [--update] [--diff-out <差分.png>]
```

`--gui` のセッションで撮ったスクリーンショットを、基準画像と比べます（headless では撮れないので `WRONG_MODE`）。`-o`・`--max-width`・`--node` と一緒に使えます。比べるのは、撮った画像（`-o` で指定したパス。省略時はセッションの `shots/`）です。

```sh
godra shot --compare tests/baseline/title.png --update      # 基準を作る（あれば更新する）
godra shot --compare tests/baseline/title.png               # 比べる
godra shot --compare tests/baseline/title.png --mask 0,0,200,40 --diff-out /tmp/diff.png
```

- 一致なら exit 0。不一致なら exit 1（`SHOT_MISMATCH`）で、違うピクセルの数と割合、最大の差、撮った画像のパスを出します。
- 基準が無いときは `BASELINE_MISSING`（exit 1）。hint のとおり `--update` で作ります。
- 基準が PNG でない・壊れている・対応していない形式のときは、`BASELINE_INVALID`（exit 1。`USAGE` ではありません）。`--update` で作り直せます。
- 大きさが違うときは、理由つきで不一致です（`大きさが違います（基準 960x540、実際 800x600）`）。
- `--update` は、いまの画面で基準を作る・更新します（親フォルダも作ります。比べません）。

### 許容は 2 段階

| フラグ | 意味 | 既定 |
|---|---|---|
| `--pixel-tolerance` | 1 ピクセルの色差（R・G・B・A の差の最大。0〜255）がこの値以下なら、同じピクセルとみなす | 2 |
| `--tolerance` | 違うピクセルの割合（0〜1）がこの値以下なら、一致 | 0.01（1%） |

厳密に比べるなら `--pixel-tolerance 0 --tolerance 0` です。

### マスクと差分画像

- `--mask x,y,w,h`（何度でも指定できる）の範囲は、比べません。割合の分母からも除きます。時計・FPS 表示・乱数で動く部分などに使います。
- `--diff-out` を付けると、撮った画像の上で、違うピクセルを赤（255,0,0）で塗った PNG を書きます（大きさが違うときは書けません）。

### PNG の対応範囲

比較は Node だけで行います（依存なし）。8bit の RGB / RGBA、非インターレース、5 種類のフィルタすべてに対応しています。Godot の `save_png` が書く形式です。パレット・16bit・インターレースの PNG を基準にすると `BASELINE_INVALID` になるので、Godot で撮った画像を `--update` で基準にしてください。

## MCP

- `godra_expect` … `code`（式。`gated`）、または `node` / `exists` / `missing` / `visible` / `hidden` / `prop` + `eq` / `approx` / `text` / `count` + `group`（式を評価しないので常に使える）。`timeout` / `frames` / `message` も渡せます。
- `godra_shot` … `compare` / `tolerance` / `pixelTolerance` / `mask` / `update` / `diffOut` を追加。失敗は `SHOT_MISMATCH` などのエラーで返ります。

## 終了コードとエラーコード

| 状況 | コード | exit |
|---|---|---|
| 表明が偽 | `ASSERT_FAILED` | 1 |
| 式の文法エラー | `COMPILE_ERROR` | 1 |
| 式の実行時エラー（待たないとき） | `RUNTIME_ERROR` | 1 |
| 画像が違う | `SHOT_MISMATCH` | 1 |
| 基準が無い | `BASELINE_MISSING` | 1 |
| 基準が不正 | `BASELINE_INVALID` | 1 |
| `--no-exec` のセッションで式の expect | `EXEC_DISABLED` | 4 |
| フラグの誤り | `USAGE` | 2 |
| headless で shot | `WRONG_MODE` | 4 |

## シナリオから使う

シナリオの step は CLI の argv なので、そのまま書けます。

```json
{
  "godra": 1,
  "name": "title",
  "start": ["--frozen"],
  "steps": [
    ["expect", "node", "/root/Main/Title", "--text", "Hello"],
    ["input", "click_node", "/root/Main/Play", "--then-step", "3"],
    ["expect", "get_tree().current_scene.state == 1", "--frames", "60"],
    ["shot", "--compare", "baseline/play.png"]
  ]
}
```

`shot` を使う step は `--gui` で起動したセッションが必要です。
