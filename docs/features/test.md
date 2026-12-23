# godra test — シナリオをまとめて実行する

`godra test` は、シナリオ（`*.scenario.json`）を集めて順に（または並列に）実行し、結果を 1 シナリオ 1 行で出します。
失敗したものは、失敗した step の argv・終了コード・出力を添えます。CI 向けに、JUnit XML・TAP・JSON でも出せます。
シナリオの形と実行そのもの（`runScenario`）は `docs/features/scenario.md` を見てください。ここでは、集めて、回して、報告する部分を説明します。

```
godra test [files|dirs|globs…] [--jobs N] [--junit out.xml] [--tap] [--json]
           [--artifacts dir] [--retries N] [--bail] [--filter <グロブ>] [--timeout 10m] [--no-exec]
```

## 何を実行するか

| 引数 | 動き |
|---|---|
| ファイル | そのまま実行する。シナリオとして読めなければ、失敗として報告する |
| フォルダ | 中を再帰して、`*.scenario.json` と、`"godra": 1` を持つ `*.json` を集める |
| グロブ | `tests/**/*.scenario.json` のように、`*` `**` `?` `[abc]` が使える。引用符で囲んで、godra に展開させる |
| なし | カレントフォルダ以下を探す |

探索では `.git` `.godot` `node_modules` `.godra_bridge` と、`--artifacts` のフォルダには入りません。
`--filter <グロブ>` で、シナリオの名前・ファイルの相対パス・ファイル名のどれかが合うものに絞れます（複数回指定すると OR）。

## 終了コード

| 終了コード | 意味 |
|---|---|
| 0 | 全部成功（フレーキーを含む） |
| 1 | 1 つでも失敗 |
| 2 | 実行できるシナリオが 0 件（`NO_SCENARIOS`）、または引数の誤り |

`--exit-zero` を付けると、失敗しても 0 で終わります（結果は `ok` で判断。MCP の `godra_test` が使います）。

## 出力

```
✓ ok-a  1.6s
✗ boom  4.5s
~ flaky  2.8s  フレーキー（2 回目で成功）

失敗の詳細

✗ boom  (scenarios/fail/boom.scenario.json)
  step 3「満たされない条件」: ["step","--until","false","--max-ms","200ms"]
  exit code: 5
  --- err
  godra: TIMEOUT: --until が 200ms 以内に満たされませんでした（+12f 進みました。t=0.77s）
  --- artifacts
  godra-artifacts/scenarios__fail__boom/logs.txt

3 件: 2 成功、1 失敗、1 フレーキー（9.1s）
```

step の番号は、`runScenario` が返した `steps` の並びの位置（1 から）です。

- `--json`: `{ ok, total, passed, failed, flaky, skipped, durationMs, results: […] }`（godra の他のコマンドと同じく、外側に `{"ok":true,"result":…}` が付きます。テストの成否は `result.ok` と終了コード）。`results[]` は `{ name, file, ok, skipped, flaky, attempts, durationMs, error?, failedStep?, steps, artifacts, retriedFailures }`。
- `--tap`: TAP 13。失敗の詳細は YAML ブロックに入ります。
- `--junit out.xml`: JUnit XML。`testsuite` に `testcase` を 1 シナリオ 1 件。失敗は `<failure>` に失敗した step の詳細、フレーキーは成功の `testcase` に `<flakyFailure>`（Maven Surefire と同じ形）、`--bail` で飛ばしたものは `<skipped>`。出力先の親フォルダは作ります。

## 再試行と bail

- `--retries N`: 失敗したシナリオだけ、最大 N 回やり直します。やり直して成功したものは **フレーキー**（結果の `flaky: true`、`attempts`）で、終了コードは 0 です。失敗した試行の内容は `retriedFailures` と成果物（`attempt-1/`）に残ります。
- `--bail`: 最初の失敗（再試行を使い切ったあと）で止めます。実行しなかったものは `skipped` として結果に残ります。並列のときは、動いているものが終わるのを待ちます。

## 並列（`--jobs N`）

同じプロジェクトでは、セッションはワークツリーごとに 1 つです。そのため、`--jobs` が 2 以上のときは、**シナリオごと**に次の作業場所を `$TMPDIR/godra-test-*/` に作ります。

- プロジェクトの作業用コピー（macOS は APFS の clone）。`.git`、godra が置く `.godra_bridge` と `override.cfg`、`--artifacts` のフォルダは除きます。`.godot`（import のキャッシュ）は、コピーして使い回します（コピー先で import し直しません）。
- 別の `GODRA_HOME`（状態ディレクトリ）。利用者の `config.json`（`exec.disable` などの安全側の設定）は引き継ぎます。

元のプロジェクトには触りません（`git status` は変わりません）。作業場所は、シナリオが終わるたびに、残っているセッションを止めてから消します。失敗しても、Ctrl-C・`SIGTERM` で中断しても消します。中断したときは、起動の途中のプロセス（`start`・supervisor・Godot・コピー中の `cp`）も止めてから消します（Windows では、プロセスの走査はしません）。
シナリオのファイルがプロジェクトの中にあれば、コピーの中のものを実行します（相対パスの基準はシナリオのあるフォルダ）。外にあれば、その場所のものを使います。

`--jobs 1`（既定）は、いまのプロジェクトでそのまま実行します。

`--no-exec` の動きは、[scenario.md](scenario.md) の「`--no-exec`」を見てください。

## 失敗の成果物（`--artifacts`）

既定は `./godra-artifacts`（失敗のときだけ作ります）。シナリオごとのフォルダ（相対パスから作った名前）に、`runScenario` が返す成果物（ログの末尾・`ps`・GUI のときは画面）と、`result.json`・`failure.txt`（失敗の詳細）を集めます。再試行したときは `attempt-N/` に分かれ、成功した試行の分は残しません。
`.gitignore` に `godra-artifacts/` を足してください。

## その他

- `--timeout 10m`: **1 シナリオ**の上限です（既定 10 分）。
- シナリオが不正（`"godra": 1` が無い、steps が配列でない、など）なときは、実行せずに失敗として報告します（再試行はしません）。
- MCP: `godra_test`（`paths` `jobs` `retries` `bail` `filter` `timeout` `artifacts`）。シナリオには `exec` / `expect` のような任意コードにあたる step が入りうるので、`GODRA_MCP_ALLOW_EXEC=1`（または `config.json` の `mcp.allowExec`）のときだけ公開されます。結果の JSON を返し、テストの失敗は tool のエラーにしません（`ok` で判断）。
- 開発中の差し替え: `src/core/scenario.js` が無いときだけ、環境変数 `GODRA_SCENARIO_MODULE` が指す、同じ約束（`runScenario` / `loadScenario`）のモジュールを読みます。

## CI で使う

GitHub Actions の使い方は [docs/ci.md](../ci.md) を見てください。
