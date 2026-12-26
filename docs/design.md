# godra 設計書（v0・2026-12-21）

godra は、エディタなしで Git ワークツリーごとに Godot 4.7 のゲームを起動し、AI エージェントが操作・観測するための CLI です。

## 1. 決定事項

- 上流の godot-mcp（addon・npm）に依存しません。MCP 化はせず、まず CLI にします。後から、同じソケットと JSON を使う薄い MCP 層を載せます。
- `project.godot` と、リポジトリの追跡ファイルを変更しません。ブリッジは、起動時だけ置く `override.cfg` の `[autoload]` で差し込みます。
- 普段は `--headless` で動かします。スクリーンショットなど見た目の確認のときだけ、`--display-driver macos` の GUI で起動します。
- ワークツリーは cwd から自動で判別します。複数のワークツリーを並列に動かせます。
- 色は Abyss Slate / Godot Blue / Venom Emerald / Torch Amber です（README 参照）。

## 2. 推奨構成

- CLI と Godot の間に、ワークツリーごとの小さな supervisor を置きます。全ワークツリー共通の常駐デーモンは置きません。
- supervisor は Godot を子プロセスとして持ちます。Godot が終わると supervisor も終わります。
- CLI と supervisor は、0600 の UNIX ソケットで、1 行 1 件の JSON（NDJSON）をやりとりします。
- Godot から supervisor へは、127.0.0.1 の一時ポートへの WebSocket 逆接続で、ワンタイムトークンで確かめます。
- `override.cfg` と `.godra_bridge` の symlink は、ブリッジから hello が届いた時点で消します。置いている時間は数秒です。

```text
godra (CLI, その都度終了)
   │ UNIX ソケット (0600, NDJSON)
   ▼
supervisor（ワークツリーごと・detached）
   │ WebSocket 127.0.0.1:<一時ポート> + ワンタイムトークン（逆接続）
   ▼
Godot（--headless / --gui）── autoload: bridge.gd
```

## 3. アーキテクチャ

### 3.1 分担

| 部品 | 役割 |
| :--- | :--- |
| `bin/godra.js` | 入口だけ（`src/cli/main.js` の `main()` を呼ぶ）。引数の解釈、ソケット接続、結果の整形は `src/cli/` が持つ。その都度終わる |
| `godra __supervise <id>` | Godot の起動・監視、ログ保存、注入と引き上げ、2 つのサーバー、アイドル TTL（`src/supervisor/`。起動の順序は `main.js`、役割ごとのファイルに分けてある） |
| `bridge/bridge.gd` | ゲームの中で命令を実行する autoload（エントリは `bridge.gd`。部品は `bridge/lib/`、コマンドの拡張は `bridge/ext/`。どれも `class_name` なし） |

### 3.2 掃除

- CLI からの要求が `--ttl`（既定 30 分）来なければ、supervisor が自分で stop します。
- supervisor が SIGKILL されたときは、ブリッジが WebSocket の切断に気づいて `get_tree().quit()` します。孤児プロセスは残りません。
- 死んだセッションは、`ps` と `start` のたびに pid を調べて片付けます。

### 3.3 セッション

- ID: `sha1(realpath(プロジェクトdir))` の先頭 8 桁。表示名はワークツリー dir の basename です。
- 判別: cwd から `git rev-parse --show-toplevel` までの間で、`project.godot` を上へ探します。`-s <id|名前>` で別のワークツリーも指定できます。
- 置き場: `$GODRA_HOME`、なければ `~/.local/state/godra/`。
  - `sessions/<id>/`: `session.json`、`lock`、`ctl.sock`、`godot.log`、`exec.log`、`shots/`
  - `data/<id>/home/`: 分離した HOME（ワークツリーごと、次回へ引き継ぐ）
- macOS のソケットパスは 104 バイトまでなので、超えるときは `/tmp/godra-<uid>/` に逃がします。
- ポートとトークンは、環境変数 `GODRA_PORT` / `GODRA_TOKEN` で渡します（引数にすると `ps` に見えるため）。

## 4. コマンド体系

| コマンド | 内容 |
| :--- | :--- |
| `gui ls` / `gui extend <時間>` | GUI の貸出状況の一覧 / 延長の申請（6.1） |
| `start [--gui] [--scenario <名前>] [--expect <時間>] [--wait [<時間>]] [--frozen] [--scene res://…] [--realtime] [--data isolated\|shared\|<dir>] [--fresh] [--import auto\|always\|never] [--godot <path>] [--timeout 60s] [--no-exec] [--merge-override] [--restart] [-- user args]` | ready（メインシーンがあり 1 フレーム済み）になってから返す |
| `stop [--force]` / `ps` | 終了 / 起動中のセッションの一覧（全ワークツリー。id・名前・mode・状態・経過時間。M0 の実装では `stop --all` は未対応） |
| `state [nodepath] [--group g] [--fields a,b] [--depth 1] [--max 40]` | 状態の取得 |
| `find <pattern> [--type T] [--max 20]` | ノードのパスを 1 行 1 件で出す |
| `freeze` / `thaw` | 時間の凍結と再開 |
| `step [N] [--ms M] [--until '<式>' --max-ms M] [--report '<式>'…]` | 時間を進める |
| `input key <Key> [--hold 3f]` / `input action <name> [--hold]` / `input click x,y [--button]` / `input text "<str>"` / `input seq <file\|->` | 入力の注入。共通: `[--at Nf] [--then-step N]` |
| `shot [-o path] [--max-width 960] [--node path]` | PNG のパスを 1 行で出す（GUI のみ） |
| `logs [-n 50] [--since <mark>] [--errors] [-f]` | ログ。最後に再開用の mark を出す |
| `exec '<式>' \| -f file.gd \| -` | 戻り値を 1 行で出す。実行時エラーは stderr へ |
| `doctor` / `clean` | Godot のパス・版・exclude・残骸の確認 / journal から元に戻す |

この表は最初の版のコマンドです。あとから足したコマンドは、§7.10 と `docs/features/*.md`、`godra --help` を見てください。

出力の規則:

