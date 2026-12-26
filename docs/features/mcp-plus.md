# MCP の強化（権限・出力の予算・高水準の tool・resources・prompts）

エージェントが godra を MCP から使うときの、安全・出力の量・操作のしやすさをまとめて改善します。
CLI の動きは変わりません（exec のサンドボックスは、MCP からだけ使います）。

## 1. 設計メモ

### 1.1 権限は 3 段階

`GODRA_MCP_PERMISSION`（`config.json` の `mcp.permission`）で決めます。判定は `src/core/mcpperm.js` の 1 か所です。

| 段階 | できること |
|---|---|
| `read` | 見るだけ。`state` `find` `ui` `why` `space` `logs` `shot` `crop` `color` `annotate` `diff` `perf` `sessions` `limits` `crashes` など。ゲームの起動・停止・時間の操作・入力、ゲームの中にフックを置くこと、状態のファイルを書くことはできません |
| `input`（**既定**） | `read` ＋ 起動・停止、時間の操作、入力、シナリオの実行と保存。**任意コードは実行できません**（MCP から起動したゲームは `--no-exec`） |
| `exec` | `input` ＋ 任意の GDScript（`godra_exec`、`call`、`emit`、`step` の `until` など） |

**既定を `input` にした理由**: 0.2.0 までの既定（`GODRA_MCP_ALLOW_EXEC` なし）が、ちょうどこの範囲だからです。`read` を既定にすると、設定なしで使っている人の `godra_start` が動かなくなります。任意コードが既定で無効なのは、これまでと同じです。

**以前の `GODRA_MCP_ALLOW_EXEC` との関係**（後方互換）。規則は「**両方あるときは、狭いほうが勝つ**」の 1 つだけです。

| `GODRA_MCP_PERMISSION` | `GODRA_MCP_ALLOW_EXEC` | 結果 |
|---|---|---|
| なし | なし / `0` | `input`（これまでの既定） |
| なし | `1` | `exec`（これまでどおり） |
| `read` / `input` | `1` | `read` / `input`（新しい指定で狭める） |
| `exec` | なし | `exec` |
| `exec` | `0`（明示） | `input`（「exec を許さない」と明示されているので） |
| 上の 3 つ以外の値 | — | MCP サーバを起動しない（exit 2）。タイプミスで、思ったより広い権限にならないように |

- ほかのドキュメントで「`GODRA_MCP_ALLOW_EXEC=1` のときだけ」と書いているものは、`exec` の権限（`GODRA_MCP_PERMISSION=exec` でも同じ）が要る、という意味です。
- tool 単位だけでなく、**引数・値の単位**でも効きます。たとえば `read` では、`godra_shot` は使えますが `update`（基準画像の上書き）と `diffOut` は使えず、`godra_snapshot` は `ls` `show` だけで、`save`（状態フォルダに書く）・`rm`・`force` は使えません。`godra_expect` の `timeout` / `frames` も、凍結中のゲームを進めるので `input` からです。
- **見るだけのアクションと、変えるアクションを分けています**（0.2.x の修正）。`godra_watch` は `list` / `log`、`godra_signals` は `list` / `log`、`godra_loads` は `log`、`godra_userdir` は `diff`、`godra_annotate` は `wireframe` なしだけが `read` で使えます。ゲームの中にフックを置く・外す・記録を消すもの（`watch` の `add` / `stop` / `clear`、`signals` の `on` / `stop` / `clear`、`loads` の `start` / `stop`）と、基準のファイルを書く `userdir` の `snapshot` は、`input` からです。**以前の `read` では使えていたので、`read` で運用している場合は、これらのアクションが「`input` の権限が必要です」になります**（`GODRA_MCP_PERMISSION=input` にすれば、これまでどおり）。反対に、`godra_sessions` `godra_limits` `godra_crashes` `godra_crop` `godra_color` `godra_annotate` は、純粋な読み取りなので、`read` で使えるようになりました。
- **`godra_unit` と `godra_init` の `force`** は `exec` の権限です（0.2.x の修正）。`godra_unit` は、プロジェクトの GDScript（GUT / gdUnit4 のテスト）を、セッションを使わずに直接動かすので、シナリオの `unit`（`--no-exec` で拒否、§1.5 の許可リストにも無い）と同じ扱いです。`godra_init` の `force` は、`godra.toml`（`[exec] disable = true` など）や `.github/workflows` を、`.bak` に退避して置き換えられるので、`exec` からにしました（`force` なしの `godra_init` は、無いファイルを作るだけなので、`input` のままです）。どちらも `GODRA_MCP_PERMISSION=exec` で、これまでどおり使えます。
- 使えない tool・引数・値は、`tools/list` に出しません。それでも呼ばれたら、必要な段階を書いたエラーを返します（一覧の非表示に頼りません）。
- **分類していない tool は `input` 扱い**です。あとから足した tool が、`read` で黙って使えることはありません。`read` で使わせたい tool は、定義に `perm: 'read'` と書きます（`src/core/mcpperm.js` の表に足しても同じ）。`gated: true` は、これまでどおり `exec` です。
- これは「MCP クライアントに何を見せるか」の制限です。同じ PC でシェルを使えるエージェントは、`godra exec` を直接呼べます。シェルも閉じて初めて意味を持ちます。

