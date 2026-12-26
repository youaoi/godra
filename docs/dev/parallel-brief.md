# 並列開発の共通ブリーフ

godra のリポジトリ（git worktree）で、複数の機能を、別々の担当が並列で足すときの共通のルールです。0.2.0 の 6 機能（A〜F）を並列で作ったときの約束を土台に、現在の構成（CLI・supervisor・ブリッジの分割、共通のプリミティブ、`ios` → `egg` の改名）に合わせてあります。
同じファイルを触って衝突しないよう、**拡張の入口が自動登録**になっています。担当ごとの範囲は、末尾の「ファイルの持ち主」と「触らないファイル」を読んでください。

このファイルは npm パッケージに入りません（`package.json` の `files` で `!docs/dev`）。個人のパスなどは書かない。

## 共通のルール

- ユーザーへの出力（エラーメッセージ、ヘルプ、コメント）は日本語（です/ます調）。識別子とコマンド名は英語。
- 安全側が既定。安全のために不便になるものは、フラグ / 環境変数 / `config.json`（`src/core/config.js` の `SETTINGS`）で、利用者が明示して外せるようにする。任意コードを実行しうるものは、`--no-exec` で無効にでき、`exec.log` に記録する。
- 依存パッケージを足さない（`ws` だけ）。PNG の読み書きは `node:zlib` で自前（`test/m3.test.mjs` に最小のデコーダがある）。
- コミットに AI の表記（Co-Authored-By、Generated with …）を入れない。作者は `git -c user.name="Yuki AOI" -c user.email="5134083+youaoi@users.noreply.github.com" commit`。push はしない。コミットは、担当のブランチ（worktree）にだけ。
- **触らないファイル**: 「触らないファイル」の表を見る。説明は `docs/features/<機能>.md`（日本語）に書き、CHANGELOG 用の英語 1〜3 行を最終報告に添える（統合は指揮役が行います）。
- **`pkill -f godra` を絶対に使わない**（ほかの担当のセッションを殺します）。テストは `GODRA_HOME` を一時ディレクトリにして動かし、自分のセッションだけを `godra stop --all --force`（同じ `GODRA_HOME` で）で止める。既存のテストの書き方（`test/m9.test.mjs` など）を真似る。
- **テストは、本物の状態フォルダ（`~/.local/state/godra`。`GODRA_HOME` を指定しないときの既定）を使わない。** 次の形を、テストの先頭に書く（`test/m9.test.mjs` / `test/m47.test.mjs`）。
  ```js
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-mNN-')));
  const state = path.join(root, 'state');
  const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k]; // 親の GODRA_* を持ち込まない
  ```
  `process.env.GODRA_HOME = state` を立てれば、テストの中で `src/` を直接 import しても、同じ場所を使う。`os.homedir()` や `~` を、パスの根にしない。ソケットが長くなるときは `TMPDIR` も一時フォルダにする（`test/m47.test.mjs`）。