- 人間向けの出力は 20 行まで。超えたら `…+N more (--max)` と出します。
- `--json`（または `GODRA_FORMAT=json`）では、1 行で `{"ok":true,"result":…}` を出します。
- エラーは stderr に `godra: <CODE>: <msg> (hint: …)` の形で出します。
- 色は TTY のときだけ付け、`NO_COLOR` を守ります。Godot Blue = id・見出し、Venom Emerald = ワークツリー名・ok、Torch Amber = 警告・エラー。

終了コード:

| コード | 意味 |
| :--- | :--- |
| 0 | 成功 |
| 1 | ゲーム側のエラー（exec の例外、ノードが無い） |
| 2 | 使い方の誤り |
| 3 | セッションが無い |
| 4 | 今のモードでは使えない（headless で `shot`） |
| 5 | タイムアウト、または `until` が満たされない |
| 6 | Godot がクラッシュした、または切断された |
| 7 | 競合（二重起動、GUI の枠が埋まっている、既存の `override.cfg`） |

## 5. ブリッジのプロトコル

### 5.1 形式（WebSocket のテキストフレーム）

- 要求: `{"id":7,"cmd":"step","args":{…}}`
- 応答: `{"id":7,"ok":true,"result":{…}}` または `{"id":7,"ok":false,"error":{"code":"NODE_NOT_FOUND","message":"…","hint":"…"}}`
- 通知: `{"ev":"hello","token":…,"proto":1,"godot":"4.7.stable","headless":true}`、`{"ev":"ready","scene":…}`、`{"ev":"log",…}`、`{"ev":"exit"}`
- hello のトークンが合わなければ、即切断します。
- 画像はフレームで送りません。ブリッジが `shots/` に PNG を保存し、パスだけを返します。

### 5.2 時間（M2 の実装で確認済み。下の「実装で分かったこと」を参照）

- 既定で `--fixed-fps 60` を付けて起動します（`--realtime` のときは付けません）。1 フレーム = 1/60 秒 = 物理 1 tick です。
- 凍結は `get_tree().paused = true` で行い、ブリッジは `PROCESS_MODE_ALWAYS` にします。
- `step N` は、paused を解いて `SceneTree.physics_frame` で数え、N+1 回目の頭でまた paused にします。物理が process より先に回るので、両方が N 回ずつ進みます。
- 凍結中は、CPU を食い続けないよう `Engine.max_fps` を下げます（例: 10）。
- `Engine.time_scale` は使いません。ゲーム自身がポーズに使うことがあるためです。

### 5.3 入力（M2 で確認済み）

- 凍結中の `input` はキューに積み、`queued 2 ev (use step)` と返します。
- `@f` に予約した入力は、フレーム f−1 の最後（`process_priority` 最大）で `Input.parse_input_event` します。フレーム f の頭の flush で、ゲームに届きます。
- hold は f+hold フレームで up を出します。窓が閉じたときと `_exit_tree` で、押されたままのキーをすべて離します。

### 5.2.1 実装で分かったこと（M2）

- **`RenderingServer.frame_post_draw` は headless では発火しません**（描画しないため）。`step` の数え方には使えません。
- 代わりに、ブリッジ（autoload）の `_process` を使います。autoload はゲームのノードより先に process されるので、「ゲームの `_process` が走る直前」に毎フレーム呼ばれます。ここで凍結を解いたり戻したりして、`step N` が `_process` を N 回、`_physics_process` を N 回進めるようにしました（`--fixed-fps 60` と物理の tick が同じ 60 のとき）。
- **`--fixed-fps` を付けると `Engine.max_fps` は効きません。** 凍結中に CPU を食い続けるので、ブリッジの `_process` の末尾で `OS.delay_msec(90)` して抑えています（凍結中の CPU は 30% 未満）。
- 入力は、step の途中の「イテレーションの間」で `Input.parse_input_event` します。`Input.use_accumulated_input = false` にしてあるので、`_input` にもその場で届きます。`--at Nf` は、step の開始から数えて N フレーム目に届きます。
- `Ctrl+S` のようなキーは、`OS.find_keycode_from_string` が修飾キーつきで返すので、修飾キーのフラグに直して注入します。

### 5.4 state

- 既定は、シーン・frame・ゲーム時間・frozen・fps・ノード数の 1 行に、公開されたノードの状態を加えます。
- 公開の仕組みは opt-in です。`godra_watch` グループと `func _godra_state() -> Dictionary` を使います。`--group mcp_watch` を付ければ、既存の資産にも使えます。
- パスを指定したときは、スクリプト変数と主な組み込みプロパティ（position・visible・text など）を、depth・max で切って返します。

## 6. 起動と後始末の安全性

1. lock を取ります。`open wx` で pid と開始時刻を書きます。二重起動は exit 7 で、`--restart` を案内します。
2. 必要なら import します。`.godot/` が無いとき、または `always` のときは、注入の前に `--headless --import` を走らせます。
3. journal を書きます。
4. 注入します。`override.cfg`（先頭に `; godra-managed id=… pid=…`）と、`.godra_bridge` → `<pkg>/bridge/` の symlink です。
5. Godot を spawn します（supervisor が detached なので、その子として同じプロセスグループに入ります。別の group にはしません）。
6. hello を受けたら、すぐ引き上げます。

- **既存の `override.cfg`**: 既定では拒否して exit 7 です。`--merge-override` のときは、元を session dir に退避し、`[autoload]` に追記したもので起動して、引き上げ時に戻します。
- **`git status` を汚さない**: `git rev-parse --git-path info/exclude` が返す共通の exclude に、`# godra` ブロックとして `/<subdir>/override.cfg` と `/.godra_bridge` を一度だけ足します。ワークツリーの gitdir 側の exclude は git に読まれないためです。
- **クラッシュからの戻し方**: 次の `start`・`ps`・`doctor` が journal を見ます。marker が一致したときだけ削除や復元をし、他人のファイルには触りません。
- **HOME の分離**: 既定は `isolated` です。`HOME` と `XDG_DATA_HOME` を `data/<id>/home` に向けます。`--fresh` で消し、`--data shared` で本来の場所を使います。