### 1.2 出力の予算

エージェントの文脈は有限なので、1 回の結果に上限を置きます。単位は文字数です（トークン数はモデルごとに違うため。目安は、英数字で 1 トークン ≒ 4 文字、日本語で 1 トークン ≒ 1〜2 文字）。

- 既定は **24000 文字**（`GODRA_MCP_MAX_CHARS` / `mcp.maxChars`、`0` で無制限）。その 1 回だけ変えるには、`maxChars` 引数を使います。
- 上限を超えたら、**JSON のまま**、配列の要素、長い文字列、オブジェクトのキーの順に減らします（途中で切れた、読めない JSON は返しません）。結果の形は変えず、2 つ目の text に「何を、どれだけ切ったか」と「続きの取り方」を書きます。
- どこを減らしても上限に収まらないときだけ、`{"truncated":true,"chars":<文字数>}` を返します。全体は、JSON の文字列として `godra_more` で分けて取れます。
- ログ（`lines`）は**新しいほう**を残します。それ以外は先頭を残します。
- 続きは `godra_more` で取ります。全体はサーバのメモリに残っていて、**ゲームに問い合わせ直しません**（状態が進んでいても、続きがずれません）。覚えておくのは直近 20 件・合計 32 MB までで、古いものは「期限切れ」と答えます。
- `output: "summary"` は件数と見本だけ、`output: "changes"` は**同じ引数の前回の結果との差分**だけを返します。ノードの並びは、添字ではなくパスで突き合わせます。

### 1.3 exec のサンドボックス — できることと、できないこと

**結論: GDScript をそのまま動かしながら、安全に閉じ込めることはできません。** そこで、GDScript として動かすのをやめ、**自前の小さな式の評価器**（`bridge/ext/sandbox.gd`）で、許可したものだけを動かします。

既存の評価器（`bridge.gd` の `_exec`）は、文字列を `GDScript.new()` でコンパイルして動かします。GDScript には、クラスやメソッドを制限する仕組みがありません。禁止語の検査では、次のような迂回を防ぎきれません。

- `get_tree().call("qu" + "it")` のように、名前を実行時に組み立てる
- `ClassDB.instantiate(...)`、`str_to_var(...)`、`Engine.get_singleton(...)` で、名前を書かずにオブジェクトを得る
- ゲーム自身のメソッド（`save_game()` など）を通して、間接的にファイルへ書く

`GODRA_MCP_SANDBOX=1`（`mcp.sandbox`）にすると、次のようになります。

