# 開発体験（init / godra.toml とプロファイル / 補完 / プラグイン / SDK）

| コマンド | 用途 |
|---|---|
| `godra init [--sdk] [--dry-run] [--force]` | プロジェクトの雛形を作る |
| `godra config` | 設定の一覧と、値がどこから来たか |
| `godra --profile <名前> …` / `GODRA_PROFILE` | プロファイルを選ぶ |
| `godra completion bash\|zsh\|fish` | シェル補完 |
| `godra marks` / `godra hook` | ゲーム側の SDK の読み出しと呼び出し |
| `godra plugin [ls\|call]` | プロジェクトのプラグイン |

## godra init

| 作るもの | 場所 | 内容 |
|---|---|---|
| `godra.toml` | プロジェクト | 全部コメントの例（置いただけでは何も変わりません） |
| `.gitignore` | プロジェクト | `godra-artifacts/` を**追記**（既にあれば何もしない） |
| `.github/workflows/godra.yml` | リポジトリの根 | `youaoi/godra@v<版>` を使う CI（[docs/ci.md](../ci.md)）。サブフォルダのプロジェクトには `project-path` を足します |
| `tests/smoke.scenario.json` | プロジェクト | 起動して 30 フレーム進めるシナリオ |
| `addons/godra/godra.gd` | プロジェクト（`--sdk` のときだけ） | ゲーム側の SDK |

- 既にあるファイルは書き換えません。`--force` は `.bak`（あれば `.bak1`、`.bak2`…）を残して置き換えます。`.gitignore` は `--force` でも追記だけです。
- symlink など通常のファイルでないものと、親フォルダがプロジェクト（workflow はリポジトリ）の外を指すものには書きません。
- `--dry-run` は、何をするかだけを出します。

## godra.toml

`project.godot` と同じフォルダに置きます。効くのは、**コマンドを実行したフォルダ（cwd）のプロジェクト**の `godra.toml` です（`-s` で別のセッションを指しても、そちらの `godra.toml` は読みません）。

```toml
data = "isolated"
ttl = "10m"
hangAfter = "10s"

[start]
scene = "res://main.tscn"
rngSeed = 42
resolution = "960x540"
frozen = true
seed = "tests/seed"

[exec]
disable = true

[plugins]
paths = ["res://tools/debug.gd"]

[profile.ci]
ttl = "3m"
```

| キー | 型 | 環境変数 | 意味 |
|---|---|---|---|
| `data` | 文字列 | `GODRA_DATA` | `start --data` の既定 |
| `ttl` / `hangAfter` | 時間 | `GODRA_TTL` / `GODRA_HANG_AFTER` | 自動停止 / 固まりの判定 |
| `mergeOverride` | 真偽 | `GODRA_MERGE_OVERRIDE` | 既存の `override.cfg` を退避して追記 |
| `exec.disable` | 真偽 | `GODRA_NO_EXEC` | `start` を `--no-exec` にする |
| `shot.mkdir` / `logs.window` | 真偽 / バイト | `GODRA_SHOT_MKDIR` / `GODRA_LOG_WINDOW` | |
| `start.scene` | 文字列 | `GODRA_SCENE` | `--scene` の既定 |
| `start.rngSeed` | 整数 | `GODRA_RNG_SEED` | `--rng-seed` の既定 |
| `start.resolution` | 文字列 | `GODRA_RESOLUTION` | `--resolution` の既定 |
| `start.frozen` | 真偽 | `GODRA_START_FROZEN` | 凍結して始める（1 回だけ外すには `GODRA_START_FROZEN=0`） |
| `start.seed` | 文字列 | `GODRA_USERDATA_SEED` | `--seed` の既定。**プロジェクト内の相対パス**。`--data` が isolated 以外、または `--fresh` のときは使いません |
| `start.timeout` | 時間 | `GODRA_START_TIMEOUT` | `--timeout` の既定 |
| `plugins.dir` / `plugins.paths` | 真偽 / `res://….gd` の配列 | — | 下の「プラグイン」 |