### 6.1 GUI の貸出（lease）

GUI は既定で同時に 1 つしか貸さないので（`GODRA_MAX_GUI` で増やせます）、借りる側に「何をどのくらい使うか」を申告させます。待つ側は、順番と見込みを知れます。

**借り方**

- `start --gui --scenario <名前>`: シナリオ名で借ります。実行時間を記録し、次回以降の想定に使います。
- `start --gui --expect <時間>`: 想定時間を申告します（例: `3m`）。
- 両方を指定できます。`--scenario` だけでも、`--expect` だけでも借りられます。
- `--grace <倍率>`: 奪われるまでの猶予の倍率を指定します（既定 1.2、範囲 1.0〜3.0）。既定は、環境変数 `GODRA_GUI_GRACE` か `~/.local/state/godra/config.json` でも変えられます。
- `--wait [<時間>]`: 枠が埋まっているとき、その時間だけ待ちます（既定 10 秒）。待っても取れなければ exit 7 を返します。

**想定時間と、奪えるようになる時刻**

申告した想定時間と、実績の時間は、どちらも想定時間として扱います。**大きいほうを、そのシナリオの想定時間にします。** 正確に申告した人が、実績が長いことで奪われたり、申告を短く見積もった人が、すぐ奪われたりしないようにするためです。

| 申告（`--expect`） | 実績（記録） | 想定時間 |
| :--- | :--- | :--- |
| あり | あり | 大きいほう |
| あり | なし（初回） | 申告 |
| なし | あり | 実績 |
| なし | なし | 既定値（5 分。`GODRA_GUI_DEFAULT_EXPECT` か `config.json` で変更） |

- 想定時間の下限は 30 秒、上限は 60 分です。
- **奪えるようになる時刻 = 貸出の開始 + 想定時間 × 猶予の倍率**（既定 1.2）。
- 猶予の倍率は、借りた側が申告した値を、貸出の記録に残します。奪う側が変えることはできません。
- 「実績」は、そのシナリオ名の、直近の実行時間です（下の「記録」）。

**記録**

- シナリオ名つきの貸出が終わったとき（`stop`、`shot` 完了での返却、他のプロセスに奪われたとき）に、実際に GUI を使った時間を記録します。
- 奪われたときは、奪われた時点までの経過時間を記録します。奪えるのは「想定時間 × 倍率」を過ぎたあとなので、次回の想定時間は、その分だけ伸びます。奪われるたびに、想定時間は倍率ぶん（既定 1.2 倍）ずつ伸びていきます。
- **記録しないもの**: ゲームの失敗、クラッシュ、フリーズ・無限ループの検知で強制終了した実行（6.2）。失敗や固まりで、想定時間が縮んだり、延々と伸びたりするのを防ぐためです。
- 記録は `<state>/scenarios.json` に、`{ "<名前>": { "last_ms": …, "runs": …, "updated": … } }` の形で残します。
- シナリオ名は、ワークツリーをまたいで共通です。同じ名前なら、同じ作業とみなします。

**奪えるとき・奪えないとき**

- 奪えるようになる時刻を過ぎても、借りたい人が来なければ、そのまま使い続けられます。何も止めません。
- 奪えるようになる時刻を過ぎたあとに、別のプロセスが `start --gui` で借りようとしたら、その場で奪えます（待たせません）。奪われた側の GUI は閉じられ、ゲームの状態は消えます。
- その時刻の前は、奪えません。`--wait` で待っていた人は、その時刻が来た時点で自動的に引き継ぎます。
- 借りている側が固まっていると検知されたとき（6.2）は、その時刻の前でも奪えます。
- 奪われた側は、次のコマンドで exit 6 と「貸出が期限切れで、<名前> に引き継がれた」というメッセージを受け取ります。
- 借りている側は、`godra gui extend <時間>` で、申告した想定時間を延ばせます。奪えるようになる時刻も、それに合わせて後ろへずれます。奪われる前なら、時刻を過ぎたあとでも通ります。
- 実行中のコマンド（`shot` の撮影、`step` の最中など）は、途中で止めません。そのコマンドが終わった直後に引き継ぎます（上限 10 秒。超えたら強制的に閉じます）。

**待つ側への表示**（exit 7 のメッセージ）

```text
godra: GUI_BUSY: coord-4 が 'title-shot' で使用中
  経過 1:48／想定 3:00（申告 2:30・実績 3:00）／奪えるのは 3:36 以降（あと 1:48）
  待つ: godra start --gui --scenario <名前> --wait 120s
```

- 待っている人は、`<state>/gui-queue.json` に順番どおり並びます。待機中に落ちた人は、pid を見て外します。
- 貸出の状況は、`godra gui ls` で見られます（貸出中の人・経過・想定・奪えるようになる時刻・待ちの人）。

**注意点**

- 貸出を奪うと、借りていた側のゲームの状態は消えます（プロセスごと終わります）。
- 実績は、直近 1 回の実行時間です。たまたま短く終わった次回は、申告のほうが大きければ、申告が想定時間になります。
- `--expect` や `--grace` に大きい値を入れて、枠を握り続けることは、想定時間の上限（60 分）と、倍率の上限（3.0）で抑えます。最大でも 3 時間です。

## 6.2 フリーズ・無限ループの検知

GDScript の無限ループは、ゲームのメインスレッドを止めます。ブリッジの autoload もメインスレッドで動くので、ブリッジは何も返せなくなります。そのため、**ブリッジの外から、あるいはメインスレッドとは別のスレッドから**見張ります。

**実機で確かめたこと**（Godot 4.7、使い捨てプロジェクト。`_process` の中の `while true` で試しました）

- メインスレッドが無限ループに入っても、ブリッジが別スレッドで動かす WebSocketPeer は、200ms ごとに heartbeat を送り続けられました。heartbeat に載せた `Engine.get_process_frames()` は、ループに入ったフレーム（40）で止まったままでした。
- そのとき `ps` では、CPU が約 97%、状態が `R`（実行中）でした。デッドロックなら CPU が 0% 付近になるはずです。
- `kill -SEGV` で止めると、Godot のクラッシュハンドラが **GDScript のバックトレース**（`_process (res://main.gd:7)`）をログに出しました。無限ループの場所が、行番号まで分かります。
- `kill -ABRT` では、何も出さずに終了しました（バックトレースなし）。