- `godra_exec` は、式を**構文解析して、木を 1 つずつ評価**します。GDScript のコンパイラは通りません。
- **許可リスト方式**です。使える名前・関数・メソッドは `sandbox.gd` の表にあるものだけで、それ以外は `SANDBOX_DENIED` です。
- 代入・文・`new`・ラムダ・`load` は、構文として存在しません。`FileAccess` `DirAccess` `OS` `ClassDB` などのクラス名は、名前として解決されません。**ファイルへの書き込み・外部プロセスの起動・ノードの変更をする手段がありません。**
- 任意の GDScript を評価するほかの入口（`call` `emit` `step` の `until`/`report`、`wait_for` の `expr`、`expect` の `code`、`godra_test`）は、すべて使えなくなります。片方だけ閉じても意味がないためです。`godra_run` は `--no-exec` で動きます（途中の step の `start` も含めて）。
- 自分のゲームのメソッドを許すには、`GODRA_MCP_SANDBOX_ALLOW='Player.get_hp,Node.my_query'`（`mcp.sandboxAllow`）と書きます。`call` `callv` `set` `set_script` `queue_free` などは、ここに書いても許可しません。

**それでも残る穴**（正直に）:

1. **プロパティの読み取りは、ゲームのコードを動かすことがあります。** `var hp: get = ...` のゲッターに副作用があれば、読むだけで起きます。これは `godra_state` も同じです。
2. **`SANDBOX_ALLOW` で許したメソッドの中身は制限できません。** そのメソッドがファイルに書けば、書かれます。
3. **ゲームのスクリプトが、許可したメソッドと同じ名前のメソッドを上書きしていれば**（`get_children` など）、そちらが動きます。
4. **ゲーム自身のコードは、いつもどおり動きます。** 入力を送れば、ゲームがセーブすることもあります。サンドボックスは「エージェントが書いた式」だけを対象にします。
5. **MCP の外では、サンドボックスの許可リストは効きません。** 同じユーザーがシェルから ctl のソケットへ直接 `sandbox_eval` を送れば、`allow` を自由に付けられます（ただし、素の `godra exec` は、サンドボックスのセッションでも `--no-exec` で断られます。下）。

**サンドボックスのセッションは `--no-exec`、プラグインは読み込まない**（0.2.x の修正）。サンドボックスのとき、セッションを起動する tool（`godra_start` / `godra_debug_start` / `godra_coverage_start` / `godra_profile` の `launch` / `godra_worktree_new` / `godra_ab`、シナリオを動かす `godra_run` `godra_demo` `godra_store` `godra_determinism`）は、**すべて同じ関数（`src/mcp/helpers.js` の `noExecArgs`）で `--no-exec` を付けます**。以前は、`permission` が `exec` のままだと tool によって付く・付かないが割れていて、`godra_start` で起動したセッションは、プラグイン（`res://godra_plugins/*.gd`、`godra.toml` の `[plugins]`）を自動で読み込んでいました（`--no-exec` はプラグインの読み込みを止めます）。逆に `godra_debug_start` などで起動すると、`godra_exec` が `EXEC_DISABLED` になっていました。
そのため `sandbox_eval` は、**`--no-exec` のセッションでも通ります**（`bridge/ext/sandbox.json` を `exec: false` にしました。許可リスト方式の式だけで、任意の GDScript ではないためです）。`exec: false` だと supervisor は `exec.log` に書かないので、**記録は MCP のサーバが、同じ形式（`sandbox_eval {"code":…,"allow":…}`）で `exec.log` に追記します**。

**既定では無効**です。`exec` の権限自体が既定で無効で、`GODRA_MCP_ALLOW_EXEC=1` で文（`var x = …`）を動かしている利用者の互換を守るためです。

### 1.4 ファイルを書くパスの検査（0.2.x の修正）

`input` の権限でも、`out` などの引数でファイルを書く tool は多くあります（`godra_monkey` `godra_film` `godra_matrix` `godra_annotate` の `wireframe`、`godra_demo` `godra_store`、`godra_record`（`stop`）、`godra_shot` の `update` / `diffOut`、`godra_bundle`、`godra_run` / `godra_test` の `artifacts`、`godra_minimize`、`godra_worktree_new` の `path`）。以前は、プロジェクトの外の絶対パスや、既存のファイルの上に、そのまま書けました。たとえばエージェントがプロンプトインジェクションを受けると、`$GODRA_HOME/config.json`（設定）や `egg-token`、ホームの設定ファイルを壊せます。