- 本物のホームやリポジトリ、`~/.godra*` を、書かない・読まない（テストは、自分の一時フォルダの中で閉じる）。pid を覚えて、自分が起こしたプロセスだけを止める（`process.kill(pid)`）。
- **テストの流し方（負荷を上げない）**: 担当は、自分の `test/mNN.test.mjs` と、変更に直接関係する少数の既存ファイルだけを、**同時に 1 ファイルずつ**流す（`node --test test/mNN.test.mjs`）。**全体のテスト（`scripts/test.mjs … test/m*.test.mjs`、`npm test`、`node --test test/*.test.mjs`）は、担当は流さない**。全体は、統合後に統括が 1 回だけ流す（複数の担当と統括が同時に全体を流すと、この Mac の負荷平均が 60 を超えて、時間に依存するテストが落ち、利用者の Mac が重くなる）。窓（GUI）を開くテストも、同時に 2 つ以上走らせない。最終報告には、流したファイルの一覧と「全体は流していない」ことを書く。窓を開くテストは、ほかの担当と競合するので、書かない（必要なら `GODRA_SKIP_GUI=1` で飛ばせる形で 1 本だけ）。
- **テストの待ち方**: 固定の `sleep` で「そろそろ起きているはず」と待たない。条件を、期限つきで繰り返し確かめる（`until(fn, { ms, what })` のようなポーリング。`test/m47.test.mjs` に例）。時間（秒）に依存する値は、負荷（`--test-concurrency=2` や複数ファイルの同時実行）で揺れるので、しきい値を緩めるだけで済ませない。**同じホスト・ポート・IP の「枠」や「失敗の回数」**（`egg serve` の認証前の枠など）を使うテストは、ほかのテストファイルと共有しない（待ち受けは `127.0.0.1` のポート 0、LAN のアドレスを使うときは、そのファイルだけが使う）。
- **テストの安全弁（`test/helpers/gate.mjs`）**: 複数の担当・別プロジェクトが同時にテストを流すと、負荷平均が 100 を超えて、時間に依存する待ち（起動待ち・凍結中のタイマー・`sample` によるスタック取得）が落ちる。テストは `GODRA_HOME` を一時フォルダにするので、担当どうしでは同時実行数を調整できない（製品側の `GODRA_MAX_SESSIONS` は、同じ `GODRA_HOME` の中だけ）。そこで、**全 `test/m*.test.mjs` の先頭（import のあと）に `await acquireGate();` を置く**（新しいテストファイルも同じ。Godot を起動しないファイルも同じ扱い）。
  - 枠: `os.tmpdir()` の固定フォルダ（`godra-test-gate-<uid>`、0700）に枠ファイルを置き、機械全体で同時に走るファイルの数を絞る（`GODRA_TEST_SLOTS`、既定は CPU 数の半分で最低 1）。持ち主が死んだ枠（SIGKILL など）は回収する。枠を待つ期限は `GODRA_TEST_GATE_WAIT`（既定 20 分）。超えたら警告して進む。
  - 負荷待ち: 枠を取ったあと、1 分の負荷平均が CPU 数 × 1.5（`GODRA_TEST_MAX_LOAD`）を超えている間、または空きメモリが総量の 10% 未満（`GODRA_TEST_MIN_FREE_MEM`。macOS は `vm_stat` で見る）の間は待つ。期限は `GODRA_TEST_LOAD_WAIT`（既定 10 分）。超えたら警告して進む。
  - `GODRA_TEST_GATE=0` で、枠・負荷待ち・`scaled()` をすべて無効にする。枠は、プロセスの終了・SIGINT/SIGTERM・例外で必ず放される。
  - **`scaled(ms)`**: 待ちの固定の ms に、負荷係数 `max(1, 1 分の負荷平均 / CPU 数)`（上限 4）を掛ける。平常時は 1 倍。`until` の期限、`sleep` で「そろそろ…」と待つ長さ、`--timeout` や `ttlMs` のような秒・ミリ秒の引数に使う（`import { acquireGate, scaled } from './helpers/gate.mjs'`）。**しきい値を単に緩めるだけにしない**: 条件を待てるものは `until` で条件を待ち（`m22` の ENet は、つながるまで step を足す）、時間が要るものだけ `scaled()` を使う。
  - 実行: `npm test` / `npm run test:fast` は `scripts/test.mjs` を通る（`node --test` と同じ引数）。全ファイルを流し、**落ちたファイルだけ**を、ほかが終わってから単独で 1 回だけ再実行する。再実行で通ったものは「不安定（flaky）」として一覧に出し、**終了コードは 0 にしない**（`GODRA_TEST_RETRY_OK=1` のときだけ 0）。再実行でも落ちたものは、そのまま失敗。`GODRA_TEST_RETRY=0` で再実行を止める。最後に、枠で待った回数と合計時間・負荷待ちの回数を 1 行で出す。不安定なファイルが出たら、`scaled()` や `until` で直す（隠さない）。