**検知の方法**

| 状態 | heartbeat | フレーム数 | CPU | 判定 |
| :--- | :--- | :--- | :--- | :--- |
| 正常 | 届く | 進む | — | OK |
| 無限ループ、重すぎる処理 | 届く | **止まっている** | 高い | `HUNG`（busy） |
| デッドロック、I/O 待ち | 届く | **止まっている** | 低い | `HUNG`（blocked） |
| プロセス全体が止まった、クラッシュ | **届かない** | — | — | `DEAD` |

- supervisor が、heartbeat のフレーム数と時刻を見ます。フレーム数が `--hang-after`（既定 10 秒）進まなければ、`HUNG` と判定します。凍結中（`paused`）でもフレームは進むので、凍結を固まりと取り違えません。
- 長い処理（シーン読み込みなど）は、一時的にフレームが止まります。そのため既定は短くしすぎず、`start --hang-after <時間>` で変えられます。`start` の最中（ready まで）は、別に `--timeout`（既定 60 秒）で見ます。
- すべてのコマンド（`exec`、`step`、`state` など）に、実時間のタイムアウトがあります（既定 10 秒、`--timeout` で変更）。`step --until` は、ゲーム内時間の上限（`--max-ms`）に加えて、実時間でも打ち切ります。

**検知したとき**

1. 診断を取ります。`kill -SEGV` を送り、GDScript のバックトレースを `godot.log` に出させます。ログの末尾と、最後に受けたコマンド、フレーム数、CPU を、`sessions/<id>/hang-report.txt` に保存します。
2. 少し待って（3 秒）、まだ生きていれば `SIGKILL` で終わらせます。
3. 実行中のコマンドと、次のコマンドには、exit 6 と `HUNG: メインスレッドが <N> 秒止まっています（busy, CPU 97%）at res://main.gd:7` を返します。
4. GUI の貸出は、すぐ解放します。この実行は、シナリオの実行時間に記録しません（6.1）。

**できないこと**

- GDScript の無限ループを、途中で安全に止めて、ゲームの状態を残すことはできません。止めるには、プロセスごと終わらせるしかありません。`exec` で固まったら、そのゲームの状態は消えます。
- 重い処理か無限ループかを、完全には区別できません。区別できるのは「`--hang-after` の間、1 フレームも進まなかった」ことだけです。
- バックトレースの行番号は、`SIGSEGV` で止めたときの 1 回だけの試行で出ています。headless では確認できましたが、GUI（窓つき）の場合は M3 で確かめます。

## 7. マイルストーン

| 段階 | 内容 | 「できた」と言える検証 |
| :--- | :--- | :--- |
| **M0** | `start` → `state` → `stop`、`ps` | 前後で `git status --porcelain` が空のまま／2 つのワークツリーの同時起動で ID とポートが別／supervisor を `kill -9` して 2 秒以内に Godot も終わる／二重起動は exit 7 |
| **M1** | `find`、`state` のパス・グループ指定、`logs`、`exec`、`--json`、終了コード | **未検証の `exec`（Expression と `GDScript.new` + `reload`）と `OS.add_logger` を確かめる**／コンパイルエラーが行番号つきで返る／実行時エラーが logs に出る／`exec` や `_process` に `while true` を入れても、`--hang-after` の経過後に `HUNG` と判定されて exit 6／`hang-report.txt` に GDScript の行番号が出る／固まった実行の時間が記録されない（6.2） |
| **M2** | `freeze`・`thaw`・`step`・`until`・`input` | **未検証の凍結・ステップ・入力注入を確かめる**（`test/fixtures/counter/` を使う）／`step 10` で `_process` と `_physics_process` がちょうど +10／`@3` の入力をフレーム 3 で見る／凍結中の CPU が 5% 未満 |
| **M3** | `--gui`、`shot`、GUI の貸出（6.1） | **未検証の `viewport.get_texture()` を確かめる**（`frame_post_draw` の後に取得）／凍結中でも黒でない PNG／2 つ目の `--gui` は exit 7 でメッセージに残り時間が出る／`--scenario` つきの正常終了で記録され、想定時間が「申告と実績の大きいほう」になる（申告 > 実績、申告 < 実績の両方）／失敗した実行は記録されない／奪われた実行は、奪われた時点までの時間が記録される／「想定時間 × 倍率」の前は奪えず、過ぎたあとは別のプロセスの `start --gui` が奪える／`--grace` と `GODRA_GUI_GRACE` で倍率が変わり、範囲外（1.0 未満・3.0 超）は exit 2／実行中の `shot` は途中で止まらず、終わった直後に引き継がれる／奪われた側が exit 6 を受け取る |
| **M4** | `--merge-override`、`doctor`、`clean`、TTL、`godra mcp`（薄い stdio 層） | 強制終了を 100 回繰り返しても残骸が 0 |

実機で確認済みなのは、次の点です（Godot 4.7、使い捨てプロジェクト）。

- symlink と `override.cfg` の `[autoload]` で、`--headless` でも autoload が読まれ、メインシーンの `_ready` より前に動く。
- `--` 以降の引数と環境変数が、ゲーム側で読める。
- GDScript の WebSocketPeer から、ループバックの Node 側へ接続して、文字を送れる。
- `HOME` を変えると `user://` の置き場が分かれる。
- 初回の `--headless --import` が通る。

### 7.1 実装で分かったこと（M3・M4）と、設計との差

