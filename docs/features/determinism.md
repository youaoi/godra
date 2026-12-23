# 時間と決定性（rng / clock / speed / determinism / save / restore / rewind / net）

「同じ操作をしたら、同じ結果になる」状態を作り、確かめ、そこへ戻るためのコマンドです。

| コマンド | 用途 |
|---|---|
| `godra start --rng-seed <N>` / `godra rng` | 乱数の種の固定 / 取得 |
| `godra start --clock <ISO 日時\|now>` / `godra clock set\|advance` | 日付と時刻の偽装 |
| `godra speed 4x [--physics-ticks N]` | 速度の倍率と物理 tick |
| `godra determinism --steps <file>` | 同じ入力を複数回流して、状態の差分を出す |
| `godra save <名前>` / `restore <名前>` / `rewind <N>` | セーブステートと巻き戻し（再生による近似。一致したかを必ず報告する） |
| `godra net …` | 高水準マルチプレイヤーへの遅延・欠落・切断の注入 |

## 設計メモ

### セーブステート: 何を復元でき、何を復元できないか

Godot には、動いているシーンを丸ごと複製する仕組みがありません。ノードのプロパティを書き戻す方法では、
途中まで進んだコルーチン（`await`）、`Tween`、タイマー、シグナルの接続、static 変数、物理サーバーの内部状態が
失われ、しかも**失われたことに気づけません**。そこで、状態を複製せず、**起動からの操作を再生して同じ状態を作り直す**
方式を選びました。

- ブリッジは、起動から数えたイテレーション（エンジンの 1 周）ごとに、godra がゲームにしたこと（入力の送出、
  `exec` などのコマンド、凍結と再開）を「テープ」に記録します。凍結したまま待っていた回数も含みます。
  凍結中も `create_timer()`（既定で `process_always`）や `await get_tree().process_frame` は進むため、
  ここを省くと再現できないからです。
- `save` は、テープ・乱数の種・偽装した時計・起動時のユーザーデータ（隔離した HOME のコピー）・起動の引数・
  その時点のノードツリーを保存します。
- `restore` は、プロセスを起動し直し、同じユーザーデータと種から、同じイテレーションに同じことをします。
  最後に**保存したツリーと比べて、一致したか（`exact`）と差分を必ず報告します**。
- `rewind N` は、いまのテープを使って「N フレーム前」で止めます。
- `determinism` / `restore` / `rewind` の起動では、supervisor への接続が済んでから最初のフレームを進めます。
  接続にかかる時間は回ごとに違い、その間に凍結中のフレームが回ると、結果がずれるためです。

| 復元できる（ゲームが決定的なら） | 復元できない |
|---|---|
| ノード・スクリプト変数・static 変数・コルーチン・Tween・タイマー・物理 | 実時間に依存する値（`Time.get_ticks_*`、`--clock` を付けていないときの日付） |
| グローバルな乱数（種はいつも godra が記録する） | 自分で種を決める乱数（`randomize()`、`RandomNumberGenerator.new()`）。`--rng-seed` を付けて起動すれば復元できる |
| `user://`（`--data isolated`。起動時のコピーから再生で作り直す） | `--data shared` / `<dir>` の実データ。再生すると実データに書くので、既定で拒否する |
| godra から送った入力とコマンド | GUI の窓で人が直接した操作、スレッドの実行順、HTTP やソケットの相手、`--realtime` のセッション |

代償は時間です。再生にかかる時間は、起動からのイテレーション数に比例します。

検討して選ばなかった方式:
- **プロパティの書き戻し**: 上の理由（黙って欠ける）。
- **同じプロセスでのシーンの再読み込み + 再生**: autoload・static 変数・`user://` が前の実行のまま残る。

### 乱数の種: `--rng-seed` と `--seed`

`--seed <dir>` は既にあり、**ユーザーデータのひな形（フォルダ）**です。乱数の種とは別物で、値の型も違うため統一しません
（`--seed 42` のように数を渡したときは、`--rng-seed` を案内します）。

- 種は GDScript から読み出せないので、付けなくても、godra が起動時に選んだ種を `seed()` に渡して覚えておきます
  （もともと Godot が起動ごとに乱数で初期化するので、挙動は変わりません）。autoload が `seed(` を呼ぶプロジェクトでは、
  ゲームの種を上書きしないよう、これをしません。
- `--rng-seed` を付けると、さらに `randomize()` と `RandomNumberGenerator.new()` を、種から決まる値に差し替えます（下記）。

### 時計: スクリプトの差し替え

