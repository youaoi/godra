# 並列開発の共通ブリーフ（0.2.0 の 6 機能）

godra（/Users/ash/github/godra の worktree）に、6 つの機能を、別々の担当が並列で足します。
同じファイルを触って衝突しないよう、**拡張の入口が自動登録**になっています。担当ごとの範囲は、末尾の「担当」を読んでください。

## 共通のルール

- ユーザーへの出力（エラーメッセージ、ヘルプ、コメント）は日本語（です/ます調）。識別子とコマンド名は英語。
- 安全側が既定。安全のために不便になるものは、フラグ / 環境変数 / `config.json`（`src/core/config.js` の `SETTINGS`）で、利用者が明示して外せるようにする。任意コードを実行しうるものは、`--no-exec` で無効にでき、`exec.log` に記録する。
- 依存パッケージを足さない（`ws` だけ）。PNG の読み書きは `node:zlib` で自前（`test/m3.test.mjs` に最小のデコーダがある）。
- コミットに AI の表記（Co-Authored-By、Generated with …）を入れない。作者は `git -c user.name="Yuki AOI" -c user.email="5134083+youaoi@users.noreply.github.com" commit`。push はしない。コミットは、担当のブランチ（worktree）にだけ。
- **触らないファイル**: `README.md` / `README.ja.md` / `docs/design.md` / `CHANGELOG.md` / `package.json` / `.github/workflows/*`（担当 F だけ、`action.yml` などを足す）。説明は `docs/features/<機能>.md`（日本語）に書き、CHANGELOG 用の英語 1〜3 行を最終報告に添える（統合は指揮役が行います）。
- **`pkill -f godra` を絶対に使わない**（ほかの担当のセッションを殺します）。テストは `GODRA_HOME` を一時ディレクトリにして動かし、自分のセッションだけを `godra stop --all --force`（同じ `GODRA_HOME` で）で止める。既存のテストの書き方（`test/m9.test.mjs` など）を真似る。
- テストは自分の `test/mNN.test.mjs` だけを、開発中は実行する（`node --test test/mNN.test.mjs`）。最後に、既存の `test/m0〜m10` を `GODRA_SKIP_GUI=1 node --test --test-concurrency=2 test/m*.test.mjs` で 1 回流して、壊していないことを確かめる。窓（GUI）を開くテストは、ほかの担当と競合するので、書かない（必要なら `GODRA_SKIP_GUI=1` で飛ばせる形で 1 本だけ）。
- フィクスチャは、自分専用のフォルダ（`test/fixtures/<機能>/`）に作る。`counter` と `scaled` は、読み取りだけ。
- 完了の条件: 実際に Godot（/Applications/Godot.app、4.7）で動かして確かめたテストが通ること。通っていないものを「できた」と報告しない。
- 最終報告（日本語、結論ファースト）: ①できたこと ②コマンドの使い方の例 ③テスト（ファイルと件数、結果）④設計の判断と、契約からの逸脱 ⑤CHANGELOG 用の英語 ⑥未対応・懸念。

## 拡張の入口（自動登録）

### CLI コマンド: `src/cli/cmd/<名前>.js`

```js
import { parse, target, liveSession, parseDuration, short, clip, stepText } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';

export const help = [
  '  mycmd <arg> [--opt X]   説明',          // HELP の書式。続きの行は 8 文字インデント
];
export const commands = {
  mycmd: async (args) => {
    const { values, positionals } = parse(args, { opt: { type: 'string' } }, true);
    const s = liveSession(target(values));                    // 起動中のセッション（無ければ NO_SESSION などで投げる）
    const r = await ctlRequest(s.sock, 'bridge_cmd', { ... }, 10_000); // supervisor 経由でブリッジへ
    return { data: r, text: '…' };                             // --json では data、通常は text が出る
  },
};
```

- 失敗は `GodraError`（`src/core/errors.js`）を投げる。終了コードは `EXIT`（OK 0 / GAME 1 / USAGE 2 / NO_SESSION 3 / WRONG_MODE 4 / TIMEOUT 5 / DEAD 6 / CONFLICT 7）。表明の失敗（assert）は `GAME`（1）で、コードは `ASSERT_FAILED`。
- `parse` は `--json` と `-s <id|名前>` を自動で受け付ける。`godra <cmd> --help` は `help` の行から出る。

### MCP tool: `src/mcp/tools/<名前>.js`

```js
import { str, num, bool, f, pos, allowExec } from '../helpers.js';
export const tools = {
  godra_mycmd: { description: '…', props: { arg: str('…') }, required: ['arg'], argv: (a) => ['mycmd', pos(a.arg)], gated: false },
};
```
`gated: true` は、`GODRA_MCP_ALLOW_EXEC=1` のときだけ公開（任意コードにあたるもの）。tool 名は重複させない。

### ブリッジの拡張: `bridge/ext/<名前>.gd` + `bridge/ext/<名前>.json`

```gdscript
extends RefCounted
const COMMANDS := ["mycmd"]
func setup(b) -> void: pass                                   # 任意。b は bridge.gd のノード
func on_frame(b, completed: bool) -> void: pass               # 任意。毎フレーム、ゲームのノードより先
func handle(b, id, cmd: String, args: Dictionary) -> void:
	b._send({"id": id, "ok": true, "result": {…}})            # 失敗は b._err(id, "CODE", "メッセージ", "ヒント")
```
```json
{ "commands": { "mycmd": { "exec": false } } }
```
- `exec: true` にすると、supervisor が `--no-exec` のセッションで拒否し（`EXEC_DISABLED`）、`exec.log` に記録する。任意のコード・メソッド・シグナルを動かすものは `true`。
- すぐに返せないもの（wait_for など）は、`id` を覚えておき、`on_frame` で条件を見て、あとで `b._send` で返す。タイムアウトは CLI 側の `timeoutMs`（`ctlRequest` の第 4 引数と、args の `timeoutMs`）が支配する。ブリッジ側でも期限を持ち、居座らない。
- ブリッジの読み込みは起動時だけ。`bridge/` はプロジェクトに symlink（`.godra_bridge`）で見えるので、`res://.godra_bridge/…` で読める。
- 既存の `bridge/bridge.gd` の関数は、使ってよい（`b._eval` `b._make_evaluator` `b._ser` `b._state` `b._queue` `b._clock` など）。ただし、書き換えるのは「入力」担当（B）だけ。