- **`shot`**: headless では `frame_post_draw` が来ないので、GUI のときだけ `await RenderingServer.frame_post_draw` の後に `viewport.get_texture()` を取ります。凍結中でも赤い四角の色が PNG で合うことを `test/m3.test.mjs` で確かめました。`--max-width` と `--node`（Control の切り出し）も同じテストの対象です。GUI（窓つき）でのハング検知のバックトレースは、実機での確認が残っています。
- **GUI の貸出**: 申告と実績の大きいほうが想定時間、奪えるのは「想定 × 倍率」以降、奪われた側は exit 6 `LEASE_TAKEN`、正常終了と奪われた実行だけ記録、`gui extend`、`--wait` での自動引き継ぎ、倍率の範囲外は exit 2。いずれもテストで確かめています。固まった・落ちた貸出は、想定時間の前でも次の人が借りられます。
- **設計との差**: GUI は既定で 1 つです（`GODRA_MAX_GUI` で 1〜16 に増やせます。[features/parallel.md](features/parallel.md)）。待ち行列（`--wait`）は先着順で、公平性の保証は簡易です。`ps --all` は無く、`stop --all` は起動中のすべてのセッションを止めます。
- **`--merge-override`**: 既存の `override.cfg` を session dir に退避し、`[autoload]` の直後（無ければ末尾）に 1 行足したものを置き、hello の直後に元へ戻します。戻すのは godra の印が残っているときだけで、誰かが書き換えていたら戻さずに退避を残します。supervisor を `kill -9` しても、次の `ps` / `clean` が journal から戻します。
- **TTL**: `--ttl`（既定 30 分、`0` で無効）。ping 以外のコマンドで延びます。切れると自分で止まり、次のコマンドが exit 6 `IDLE_TTL` で理由を 1 回だけ知らせます。
- **`doctor` / `clean`**: `doctor` は Node・Godot（4 系）・状態ディレクトリ（権限が緩い、または他人の所有なら警告。成否は変えない）・このプロジェクトの残骸を確認し、問題があれば exit 1。`clean` は journal に従って戻し、godra の印が無い `override.cfg` には触りません。`clean --all` は止まったセッションのログも消します。
- **`godra mcp`**: stdio の MCP サーバです。各 tool は CLI を `--json` で呼ぶだけで、ロジックを持ちません（`src/mcp/server.js`）。tool ごとに `cwd`（プロジェクトの絶対パス）を取ります。`godra_shot` は PNG を画像として返します。
- **強制終了の繰り返し**: supervisor / Godot / 両方を順に `kill -9` する開始〜終了を繰り返し、`override.cfg`・symlink・孤児の Godot・`git status` がすべて 0 であることを確かめます。既定は 30 回で、`GODRA_KILL_N=100` の 100 回でも通ることを確かめました。

### 7.2 監査（neon）の指摘への対応

neon（Gemini Neon）による独立監査の指摘は、次のとおり直し、`test/m5.test.mjs` で確かめています。

- **`--no-exec`**: `step --until` / `--report` も式を評価するので、同じく拒否します（exit 4）。許可されているときは `exec.log` に残します。
- **注入の安全**: `override.cfg` が symlink や通常でないファイルなら、プロジェクトの外を書き換えないよう exit 7 で拒否します。`.godra_bridge` が symlink でなければ、消さずに exit 7 です。書き込みと復元は一時ファイル + `rename` で行います。`clean` は godra の bridge を指す symlink だけを残骸と見ます。
- **起動途中の強制終了**: `session.json` が無くても、`lock` の持ち主が死んでいれば `reapStale` が journal から戻します。`inject` も、残った journal を先に戻してから進むので、元の `override.cfg` を失いません。`lock` は中身を書いてから `link` で置くので、空の `lock` を他のプロセスが見ることはありません。
- **`--hang-after 0`**: コマンドのタイムアウトで HUNG と判定しません（exit 5）。
- **GUI の貸出**: ロックは PID を書き、持ち主が死んでいれば取り直します。起動途中の貸出は、借りた CLI が死ぬとすぐ空きます。奪われる側の実行中のコマンドは、最大 10 秒まで終わるのを待ちます。待機者がいるときに空いた場合の TypeError を直しました。`--wait` は、指定したときだけ待ちます（値を省くと 10 秒）。
- **CLI**: `step --until` が満たされなければ exit 5。`logs -f` を実装し、ログは末尾の 8 MiB だけを読みます。`-s <id>` でも止まった理由を知らせます。`gui extend` は `-s` を見ます。`shot -o` は、親フォルダが無ければ作らずに exit 2 です。TTL で止まった時間は、シナリオの実績に入れません。メッセージの `HUNG: HUNG:` の重複を直しました。
- **MCP**: 値は `--name=値`、位置引数は `--` の後ろで渡すので、フラグとして読まれません。型・enum・未知の引数・相対 `cwd` を検証し、`seq` は受けません。`godra_shot` は 0700 の専用フォルダを使います。
- **ソケットと権限**: 状態ディレクトリは 0700。`/tmp` に逃がすソケットのフォルダは、所有者・権限・種別を確かめます。supervisor は、逆接続を 1 本だけにし、5 秒以内に認証しない接続を閉じ、`maxPayload` を 16 MiB にします。`ctl` は 1 本の接続の中で 1 件ずつ処理します。supervisor が死んだ後の Godot は SIGKILL で止めます。
- **入力**: 終了時に、離していない入力（押しっぱなし）を離します。

**対応しないもの（理由つき）**

- 追跡されている `override.cfg` に `--merge-override` する間（hello まで）は、`git status` に `M override.cfg` が出ます。`info/exclude` は追跡中のファイルに効きません。ユーザーのファイルを書き換える以上の回避策が無いためです。
- `SIGSTOP` などでプロセスごと止まったときの自動検知は、しません。スリープ復帰での誤判定を避けるためです（0.5.0 の `godra hang-check` で、手動では調べられます）。
- Godot を `detached` で起動することは、しません。supervisor がすでに端末から切り離されており、その子の Godot も同じ扱いになるためです。
- `godot.log` のローテーションは、この時点ではせず、読む量を制限しました（0.5.0 で実装。[features/ops2.md](features/ops2.md)）。

### 7.3 再監査（neon）の指摘への対応

再監査で出た指摘も直し、`test/m6.test.mjs` で確かめています。