`Time` はエンジンの組み込みで、GDScript からの呼び出しは直接結び付けられるため、同名の autoload やシングルトンの登録では
置き換えられません。`--clock` を付けたときだけ、起動時に**メモリ上の GDScript** の `Time.get_*_from_system` を、
偽装した時計を返す関数の呼び出しに書き換えてから読み込みます。**ディスク上のファイルは変えません。**
書き換えてコンパイルできなかったスクリプトは元に戻し、`godra clock` / `godra rng` に出します。

偽装した時計は、ゲームが 1 フレーム進むごとに 1/60 秒進み、凍結中は止まります。

### ネットワーク

ゲームの `MultiplayerPeer` を、`MultiplayerPeerExtension` のラッパーで包んで、パケットを遅らせる・捨てる・切ります。
`SceneMultiplayer` は peer を差し替えると接続の一覧を捨てるので、**接続が成立する前**に包む必要があります。

## 使い方

以下の出力は、`test/fixtures/determinism` を Godot 4.7（macOS、headless）で動かした実際のものです。

### 乱数の種

```console
$ godra start --frozen --rng-seed 42 --clock 2026-12-31T23:59:00+09:00
$ godra rng
seed 42（--rng-seed）
randomize() と RandomNumberGenerator.new() も固定: 4 ファイル
/root/Glob:rng seed=2088398743 state=8955799378510929949
/root/Main:rng seed=2088398745 state=64540549312095882
```

- `godra rng set <N>` は、起動中のゲームの種を入れ直します。`--all` を付けると、ノードのスクリプト変数にある
  `RandomNumberGenerator` の種も、N から決めた値にします。
- 種を固定せずに起動したセッションでも、`godra rng` で使われた種が分かります。ゲームが自分で種を決めている所があれば、
  場所（`ファイル:行`）と一緒に知らせます。
- 環境変数 `GODRA_RNG_SEED` / `GODRA_CLOCK` でも指定できます（フラグが優先）。

### 時計

```console
$ godra clock
2026-12-31T23:59:00+09:00（偽装中）
差し替えたスクリプト: 4 ファイル
$ godra clock advance 1d
2027-01-01T23:59:00+09:00（偽装中）
```

`--clock` / `clock set` は、`2027-01-01`、`2026-12-31T23:59:00`（このマシンのローカル時刻）、`…Z`、`…+09:00`、`now` を受け取ります。
`clock advance` は `1d` `12h` `1d12h` `90m` `-2h` です。`--clock` なしで起動したセッションでは、読むことだけができます
（`set` は失敗します。あとから差し替えると、作られ済みのオブジェクトに効かないためです）。

**偽装が効く範囲**（実際に動かして確かめたもの）

| 効く | 効かない |
|---|---|
| `Time.get_unix_time_from_system()` / `get_datetime_*` / `get_date_*` / `get_time_*` の `_from_system`、`get_time_zone_from_system()` | `Time.get_ticks_msec()` / `get_ticks_usec()`（実時間のまま。変えません） |
| `.gd` ファイルのスクリプト: メンバー変数の初期化子、static 関数、`class_name`、`preload`、あとからの `load()`、`load_threaded_request()`、`change_scene_to_file()` | シーンに埋め込まれたスクリプト（`.tscn` の中の GDScript） |
| 動いている途中での `set_script()` | `ResourceLoader.load(…, CACHE_MODE_IGNORE)` で読み直したスクリプト（そのパスは、以後も本物の時計になります） |
| | autoload の `_init` とメンバー変数の初期化子（autoload は、ブリッジが差し替えるより先に作られます。`_ready` からは効きます） |
| | `var t = Time` のような別名を通した呼び出し、`godra exec` に渡したコードの中 |
| | C#、GDExtension、`FileAccess.get_modified_time()`、OS やサーバーの時計 |

乱数の差し替え（`randomize()` と `RandomNumberGenerator.new()`）の範囲も同じです。ただし autoload の初期化子が作った
`RandomNumberGenerator` は、起動時に種を決め直します（そこで既に引いた値は戻せません）。

偽装した時計は、固定 fps のセッションでは 1 フレームに 1/60 秒、`--realtime` では実際のフレーム時間だけ進みます。
`godra speed` の倍率では速くなりません。凍結中は止まります。

### 速度と物理 tick

```console
$ godra speed 4x
speed 4x 物理 60 tick/秒（1 歩 66.67ms）
注意: 物理の 1 歩が長くなっています。すり抜けなどが起きるときは --fine
$ godra speed 4x --fine
speed 4x 物理 240 tick/秒（1 歩 16.67ms）
$ godra speed --reset
```

