<p align="center">
  <img src="./assets/icon.svg" width="96" alt="godra icon" />
</p>

# godra

[English](README.md) | **日本語**

[![ci](https://github.com/youaoi/godra/actions/workflows/ci.yml/badge.svg)](https://github.com/youaoi/godra/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@youaoi/godra?logo=npm)](https://www.npmjs.com/package/@youaoi/godra)
[![release](https://img.shields.io/github/v/release/youaoi/godra?logo=github)](https://github.com/youaoi/godra/releases)
[![license: MIT](https://img.shields.io/github/license/youaoi/godra)](LICENSE)
[![node](https://img.shields.io/node/v/@youaoi/godra?logo=nodedotjs)](package.json)
[![Godot 4.5+](https://img.shields.io/badge/Godot-4.5%2B-478CBF?logo=godotengine&logoColor=white)](https://godotengine.org)

**GOD**ot worktree hyd**RA** debugger — エディタを使わない、worktree 対応の Godot 4 向けランタイムデバッガ CLI です。

## コンセプト

- **既定は headless、必要なときだけ GUI**: ゲームのロジック実行、決定的な時間送り、入力の注入、状態の読み取り、`exec` を headless で並列に行います。スクリーンショットや見た目の確認のときだけ、実際のウィンドウに切り替えます。
- **`project.godot` を汚さない**: 追跡対象のファイルを書き換えず、エディタのプラグインも要りません。一時的な `override.cfg` で、軽量な逆向き WebSocket のブリッジを実行時に差し込みます。
- **複数の worktree を分離**: エディタのポート衝突や `user://` の混線なしに、複数の Git worktree を同時に扱えます。上流の `godot-mcp` にも依存しません。

## ステータス

[docs/design.md](docs/design.md) のマイルストーン M0〜M4 と、[docs/features/](docs/features/) で説明している機能を実装し、macOS と Godot 4.7 で開発とテストをしています（CI は Linux でも動かしています）。npm に `@youaoi/godra` として公開しています（コマンド名は `godra` のままです）。いまの版と変更点は [CHANGELOG.md](CHANGELOG.md)（`npm view @youaoi/godra version`）にあります。

## クイックスタート

```sh
# Node 20 以上と Godot 4.5 以上が必要です
npm install -g @youaoi/godra      # （クローンからなら: npm install && npm link）
cd path/to/your/godot/worktree
godra start                       # headless で起動し、メインシーンが動くまで待ちます
godra state /root/Main --depth 2  # ノードとプロパティを読みます
godra exec 'get_tree().current_scene.name'   # tree.current_scene.name でも可
godra freeze && godra step 10     # ちょうど 10 フレーム進めます
godra input key Space --then-step 5
godra start --gui --scenario smoke --restart && godra shot -o out.png
godra stop
```

用意したゲームの状態から始めたいとき（初回のダイアログを済ませた状態、セーブデータなど）は、隔離したユーザーデータを一度取り出して使い回せます。

```sh
godra start && …初回の画面を進める… && godra stop
godra data export ./seed          # 隔離した HOME（user:// を含む）をコピーします
godra start --seed ./seed         # 毎回、このコピーのきれいな複製から始まります
```

`input click x,y` の座標は、**画面（ビューポート）座標**です。`godra state` が返す数値（`global_position` や `size`）と同じなので、そのまま使えます。ウィンドウとゲームの基準解像度が違う（stretch がある）場合に備えて、godra がウィンドウのピクセルに換算して注入します。headless の画面の大きさは、`--resolution`、無ければプロジェクトの基準サイズです。ノードのパスで押す `input click_node /root/Main/PlayButton` もあります。Control の中心を押すので、座標を調べて換算する必要がありません（ノードが無い、見えない、`CanvasItem` でない、SubViewport の中にある場合は、理由つきのエラーになります。disabled のときは警告が出ます）。ウィンドウのピクセルをそのまま渡したいときは `--space window` を使います。座標がウィンドウの外に出ると `warning:` の行が出ます。

シードは OS ごとに別物で、ゲームの個人データを含むことがあります。リポジトリには入れないでください。`--seed` は、既定の `--data isolated` でだけ使えます。

全コマンドは `godra --help`、不調のときは `godra doctor` を見てください。`godra mcp` は、同じコマンドを stdio の MCP サーバーとして公開します。

`userdir --diff`、`bundle`、`crashes` は、秘密らしい名前（`key`、`token`、`password` など）の値を伏せます。`--show-secrets` で表示できます。

godra がプロジェクトに足したものは、残りません。`override.cfg` とブリッジのシンボリックリンクは、ゲームが hello を返すまでしか存在せず、godra 自身のファイルが `git status` に出ることもありません。ただし、次の 2 点に注意してください。

- `.godot/` のない新しい worktree で最初の `start` をすると、Godot の `--import` が走り、`*.gd.uid` などのファイルができることがあります。これは godra ではなく Godot のファイルです（`--import never` で取り込みを省けます）。
- ブリッジは実行中に、エンジンの設定をいくつか変えます。`Engine.max_fps`（実行中は 60、凍結中は 10）と `Input.use_accumulated_input = false` で、注入した入力がすぐ `_input` に届くようにするためです。また godra は、リポジトリの `.git/info/exclude` に `/override.cfg`、`/.godra_bridge`、`/override.cfg.godra-*.tmp` を足します。あとで自分の `override.cfg` を追跡したいときは、この行を消してください。

対応環境: macOS と Godot 4.7 で開発とテストをしています。Linux でも動く想定です（git、`ps`、Godot 4.5 以上が必要）。ただし CI（GUI のテストを除く）で確かめているだけなので、実験的な扱いにしてください。Linux で `--gui` を使うにはディスプレイが必要です。また godra は、`--data shared` を付けない限り、Godot に渡す `HOME` を分離します。

## godra でゲームをテストする

動いているゲームを触るだけでなく、記録・表明・再生ができます。

```sh
godra record start --name smoke
godra start --frozen && godra press 'Start' --then-step 5
godra expect node /root/Main/Hud --visible && godra expect 'get_tree().current_scene.score == 0'
godra shot --compare baseline/title.png --diff-out diff.png      # --gui が必要
godra stop && godra record stop                                   # → ./smoke.scenario.json
godra test tests --jobs 2 --junit out/junit.xml --retries 1       # 全シナリオを実行（CI 向け）
```

- 入力の種類（クリック・ダブルクリック・長押し・ドラッグ・相対マウス移動の `look`・スクロール・タッチ・スワイプ・ピンチ・ゲームパッド、各 `*_node`。3D ノードも可）: [docs/features/input-kinds.md](docs/features/input-kinds.md)
- 操作系（`wait_for` / `emit` / `call` / `type_into` / `press` / `monkey`）: [docs/features/ops.md](docs/features/ops.md)
- 表明と画像の比較（`expect` / `shot --compare`）: [docs/features/expect.md](docs/features/expect.md)
- スナップショットと差分、`ui`、`why`: [docs/features/snapshot.md](docs/features/snapshot.md)
- シナリオ（`run` / `record`）: [docs/features/scenario.md](docs/features/scenario.md)、`godra test`: [docs/features/test.md](docs/features/test.md)、GitHub Action: [docs/ci.md](docs/ci.md)

### 観測

```sh
godra watch /root/Main/Player.hp && godra signals --on /root/Main/Player --only died
godra step 60 && godra watch --log && godra signals --log
godra perf --watch 5s
```

`watch` / `signals` / `focus` / `scenes` / `timers`（[watch.md](docs/features/watch.md)）と、`perf` / `physics` / `audio` / `userdir` / `loads`（[perf.md](docs/features/perf.md)）です。3D のゲームでは、`space` で位置・範囲・カメラからの見え方を調べられます（[space.md](docs/features/space.md)）。

### 画面

`crop` / `annotate` / `color` / `film` / `matrix`（大きさ × ロケール × テーマ） / `textcheck` / `demo` / `store`: [shotkit.md](docs/features/shotkit.md)。headless の Godot は描画しないので、画像を撮るものは `start --gui` が必要です。`textcheck` と `annotate --wireframe` は headless で動きます。

### 時間と決定性

```sh
godra start --frozen --rng-seed 42 --clock 2026-12-31T23:59:00
godra save before && godra step 60 && godra restore before
```

`rng` / `clock` / `speed` / `determinism` / `save` / `restore` / `rewind` / `net`: [determinism.md](docs/features/determinism.md)。`restore` と `rewind` は、ゲームを起動し直して godra がした操作を再生し、状態が一致したかを報告します。メモリをそのまま戻すものではありません。

### テスト支援

`unit`（プロジェクトに入っている GUT / gdUnit4 を実行） / `flaky` / `coverage`（関数単位） / `crashes` / `minimize`: [testkit.md](docs/features/testkit.md)。隔離したユーザーデータのセッションは、入力（打った文字を含む）とエラーを `events.jsonl` に記録します。`GODRA_INPUT_LOG=0` で止められます。

### MCP

`godra mcp` には、3 段階の権限（`GODRA_MCP_PERMISSION=read|input|exec`、既定は `input`）、出力の予算（`godra_more`）、resources、prompts、高水準の tool（`godra_act` / `godra_each` / `godra_ab` / `godra_save_scenario`）があります: [mcp-plus.md](docs/features/mcp-plus.md)。既定で、`godra_shot` は幅 1568 に縮小し、長い結果は 24,000 文字で切ります。

### worktree と並列

```sh
godra worktree new feat/x --label task=42   # git worktree add、.godot/ の複製、start
godra ps
godra worktree rm feat/x
```

`ps`、ラベル、`start --share-cache`、`worktree new` / `rm`、セッション数・CPU・メモリの上限、GUI の複数同時（`GODRA_MAX_GUI`）: [parallel.md](docs/features/parallel.md)

### デバッグ

```sh
godra debug start --frozen --break res://player.gd:42
godra step 60                  # ブレークポイントで止まります（PAUSED_AT_BREAKPOINT）
godra locals && godra stepover && godra continue
godra reload                   # 変わったスクリプト・シーン・リソースを差し替えます
```

`debug start` / `break` / `continue` / `stepover`・`stepin`・`stepout` / `locals` / `--break-on-error` / `reload`: [debug.md](docs/features/debug.md)。デバッガは起動のときにだけつなげます。条件付きのブレークポイントと値の監視はありません。Windows と C# は対象外です。

### 運用

```sh
godra profile run 3s
godra leaks --watch 30s
godra log-query --level error
godra bundle -o bug.zip
```

`profile` / `leaks` / `hang-check` / `log-query` / `node add|rm|set` / `bundle` / `prune` と、`godot.log` のローテーション: [ops2.md](docs/features/ops2.md)。自動の掃除は既定で無効です（`GODRA_AUTO_CLEAN=1` で有効になります）。

### 開発体験

```sh
godra init --sdk                         # godra.toml、CI の workflow、smoke シナリオ、ゲーム側の SDK
godra --profile ci start                 # strict | dev | ci
source <(godra completion zsh)
godra marks --wait checkpoint
```

`init`、`godra.toml`、プロファイル、シェル補完、プロジェクトのプラグイン、ゲーム側の SDK（`Godra.mark` / `Godra.hook`。`marks` / `hook` で読み出し・呼び出し）: [dx.md](docs/features/dx.md)。`godra.toml` は、`GODRA_TRUST_PROJECT=1` を指定しない限り、安全側の設定を緩められません。

### Egg（端末で動く Godot）

```sh
godra egg serve                 # Egg（端末の Godot）が逆接続してくるのを待つ。端末なら QR コードを出す
godra egg serve --show-uri      # QR の下に、ペアリング用の URI も出す
godra egg serve --rotate-token  # トークンを作り直す（既定は、保存済みのトークンを使い回す）
godra ps                        # つながった Egg は、ふつうのセッション: state / exec / input / step / freeze など
```

`godra egg serve` は Godot を起動せず、Egg のゲームが接続してくるのを待つだけです。Egg を入れた端末のカメラで QR を読むとペアリングできます（アプリに接続先とトークンが入ります）。手で入れることもできます。トークンは保存され（状態フォルダの `egg-token`、`0600`）、次の起動でも同じものを使うので、ペアリングは 1 回で済みます。`--rotate-token` で作り直せます。トークンの文字は、新しく生成したときだけ画面に出します。ログ・`ps`・セッションのファイル・`bundle` には書きません。

ペアリングが無効なときは、サーバーが、ゲーム側が判断できる close コードを付けて接続を閉じます。`4401`（トークン違い、または `hello` の形が不正。ブリッジは再接続を止めて `pairing_rejected` を出し、`retry_pairing(url, token)` で再開します）、`4408`（5 秒以内に `hello` が来ない）、`4429`（同じ相手の失敗が続いた。この 2 つは一時的で、間隔を伸ばしてつなぎ直します）。Mac 側の `egg serve` の画面にも、拒否した接続を、相手ごとに 1 回だけ知らせます。詳しい説明（`--host` / `--token` / `--no-exec` などのオプション、ブリッジ側の API）: [egg.md](docs/features/egg.md)。

## 安全性

`exec` は、ゲームの中で任意の GDScript を実行します。セッションに届くのは、`0600` の UNIX ソケットと、一度きりのループバックのトークンだけです。`exec` はすべて `exec.log` に記録されます。`--no-exec` で無効にできます。`run` と `test` にも指定でき、シナリオの中のすべての `start` と step に効きます。ただし、信頼できないシナリオを安全にするものではありません（[scenario.md](docs/features/scenario.md)）。

既定は安全側で、そのせいで不便になる点は、利用者が明示して切れます。たとえば `godra mcp` は、`GODRA_MCP_PERMISSION=exec`（または `GODRA_MCP_ALLOW_EXEC=1`）がない限り `exec` を公開しません。既存の `override.cfg` があるときは `--merge-override` が必要で、`shot -o` は `--mkdir` がない限りフォルダを作りません。設定の一覧と、値の出どころは `godra config` で見られます（優先順位は、フラグ > 環境変数 > プロファイル > `godra.toml` > `config.json` > 既定値。プロファイルと `godra.toml` は、プロジェクト単位の設定にだけ効き、`godra.toml` は `GODRA_TRUST_PROJECT=1` を指定しない限り、安全側の設定を緩められません）。

## テスト

`npm test` を実行します。実際の Godot プロセスを起動し、GUI のテストはウィンドウを開きます。ウィンドウを出せない環境では `GODRA_SKIP_GUI=1` で飛ばせます（飛ばしたテストは、成功ではなく skipped と数えます）。CI は常に `GODRA_SKIP_GUI=1` なので、GUI のテストは開発者の手元でだけ動きます。

## ライセンス

[MIT](LICENSE) © 2026 Yuki AOI