- **`--scene`**: `-` で始まる値や、`.tscn` / `.scn` 以外は exit 2 にします（Godot のオプションに化けて、`--dump-extension-api` などが動くのを防ぎます）。
- **MCP の `godra_gui_ls`**: `--json` と `--` が前に付いても、サブコマンドを取り出せるようにしました（`godra gui --json ls` も同じです）。`validate()` は `Object.hasOwn` で、`toString` などを未知の引数として扱います。
- **`reapStale` と `retract`**: 注入した本人（journal の `pid`）が生きていれば触りません。印の `pid` と journal の `pid` が一致するときだけ消し、別の起動が置き直したものは壊しません。PID が使い回されていたときは、開始時刻（`godotStart`）が一致するときだけ Godot を止めます。
- **`takeOver`**: 穏やかな停止が 15 秒で終わらなければ SIGKILL に切り替えます。停止を受けたあとの新しいコマンドは `DEAD`（exit 6）で拒否します。
- **GUI の待ち行列とロック**: 待機者に期限を持たせ、30 秒以上残ったロックは PID が生きていても取り直します。シナリオ名は `^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$` に限ります（`__proto__` などを排除）。
- **supervisor**: `shutdown` と `declareHung` は 1 つの Promise を共有します。接続が切れたら、待っているコマンドをすぐ `DEAD` にします（固まりの確定中・停止中を除く）。認証失敗は即切断し、トークンは `timingSafeEqual` で比べます。トークンは 256 bit です。UDP のエラーは無視します。`exec.log` は 0600 で、5 MiB を超えたら 1 世代だけ残して入れ替えます。
- **`__supervise`**: パラメータを引数ではなく、0600 のファイルで渡します（`ps` に `userArgs` が見えません）。
- **`logs`**: `-n 0` は空、`--since` と `-n` は非負の整数を検証し、`-f` は切り詰めと UTF-8 の分断に対応します。数値のオプション（`--depth`、`--max`、`--button`、`--max-width`）も検証します。
- **`--godot`**: 明示した場合は、見つからなくても別の Godot に切り替えず exit 2 です。

### 7.4 3 回目の監査（neon）への対応

`test/m7.test.mjs` で確かめています。

- **Godot 4.5 以上が必要**です（`Logger` / `OS.add_logger` のため）。`doctor` が版を確かめ、CI も 4.5.1 で動かします。
- **`clean`** は、起動の途中のセッション（`session.json` はまだ無いが、`lock` か journal の持ち主が生きている）に触りません。
- **`retract`** は、印の `pid` を語として比べます（`123` が `1234` に一致しない）。
- **インストール先のパス**は `fileURLToPath` で解決します（空白・日本語でも動きます）。
- **WebSocket のバッファ**を 16 MiB にし、送信の失敗を `push_error` に残します（64 KiB を超える応答が黙って落ちません）。
- **`--hang-after`** は、コマンドのタイムアウト時にもそのまま使います（以前は 2 秒で打ち切っていました）。固まった実行は、`stop` と重なってもシナリオに記録しません。
- **`config.json`** が壊れているときは、黙って既定に戻さず exit 2 にします（安全側の設定が気づかないうちに無効になるため）。`doctor` も指摘します。GUI の設定（`gui.grace` など）も `godra config` に出ます。
- **`exec`** の式の中で `get_tree()` が使えます（`tree` も従来どおり）。
- **`-- ` の後ろ**（ゲームへの引数）は、`--wait` の補完や `--json` の判定の対象にしません。
- **入力の検証**: 空の値、`click ,`、`seq` の形（配列・`kind`・`at`/`hold`・`button`）、`--resolution`、`--data ""`。`--scene` は空白を許します（先頭の `-` と制御文字だけ拒否します）。
- **設定を 1 回だけ外すフラグ**: `--no-merge-override`、`--steal`、`--no-mkdir`（`--allow-exec` と同様）。
- **`logs`**: 末尾の窓の途中から読むときは、欠けた先頭行を捨てます。`-f --errors` は、読む塊をまたいでも `at:` 行を拾います。
- **`ps -o lstart`** は `LC_ALL=C TZ=UTC` で呼びます。`stopSession` も、PID が使い回されていたら Godot を殺しません。

### 7.5 Fable による最終監査への対応

neon と Astra が使えなかったため、最終監査は Claude Fable 5.2 のサブエージェントが行いました（`test/m8.test.mjs`）。

- **認証前の入力で supervisor が落ちる**（UDP の心拍、WebSocket の認証前、制御ソケットに JSON の `null` や配列を 1 つ送るだけ）件を直しました。3 か所とも、オブジェクトでなければ捨てます。さらに `uncaughtException` / `unhandledRejection` では、理由を `supervisor.log` と墓標（`SUPERVISOR_ERROR`）に残して片付けます（注入したものは `retract` が戻します）。`godot` の spawn の `error` も同じ扱いです。
- **ゲーム自身が `get_tree().paused = true` にすると step が固着する**件を直しました。step に実時間の期限（コマンドの `--timeout` − 0.5 秒）を持たせ、期限切れか、step の途中でゲームが pause したときは、`STEP_TIMEOUT` / `STEP_INTERRUPTED` で中断して凍結に戻します。
- **古い git**（2.31 より前）でも `info/exclude` が正しく決まるよう、`--path-format=absolute` をやめて、相対のパスを自分で解決します。一時ファイル `override.cfg.godra-*.tmp` も exclude に入れます。
- **headless に作り直したプロジェクト**の古い GUI の貸出は、居座らせません（`mode` を見ます）。心拍が 3 秒以上途切れたあとの最初の心拍では、止まっていた時間を数えません（スリープ復帰の誤判定を防ぎます）。
- **Godot 4.5 未満**では、60 秒待たずに、起動前に `GODOT_TOO_OLD`（exit 2）で断ります。
- **README**: `.godot/` の無い新しいワークツリーの初回 `start` で、Godot が `*.gd.uid` を作ること、ブリッジが `Engine.max_fps` と入力の蓄積を変えること、Linux が未検証であることを書きました。

