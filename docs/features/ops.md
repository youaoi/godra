# 操作系の新コマンド（wait_for / emit / call / type_into / press / monkey）

ゲームの状態を待つ・シグナルやメソッドを動かす・文字を入れる・ボタンを押す・ランダムに触る、ための 6 つのコマンドです。
どれも MCP の tool（`godra_wait_for` など）としても使えます。ブリッジ側は `bridge/ext/ops.gd`（コマンドごとの exec 扱いは `bridge/ext/ops.json`）、
CLI は `src/cli/cmd/ops.js`、MCP は `src/mcp/tools/ops.js` です。

## コマンド一覧と、exec 扱いの区別

| コマンド | 何をするか | exec 扱い |
|---|---|---|
| `wait_for --node / --signal / --idle` | 条件が満たされるまで待つ | いいえ |
| `wait_for --expr '<式>'` | GDScript の式が真になるまで待つ | **はい**（内部では別コマンド `wait_for_expr`） |
| `emit <path> <signal> [--arg JSON]…` | シグナルを発火する | **はい** |
| `call <path> <method> [--arg JSON]… [--allow-private]` | メソッドを呼んで戻り値を返す | **はい** |
| `type_into <path> '<文字列>' [--submit] [--clear]` | LineEdit / TextEdit に文字を入れる | いいえ |
| `press '<表示テキスト>' [--type T] [--index N] [--within <path>]` | 表示テキストで探して押す | いいえ |
| `monkey [--seed N] [--steps N] …` | シード固定のモンキーテスト | いいえ |

「exec 扱い」は、`godra exec` と同じ安全側の約束です。

- `godra start --no-exec`（または `GODRA_NO_EXEC=1` / `config.json` の `exec.disable`）で起動したセッションでは、supervisor が **拒否**します（`EXEC_DISABLED`、exit 4）。
- 実行のたびに、セッションの `exec.log` に記録されます（コマンド名と引数）。
- MCP では、`GODRA_MCP_ALLOW_EXEC=1`（または `config.json` の `mcp.allowExec`）のときだけ公開されます。`godra_emit` と `godra_call` は tool ごと、
  `godra_wait_for` は `expr` 引数だけが対象です。

`wait_for` は、コマンド単位でしか exec 扱いを決められない manifest の都合で、式を使うときだけ別のブリッジコマンド（`wait_for_expr`）に送ります。
式を使わない `wait_for` に式が紛れ込んでも、ブリッジは評価せずに拒否します（CLI の確認に頼らない作りです）。

式を評価しないぶん、`call` は `exec` より狭い入口です。メソッド名は識別子だけで、`_` で始まる private は `--allow-private` が要ります。
`call` / `callv` / `call_deferred` / `call_thread_safe` / `rpc` / `rpc_id` / `set_script` は、この確認を迂回できてしまうので呼べません。

## wait_for

```
godra wait_for --node /root/Main/Popup --visible
godra wait_for --signal /root/Main/Timer:timeout --timeout 5s
godra wait_for --idle 30
godra wait_for --expr 'get_tree().current_scene.score >= 100' --frames 600
```

条件は 1 つだけ指定します。

| 条件 | 意味 |
|---|---|
| `--node <path>` と `--exists`（既定）/ `--missing` / `--visible` / `--hidden` | ノードの有無・表示。`--visible` は存在して `is_visible_in_tree()`、`--hidden` は **無い、または見えていない** |
| `--signal <node>:<signal>` | 待ち始めたあとに、そのシグナルが 1 回でも発火するまで（引数は捨てる）。待ち終わると接続を外す |
| `--idle <N>` | `state`（`godra_watch` グループのノードの状態と、ノード数）が N フレーム続けて変わらない |
| `--expr '<式>'` | GDScript の式が真になるまで（`exec` と同じ書き方）。**exec 扱い** |

- **凍結中**（`freeze` / `start --frozen`）は、ブリッジが 1 フレームずつ進めて見ます（`step` と同じ仕組みで、終わったら凍結に戻ります）。
  上限は **フレーム数**で数えます。`--frames N` があればそれ、なければ `--timeout`（既定 10s）を、ゲームの時間（60fps なら 600 フレーム）に直します。
- **凍結していない**ときは、実時間で待ちます。上限は `--timeout`（実時間）で、`--frames` を付ければフレーム数の上限も効きます（先に来た方）。
  `--fixed-fps` の既定では、凍結していないゲームは実時間より速く進むので、結果の `frames` / `ms`（ゲームの時間）と `wall_ms`（実時間）は別の値です。
