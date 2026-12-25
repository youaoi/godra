# テスト支援 — unit / flaky / coverage / crashes / minimize

```
godra unit [--framework gut|gdunit4|auto] [--dir res://test] [--junit out.xml] [--tap] [--timeout 10m] [-- ランナーへの引数]
godra flaky <シナリオ…> [--runs 10] [--jobs M] [--no-exec]
godra coverage start [start の引数…] | report | stop | run <シナリオ…>
godra crashes [ログやフォルダ…] [--limit 10] [--fail] [--show-secrets]
godra minimize <シナリオ> [-o out.scenario.json] [--runs N] [--max-tests 200] [--match <正規表現>] [--script-error]
```

どれも `--json` で構造化した結果を返します。MCP の tool は `godra_crashes` `godra_coverage_start` `godra_coverage_report` と、
プロジェクトの GDScript（テスト）やシナリオ（任意コードを含みうる）を動かす `godra_unit` `godra_flaky` `godra_minimize` `godra_coverage_run` です。
後の 4 つは、`GODRA_MCP_ALLOW_EXEC=1`（または `mcp.allowExec`）のときだけ公開します（`godra_unit` は、以前は `input` で使えましたが、GDScript を直接動かすので `exec` にしました）。

## unit — GUT / gdUnit4

プロジェクトに入っているアドオンを見つけて、headless の Godot で動かします。**godra は、アドオンを入れもダウンロードもしません。**

| | 見分け方 | 実行するもの |
|---|---|---|
| GUT | `addons/gut/gut_cmdln.gd` | `-s … -gdir=<dir> -ginclude_subdirs -gexit -gjunit_xml_file=…`（`.gutconfig.json` があって `--dir` が無ければ、フォルダは設定に任せる） |
| gdUnit4 | `addons/gdUnit4/bin/GdUnitCmdTool.gd` | `-d --ignore-error-breaks -s … --ignoreHeadlessMode --continue -a <dir> -rd … -rc 1` |

- 結果は JUnit XML から読み、`godra test` と同じ形（`total` `passed` `failed` `results[]`）にそろえます。`--junit` `--tap` も使えます。
  GUT の `junit_xml_timestamp` が有効で、ファイル名に時刻が付いても読みます。
- ユーザーデータは、`godra start` の既定と同じ隔離した場所です（実データには触れません）。`.godot` が無ければ、先に `--import` します。
- 読めないテストファイル（Parse Error）は、ランナーが数から落とすだけなので、godra は「読み込みエラー」として失敗にします。
- ログと JUnit は、`<状態>/sessions/<id>/unit/`（`--artifacts` で変更）に残ります。
- 終了コード: 全部成功 0、失敗 1、アドオンが無い・テストが 0 件 2、時間切れ 5。

## flaky — たまに落ちるシナリオ

`godra test` の仕組みで、同じシナリオを `--runs` 回流します（`--jobs 2` 以上は、毎回プロジェクトをコピーして並列）。
シナリオごとに、`verdict`（`stable` / `flaky` / `failing`）、失敗率、失敗した step（同じ内容はまとめる）、
全体と step ごとの所要時間（min / median / p95 / max / 標準偏差）を出します。1 回でも失敗すれば exit 1（`--exit-zero` で 0）。

`--jobs 1` では、隔離したユーザーデータが回をまたいで残ります。残りが原因の揺れを除くには、シナリオの start に `--fresh` を足します。

## coverage — 通ったシーン・スクリプト・関数

### 取れるもの

| 対象 | 取り方 | 精度 |
|---|---|---|
| 関数の呼び出し回数 | Godot のリモートデバッガのスクリプトプロファイラ（`--remote-debug`） | エンジンの数え上げそのもの。サンプリングではありません |
| 関数の総数 | `.gd` の `func` 宣言を静的に数える | 読み込まれなかったスクリプトも分母に入ります |
| 生成されたシーン・付いたスクリプト | ブリッジ拡張が `node_added` で知らせる | ノードになったもの |
| 読み込まれたスクリプト | 上の 2 つのどちらかに現れたもの | |

### 取れないもの（未対応）

- **行単位・分岐単位のカバレッジ**。エンジンから外に出るのは関数の回数までです。数字は作りません（`lines.supported: false`）。
- 無名のラムダと、インラインのセッター・ゲッターは数えません。
- 起動のとき、計測が始まる前に呼ばれうる関数（`_init`、`_static_init`、ブリッジより先に読まれる autoload の `_enter_tree`）は、
  0 回でも「未実行」と言えないので `unknown` にして、率の分母から外します。同じ理由で、そこから呼ぶ関数が `not_called` になることがあります。
- C#、GDExtension のコード。