そこで、**ツールを呼ぶ共通の入口**（`src/mcp/server.js` の `execTool`）で、ファイルを書く引数を、tool ごとの表（`src/mcp/pathguard.js` の `WRITE_PROPS`）に沿って検査します。コアの関数（`src/core/*`）は変えていません。

**書いてよい場所**（既定）:

| 場所 | 補足 |
|---|---|
| プロジェクトの中 | ただし `.git/`、`project.godot`、`override.cfg`、`godra.toml` は除く（壊すと、プロジェクトやリポジトリの設定が変わるため） |
| 一時フォルダ | `os.tmpdir()` と `/tmp` |
| godra の成果物のフォルダ | `<状態フォルダ>/sessions/<id>/shots/` |
| `GODRA_MCP_ALLOW_PATHS` で足した場所 | `:` 区切りのフォルダ（`config.json` の `mcp.allowPaths`） |

- 比べるのは、**symlink を解決した実体のパス**です（まだ無いファイルは、いちばん近い親を解決して、残りを足します。先の無い symlink は、先のパスを辿ります。相対のリンク先は、symlink がある場所の**実体**から数えます。OS が書く先と同じにするためで、親が別の場所への symlink でも、字面の親から数えて抜けられることはありません）。プロジェクトの中に置いた、外を指す symlink では抜けられません。
- **`GODRA_HOME`（状態フォルダ）の中は、成果物の `shots/` 以外、どの権限でも書けません**（設定・トークン・`exec.log`・スナップショット）。状態フォルダが一時フォルダの中にあっても同じです。
- **出力先を省いたときの既定の場所**も、同じ検査です（`godra_record` の `stop` の `./<名前>.scenario.json`、`godra_test` / `godra_flaky` の `./godra-artifacts`、`godra_minimize` の入力と同じフォルダ）。`cwd` が `.git/` や状態フォルダのときに、省いて書かせることはできません。普通のプロジェクトの `cwd` では、何も変わりません。
- `godra_save_scenario` の保存先は、プロジェクトの中の `*.scenario.json` だけという制限に加えて、`.git/` の中と、プロジェクトの中に置いた状態フォルダも断ります（`src/mcp/journal.js`）。
- 範囲外は、理由と緩め方を書いた `USAGE` のエラー（exit 2）になります。**プロジェクトの中・一時フォルダへの書き出しは、これまでどおり**です（既存のファイルの上書きも。同じ `out` で撮り直すのは普通の使い方です）。
- **`exec` の権限（サンドボックスなし）では、場所の検査をしません**。`exec` は、任意の GDScript を動かせて、`FileAccess` でどこにでも書けるので、ここで場所を絞っても境界にならず、不便なだけです。状態フォルダの保護だけは、どの権限でも効きます。サンドボックス（`GODRA_MCP_SANDBOX=1`）の `exec` は、任意の GDScript が無いので、`input` と同じ検査です。
- **全面的に外す**には `GODRA_MCP_UNRESTRICTED_PATHS=1`（`mcp.unrestrictedPaths`）。状態フォルダの保護も外れます。どちらも、環境変数か `config.json` だけで、**リポジトリの `godra.toml` からは変えられません**。
- `godra_shot`（`return: "both"`）が返す画像のパスと、ブリッジが返した `path` は、**自分が頼んだ一時ファイル、または成果物のフォルダの中のものだけ**を読みます（ブリッジの返事を信用して、任意のファイルを読まない）。
- 限界: 検査から書き込みまでの間に、パスの先を差し替えられる競合は、防げません（同じユーザーで、並行して、そのパスを書き換えられる相手を、ここでは想定しません）。tool の `cwd` は任意の絶対パスなので、`cwd` をホームにして、その中を「プロジェクト」にすることは、検査では防げません（`cwd` にプロジェクトが無ければ、`project.godot` を探せず、プロジェクトの中の許可は無くなります）。

### 1.5 シナリオを MCP から走らせるときの許可リスト（0.2.x の修正）