`Engine.time_scale` を変えます。1 フレームで進むゲーム内の時間が 4 倍になり、`_process` の回数は減ります。
つまり**等速で動かしたときと同じ結果にはなりません**。時間を飛ばしたいだけなら、`godra step` のほうが正確です
（headless では実時間よりずっと速く進みます。`thaw` で実時間どおりに進めたいときは `godra start --realtime`）。`--physics-ticks N`（1〜1000）で物理 tick だけを変えることもできます。
ゲーム自身が `Engine.time_scale` を書き換えれば、そちらが勝ちます。

### 決定性の検査

```console
$ cat right.json
[{"kind":"key","key":"Right","at":"10f","hold":"30f"}]
$ godra determinism --steps right.json          # exit 1
godra: NONDETERMINISTIC: 同じ入力で、状態が同じになりませんでした
違いがあります: 2 回、100 フレーム（10 フレームごとに比較）
1 回目と 2 回目: 最初の状態から違います
差分: 追加 0、削除 0、変更 2 ノード（プロパティ 4 件）
~ /root/Main (Node2D)
    made_at: 1797955562.85242 → 1797955564.15513
    roll: 3059556053 → 2217168635
    …
hint: [RNG_SEED] グローバルな乱数を使っています（main.gd:23, main.gd:52, net.gd:22）
      --rng-seed <N> で種を固定できます
hint: [WALL_CLOCK] 現在の日時に依存しています（base.gd:3, base.gd:7, glob.gd:9, later.gd:5, main.gd:4 ほか 1）
      --clock <ISO 日時> で固定できます
$ godra determinism --steps right.json --rng-seed 1 --clock 2026-01-01
決定的: 2 回とも同じ状態でした。100 フレーム（10 フレームごとに比較）
```

- 毎回、使い捨ての `GODRA_HOME` で、空の `user://`（`--seed <dir>` ならそのひな形）から起動します。起動中のセッションには触りません。
- `--steps` が入力の列（`godra input seq` と同じ JSON）なら、最後の入力の 60 フレーム後まで（`--frames` で変更）を、
  `--every` フレームごとに比べ、**何フレーム目と何フレーム目の間で分かれたか**を出します。最後に、乱数の進み方も比べます。
- `--steps` のシナリオは、プロジェクトの外に置いてもかまいません。プロジェクトは、シナリオのフォルダではなく、cwd（または `-s` のセッション）から決めます。
- `--steps` がシナリオなら、1 回目だけ CLI で実行し、2 回目からは、その記録を同じタイミングで再生して、終わりの状態を比べます。
  CLI のコマンドの間隔は実時間で揺れるので、それをゲームの揺れと取り違えないためです。
- 比べるのは `godra tree` / `diff` と同じ範囲です。`_` で始まる変数、ノードに付いていないオブジェクト、描画の結果は見ていません。
  5000 ノードを超えると、そこで打ち切ります。`--ignore` の書式は `godra diff` と同じです。
- 「決定的」は、**この入力・この回数・このマシンで差が出なかった**という意味です。証明ではありません。
- hint は `.gd` / `.tscn` の文字列を探した**候補**です。実際の原因とは限りません（上の例の `[NETWORK]` など、使っていないコードも挙がります）。

### セーブステートと巻き戻し

```console
$ godra save before
saved before f=30 記録 6 件
$ godra step 60
$ godra restore before
restored before f=30（再生 53 回・記録 6 件、0.0s）。凍結中
保存時の状態と一致しました
$ godra step 60
$ godra rewind 20 --verify
rewound 90 → f=70（再生 96 回・記録 8 件、0.0s）。凍結中
巻き戻す前の状態（再生での確認）と一致しました
```

- `restore` / `rewind` は**ゲームを起動し直します**（いまの実行は終わります）。終わると凍結しています。
- `restore` は、保存した時の状態と必ず比べます。違えば差分と原因の候補を出します。既定では exit 0 のままなので、
  CI で使うときは `--strict`（違えば exit 1、`NOT_EXACT`）を付けてください。
- `rewind` には比べる相手がないので、既定の `exact` は `null`（未確認）です。`--verify` は、先に「いま」まで再生して一致を確かめます（再生は 2 回）。
  まだ終わっていない入力（押しっぱなしの解除など）は、巻き戻した先では捨てます。