### 共通の道具

- `src/cli/main.js` が export: `parse` `target` `liveSession` `parseDuration` `parseWhen` `short` `clip` `stepText` `fillWait`。
- 内部の入力の流れ: CLI `input()` → supervisor の `input` → ブリッジの `_queue_input`（`{at, ev}` を `_queue` に積み、`_inject_due()` がフレームごとに `Input.parse_input_event`）。座標は画面（ビューポート）座標が既定で、`root.get_final_transform()` でウィンドウ座標に直す。

## 契約（担当どうしが、お互いに頼る約束）

### シナリオ（担当 A が作り、F が使う）

JSON ファイル（拡張子 `.json`、または `.scenario.json`）:
```json
{
  "godra": 1,
  "name": "smoke",
  "start": ["--seed", "seed", "--frozen"],
  "steps": [
    ["input", "click_node", "/root/Main/Btn", "--then-step", "3"],
    ["expect", "get_tree().current_scene.presses == 1"],
    { "name": "画面を撮る", "argv": ["shot", "-o", "out.png"], "allowFail": false }
  ],
  "stop": true
}
```
- `steps` の各要素は、godra の CLI の argv（配列）か、`{ name?, argv, allowFail? }`。**CLI をサブプロセスで呼ぶ**ので、CLI にあるものは、すべて書ける（A の `record` が出力するのも、同じ形）。
- 相対パス（`seed`、`out.png`、基準画像）は、シナリオファイルのあるフォルダが基準。
- 実行の前に `start`、終わりに `stop`（`"stop": false` で残す）。`start` が配列のとき、`godra start` の引数。失敗した step で止まる（`allowFail` を除く）。

実行の API（`src/core/scenario.js`、担当 A が作る）:
```js
export async function runScenario(file, { cwd, env, godraBin, artifactsDir, timeoutMs } = {})
// → { name, file, ok, durationMs, steps: [{ index, name, argv, ok, code, out, err, durationMs }], artifacts: [path…], error? }
export function loadScenario(file) // 検証つきで読む。不正なら GodraError(USAGE)
```
`env.GODRA_HOME` を渡せば、その状態ディレクトリで動く。失敗したときは `artifactsDir` に、ログの末尾（`logs`）、`ps` の情報、可能なら画面（GUI のときのみ）を残す。

### 表明（担当 C が作り、A / F の step から使う）

- `godra expect '<GDScript の式>' [--timeout 5s] [--frames N]`: 真なら exit 0。偽なら exit 1（`ASSERT_FAILED`、式と評価値を出す）。`--timeout` は、満たされるまで（実時間または `--frames` のフレーム数だけ）進めて待つ。
- `godra expect node <path> [--exists | --missing | --visible | --hidden | --prop <名前> --eq <値> | --text <文字列>]`。
- `godra shot --compare <基準.png> [--tolerance 0.01] [--mask x,y,w,h]… [--update] [--diff-out <差分.png>]`: 一致なら exit 0、不一致なら exit 1（`SHOT_MISMATCH`、差分の割合）。基準が無いときは `--update` で作る。
- JSON の結果の形: `{ ok: true|false, … }`。

### テスト実行（担当 F が作る）

`godra test [files|dirs…] [--jobs N] [--junit out.xml] [--tap] [--artifacts dir] [--retries N] [--bail]`。`runScenario` を呼ぶ。A の実装が無い間は、同じ約束のスタブで開発してよい（`test/` の中で）。最後に、A の実装に差し替えられる形にしておく。

## 担当

| 記号 | 機能 | 主なファイル | ブランチ |
|---|---|---|---|
| A | シナリオの記録と再生（`record` / `run`） | `src/core/scenario.js` `src/cli/cmd/scenario.js` `src/mcp/tools/scenario.js` と、`main()` の記録フック | `feat/scenario` |
| B | 入力の種類（操作系 1） | `bridge/bridge.gd` の `_queue_input`、`src/cli/main.js` の `input()`、`src/mcp/server.js` の `godra_input` | `feat/input-kinds` |
| C | 表明と画像の比較 | `src/cli/cmd/expect.js` `src/core/png.js` `src/core/imgdiff.js`、`main.js` の `shot()`、`bridge/ext/expect.gd` | `feat/expect` |
| D | 状態のスナップショットと差分、UI のダンプ | `src/cli/cmd/snapshot.js` `src/core/treediff.js` `bridge/ext/inspect.gd`、`main.js` の `state()` | `feat/snapshot` |
| E | 操作系の新コマンド（wait_for / emit / call / type_into / press / monkey） | `bridge/ext/ops.gd` `bridge/ext/ops.json` `src/cli/cmd/ops.js` `src/mcp/tools/ops.js` | `feat/ops` |
| F | `godra test` と GitHub Action | `src/cli/cmd/test.js` `src/core/junit.js` `action.yml` `docs/ci.md` | `feat/test-action` |

境界: `main.js` の関数は、持ち主だけが書き換える（B: `input()`、C: `shot()`、D: `state()`、A: `main()` の記録フック）。それ以外は、新しいファイルに書く。`bridge.gd` を書き換えるのは B だけ。