`godra_run` / `godra_demo` / `godra_store` / `godra_determinism`（シナリオのファイルを渡せるもの）は、シナリオの中の各 step を、godra の CLI として呼びます。何も絞らないと、**MCP では `exec` 限定にしているコマンドが、シナリオ経由で呼べてしまいます**（`worktree rm --force`、`bundle --include-userdata --show-secrets`、`data export`、`crashes --show-secrets`、`userdir --diff --show-secrets`、`egg serve --host 0.0.0.0` など）。

そこで、`exec` の権限が**無い**ときだけ、シナリオを読む `loadScenario` が、step のコマンドを許可リスト（`src/mcp/scenario-guard.js`）に照らします（MCP のサーバが、CLI を呼ぶときに `GODRA_SCENARIO_RESTRICT=1` を渡します。読むのは 1 回なので、検査したあとに、ファイルを差し替えることはできません）。

- **使えるコマンド**: `start` `stop` `state` `find` `logs` `freeze` `thaw` `step` `input` `shot` `crop` `annotate` `color` `press` `type_into` `wait_for` `expect node` `marks` `ps` `ui` `why` `focus` `scenes` `timers` `perf` `physics` `audio` `space` `watch` `signals` `loads` `userdir` `snapshot` `diff` `rng` `clock` `speed` `net` `leaks` `hang-check` `log-query` `textcheck` `label` `save` `restore` `rewind` `film` `matrix` `monkey` `bundle` `crashes` `gui` `doctor` `limits` `config` `debug` `break` `continue` `stepover` `stepin` `stepout` `locals` `profile` `coverage`（`start` / `report` / `stop`）。`debug` は `start` だけ、`profile` は `launch` / `start` / `stop` / `run` / `report` だけです。つまり、**MCP の `input` 以下で、同じ名前の tool として使えるコマンド**です。
- **使えない引数**: `stop --all`、`step --until` / `--report`、`wait_for --expr`、`userdir --show-secrets`、`bundle --show-secrets` / `--include-userdata`、`crashes --show-secrets`、`start --data`（`isolated` 以外）、`--godot`（`start` と、`start` に引数を渡す `debug start` / `profile launch` / `coverage start`）。`expect` は `expect node` だけです。
- **サブコマンドは許可リスト**です（0.2.x の修正）。`debug` / `profile` / `coverage` は、上に書いたサブコマンドだけ通します。`__` で始まる内部用のサブコマンド（`coverage __collect <フォルダ>` / `profile __collect <フォルダ>` / `debug __serve <id>` / `debug __launch <id>`）は、渡されたフォルダ・id に、そのままフォルダと JSON を作るので、どこにあっても断ります（以前は、これで場所の検査を通らずに、任意のフォルダへ書けました）。`debug start` / `profile launch` / `coverage start` は、残りの引数を `start` に渡すので、`start` と同じく `--data` は `isolated` だけです。`debug` の hub（`src/core/debug-hub.js`）は、念のため、セッションの id が 16 進 8 桁でなければ（`..` など）、何も書かずに断ります。
- **使えないコマンド**: 上にないもの全部（`exec` `call` `emit` `reload` `hook` `plugin` `unit` `test` `flaky` `minimize` `determinism` `node` `worktree` `data` `egg` `clean` `prune` `init` `mcp` `completion`）。
- 出力先（`shot -o` / `--diff-out`、`shot --compare … --update` の基準画像、`crop` `annotate` `film` `matrix` `bundle` の `-o`、`monkey --out`）は、§1.4 と同じ検査を通ります（相対パスは、シナリオのあるフォルダが基準）。
- 許可外は、`loadScenario` の `USAGE`（exit 2）で、**Godot を起動する前に**断ります。理由には、「`exec` の権限なら通る」と書きます。**CLI から直接 `godra run` するときは、これまでどおり制限しません**（利用者が自分で動かすので）。`GODRA_MCP_PERMISSION=exec`（サンドボックスなし）の MCP も、制限しません。
- `--no-exec` の事前拒否（`godra run --no-exec` など）は、`exec` / `unit` / `--until` / `--report` に加えて、`call` / `emit` / `reload` / `hook <名前>` / `plugin call` / `expect <式>` / `wait_for --expr` も、始める前に断ります（以前は、Godot を起動して途中まで進めてから、supervisor に断られていました）。`hook` / `plugin` の `--timeout <時間>` は、値を取るフラグとして数えます（以前は、`plugin --timeout 10s call …` の `call` を見落として、事前検査を通っていました。実行時の第 3 層は断っていました）。
- `node add` / `rm` / `set` は、**CLI の `--no-exec` では通したまま**です（`bridge/ext/nodeedit.json` は `exec: false`）。ゲームの状態は変えますが、任意のコードではありません（ブリッジが、`script` の差し替え・`Object` / `Resource` / `Callable` の値・シーンの読み込みを断ります）。事実関係は監査の指摘のとおり（`--no-exec` の第 3 層は通る）ですが、仕様どおりなので、変えていません。**一方、MCP では `godra_node` が `exec` 限定（`gated`）なので、MCP から走らせるシナリオでは、`node` の step は使えません**。