- 条件がもう満たされていれば、`+0f` で返ります。
- 満たされたら、かかったフレーム数と時間を返します（`--json` では `met` / `frames` / `ms` / `wall_ms` / `frozen` / `detail`）。
- 満たされなければ `WAIT_TIMEOUT`（exit 5）。メッセージに、最後に見た状態（ノードの有無、式の値、シグナル未発火など）が入ります。
  待っている間にゲーム自身が pause したときは `WAIT_INTERRUPTED`（exit 1）です。
- 凍結中は 1 つずつしか待てません（`step` の実行中も同じ）。凍結していないときは、複数の `wait_for` を並べられます。

## emit

```
godra emit /root/Main/Svc pinged --arg 3
godra emit /root/Main/Svc named --arg '"abc"' --arg '{"a":[1,2]}'
```

`--arg` は JSON です（繰り返せます）。シグナルの引数の数と合わなければ `ARGS_MISMATCH`、無ければ `SIGNAL_UNKNOWN`。
受け手の処理はその場で動くので、凍結中でも時間は進まずに受け手だけが動きます。受け手でエラーが出たら `RUNTIME_ERROR`（場所つき）。

## call

```
godra call /root/Main/Svc add --arg 2 --arg 3        # → 5
godra call /root/Main/Svc greet --arg '"世界"'        # → こんにちは、世界
godra call /root/Main/Svc _secret --allow-private
```

- 引数は JSON。JSON の数値は float で届くので、**整数の値は int に直して**渡します（`3` は int、`2.5` は float）。`-` で始まる値は `--arg=-1` と書きます。
- Vector などは `{"$":"Vector2","v":[1,2]}`（`Vector2` / `Vector2i` / `Vector3` / `Color`（`"#ff0000"` か `[r,g,b,a]`）/ `NodePath`）で渡せます。
- 戻り値は `godra state` と同じ表現（Vector は配列、ノードは `Type(path)`）。
- 引数の数が合わなければ `ARGS_MISMATCH`、無ければ `METHOD_NOT_FOUND`、メソッド内のエラーは `RUNTIME_ERROR`（`svc.gd:53` のような場所つき）。

## type_into

```
godra type_into /root/Main/Name 'こんにちは' --then-step 2
godra type_into /root/Main/Name 'abc' --clear --submit --then-step 2
```

`grab_focus()` してから、1 文字ずつ `unicode` つきのキーイベントを送ります（IME は使わないので、ASCII も日本語も同じです）。

- 追記が既定です（カーソルを末尾に置きます）。`--clear` で先に全消去、`--submit` で最後に Enter（LineEdit の `text_submitted`）。
- TextEdit では、文字列の `\n` が Enter（改行）になります。
- 文字は **全部、同じフレームで届きます**。凍結中は `input` と同じで、`step` を進めるまで届きません（`--then-step 2` で続けて進められます）。
- 入れられないときは理由つきで失敗します: `NODE_NOT_FOUND` / `NOT_TEXT_INPUT`（LineEdit・TextEdit でない）/ `NOT_VISIBLE` / `NOT_EDITABLE`（`editable=false`）/ `NOT_FOCUSABLE`（`focus_mode=None`）。

## press

```
godra press 'Start'
godra press 'Delete' --type Button --within /root/Main/Dialog --then-step 2
godra press 'OK' --index 1
```

見えている Control（自分と親がすべて visible）から、`text` プロパティで探して、その中心を押します（`click_node` と同じ入力を積みます）。

- 完全一致（前後の空白は無視）が優先で、なければ部分一致（大文字小文字を区別しない）。
- どの Control の文字にも一致しないときは、次の順に探します（結果の `matched_by` に `label` / `tooltip` が入ります）。Label の完全一致 → tooltip の完全一致 → Label の部分一致 → tooltip の部分一致。
  - **Label**: ボタンが文字を持たず、重ねた Label が名前を出している作りのためのものです。Label の中心で実際に入力を受ける Control（ボタンや入力欄、`_gui_input` / `gui_input` を持つ Control）があるときだけ、Label の中心を押します。
    受け手が無い Label（見出しなど）は、押さずに `NOT_FOUND` です。`_input` で座標を自分で判定するゲームの Label も、対象外です。
