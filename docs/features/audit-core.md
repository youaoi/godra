# 外部監査の指摘（コアの安全性と正しさ）

外部監査で見つかった、コアの指摘の直し方です。利用者に見える変化は、末尾の「挙動の変化」にまとめています。テストは `test/m38.test.mjs`。

## シェル引用（S1）

`godra debug start` が作る `godot-debug.sh` は、Godot のパス（`--godot` / `GODRA_GODOT`）を `eval` の文字列に埋め込んでいました。パスに `$(...)` や `` ` `` が含まれると、二重引用符の中で単一引用符が効かず、コマンドとして実行されました。

- いまは、`eval` には Godot のパスを渡しません。`eval "set -- $extra \"\$@\""` で引数だけを組み直し、`exec '<引用した Godot のパス>' "$@"` で起動します。
- シェル用の引用（`sq`）は `src/core/shellquote.js` の 1 つにまとめました（`debug-launch.js` / `ops2-profile.js` / `testkit-covrun.js` で重複していたもの）。
- `$` `"` `` ` `` `\` `'` 空白を含むパスでも、`--version` が通り、コマンド置換は実行されません。

## godra.toml のプロトタイプ汚染（S2）

`[profile.__proto__]` と書くと、`Object.prototype` に設定が書き込まれていました。

- `settings` / `profiles` / 各プロファイルは、プロトタイプのない入れ物（`Object.create(null)`）で作ります。
- プロファイル名が `__proto__` / `constructor` / `prototype` のときは、`CONFIG` のエラー（exit 2）にします。メッセージに `godra.toml:<行>` が出ます。
- `config.js` の参照（設定名・プロファイル・`godra.toml` の値）は、`Object.hasOwn` で、自分自身のキーだけを見ます。

## 伏せ字の計算量（S4）

`redact` の `INLINE` が、長い英数字の列で 2 乗〜3 乗の時間になっていました（`'a'.repeat(40000)` で約 2 秒）。

- 名前は「単語の先頭から末尾まで」に限り（先頭の境界 `(?<![\w-])`）、秘密の語を含むかは先読みで確かめます。1 つの単語につき 1 回しか読まないので、10 万文字・100 万文字でも 10 ミリ秒台で終わります。
- 伏せ字になる対象は変わりません（旧実装と新実装を、ランダムな 20 万件の入力で比べて、出力が一致することを確かめました）。

## ソケットの長さ（C1）

macOS の UNIX ソケットのパスは、NUL を含めて 104 バイトまでです。判定が `ctl.sock` の長さ固定だったため、同じ場所に作る debug-hub の `d<pid>.sock` が、上限を超えて `listen EINVAL` になることがありました。

- `socketPath(id, name = 'ctl.sock')` が、実際に作るファイル名で長さを判定します。100 バイトを超えるときは、`/tmp/godra-<uid>/`（`GODRA_SOCK_DIR` で変更可）に置きます。
- 退避先でのファイル名は、ctl が従来どおり `<id>.sock`、それ以外は `<id>.<名前>`（例 `<id>.d12345.sock`）で、ぶつかりません。

## session.json の同時更新（C2）

`writeSession` は、読む → 合わせる → 書く、をロックなしで行っていたため、`debug start` で supervisor と debug-hub が同時に呼ぶと、更新が消えることがありました。

- `session.json.lock` を `wx`（排他作成）で作って守ります（`withFileLock`）。待ちは 5〜15 ミリ秒ずつで、持ち主が死んでいる・10 秒より古い・待ちが 5 秒を超えた、のどれかなら、掃除して奪います。壊れたロックで永久に待ちません。
- 書き込みは、従来どおり一時ファイルへ書いてから rename します。

## その他

- **C3**: ctl の未知のコマンドを、継承されたキー（`toString` など）で通さないための小さな関数 `isOwn(obj, key)` を `src/core/ctl.js` に足しました（supervisor と MCP の `ALLOWED` が使う）。
- **C5**: `godra determinism` の使い捨ての `GODRA_HOME` に、利用者の `config.json` を写します（`exec.disable` などの安全側の設定が、内側の起動に効きます。`godra test` と同じ扱い）。
- **C6**: ctl の応答の行が壊れていても（途中で切れた・JSON でない）、プロセスごと落ちず、`DEAD` で失敗します。
- **C8**: `godra prune` が、ログ 1 件ごとにセッションのフォルダ全体を走査していたのを、直接の `lstat` にしました。
- **C9**: GUI の貸出で、生きている貸出が上限（`gui.max`）を超えているときも、奪える相手を探すようにしました（`===` を `>=` に）。

## 挙動の変化

- `godra.toml` のプロファイル名に、`__proto__` / `constructor` / `prototype` は使えません（エラー、exit 2）。
- 長い `GODRA_HOME` のとき、debug-hub のソケットも `/tmp/godra-<uid>/` に置かれることがあります。
- `session.json` の隣に、更新中だけ `session.json.lock` ができます。
- 新しい設定項目・フラグはありません（安全のために不便になる変更がないため）。
