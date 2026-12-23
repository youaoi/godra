# シナリオの記録と再生（`godra record` / `godra run`）

godra の CLI の呼び出し（step）を並べた JSON を、`godra run` で再生します。`godra record` は、手で打った操作を、同じ形の JSON に書き出します。
テスト（`godra test`）や CI で、同じ操作を何度でも再現するための土台です。

## 使い方

```sh
# 実行する。start と stop も自動。全部成功なら exit 0、失敗なら exit 1
godra run tests/smoke.scenario.json
godra run tests/smoke.scenario.json --artifacts out/   # 失敗したら、ログと ps をここに残す
godra run tests/smoke.scenario.json --keep             # 終わりに stop しない（あとで状態を見たいとき）
godra run tests/smoke.scenario.json --json             # 結果を 1 行の JSON で

# 記録する
godra record start --name smoke      # 記録を始める
godra start --frozen                 # 以降、成功した「操作・検証」のコマンドが記録される
godra input action jump --then-step 3
godra exec 'get_tree().current_scene.jumps'
godra record status                  # 記録中か、何 step 溜まったか
godra stop
godra record stop                    # ./smoke.scenario.json に書き出す（既存のファイルは --force なしでは上書きしない）
godra record stop tests/smoke.scenario.json --force   # 出力先を指定する
```

MCP からは `godra_run`（`file`、`keep`、`artifacts`）と `godra_record`（`action: start | stop | status`、`name`、`out`、`force`）です。

## シナリオの形

```json
{
  "godra": 1,
  "name": "smoke",
  "start": ["--seed", "seed", "--frozen"],
  "steps": [
    ["input", "click_node", "/root/Main/Btn", "--then-step", "3"],
    ["exec", "get_tree().current_scene.presses == 1"],
    { "name": "状態を読む", "argv": ["state", "/root/Main", "--fields", "presses"], "allowFail": false }
  ],
  "stop": true
}
```

| キー | 意味 |
|---|---|
| `godra` | 形式の版。`1` だけ |
| `name` | 名前。省くとファイル名（`.scenario.json` / `.json` を除く） |
| `description` | 説明（任意） |
| `start` | `godra start` の引数（文字列の配列）。`true` は引数なしの start。省くと start しない（既に動いているセッションを使う）。起動は、`steps` ではなくここに書く |
| `steps` | step の配列。各要素は、godra の argv（コマンド名から始まる文字列の配列）か、`{ name?, argv, allowFail? }` |
| `stop` | 終わりに `godra stop` するか。省くと、`start` を書いたときだけ止める（自分で起動したものだけ片付ける） |

- step は、godra の CLI をサブプロセスで呼びます。CLI にあるコマンドは、すべて書けます（`record` が出力するのも、同じ形）。
- **相対パス**（`--seed seed`、`shot -o out.png`、`exec -f probe.gd`、基準画像など）は、**シナリオファイルのあるフォルダ**が基準です。step は、そのフォルダを cwd にして動きます。プロジェクトは、そのフォルダから上へ `project.godot` を探して決まるので、シナリオはプロジェクトの中に置きます。
- `steps` の中に `["start", …]` があると、警告します（結果の `warnings`、テキストの `warning:`、`godra test` の「警告」）。そのシナリオが起動したセッションは、`run` の終わりに止めます（`"stop": false` と `--keep` は残します）。途中の再起動のための `start` は、そのままでかまいません。
- step が失敗する（exit 0 以外）と、そこで止まります（`allowFail: true` の step を除く）。失敗しても、`start` したものは**必ず `stop` します**（普通の stop が通らなければ `--force`）。
- シナリオの中では、`run` / `mcp` / `record` は呼べません（入れ子やブロックを避けるため）。
- 未知のキーや、型の違いは、`USAGE`（exit 2）で、どこが悪いかを知らせます（`loadScenario` が検証します）。タイポで step が黙って無視されることはありません。

## 失敗したとき

失敗した step の **argv・終了コード・出力**を表示します。`--artifacts <dir>` を付けると、次をそのフォルダに残します（セッションが生きているうち、stop の前に集めます）。

| ファイル | 内容 |
|---|---|
| `logs-errors.txt` | `godra logs --errors -n 200` |
| `logs-tail.txt` | `godra logs -n 200` |
| `ps.txt` | `godra ps` |
| `state.txt` | `godra state / --depth 1` |
| `screen.png` | 画面（GUI セッションのときだけ） |

