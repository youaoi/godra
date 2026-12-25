# CI で godra test を使う

GitHub Actions では、リポジトリの根の `action.yml`（composite action）で、Godot の用意から `godra test`・結果のアップロードまでを 1 行で書けます。
Linux のランナーでは GUI なしの headless だけで動かします（`godra start` の既定のままです）。

> この Action は、実際の GitHub 上では、まだ動かして確かめていません。各 step のシェルは、ダミーの入力で手元の bash で確かめています（`test/m18.test.mjs`）。
> 実ランナーでは、このリポジトリの `action-check` ワークフロー（手動実行）で確かめます（`gh workflow run action-check`）。

## 最小の例

```yaml
name: godra
on: [push, pull_request]

jobs:
  scenarios:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: youaoi/godra@v0.6.0     # この Action（@ のあとは、リリースのタグ）
        with:
          scenarios: tests/**/*.scenario.json
```

入力:

| 入力 | 既定 | 説明 |
|---|---|---|
| `scenarios` | `.` | シナリオのパス・フォルダ・グロブ（空白区切り。空白を含むパスは引用符で囲む）。`project-path` からの相対 |
| `godot-version` | `4.5.1` | `chickensoft-games/setup-godot@v2` に渡す Godot の版 |
| `jobs` | `1` | 並列数（`godra test --jobs`） |
| `junit` | `true` | JUnit XML を書いて、成果物としてアップロードする |
| `artifacts` | `true` | 失敗したシナリオの成果物（ログ・`ps`・画面）をアップロードする |
| `godra-version` | `latest` | `npm i -g @youaoi/godra@<版>` の版 |
| `project-path` | `.` | `project.godot` があるフォルダ |
| `args` | （空） | `godra test` に足す引数（空白区切り。空白を含む値は引用符で囲む）。例: `--retries 2 --bail` |
| `artifact-name` | （空） | アップロード名の元。空なら job・OS・Godot の版から作る |

出力: `junit-path`（JUnit XML のパス）、`artifacts-path`（失敗の成果物のフォルダ）。
入力の値は、シェルに直接埋めず、環境変数で渡しています。

### 空白を含む値（引用符）

`scenarios` と `args` は、空白で区切ります。空白を含む 1 つの値にしたいときは、`'…'` か `"…"` で囲みます（シェルとしては評価せず、`eval` も使いません）。 シナリオは、`godra test` に `--` の後ろで渡すので、`-` で始まるパス（`-x.scenario.json` など）もオプションと取り違えません（`args` の後ろ、`scenarios` の前に `--` が入ります。`args` に `--` は書かないでください）。

```yaml
        with:
          scenarios: '"my tests/a.scenario.json" tests/b.scenario.json'
          args: --retries 2 --filter "slow tests"
```

- `\` は、空白・引用符・`\` の直前でだけ、次の 1 文字をそのまま使う印になります（`a\ b` は 1 つの値 `a b`）。それ以外の `\` は、そのままです。
- `"…"` の中では、`\"` と `\\` だけが効きます。`'…'` の中は、すべてそのままです。
- グロブ（`*` や `**`）は、引用符の中でも外でも、シェルでは展開せず、godra が展開します。
- 引用符が閉じていないと、godra を動かさず exit 2 で止まります。
- 引用符を使わない従来の書き方（`--retries 2 --bail`、改行区切りのシナリオ）は、そのまま使えます。

### 同じジョブで 2 回呼ぶとき

JUnit と成果物は、呼び出しごとに新しい一時フォルダ（`runner.temp` の下の `godra.XXXXXX`）に書くので、1 回目の結果が 2 回目に混ざりません。出力の `junit-path` / `artifacts-path` も、呼び出しごとに別のパスです。
ただし、アップロードの名前は `artifact-name`（空なら job・OS・Godot の版）から作るので、同じジョブで 2 回呼ぶときは、**呼び出しごとに別の `artifact-name`** を指定してください（`upload-artifact@v4` は、同じ名前を 2 回アップロードすると失敗します）。

## PR のチェックに結果を出す

JUnit を読んで、テストごとの結果を PR のチェックに出すには、`dorny/test-reporter` が使えます。

```yaml
permissions:
  contents: read
  checks: write        # test-reporter がチェックを作るのに必要

jobs:
  scenarios:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: godra
        uses: youaoi/godra@v0.6.0
        with:
          scenarios: tests
          args: --retries 1
      - name: 結果を PR のチェックに出す
        if: ${{ !cancelled() }}
        uses: dorny/test-reporter@v1
        with:
          name: godra
          path: ${{ steps.godra.outputs.junit-path }}
          reporter: java-junit
```