### 使い方と仕組み

- 関数の回数は **起動のときにデバッガをつなぐ** 必要があります。動いているゲームには、あとから足せません。
  `godra coverage start`（起動中なら `--restart`）か、`godra coverage run <シナリオ…>` を使います。
- `run` は、`start` を持つシナリオを順に流して、まとめて 1 つの結果にします。`coverage start` のセッションが動いていると `ALREADY_RUNNING` なので、`godra coverage stop` してから実行します。`--all` で呼ばれた関数の回数も出します。
- 除外は `addons/**` `test/**` `tests/**` が既定です。`--exclude <グロブ>` で足し、`--no-default-exclude` で外します。
- supervisor とブリッジ本体は変えていません。`--godot` に「デバッガの引数を足して本物の Godot を呼ぶシェルスクリプト」を渡し、
  受け側（別プロセス、`127.0.0.1` のみ）を立てます。ブレークポイントを `bridge.gd` の `_enter_tree` と終了の行に置いて、
  計測の開始と、終了直前の集計を取ります。**Windows では動きません**。
- 計測中は `EngineDebugger.is_active()` が true になり、スクリプトエラーで止まらないように `--ignore-error-breaks` を付けます。
- ゲームが自分で終了・クラッシュしたときは、最後の数フレームの分が欠けることがあります。
- プロファイラの結果は、1 回の集計で 16384 関数（`debug/settings/profiler/max_functions` の既定）までです。

## crashes — エラー・クラッシュ・ハングと、直前の入力

いまの（または直前の）セッションから、`godot.log`（クラッシュダンプを含む）、`last-exit.json`、`hang-report.txt`、
`events.jsonl` を読んで、同じ内容はまとめて出します。引数にログのファイルやフォルダ（`godra-artifacts` など）を渡すこともできます
（その場合、直前の入力はありません）。

- エンジンが終了時に出す定型の後片付けの警告（`... resources still in use at exit`、`... leaked at exit`（`DummyTexture`、`ObjectDB instances` など）など）は、エラーに数えず、**終了時の警告** として別に出します（`--json` は `exitWarnings`。`ok` / `total` / `--fail` の対象外）。
  GDScript の場所やバックトレースがあるもの（ゲーム自身の `push_error`）は、エラーのままです。
- メッセージと、止まった時点の変数のうち、名前が `key` `token` `secret` `password` `passwd` `auth` `credential` を含むものの値は `<redacted>` にします（辞書・配列の中と、ノードツリーのプロパティも。`--show-secrets` で出します）。

`events.jsonl` は、ブリッジ拡張 `testkit_events` が、届いた入力と出たエラーを起きた順に書くものです。

- 書くのは、**隔離したユーザーデータ（既定）のときだけ**で、場所はセッションのフォルダ（自分だけが読める）です。
  `--data shared` や `--data <dir>` では書きません。
- 入力した文字もそのまま残ります。`GODRA_INPUT_LOG=0` を付けて start すると書きません。
- マウスやスティックの連続した動きは、最初の 1 件だけ残します。件数は直近の 500 件ほどです。
- ルートの Window に届いた入力を記録します。SubViewport へ直接送ったものは残りません。
- macOS の `~/Library/Logs/DiagnosticReports`（OS のクラッシュレポート）は読みません。Godot がログに出すダンプを使います。

## minimize — 落ちる最小の手順

シナリオの `steps` を ddmin で削り、同じ落ち方をする範囲で、どの 1 step を外しても再現しない列にします。
候補ごとに `start` から流し直すので、`start` の無いシナリオは使えません。結果は `<名前>.min.scenario.json`（`-o`）に書きます。

- シナリオの相対パスは、置いたフォルダが基準です。元のフォルダに実在するものを相対パスで指しているシナリオは、`-o` で別のフォルダに書こうとすると、実行する前に `USAGE` で断ります。
- 同じプロジェクトのセッションが起動中のときは、`start` の失敗を返します。起動中のセッションのログは消しません。

「同じ落ち方」は、最初の実行から自動で決めます。

| 最初の実行 | 条件 |
|---|---|
| ハング | ハングする |
| クラッシュ（`CRASHED` / `DEAD`） | クラッシュする |
| step の失敗 | 同じ argv の step が、同じ終了コードとエラーコードで失敗する |
| 全部成功だがスクリプトエラー | 同じメッセージと場所のスクリプトエラーが出る |

`--script-error` は step の失敗よりスクリプトエラーを優先し、`--match <正規表現>` は失敗の出力（とスクリプトエラー）で判定します。
たまにしか落ちないものは `--runs 3` などで、候補を複数回試します。`--max-tests` に達したら、そこまでの結果を返します（`complete: false`）。