`--json` の結果は、`{ name, file, ok, durationMs, start, steps: [{ index, name, argv, ok, code, out, err, durationMs, allowFail? }], stop, artifacts, error? }` です。`start` と `stop` は、自動で行ったものの結果（なければ `null`）で、`steps` には入れません。

### API（`godra test` などから使う）

```js
import { runScenario, loadScenario } from './src/core/scenario.js';
const r = await runScenario(file, { cwd, env, godraBin, artifactsDir, timeoutMs, keep, noExec, signal });
```

`env.GODRA_HOME` を渡せば、その状態ディレクトリで動きます。`timeoutMs` は 1 step ごとの上限（既定 5 分）。`file` が相対パスなら、`cwd` が基準です。

## `--no-exec`（任意コードの実行を許さない実行）

`godra run --no-exec` と `godra test --no-exec`（`GODRA_NO_EXEC=1` / `config.json` の `exec.disable` でも）は、次のように動きます。

- `exec`・`unit`・`--until`・`--report`・`--allow-exec` を含む step があるシナリオは、**始める前に**拒否します。
- シナリオの `start` と、step の中の `start`（`--restart` を含む）に `--no-exec` を足します（`--allow-exec` は外します。`--` より後ろのゲームへの引数には足しません）。step が入れ子で呼ぶ `test` / `flaky` などにも引き継ぎます。
- step の要求には「式を評価しない」の印が付きます。`-s` で別のセッションを指すなど、`--no-exec` でないセッションに届いても、supervisor が拒否します。
- シナリオの `start` と step で、`--godot`（別の実行ファイルの指定）を使うものは拒否します。`--no-exec` でない実行では、これまでどおり使えます。
- `start` が無いシナリオ（既存のセッションを使うもの）は拒否します。そのセッションが `--no-exec` か、確かめられないためです。

**信頼できないシナリオは実行しないでください。** `--no-exec` が止めるのは、任意の GDScript の評価と、別の実行ファイルの起動です。シナリオは、ほかの godra コマンドを呼べるので、`shot -o` や `data export` でファイルを書く、`worktree rm --force` で未コミットの変更を消す、といった操作はできます。また、起動するプロジェクト自身のコードは、いつもどおり動きます。中身を読んで確かめたものだけを実行してください。

MCP の `godra_run` は、`GODRA_MCP_ALLOW_EXEC=1`（または `config.json` の `mcp.allowExec`）が無い限り、常に `--no-exec` で動きます。

## 記録の仕組みと注意

- `record start` のあと、同じプロジェクト（または `-s` で指したセッション）で**成功した**コマンドの argv を、`<状態ディレクトリ>/sessions/<id>/record.jsonl`（0600）に 1 行ずつ足します。失敗したコマンドは記録しません。
- 記録するのは、状態を変える・検証するコマンドです: `input` `step` `freeze` `thaw` `exec` `expect` `shot` `wait_for` `emit` `call` `type_into` `press` `monkey` `rng` `clock` `speed` `net`。`state` / `find` / `logs` / `ps` / `data` / `gui` / `config` / `doctor` / `clean` など、読み取りだけのものは記録しません。
- `start` は、最初の step より前なら、シナリオの `start` になります。`stop` は記録しません（シナリオが終わりに止めます）。`record start` の前に起動済みだったときは、`start` を入れられないので、警告します（再生するときは、先に `godra start` するか、`"start"` を足します）。
- `--json` と `-s <id>` は、argv から外します。
- **`exec` の本文は、そのままファイルとシナリオに入ります。秘密の値（トークンなど）を式に書かないでください。** `record start` と `record stop` が、これを知らせます。`exec -f file.gd` は、ファイルの本文を取り込みます（再生にファイルが要らない）。標準入力から読む `exec -` / `input seq -` は、あとで再生できないので記録せず、警告します。
- 相対パスの step（`shot -o`、`--seed` など）は、記録したときの cwd と、書き出したシナリオのあるフォルダが違うと、再生で場所がずれます。違うときは、`record stop` が警告します。
- 記録の途中でやめたいときは、`record stop <捨てる出力先> --force` で書き出して消します。記録ファイルは `record stop` で消えます。`godra clean --all` は、止まったセッションのフォルダごと消すので、記録も消えます。