fork からの PR では、`checks: write` が付かないので、`test-reporter` は失敗します。その場合は、`workflow_run` で別 workflow に分けるか、`actions/upload-artifact` の JUnit を見る形にします。

## matrix の例

Godot の版や OS を振るときは、`artifact-name` を分けます（同じ名前でアップロードすると、`upload-artifact@v4` が失敗します）。

```yaml
jobs:
  scenarios:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, macos-latest]
        godot: ['4.5.1', '4.7.0']
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - uses: youaoi/godra@v0.6.0
        with:
          scenarios: tests
          godot-version: ${{ matrix.godot }}
          jobs: 2
          artifact-name: godra-${{ matrix.os }}-${{ matrix.godot }}
```

`artifact-name` を省くと、`godra-<job>-<OS>-<Godot の版>` になります。matrix に、これ以外の軸（プロジェクトのパスなど）があるときは、`artifact-name` を指定してください。

## `--jobs`（並列）

`jobs: 2` 以上にすると、シナリオごとにプロジェクトを一時フォルダへコピーして、別々の状態ディレクトリで動かします。
セッションがワークツリーごとに 1 つなので、同じプロジェクトでは並列にできないためです。
ランナーの CPU に合わせて決めてください（GitHub のホステッドランナーは、Linux で 4 コアが目安です）。コピーの分だけディスクを使うので、プロジェクトが大きいときは `jobs` を小さくします。
詳しくは [docs/features/test.md](features/test.md) の「並列」を見てください。

## 成果物のフォルダは `.gitignore` に足す

手元（や、Action を使わないワークフロー）で `godra test` を動かすと、失敗したシナリオがあるときに、cwd の下に `./godra-artifacts` ができます（`--jobs 1` でも同じです。場所は `--artifacts` で変えられます）。
コミットに混ざらないように、`.gitignore` に足してください。

```gitignore
godra-artifacts/
```

この Action の成果物は、ランナーの一時フォルダ（`runner.temp`）に書くので、リポジトリには増えません。

## キャッシュ（`.godot`）

初回の `godra start` は、アセットの import で時間がかかります。import の結果は `.godot/` に入るので、キャッシュすると速くなります。
`--jobs` 2 以上のコピーも、`.godot` を引き継ぐので、キャッシュが効いていると、コピー先で import し直しません。

```yaml
      - uses: actions/checkout@v4
      - uses: actions/cache@v4
        with:
          path: .godot
          key: godot-${{ runner.os }}-4.5.1-${{ hashFiles('project.godot', '**/*.import', '**/*.gd') }}
          restore-keys: godot-${{ runner.os }}-4.5.1-
      - uses: youaoi/godra@v0.6.0
```

キーに Godot の版を含めてください（版が違うと、import のキャッシュは使えません）。`project-path` を指定しているときは、`path` も合わせます。

## よくある失敗

| 症状 | 原因と対処 |
|---|---|
| `NO_SCENARIOS`（exit 2） | `scenarios` の指定に合うシナリオが無い。グロブは `project-path` からの相対。`*.scenario.json` か、`"godra": 1` を持つ `*.json` のみ対象 |
| `NO_GODOT` | Godot が `PATH` に無い。`godot-version` が `setup-godot` で入るか、`GODRA_GODOT` を指定する |
| `NO_PROJECT` | `project.godot` が見つからない。`project-path` を確かめる |
| import で長く待つ・タイムアウトする | `.godot` をキャッシュする（上の節）。初回だけ遅いのは普通 |
| 画面を撮る step（`shot`）が失敗する | headless では画面を撮れません。Linux のランナーでは GUI を使わず、`shot` を使うシナリオは `expect` などに置き換える |
| `upload-artifact` が名前の衝突で失敗する | matrix で、同じ名前でアップロードしている。`artifact-name` を分ける |
| 成果物が上がってこない | 失敗が無いと `artifacts` は作られません（`if-no-files-found: ignore`）。失敗したジョブの「Artifacts」を見る |
| 並列で `ALREADY_RUNNING` や、状態の食い違いが出る | `jobs: 1` では、シナリオを順に同じプロジェクトで動かします。シナリオが `"stop": false` で残したセッションが、次のシナリオに影響していないか確かめる |
| fork の PR で `test-reporter` が失敗する | `checks: write` が付かない。上の注意を見る |

## Action を使わずに書く

```yaml
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - uses: chickensoft-games/setup-godot@v2
        with: { version: 4.5.1, use-dotnet: false }
      - run: npm i -g @youaoi/godra
      - run: godra test tests --jobs 2 --junit junit.xml --artifacts godra-artifacts
```