- 既定では、マウスを受けない Control（`mouse_filter=IGNORE`。Label など）は対象にしません。`--type` を付けると、型だけで絞ります。
- 複数あれば `AMBIGUOUS`（exit 2）。候補を `[0] /path (Type) "text"` で列挙するので、`--index N`（0 から）、`--type`、`--within` で選びます。
- 無ければ `NOT_FOUND`。見えているテキストの一覧が hint に入ります。隠れているもの（`visible_in_tree` でない）は対象外です。
- disabled のボタンや、中心がウィンドウの外のものは、押せますが `warnings` に出ます。上に別の Control が重なっているかは見ていません（押した位置にあるものに届きます）。
- SubViewport / 別の Window の中にある Control は対象外です。

## monkey

```
godra monkey --seed 42 --steps 200
godra monkey --seed 7 --duration 30s --keys Space,Enter --only-buttons --out seq.json
```

毎手、見えている操作できる Control を 1 つ選んで押し、`--ms-per-step`（既定 100ms ≒ 6 フレーム）だけ進めます。

- 操作できる Control: disabled でない **BaseButton**（Button / CheckBox / OptionButton など）。`--only-buttons` を付けなければ、editable な **LineEdit / TextEdit**
  （クリックして 1〜3 文字を入れる）、**Range**（スライダなど）、ItemList、Tree、TabBar（Control 内のランダムな点をクリック）も対象です。
  どれも `mouse_filter` が IGNORE でなく、見えていて、中心が画面の中にあるものだけです。
- `--keys Space,Enter` があれば、各手が約 30% の確率で、その中のランダムなキーになります。
- **決定的**です。選び方は、ゲームの乱数とは別の乱数（`--seed`、省略時はランダムで、結果に出ます）と、ツリーの順序だけに頼ります。
  同じシードで同じ状態から始めれば、同じ操作の列になります（凍結して始める `start --frozen` なら、確実です）。
- 止まる条件: `--steps`（既定 100）か `--duration`（ゲームの時間。両方あれば先に来た方）。`--timeout` は実時間の上限です（既定は目安の 1.5 倍 + 30 秒）。
- **エラーの検出**: 実行中に、ゲームがエラー（`push_error`・スクリプトのエラー。警告は除く）を出したら、そこで止まって（`--stop-on-error` が既定。
  `--no-stop-on-error` で最後まで続けます）、`MONKEY_ERROR`（exit 1）で、エラー（GDScript の場所つき）・直前の操作・操作の列のファイルを報告します。
  クラッシュ・ハングは、既存のハング検知（`HUNG` / `DEAD`）に任せます。このときは、同じ `--seed` / `--steps` で再現できることを hint に添えます。
- **操作の列**は `godra input seq` に渡せる JSON で、毎回ファイルに保存されます（`--out`、なければ `<セッションのフォルダ>/monkey/monkey-<seed>.json`）。
  click は、押した位置の絶対座標（`x` / `y` / `space`）で、`at` は開始からのフレーム（`"12f"`）、`note` に押したノードのパスが入ります。
  再現するには、同じ状態から始めて `godra input seq <file> --then-step <フレーム数>`。
- 結果（`--json`）: `seed` / `status`（`steps` | `duration`）/ `steps` / `frames` / `clicks` / `keys` / `texts` / `idle`（操作できるものが無かった手）/ `seqFile` / `seq`（200 手まで）。

## 注意

- 凍結中の `type_into` / `press` / `monkey` の入力は、`input` と同じ仕組み（`_queue`）で積むので、進めるのは `step`（または `--then-step`、`wait_for`）です。
  `monkey` と `wait_for` は、自分でフレームを進めます。
- headless のルートウィンドウは、`start --resolution WxH`、無指定ならプロジェクトの `display/window/size/viewport_width` / `viewport_height` の大きさにします（Godot の headless は、そのままだと 64x64 です）。座標は `godra state` と同じ画面（ビューポート）座標で、`stretch` の設定があるプロジェクトでは、実機の基準サイズと同じ配置になります。
- headless の `thaw` は、`--realtime` を付けずに起動したセッションでは、実時間より速く進みます（固定 fps を上限なしで回すので、CPU を使い切ります）。実時間で進めたいときは `godra start --realtime` です。`thaw` は、この条件のときに 1 行の hint を出します（`--json` は `hint`）。