`start.*` は、`config.json` にも同じ名前で書けます。`restore` / `rewind` / `determinism` の起動は、記録した指定どおりに起動するので、`start.*` を使いません。

`gui.*`・`limits.*`・`mcp.*`・`worktree.dir`・`project.trust` は、このマシン全体の設定なので、`godra.toml` に書くと `CONFIG`（exit 2）になります。未知のキーや型の誤りも、黙って無視せず `CONFIG` にします。

### 優先順位

フラグ > 環境変数 > プロファイル > `godra.toml` > `config.json` > 既定値。
プロファイルの中は、`godra.toml` の `[profile.<名前>]` > 組み込み、です。

### 安全側を緩める指定は、既定で無視します

`godra.toml` はリポジトリに入るファイルなので、clone した相手や PR が、あなたの設定を緩められないようにしています。次の指定は、`godra.toml`（`[profile.*]` を含む）からは効きません。

- `exec.disable = false`（`config.json` などで無効にした exec を、有効に戻す）
- `mergeOverride = true`（あなたの `override.cfg` を退避して追記する）
- `data` が `isolated` 以外（実データに触れる）

無視して値が変わるときは、stderr に `godra: warning:` を出し、`godra config` にも表示します。信頼するプロジェクトでは、`GODRA_TRUST_PROJECT=1`（または `config.json` の `project.trust`）で効かせます。

### TOML の対応範囲

依存を足さないため、TOML の一部だけを読みます。

- 対応: コメント、`[table]`、`[a.b]`、`key` / `"key"` / `a.b = 値`、基本文字列（`\n` `\t` `\"` `\\` `\uXXXX` など）、リテラル文字列 `'…'`、10 進の整数（`_` 可）、小数、`true` / `false`、配列（改行・末尾のカンマ可）
- 未対応（`godra.toml:行: …` のエラー）: `[[配列テーブル]]`、インラインテーブル `{ }`、複数行の文字列、日時、16・8・2 進の整数、`inf` / `nan`、`.` を含むキー名

## プロファイル

`godra --profile ci start`、または `GODRA_PROFILE=ci`。`--profile` はどのコマンドにも付けられ、シナリオの step などの子プロセスにも引き継ぎます。`--profile` を指定しなければ、プロファイルは使いません。

| 設定 | 既定 | `strict` | `dev` | `ci` |
|---|---|---|---|---|
| `exec.disable` | false | **true** | — | — |
| `data` | isolated | isolated | — | — |
| `mergeOverride` | false | false | — | — |
| `ttl` | 30m | 10m | 2h | 5m |
| `hangAfter` | 10s | — | 30s | 30s |
| `shot.mkdir` | false | — | true | true |

（— は、そのプロファイルでは指定しません。下の層の値になります）

- `ci` の headless は、`godra start` の既定のままです。`--gui` を付ければ GUI になります（フラグが最優先）。
- `[profile.<名前>]` で、組み込みを上書きしたり、独自のプロファイルを足したりできます。どこにも無い名前は exit 2 です。
- `strict` でも、`--allow-exec`（フラグ）を付けた `start` は exec を使えます。

## シェル補完

```sh
eval "$(godra completion bash)"          # ~/.bashrc
source <(godra completion zsh)           # ~/.zshrc（compinit の後）
godra completion fish > ~/.config/fish/completions/godra.fish
```

補完するのは、コマンド、オプション、`-s` のセッション、`--profile`、`--scene`、`input action` のアクション名、ノードのパス（`state` `call` `emit` `type_into` `expect node` `input *_node` `--node` `--within`）、`marks` / `hook` / `plugin` の名前です。