- テスト番号: `test/m0〜m69` が使用済み（m38〜m56 は、監査・分割・`egg` まわり、m57 はテストの安全弁、m58〜m60・m65〜m69 は viewer・shot・QR・3D・viewer の起動。下の「テスト番号」を参照）。**次は `m70` から**（m61〜m64 は、映像の担当に予約済み）。並列で足すときは、指揮役が番号の範囲を先に割り当てる（同じ番号を 2 人が取らない）。
- フィクスチャは、自分専用のフォルダ（`test/fixtures/<機能>/`）に作る。`counter` と `scaled` は、読み取りだけ（既存のものは、すべて「読み取りだけ」として扱う）。
- 完了の条件: 実際に Godot（/Applications/Godot.app、4.7）で動かして確かめたテストが通ること。通っていないものを「できた」と報告しない。
- 最終報告（日本語、結論ファースト）: ①できたこと ②コマンドの使い方の例 ③テスト（ファイルと件数、結果）④設計の判断と、契約からの逸脱 ⑤CHANGELOG 用の英語 ⑥未対応・懸念。

## 拡張の入口（自動登録）

### CLI コマンド: `src/cli/cmd/<名前>.js`

```js
import { parse, target, liveSession, parseDuration, short, clip, stepText } from '../main.js'; // main.js が、args.js / session-target.js から再エクスポートしている（import の書き方は変えない）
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
- `src/cli/registry.js` が、`cmd/*.js` をファイル名順に、`main()` の中で動的に import して、`commands` と `help` を集める（`main.js` の評価が終わったあとなので、`cmd/*.js` が `from '../main.js'` で読んでも、循環の評価順は崩れない）。組み込みコマンド（`builtin/*.js`）と同じ名前を拡張で使っても、組み込みが勝つ。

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
- 既存の `bridge/bridge.gd` の関数は、使ってよい（`b._eval` `b._make_evaluator` `b._ser` `b._state` `b._queue` `b._clock` など。名前は変えない）。`bridge.gd` は、エントリ（接続・毎フレームの進行・ディスパッチ・拡張の窓口）だけを持ち、部品は `bridge/lib/*.gd`（`serialize` / `query` / `evaluator` / `stepper` / `pairing` / `egg_auth` / `ext_loader` / `input_*` / `shot`。`ext/ops.gd` の部品は `lib/ops/`）に分けてある。`lib` は `bridge.gd` も `ext` も `preload` しない（`lib` が `bridge.gd` の状態に触るときは、渡されたノード `b` を通す）。`preload` のパスは、`lib` 自身からの相対（`"serialize.gd"`）か、`bridge.gd` からの相対（`"lib/…"`）。書き換えるのは、持ち主（下の表）だけ。
- ゲーム側の SDK は `bridge/sdk/godra.gd`（`Godra.mark` / `Godra.hook`）。

### 共通の道具

- `src/cli/main.js` が export（再エクスポート）: `parse` `parseDuration` `parseWhen` `short` `clip` `stepText` `fillWait`（実体は `src/cli/args.js`）、`target` `liveSession`（実体は `src/cli/session-target.js`）、`catalog`（実体は `src/cli/help.js`）。新しい道具は、`main.js` ではなく、実体のファイルか `src/core/` に足す。
- 共通のプリミティブ（`src/core/`。**自前で書き直さず、これを使う**。権限・一時ファイル・引用などの修正は、ここだけに入れる）:
  - `fsutil.js`: 「一時ファイルに書いて rename」（`writeAtomic` / `writeJsonAtomic`）、0600、`wx`（`writeFileExclusive`）、`readJson`、`linkNoReplace`。ファイルを書くときは、`fs.writeFileSync` を直に使わない。
  - `bytes.js`: バイト数の文字列（`512M` / `4G` / `1KiB`）を数にする（`parseByteSize` / `parseBytes` / `bytesOf`）。上限の設定は、同じ書き方を受け付ける。
  - `subproc.js`: godra の CLI を子プロセスで 1 回呼ぶ（`runGodra`。失敗しても投げず、`{ code, out, err, durationMs, timedOut, signal, error }` を返す）と、`godraBin()`。
  - `shellquote.js`: POSIX sh の単一引用符の引用（`sq`）。シェルに渡す文字列は、これで囲む。
  - `errors.js`（`GodraError` / `EXIT`）、`paths.js`（状態フォルダ・セッションのパス）、`session.js`（`session.json` の読み書き）、`ctl.js`（ctl ソケットの要求）。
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

## 担当（0.2.0 の 6 機能。記録として残す）

| 記号 | 機能 | 主なファイル | ブランチ |
|---|---|---|---|
| A | シナリオの記録と再生（`record` / `run`） | `src/core/scenario.js` `src/cli/cmd/scenario.js` `src/mcp/tools/scenario.js` と、`main()` の記録フック | `feat/scenario` |
| B | 入力の種類（操作系 1） | `bridge/lib/input_*.gd`、`src/cli/builtin/drive.js` の `input()`、`src/mcp/server.js` の `godra_input` | `feat/input-kinds` |
| C | 表明と画像の比較 | `src/cli/cmd/expect.js` `src/core/png.js` `src/core/imgdiff.js`、`src/cli/builtin/observe.js` の `shot()`、`bridge/ext/expect.gd` | `feat/expect` |
| D | 状態のスナップショットと差分、UI のダンプ | `src/cli/cmd/snapshot.js` `src/core/treediff.js` `bridge/ext/inspect.gd`、`src/cli/builtin/inspect.js` の `state()` | `feat/snapshot` |
| E | 操作系の新コマンド（wait_for / emit / call / type_into / press / monkey） | `bridge/ext/ops.gd` `bridge/ext/ops.json` `bridge/lib/ops/*.gd` `src/cli/cmd/ops.js` `src/mcp/tools/ops.js` | `feat/ops` |
| F | `godra test` と GitHub Action | `src/cli/cmd/test.js` `src/core/junit.js` `action.yml` `docs/ci.md` | `feat/test-action` |

（0.2.0 のときは、B・C・D が `main.js` の関数と `bridge.gd` を持っていました。分割後は、上の表のとおり、`builtin/*.js` と `bridge/lib/*.gd` が持ち主の置き場です。）

## ファイルの持ち主

担当が分かれていても、**1 つのファイルに書くのは 1 人**にする。下の「持ち主」以外は、読むだけ。持ち主が決まっていないファイルを書くときは、先に指揮役に聞く。

### CLI（`src/cli/`）

`main.js` は、ディスパッチと再エクスポートだけ（状態を持たない）。依存の向きは、上が下を使い、下は上を知らない。

| ファイル | 役割（状態の持ち主） |
|---|---|
| `main.js` | `main()`（ディスパッチ・エラーの出力）と、`cmd/*.js` 向けの再エクスポート。**ここに機能を足さない** |
| `args.js` | `parse` / `parseDuration` / `parseWhen` / `fillWait` / `short` / `clip` / `stepText` / `takeProfile`（`process.env.GODRA_PROFILE` を立てるのはここだけ）。ほかの `cli/*.js` に依存しない |
| `session-target.js` | `target()` / `liveSession()`（セッションの決定。`reapStale` と `last-exit.json` の消費） |
| `help.js` | ヘルプの文面（`HELP`）と、補完用のコマンド名。`setHelp` / `setCommandNames` は `main()` が 1 回だけ呼ぶ |
| `registry.js` | `cmd/*.js` の自動登録（`loadExtra`） |
| `format.js` / `maint.js` | 色と時間の整形 / `doctor` と `clean` の部品 |
| `builtin/*.js` | 組み込みコマンド。`start.js`（起動）・`session.js`（data / stop / ps）・`drive.js`（freeze / thaw / step / input）・`inspect.js`（state / find / exec）・`observe.js`（shot / logs）・`admin.js`（gui / doctor / clean / config / mcp）。`index.js` が一覧にまとめる。`main.js` には依存しない |
| `cmd/*.js` | 拡張コマンド（機能ごとに 1 ファイル。ここに足す） |

### supervisor（`src/supervisor/`、12 ファイル）

`main.js` は「起動の順序」だけ。並び（状態の読み書きの順序と、イベントの登録順）が、起動と終了の競合を決めるので、変えるときは `test/m47.test.mjs` で確かめる。状態は `ctx`（`state.js`）に集め、**どの変数を、どのファイルが書くか**は `state.js` の冒頭の表が決める（表に無いファイルが書くときは、先に表を直す）。

| ファイル | 役割 |
|---|---|
| `main.js` | `supervise()`: 起動の順序、想定外の例外（`crashed`） |
| `state.js` | `createCtx()` と、状態の持ち主の表（依存の一番下） |
| `lifecycle.js` | ready・停止・後始末・終了・TTL・シグナル |
| `ctl-server.js` | CLI と話す UNIX ソケット |
| `ctl-handlers.js` / `ext-meta.js` | ctl のコマンドの表・`bridge/ext` の転送 / ext のメタ（`exec` の印など） |
| `bridge-link.js` | Godot（`egg serve` のときは Egg）からの逆接続・認証と置き換え・`bridgeRequest` |
| `remote.js` | `egg serve` のリスナー・認証前の制限（枠・失敗の回数・5 秒の期限）・ping・session.json（remote のときだけ） |
| `hang.js` | 心拍（UDP）とハング検知（ローカルのときだけ） |
| `godot-proc.js` | ローカルの Godot（データ・import・起動・見張り） |
| `log.js` / `lock.js` | supervisor のログと墓標 / 二重起動の lock |

### ブリッジ（`bridge/`）

`bridge.gd`（エントリ・接続・毎フレームの進行・拡張の窓口）、`lib/*.gd`（部品）、`ext/*.gd` + `.json`（コマンドの拡張）、`sdk/godra.gd`（ゲーム側の SDK）。状態の持ち主は `bridge.gd` の冒頭の表（拡張が `b._xxx` で読み書きする名前は変えない）。認証（チャレンジ応答 proto 2 と loopback の proto 1）は `lib/egg_auth.gd`、つなぎ直しとペアリング（4401 など）は `lib/pairing.gd`。

### `egg`（旧 `ios`）

`godra ios` は `godra egg` に改名した（`godra ios …` は改名を案内する USAGE）。名前は、プラットフォームに依存しない（Android / Mac / Windows の Egg も作る）。文面・コメント・テストでは、「iPhone」「iOS」ではなく、「Egg」「端末」と書く（iOS 固有の事実や、書き出しのプリセット `platform="iOS"`、旧名の `ios-token` を述べるときだけ例外）。`src/core/egg-*.js` が部品（`egg-serve`・`egg-token`・`egg-bonjour`・`egg-pack`・`egg-push`・`egg-http`・`egg-call`・`egg-ops`・`egg-pairfile`・`egg-id`）、CLI は `src/cli/cmd/egg.js`、説明は `docs/features/egg.md`。環境変数は `GODRA_EGG_*`（旧 `GODRA_IOS_*` は読まない）。

### 触らないファイル

| ファイル | 触ってよい人 |
|---|---|
| `README.md` / `README.ja.md` / `docs/design.md` / `CHANGELOG.md` / `package.json` / `.github/workflows/*` | 指揮役だけ（統合のとき）。機能の担当は、`docs/features/<機能>.md` に書く |
| `docs/dev/parallel-brief.md`（このファイル） | 指揮役だけ（構成を変えたとき） |
| `action.yml` / `docs/ci.md` | 「`godra test` と GitHub Action」の担当だけ |
| `src/cli/main.js` | 触らない（再エクスポートの追加は、指揮役に聞く） |
| `src/supervisor/*.js` と `bridge/bridge.gd` | 持ち主（上の表）が決まっているもの。分割の挙動を確かめる `test/m43.test.mjs` / `test/m44.test.mjs` / `test/m47.test.mjs` を、直す前後に流す |
| `bridge/lib/*.gd`（`bridge.gd` の部品） | 同上。`lib` から `bridge.gd` や `ext` を `preload` しない |
| `scripts/check-pack.mjs` / `scripts/release-meta.mjs` / `package.json` の `files` | 公開物の中身を決める。`docs/dev/`・`docs/tobe.md`・`docs/iphone-app.md`・`test/`・`.github/`・`scripts/` は、パッケージに入れない（`test/m41.test.mjs` が確かめる） |

### テスト番号

| 番号 | 内容 |
|---|---|
| m0〜m37 | 各機能。番号の意味は、各ファイルの 1 行目 |
| m38 | 外部監査（コアの安全性と正しさ） |
| m39 | 外部監査の指摘（`egg serve`・supervisor・ブリッジ） |
| m40 | MCP と権限の監査 |
| m41 | リリースまわり（公開するパッケージの中身、タグから dist-tag） |
| m42 | `ios` → `egg` の改名 |
| m43 / m44 / m47 | 分割の確認（ブリッジ / CLI の `main.js` / supervisor）。挙動が変わらないことを、公開された形で押さえる |
| m45 | Mac から Egg を操作するコマンド（`egg push` / `play` / `stop` / `ls` / `scenario` / `pair --file`） |
| m46 | `egg serve` の Bonjour 広告 |
| m48 | 共通のプリミティブ（`fsutil` / `bytes` / `subproc`） |
| m49 | チャレンジ応答認証（proto 2） |
| m50 | ペアリング URI の `name` と `id` |
| m51 | 再監査（MCP）: パスガードのダングリング symlink、既定の出力先、`godra_unit` / `snapshot save` の権限 |
| m52 | 再監査（MCP）: シナリオの許可リスト（内部サブコマンド・`--data`・`--godot`）、`runGodra` の abort |
| m53 | 再監査（egg）: アドレス判定、認証前の枠、配信の無通信・IP 別上限、pair file |
| m54 | 再監査（egg・実 Godot）: ブリッジの再接続の間隔、ブレークポイント中の認証 |
| m55 | 再監査（core）: userdir の許可範囲、状態フォルダの除外、check-pack、lock、権限 |
| m56 | 再監査（core・実 Godot）: userdir（隔離・`--data`・shared・custom）、sandbox の実行時エラー |
| m57 | テストの安全弁（`test/helpers/gate.mjs`: 機械全体の枠・死んだ持ち主の回収・期限・負荷待ち・`scaled`・無効化、2 プロセスで直列・SIGKILL の回収）と、再実行つきのランナー（`scripts/test.mjs`） |
| m58 | viewer の認証と別扱い（`caps`・`role:"viewer"`・ブリッジを置き換えない・上限） |
| m59 | viewer の要求と安全（`sessions` / `shot` / `input`・許可外コマンド・passive）|
| m60 | ブリッジ `shot` の inline・JPEG・view・drawn・frozen |
| m61〜m64 | 映像（段階 2。映像係・ブリッジ `video.*`・supervisor の映像制御）の予約 |
| m65 | QR / `.godraegg` の複数ホスト（`host=` の繰り返し・`--qr-host`・`parsePairUri`） |
| m66 | 監査 3 の修正（viewer の上限・shot・ペアリングの細部） |
| m67 | 3D 対応（`input look`・`godra space`・Node3D の `*_node`） |
| m68 | 3D 監査 4 の修正（space の上限・NaN・スケール・input の上限・シナリオの許可） |
| m69 | viewer からのゲーム起動（`--viewer-run`・`projects` / `run`・上限・パスを漏らさない） |
| **m70〜** | **未使用（次の番号）** |

`test/helpers/` は共有の部品（`pty.mjs`（疑似端末）・`unzip.mjs`・`scenario-stub.mjs`・`gate.mjs`（テストの安全弁））。`test/manual/` は、`node --test` の対象外（手で動かす確認）。