- 「一致」の範囲は、上の決定性の検査と同じです（ツリーに出ないものは見ていません）。
- 記録に `exec` / `emit` / `call` が含まれると、**再生でもう一度実行します**。`--no-exec`（または `GODRA_NO_EXEC`）なら、起動し直す前に
  `EXEC_DISABLED` で断ります。実行したコードは最初の実行のときに `exec.log` に残っています（再生では、もう一度は書きません）。
- `--data shared` / `<dir>` の実行は、実データに二重に書くので `SHARED_DATA` で断ります。承知のうえなら `--allow-shared-data` です
  （ユーザーデータは起動時の状態に戻しません）。
- 記録は 20 万件までです。超えた実行は保存できません（`JOURNAL_OVERFLOW`）。
- 起動時のユーザーデータが 200MB を超えると、控えません。そのときは空の `user://` から再生し、そう知らせます。

保存先は `<状態の置き場>/saves/<セッション id>/<名前>/` です（フォルダ 0700、ファイル 0600）。ユーザーデータと、送った入力や `exec` のコードが
そのまま入るので、共有するときは中身に注意してください。`godra save --ls` で一覧、`--rm <名前>` で削除です。

### ネットワーク

Godot の高水準マルチプレイヤー（`SceneTree` の `multiplayer`。`ENetMultiplayerPeer` で確認）だけが対象です。
**`HTTPRequest`・`WebSocketPeer`・生のソケットには対応していません。**

```sh
godra start --frozen --net                       # 最初から包んでおく（あとで条件を変えられる）
godra net set --latency 100ms --jitter 20ms --loss 10%
godra net cut --for 2s                           # 2 秒間、届かなくする（--for が無ければ off まで）
godra net off
godra net disconnect --peer 12345                # その相手だけ切る（--peer が無ければ、全体を閉じる）
godra net                                        # 状態とパケットの数
```

- `--net` なしで起動した場合は、ゲームが接続する前に `net set` してください。接続が成立したあとは `NET_TOO_LATE` で断ります。
- 遅延は**片道**で、送信と受信の両方にかかります（片側に 100ms を入れると、往復は 200ms 延びます）。時間はゲームのフレームで数えます。
- 欠落と遮断で本当に失われるのは、unreliable の通信だけです。reliable は、再送のぶん遅れて届きます。
- 遮断で止めていた reliable の通信は、`net off` や短い `net cut --for` で遮断を早く解くと、その時点を基準に届き直します（順番は保ちます）。
- 遮断中も、ENet の接続そのものは生きています。**タイムアウトによる切断は起きません**（切断を試すなら `disconnect`）。
- 欠落とゆらぎの乱数は固定の種なので、毎回同じになります。ただし相手のプロセスとは時間がそろわないので、通信を含む実行は決定的になりません。
- 包んだあとは `multiplayer.multiplayer_peer is ENetMultiplayerPeer` が false になります。ENet 固有のメソッドを呼ぶゲームでは使えません。

## JSON

```console
$ godra determinism --steps right.json --rng-seed 1 --clock 2026-01-01 --json
{"ok":true,"result":{"same":true,"kind":"seq","runs":2,"frames":100,"every":10,"rngFixed":true,"clockFixed":true,"interrupted":false,"warnings":[],"compared":[{"run":2,"same":true}],"hints":[]}}
$ godra rewind 5 --json
{"ok":true,"result":{"from":70,"frame":65,"iterations":91,"entries":8,"wallMs":129,"exact":null,"diff":null,"userData":"restored","skipped":0,"hints":[]}}
```

`determinism` の `compared[].firstDiff` は `{after, at}`（`after` フレームまでは同じ、`at` フレームで違う）、`diff` は `godra diff --json` と同じ形です。
差があったときの `result.code` は `NONDETERMINISTIC`、`--strict` で一致しなかったときは `NOT_EXACT` です。どちらも exit 1 です。

MCP の tool は `godra_rng` `godra_clock` `godra_speed` `godra_determinism` `godra_save` `godra_restore` `godra_rewind` `godra_net` です
（起動時の指定は `godra_start` の `rngSeed` `clock` `net`）。MCP で任意コードの実行を許していないときは、`godra_determinism` `godra_restore`
`godra_rewind` に `--no-exec` が付きます。`godra_speed` の `scale` は、`0.5` のような小数も指定できます。

## 確かめていないこと

- GUI の窓を開いたセッションでの `restore` / `rewind`（画面の更新に合わせて再生するので、長い記録では時間がかかる見込みです）
- Linux と Godot 4.7 以外の版、C# のプロジェクト
- 別のマシンや、別の版の Godot で保存したセーブの `restore`（浮動小数点の計算が違えば、一致しません）