- ノードのパスと、実行中の InputMap（`ui_*` を含む）は、起動中のセッションがあるときだけ出ます。アクション名は、無ければ `project.godot` から読みます。
- 候補は `godra __complete -- <godra より後の単語…>` が 1 行に 1 つ出します。ゲームのノード名などは、シェルに展開・実行させずに受け取ります。
- セッションへの問い合わせは「操作」とみなされ、`--ttl` の時間が延びます。

## ゲーム側の SDK

`godra init --sdk` で `addons/godra/godra.gd`（`class_name Godra`）を置きます。

```gdscript
Godra.mark("checkpoint")                 # 通過を記録（2 つ目の引数は付けるデータ）
Godra.hook("give_coins", _give_coins)    # テスト用のフック
```

**godra が動かしていないときは、何もしません。** 有効になるのは、godra が渡す環境変数 `GODRA_URL` があるときだけです。書き出したビルド（`template`）では、さらに機能タグ `godra` が必要です。
（直接起動で何もしないことは `test/m30.test.mjs` で確かめています。書き出したビルドでは確かめていません。）

`class_name` はプロジェクトの import で登録されます。`godra start` は、SDK があって未登録なら、自動で import し直します。

### 読み出し

```sh
godra marks                              # いつ・どのフレーム（f=）・進んだフレーム（clock=）で通ったか
godra marks --wait checkpoint            # 通るまで待つ（凍結中は 1 フレームずつ進める。時間切れは exit 5）
godra marks --expect checkpoint --count 2   # 通っていなければ exit 1
godra expect 'Godra.marked("checkpoint")'   # 式（exec 扱い）
godra wait_for --node /root/Godra/marks/checkpoint   # 式を評価しない（--no-exec でも使える）
godra expect node /root/Godra/marks/checkpoint --prop count --eq 2
```

記録は新しい 10000 件まで残します（回数は数え続けます）。`/root/Godra/marks/<名前>` のノード名では、`.` `:` `@` `/` `"` `%` が `_` になります。

### フック

```sh
godra hook                               # 一覧
godra hook give_coins --arg 10           # 呼ぶ
godra call /root/Godra run --arg '"give_coins"' --arg '[10]'   # 同じこと
```

呼び出しは `call` と同じ扱いです（`--no-exec` で拒否、`exec.log` に記録、`record` と `save` / `restore` の記録に入る）。引数の型の指定は `call` と同じです（[ops.md](ops.md)）。`await` するフックの戻り値は受け取れません。

## プラグイン

プロジェクト側で、独自のコマンドと状態の出力を足せます。読み込むのは `res://godra_plugins/*.gd`（`[plugins] dir = false` で止める）と、`[plugins] paths` です。プラグイン名はファイル名（拡張子なし）です。

```gdscript
extends RefCounted   # Node も可（/root/GodraPlugins/<名前> に置きます）

func godra_setup(tree: SceneTree) -> void: pass          # 任意
func godra_commands() -> Dictionary:                     # 任意
	return {"reset": _reset}
func godra_state() -> Variant:                           # 任意。godra state に plugin <名前> として出る
	return {"wave": 3}
```

```sh
godra plugin                              # 読み込んだものと、読み込みの失敗
godra plugin call debug reset --arg 1     # exec 扱い
```

プラグインは任意コードなので、**`--no-exec`（`strict` を含む）のセッションでは読み込みません**。読み込むかどうかは `start` のときに決まります（変えるには `--restart`）。

## state に足すもの

`godra state`（パスも `--group` も指定しないとき）は、`godra_watch` / `mcp_watch` グループの外でも、`_godra_state()` を持つノードの出力を含めます（`--max` まで）。プラグインの `godra_state()` は、`plugins` に入ります。どちらも無いプロジェクトでは、出力は変わりません。

## MCP

`godra_init`（input 権限）、`godra_config`、`godra_marks`、`godra_plugin_list`（read）、`godra_wait_mark`（input）、`godra_hook`、`godra_plugin_call`（exec）。プロファイルは、MCP サーバの環境変数 `GODRA_PROFILE` で選びます。