**最終確認**: neon が利用枠の上限で使えなかったため、最終確認は独立した Claude のサブエージェントが行いました（neon による監査ではありません）。3 回目の指摘はすべて修正済みと確認され、新しい低重大度の指摘（最初の `exec` が `--hang-after` と同じ 10 秒で TIMEOUT になる件、空ロックの取り直しの競合）も直しました。リリースの阻害要因はありません。CI（Godot 4.5.1、Linux）は、GitHub での初回実行が確認になります。

**対応しないもの**: `m2` の凍結中 CPU のテストは、Linux では `ps %cpu` が起動からの平均になるため、遅い環境でゆらぐことがあります（CI は `GODRA_SKIP_GUI=1` の `test:fast`）。

### 7.12 3D 対応（未リリース）

- **`input look`**: `InputEventMouseMotion` の `relative` は、これまで直前の位置との差で決めていた（`input_inject.gd`）。`look` だけは待ち行列の `look: true` の印で見分けて、渡した値をそのまま送る。操作の記録（`time.gd`）にも印を残し、再生で上書きしない。
- **`space` と `*_node` の 3D 対応**は、同じ計算（`bridge/lib/space3d.gd`）を使う。`space` の `screen` が、`click_node` の押す位置になる。画面に無い 3D ノードは、別のものを押してしまうので、警告でなくエラーにした。
- headless の Godot は `MOUSE_MODE_CAPTURED` にならない（4.7 で確認）。詳しくは [features/space.md](features/space.md)。

### 7.11 0.5.0 の追加

- デバッグ（ブレークポイント、ステップ実行、エラー時の停止、ホットリロード）: [debug.md](features/debug.md)
- 運用（プロファイラ、リーク、固まりの調査、構造化ログ、ノードの編集、bundle、掃除）: [ops2.md](features/ops2.md)
- 開発体験（init、`godra.toml` とプロファイル、補完、プラグイン、SDK）: [dx.md](features/dx.md)

### 7.10 0.3.0〜0.4.0 の追加

説明は、機能ごとのドキュメントにあります。

- 観測: [watch.md](features/watch.md)、[perf.md](features/perf.md)
- 画面: [shotkit.md](features/shotkit.md)
- 時間と決定性: [determinism.md](features/determinism.md)
- テスト支援: [testkit.md](features/testkit.md)
- MCP の権限・出力の予算・サンドボックス: [mcp-plus.md](features/mcp-plus.md)
- worktree と並列: [parallel.md](features/parallel.md)
- `--no-exec` の範囲: [scenario.md](features/scenario.md)

### 7.9 0.2.0 の追加

並列に 6 担当で作り、拡張点（`src/cli/cmd/*.js`、`src/mcp/tools/*.js`、`bridge/ext/*.gd` + `.json`）に差すだけで衝突しないようにした。共通の約束は `docs/dev/parallel-brief.md`、各機能は `docs/features/*.md`。

- **シナリオ**（`run` / `record`）: JSON の step 列。`start` / `stop` は自動、`allowFail`、失敗の成果物。MCP の `godra_run` は ALLOW_EXEC が無ければ常に `--no-exec`。
- **入力の種類**: ドラッグ・スクロール・タッチ・ピンチ・ゲームパッドなど。検証は送る前に行い、不正な値は exit 2。`seq` の `note` は注釈として読み飛ばす。
- **表明**（`expect` / `expect node` / `shot --compare`）: 式の表明は exec 扱い。ノード検査は式を評価しないので `--no-exec` でも使える。PNG は Node だけで読み書きする（8bit RGB/RGBA）。
- **スナップショット**（`snapshot` / `diff` / `ui` / `why`）: 保存先は `<state>/snapshots/<セッション id>/`（0600）。
- **操作系**（`wait_for` / `emit` / `call` / `type_into` / `press` / `monkey`）: `emit` / `call` / `wait_for --expr` は exec 扱い。`monkey` は seed 固定で、エラー時に再生できる列を保存する。
- **`godra test` と Action**: `--jobs` はシナリオごとにプロジェクトのコピーと別の `GODRA_HOME` で並列に動かす。`action.yml` は未実機検証。
- **統合で直したこと**: `monkey` が付ける `note` を `seq` の検証が拒否していた／step の番号を 1 始まりに揃えた／`test` の成果物名を実装に合わせた。

### 7.8 0.1.2 のあと（0.2.0 に含む）

- **`click_node <path>`**: ノードの中心（`get_global_transform_with_canvas() * size/2`、画面座標）を、座標の換算つきで押す。位置は、送った時点のもの（`--at` で遅らせても変わらない）。ルートの Viewport に属さないノード（SubViewport 内）は `NOT_IN_ROOT_VIEWPORT`、`CanvasItem` でないものは `NOT_CLICKABLE`、見えないものは `NOT_VISIBLE`、無ければ `NODE_NOT_FOUND`。disabled や `mouse_filter=IGNORE` は、押す操作は送ったうえで警告する。
- **`data export` の軽量化**: 既定で `shader_cache` / `vulkan` / `logs` を除く（作り直せるため）。`--full` で全部。実プロジェクトで 3.4 MB のうち 3.4 MB がシェーダキャッシュだった。
- **`doctor`** が godra の版を出す。

### 7.7 0.1.2 の追加

- **click の座標系**: これまで click は、渡した値をそのままウィンドウ座標として注入していた。当時の headless のウィンドウは 64×64（0.5.0 からは基準サイズ）で、ゲームは基準解像度（例 1920×1080）に拡大されるため、画面座標を渡すと画面の外を押していた（エラーも出ない）。既定を画面（ビューポート）座標にして、`root.get_final_transform() * pos` でウィンドウ座標に直してから注入する。`godra state` の座標と同じ数値がそのまま使える。従来の動きは `--space window`。**既定の変更なので、CHANGELOG に明記**。範囲外は警告（`warnings`）を返す。
- MCP の `godra_start` に `seed`、`godra_input` に `space` を公開した。`data export` は任意のパスに書くので MCP には出さない。
- `click_node` は 0.1.2 では見送ったが、ユーザーの要望で次の版に入れる（下の §7.8）。

### 7.6 0.1.1 の追加