## 2. 使い方の例

```jsonc
// Claude Code などの MCP の設定
{ "mcpServers": { "godra": { "command": "godra", "args": ["mcp"], "env": { "GODRA_MCP_PERMISSION": "input" } } } }
```

| 設定（`config.json` / 環境変数） | 既定 | 意味 |
|---|---|---|
| `mcp.permission` / `GODRA_MCP_PERMISSION` | （空 = `input`） | `read` / `input` / `exec` |
| `mcp.sandbox` / `GODRA_MCP_SANDBOX` | 無効 | `godra_exec` を、許可リスト方式の式だけにする |
| `mcp.sandboxAllow` / `GODRA_MCP_SANDBOX_ALLOW` | （空） | サンドボックスで追加で許すメソッド（`<クラス>.<メソッド>` をカンマ区切り） |
| `mcp.maxChars` / `GODRA_MCP_MAX_CHARS` | `24000` | 1 回の結果の上限の文字数（`0` で無制限） |
| `mcp.allowPaths` / `GODRA_MCP_ALLOW_PATHS` | （空） | tool がファイルを書いてよい場所を足す（`:` 区切りのフォルダ。§1.4） |
| `mcp.unrestrictedPaths` / `GODRA_MCP_UNRESTRICTED_PATHS` | 無効 | tool がファイルを書く場所の制限を、すべて外す（§1.4） |

`godra config` でも、いまの値を見られます。

## 3. 高水準の tool

### godra_ui / godra_act — 見て、動かす

`godra_ui`（既存）で、操作できるものの一覧と画面座標を見て、`godra_act` で動かします。`godra_ui { "format": "compact" }` は、CLI の `ui` と同じ 1 行 1 Control の要約を返します（既定の `full` は JSON。`output` とは一緒に使えません）。

```jsonc
godra_act { "do": "遊ぶを押す" }
godra_act { "do": "名前に「たろう」と入力" }
godra_act { "target": "OK", "role": "button", "index": 1 }
godra_act { "role": "checkbox" }                                  // 1 つしか無ければ、役割だけでよい
godra_act { "target": "/root/Main/Play", "action": "long_press", "thenStep": "60f" }
```

- **`do`** で読めるのは、決まった形だけです: 「X を押す / クリック / タップ / 選ぶ」「X を長押し」「X をダブルクリック」「X に Y と入力」、`press X`、`long press X`、`double click X`、`type Y into X`。推測はせず、読めなければ `DO_UNREADABLE` です。
- **`target`** は、表示テキスト（ボタンに重ねた Label の文字も含む） → プレースホルダ・ツールチップ・ノード名 の順に、完全一致 → 部分一致で探します。全角・半角と大文字・小文字は区別しません。いちばん強く一致したものだけが候補です（「遊ぶ」は「友だちと遊ぶ」に勝ちます）。
- **`role`**: `button` `checkbox` `select` `textbox` `slider` `spinbox` `tab` `list`。**`action`**: `press` `double_click` `long_press` `hover` `type` `scroll_up` `scroll_down`。
- **凍結中は、届くまで自動で進めます**（`press` で 4 フレーム）。進める量は `thenStep` で変えられます。`thenStep`（`godra_input` / `godra_input_seq` / `godra_press` / `godra_type_into` も同じ）は、`"30f"` / `"500ms"` の文字列のほか、数値（フレーム数）でも渡せます。
- 結果の `changes` に、操作の前後で現れた・消えた・変わったもの（`text` `value` `disabled` `focus` の `[前, 後]`）が入ります。

