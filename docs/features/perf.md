# 観測 2: perf / physics / audio / userdir / loads

どれもゲームの状態を変えない読み取り専用のコマンドです（`--no-exec` のセッションでも使えます）。`--json` で構造化して出ます。MCP では `godra_perf` / `godra_physics` / `godra_audio` / `godra_userdir` / `godra_loads` です。

取れない値は **0 にせず**、`null`（テキストでは「取れません」）にして、理由を出します。

## godra perf

```sh
godra perf                # いまの値
godra perf --watch 5s     # 5 秒間（実時間）の最小・平均・最大。上限は 10 分
```

| キー | 内容 |
|---|---|
| `fps` | エンジンの FPS（約 1 秒ごとの更新） |
| `frame_ms` | フレームの間隔（実時間）。godra が毎フレーム測る |
| `process_ms` / `physics_ms` | エンジンの値で、**直近 1 秒の最大**。`--watch` の平均は、最大値の平均です |
| `draw_calls` `objects_drawn` `primitives` `video_mem_bytes` `texture_mem_bytes` | 描画。**headless では取れません**（`--gui` で取れます） |
| `memory_static_bytes` / `memory_static_max_bytes` / `orphan_nodes` | デバッグ版の Godot で取れます |
| `nodes` `objects` `resources` `physics_{2d,3d}_{active,pairs}` | 数 |

- 凍結中と解凍して 2 秒以内は、時間の値（`fps` `frame_ms` `process_ms` `physics_ms`）を出しません。凍結中の待機が混ざるためです。起動して 2 秒以内も同じです（`frame_ms` を除く）。
- 既定の `--fixed-fps 60` では、フレームを上限なしで回します。実時間の性能を見るときは `godra start --realtime`（描画込みなら `--gui --realtime`）にしてください。
- 値には、godra 自身の処理も少し含まれます。

## godra physics

- `pairs`: 重なっている／接触している組。`by` は `contact`（`contact_monitor` のある RigidBody の報告）、`slide`（CharacterBody の直近の `move_and_slide`）、`query`（物理サーバへの形の重なりの問い合わせ。静的でないボディから、その `collision_mask` に従う。ごく近いもの（2D 0.5px / 3D 0.01）も含む）。
- `rigid_bodies`: 速度・角速度・`sleeping`・`freeze`。
- `areas`: 重なっているボディと Area。`monitoring = false` の Area は「取れません」です。
- 凍結中は、直前の物理フレームの値です。

## godra audio

バス（音量・ミュート・ソロ・バイパス・送り先・エフェクト）と、再生中・一時停止中の `AudioStreamPlayer`（2D / 3D も。`--all` で全部）を、ストリーム・位置・長さつきで出します。headless と godra の `--gui` は音声ドライバが Dummy なので音は出ません。再生位置は実時間で進み、`--fixed-fps` のゲームの時間とはずれます。

## godra userdir

```sh
godra userdir --snapshot      # 基準を取る
# … ゲームを操作する …
godra userdir --diff          # 追加 (+)・変更 (~)・削除 (-)。テキストは行の差分（--lines で行数）
```

- 読むのは、そのセッションの `user://` の中だけです。symlink はたどりません。
- ゲーム（ブリッジ）が返した `user://` の場所は、**そのセッションのデータの場所の中か**を supervisor が確かめます。外なら `USERDIR_OUTSIDE`（終了コード 1）で、走査も基準の保存もしません。`godra egg serve` のセッション（Egg）では、`user://` が Mac に無いので `WRONG_MODE`（終了コード 4）です。
  - `--data isolated`（既定）: セッションの隔離データ。`--data <パス>`: そのパス。
  - `--data shared`: 実際の Godot の `user://` の置き場だけです（macOS: `~/Library/Application Support/Godot/app_userdata`、Linux: `$XDG_DATA_HOME`（無ければ `~/.local/share`）の `godot/app_userdata`、Windows: `%APPDATA%/Godot/app_userdata`）。OS のアプリデータ全体（ほかのアプリのフォルダ）は通りません。`project.godot` の `application/config/use_custom_user_dir=true` と `custom_user_dir_name` があるときは、その 1 フォルダ（OS のデータ置き場の下）も通ります（名前に `..` や絶対パスは使えません）。
  - **状態フォルダ（`GODRA_HOME`）の中と、その親は、どの場合でも通りません**（自セッションの隔離データだけが例外です）。トークンや `exec.log` があるためで、`--data` や `GODRA_USERDIR_ALLOW` でも外せません。
  - 置き場を変えている人は、環境変数 `GODRA_USERDIR_ALLOW`（`:` 区切りの絶対パス）で、許す場所を足せます。以前の `--data shared` は `~/Library/Application Support` や `~/.local/share` の全体を通していたので、それらの下の別の場所（`Godot` 以外）を使っていた人は、この環境変数で足してください。
- `logs/` `shader_cache/` `vulkan/` は除きます（`--all` で含める。範囲は `--snapshot` のときに決まります）。
- 内容の差分は、UTF-8 で 128KB 以下（合計 8MB まで）のファイルだけです。JSON は整形してから比べます。
- キー名（または ConfigFile のセクション名）に `key` `token` `secret` `password` `passwd` `auth` `credential` を含む値は、`<redacted>` にして出します（比較は元の値で行うので、秘密だけの変化も行に出ます）。`--show-secrets` でそのまま出します。
  名前で判断するので、`keycode` や `author` のような値も伏せます。名前に出ない秘密は残ります。
- 基準は `<state>/userdir/<セッション id>/baseline.json`（0600）に、テキストの内容も含めて保存します。`--data shared` では、実データの写しがここに残ります。
- セッションを止めたあとでも `--diff` できます（終了時の保存も見えます）。

## godra loads

```sh
godra loads --start    # 記録を始める
godra loads --log      # どの res:// が、何フレーム後に読み込まれたか
godra loads --stop     # 見て、記録をやめる
```

`--log` の表示は、同じ時刻・同じリソースの行を `×N` にまとめます（`--json` の `loads` は、まとめません）。

`ResourceLoader` の先頭に、道を書き留めるだけのローダーを足して記録します（`--start` するまで、何も足しません）。取れない範囲:

- `--start` より前に読み込んでキャッシュにあるもの（起動時のシーン、`preload` など）と、キャッシュの再利用。
- `ResourceLoader` を通らない読み込み（`FileAccess`、`Image.load_from_file` など）。
- `cached: false` は、すぐ解放された・失敗した・存在の確認（`ResourceLoader.exists` など）だけ、のいずれかです。
- 記録は 5000 件までです（超えた数は `dropped`）。