- **`--seed` / `data export` / `data path`**: 隔離データ（`dataHome(id)`、HOME ごと）を取り出し、起動前に丸ごとコピーして始められる。シードは読み取りだけで、シンボリックリンクは持ち込まない。`--data shared` や `--data <dir>` は実データに触れるので、シードで上書きしない（併用は exit 2）。シードは OS ごとに別物（HOME 配下のパスが違う）で、個人データを含みうるので README で注意している。
- **`exec` の雑音**: 式として先に読むと、文のたびに Parse Error が `godot.log` に出ていた。複数行・`var`/`for` などの文頭・代入は、先に文として読む（それ以外は従来どおり式が先）。
- **`state /`** は `/root`。**`godra <cmd> --help`** はそのコマンドの行だけを出す。

## 8. 設定: 安全側が既定、不便になるものは明示して外す

方針は次のとおりです。**既定は安全な側に置く。それで不便になる場合は、利用者が明示した設定でだけ外せる。** 設定は、フラグ > 環境変数 > `<state>/config.json` > 既定値の順に決まります。`godra config` で、いまの値と変更したかを見られます。

| 設定（config.json のキー / 環境変数） | 既定 | 外すとどうなるか |
| :--- | :--- | :--- |
| `exec.disable` / `GODRA_NO_EXEC` | 無効（exec は使える） | `true` にすると start の既定が `--no-exec` になる。1 回だけ外すには `start --allow-exec` |
| `mcp.allowExec` / `GODRA_MCP_ALLOW_EXEC` | **無効** | MCP で `godra_exec` と、step の `until` / `report` が使える。無効のとき、MCP から起動したセッションは `--no-exec` |
| `mcp.allowRelativeCwd` / `GODRA_MCP_ALLOW_RELATIVE_CWD` | 無効（絶対パスのみ） | MCP の `cwd` に相対パスを許す（MCP サーバの cwd 基準） |
| `mergeOverride` / `GODRA_MERGE_OVERRIDE` | 無効（衝突は exit 7） | 既存の `override.cfg` を、毎回退避・追記して起動する |
| `shot.mkdir` / `GODRA_SHOT_MKDIR` | 無効 | `shot -o` の親フォルダを作る（`--mkdir` でも可） |
| `gui.noSteal` / `GODRA_GUI_NO_STEAL` | 無効（想定 × 倍率で奪える） | 想定時間の上限（60 分）の 3 倍まで奪われない（`--no-steal` でも可） |
| `data` / `GODRA_DATA` | `isolated` | `start --data` の既定を変える |
| `hangAfter` / `GODRA_HANG_AFTER` | `10s` | 固まりの判定時間。`0` で検知しない |
| `ttl` / `GODRA_TTL` | `30m` | 無操作で止まるまで。`0` で止めない |
| `logs.window` / `GODRA_LOG_WINDOW` | 8 MiB | `logs` が読む末尾の大きさ（`--all` で全体、`--max-bytes` でその 1 回だけ） |
| （環境変数のみ）`GODRA_SOCK_DIR` | `/tmp/godra-<uid>` | 長いパスのときのソケットの置き場所（所有者・権限は検査する） |

0.3.0 で足した設定（`mcp.permission`、`mcp.sandbox`、`mcp.maxChars`、`limits.*`、`gui.max` など）は、[features/mcp-plus.md](features/mcp-plus.md) と [features/parallel.md](features/parallel.md)、`godra config` を見てください。

**既定を変えなかったもの**: CLI の `exec` は、これまでどおり既定で使えます（利用者が自分で打つコマンドで、`exec.log` に残るため）。MCP は、エージェントが使う入口なので、既定で無効にしました。MCP の `input seq` は、ファイルを読む代わりに、イベントの配列を直接渡す `godra_input_seq` を用意しました。そのため、ファイル読み込みを許す設定は用意していません。

## 9. 判断が必要な点（推奨つき）

1. **Node 側の WebSocket サーバー**: 依存を `ws` 1 つだけにします。推移的な依存が無く、自作すると framing の不具合を抱えるためです。CLI 側は `node:util` の `parseArgs` と `net` だけで足ります。
2. **`exec` の安全**: 既定で有効にします。守りは、トークン、0600 のソケット、`exec.log` への全記録、`start --no-exec` です。同じユーザーのローカルのデバッグ用途で、止める意味が薄いためです。
3. **GUI の排他**: 既定では同時に 1 つまでです（`GODRA_MAX_GUI` で 1〜16 に増やせます。[features/parallel.md](features/parallel.md)）。GUI は「貸出（lease）」として借り、シナリオ名か想定時間を申告します（6.1 参照）。headless 中の `shot` は exit 4 にして、`start --gui --restart` を案内します。自動で再起動すると状態が消えて、エージェントを混乱させるためです。
4. **ステップ境界の正確さ**（paused を切り替える時刻と、入力が flush される時刻）: M2 の fixture で数値として固め、ずれたら仕様（「何フレーム目に見えるか」）の側を直します。5.2・5.3 は推論で、実機では確かめていません。
5. **実装言語**: Node で決定しました（2026-12-22）。ブリッジのプロトコルと `bridge.gd` は言語に依存しないので、設計が固まってから CLI と supervisor だけ Rust に移すこともできます。
6. **対応 OS とファイル構成**: macOS と Linux を先に出します。Windows は、パス層（named pipe と junction）だけ抽象化しておきます。

```text
bin/godra.js
src/cli/        main.js（入口と再エクスポート）, args, session-target, help, registry, format, maint, builtin/（組み込みコマンド）, cmd/（拡張コマンド）
src/core/       project, session, inject, godot, … と、共通のプリミティブ（fsutil, bytes, subproc, shellquote）、egg-*（godra egg）
src/mcp/        server, tools/（MCP tool）
src/supervisor/ main.js（起動の順序）, state（状態 ctx）, lifecycle, ctl-server, ctl-handlers, bridge-link, remote, hang, godot-proc, ext-meta, log, lock
bridge/         bridge.gd, lib/（部品）, ext/（拡張）, sdk/godra.gd
test/fixtures/  counter/ ほか（機能ごと）
docs/design.md
```