操作しなかったときは `isError` で、次の一手に要るものを返します。

| code | 意味 | 一緒に返すもの |
|---|---|---|
| `AMBIGUOUS` | 候補が複数 | `candidates`（`index`・パス・座標） |
| `DISABLED` | disabled | `reasons`（`godra_why` と同じ） |
| `NOT_CLICKABLE` | あるが、隠れている・非表示・画面外など | `candidates` と `reasons` |
| `NOT_FOUND` | 無い | `visible`（いま見えているもの） |

`Slider` や `TabBar` は、中心を押すだけです（値やタブの指定はできません）。

### godra_save_scenario — 操作をシナリオにする

```jsonc
godra_start { "frozen": true }
godra_act { "do": "遊ぶを押す" }
godra_expect { "node": "/root/Main", "prop": "presses", "eq": "1" }
godra_save_scenario { "name": "play", "out": "tests/play.scenario.json" }
godra_run { "file": "tests/play.scenario.json" }
```

- 最後の `godra_start` から、**成功した操作と確認**を、呼んだ順に書き出します。記録開始の合図は要りません。対象のコマンドと形の検証は `godra record` と同じもの（`src/core/record.js`、`src/core/scenario.js`）です。
- `godra record` が記録できない、標準入力で渡す `godra_exec` と `godra_input_seq` も入ります。後者は、隣の `<name>.seq-1.json` に書きます。`godra_monkey` は、使ったシードを書き足します。サンドボックスの式は入りません。
- `godra_start` に渡したパス（`seed` `shareCache` など）の相対パスは、保存先のフォルダからの相対に直して書きます（シナリオの相対パスは、置いたフォルダが基準のため）。
- 保存先は、**プロジェクトの中の `*.scenario.json`** だけです。ほかのファイルを上書きできないようにするためです。
- 凍結せずに操作したときや、MCP で起動していないときは、`warnings` で知らせます。
- 記録は MCP サーバのメモリにあります（サーバが終わると消えます。プロジェクトごとに 2000 手まで）。

### godra_each — 複数の worktree に、同じことをする

```jsonc
godra_each { "cwds": ["/repo", "/repo-wt1"], "tool": "start", "args": { "frozen": true } }
```

並行に動かし、`results: [{ cwd, ok, result | error }]` を返します。1 つが失敗しても、ほかは止めません（全体の `ok` は `false`）。中の tool の権限は、1 つずつ確かめます。

### godra_ab — 変更前後の比較

```jsonc
godra_ab { "a": "/repo", "b": "/repo-wt1",
           "steps": [ { "tool": "act", "args": { "do": "遊ぶを押す" } }, { "kind": "key", "key": "Space", "frames": 10 } ],
           "ignore": ["global_position"] }
```

- 両方を凍結して起動し、同じ操作を流し、1 手ごとに状態を比べます。終わったら止めます（`keep: true` で残す）。`start: false` なら、動いているものを使い、止めません。
- 結果: `same`（状態・エラー・成否がすべて同じ）、`firstDivergence`（初めて差が出た手。`step: 0` は操作の前）、`diff`（`onlyInA` / `onlyInB` / `changed` の `a` と `b`）、`a.errors` / `b.errors`、片方でも失敗した手があれば `failedStep`（そこで止まります）。
- 乱数・時刻・スレッドに頼るゲームは、変更が無くても差が出ます。`ignore` / `onlyProps` / `path` で絞ってください。見た目（画像）は比べません。

## 4. 出力の量を選ぶ

```jsonc
godra_state { "path": "/root", "depth": 5, "output": "summary" }   // 件数と、種類ごとの数、見本 3 件
godra_state { "path": "/root/Main", "depth": 3, "output": "changes" } // 前回の同じ呼び出しとの差分だけ
```

`godra_state` の `depth` は `path` と一緒に指定します。`path` が無いと watch グループの状態を返すので、`depth` を指定するとエラーになります（`max` は watch の件数の上限として使います）。

`output` は `godra_state` `godra_find` `godra_ui` `godra_physics` `godra_space` `godra_audio` `godra_timers` `godra_perf` `godra_ps` で使えます。

切られたときは、2 つ目の text に、次のような知らせが付きます。`more` を、そのまま呼びます。

```json
{ "truncated": true, "message": "結果が長いので、27012 文字のうち 2840 文字だけを返しました…",
  "omitted": [{ "at": "/node/children/2/children/0/children", "shown": "0-12", "total": 120, "unit": "件",
                "more": { "tool": "godra_more", "arguments": { "id": "r1", "at": "/node/children/2/children/0/children", "offset": 12 } } }],
  "hint": "path・fields・depth・max で範囲を絞るか、output: \"summary\" を使うと、短くなります" }
```

## 5. 画像を返す godra_shot（GUI のセッションだけ）

| 引数 | 意味 |
|---|---|
| `return` | `image`（既定。画像だけ）/ `path`（ファイルのパスだけ。文脈を使わない）/ `both` |
| `maxWidth` | 縮小する最大幅。**省略時は 1568**（多くのモデルが、これより大きい画像を内部で縮めるため）。`0` で縮小しない |

- `godra_annotate` に `wireframe` を指定したときは、画像ではなく SVG のファイルなので、添えずにパスを返します。
- `compare` のときは、勝手に縮小しません（基準画像と大きさが変わるため）。
- 3.7 MB を超える画像は添えず、`note` で知らせます（base64 で 5 MB の上限を超えるため）。
- 以前は、`image` のときも結果に `path` がありましたが、すぐ消える一時ファイルを指していたので、やめました。

## 6. resources

| URI | 内容 |
|---|---|
| `godra://sessions` | 起動中のセッション |
| `godra://session/<id>/log{?n,since,errors}` | ログの末尾（既定 200 行）。最後の行に、続きの URI |
| `godra://session/<id>/tree{?path,depth,max}` | シーンツリー（既定は `/root` から深さ 4、200 ノードまで） |
| `godra://session/<id>/screenshot{?maxWidth,node}` | いまの画面（GUI のセッションだけ一覧に出る） |
| `godra://session/<id>/shots/<file>` | 撮ってある画像（一覧は新しい順に 20 枚） |

どれも読むだけで、`read` の権限で使えます。変化の通知（`subscribe`、`listChanged`）はありません。

## 7. prompts

`reproduce_bug`（再現して、シナリオに残す）、`verify_screen`（画面の検証）、`compare_worktrees`（A/B 比較）、`write_scenario`（回帰テストにする）。権限が足りないときは、本文でそう知らせます。

## 8. 未対応と、今後の変更案

- **「素の exec は断り、サンドボックスの式だけ通す」セッション**: いまは、`sandbox_eval` を `exec: false` にして、`--no-exec` のセッションで通しています（§1.3）。supervisor の変更が要る、より厳密な案: ext の manifest の `exec` に、`true` / `false` のほか `"sandbox"` を足し、`start --exec-policy off|sandbox|full`（`--no-exec` は `off` の別名）を持つ。`sandbox` のセッションは `exec: "sandbox"` のコマンドだけを通し、`exec.log` にも supervisor が残す。許可リスト（`allow`）も、要求からではなく、起動時のパラメータから渡す。これで、ソケットを直接叩く相手が `allow` を自由に付けられる穴を塞げます。
- `godra_run` のシナリオは、`input` の権限では、許可リスト（§1.5）の範囲に限ります。それでも、許可したコマンドの範囲で、ゲームを動かします。信頼できないシナリオは実行しないでください（[scenario.md](scenario.md)）。
- `Slider` の値やタブの指定、`structuredContent`（MCP 2025-06-18）、resources の変化の通知は、未対応です。
