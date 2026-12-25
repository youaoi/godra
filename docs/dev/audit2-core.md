# 再監査の指摘（core / supervisor / リリース / userdir）

再監査（agy Neon）の指摘のうち、core・supervisor・リリース・userdir まわりの直し方です。公開しない文書です（`docs/dev/`）。テストは `test/m55.test.mjs`（Godot なし）と `test/m56.test.mjs`（実 Godot 4.7）。

## userdir（S14）

- `--data shared` が通す場所を、OS のアプリデータ全体から、Godot の `user://` の置き場だけに絞りました（`src/core/userdir-guard.js`）。macOS は `~/Library/Application Support/Godot/app_userdata`、Linux は `$XDG_DATA_HOME`（絶対パスのときだけ。無ければ `~/.local/share`）の `godot/app_userdata`、Windows は `%APPDATA%/Godot/app_userdata`。実 Godot 4.7（macOS）で、`OS.get_user_data_dir()` が `HOME` に従うこと・`XDG_DATA_HOME` を見ないこと・`custom_user_dir_name` が `Application Support/<名前>` になることを確かめています。
- `project.godot` の `[application]` に `config/use_custom_user_dir=true` と `config/custom_user_dir_name` があるときは、OS のデータ置き場の下のその 1 フォルダ（`Acme/My Game` のような 2 階層も）を足します。名前が空・絶対パス・`..` を含むときは足しません。
- 状態フォルダ（`GODRA_HOME`）の中と、その親は、`--data` / `GODRA_USERDIR_ALLOW` があっても断ります。自セッションの `dataHome(id)` の中だけが例外です。外す設定はありません（トークンや `exec.log` を、基準に吸い出させないため）。
- ほかの場所は、従来どおり `GODRA_USERDIR_ALLOW` で足せます。通常の利用（隔離データ・`--data <パス>`・`--data shared` の既定の置き場・`custom_user_dir_name`）が通ることは、実 Godot の m56 で確かめました。

## 公開物（M2・S12・S13）

- 内部の監査メモ `docs/features/audit-core.md` を `docs/dev/` に移しました（`package.json` の `files` は変えていません。`!docs/dev` で外れます）。`scripts/check-pack.mjs` は、`docs/features/audit-*` が戻ってきても止めます。ほかの `docs/features/*.md` は、すべて利用者向けです。
- `scripts/check-pack.mjs` の個人パスの検出を汎用にしました（`/Users/<名>`・`/home/<名>`・`C:\Users\<名>`。`you` `user` `runner` `example` `<…>` などの説明用の仮名は除く）。コメントからも実ユーザー名を消しました。`git ls-files` の全テキストに実ユーザー名のパスが無いことを、m55 が確かめます。
- `release.yml` の npm の更新は `npm install -g --ignore-scripts npm@11.6.2`。`action.yml` は、シナリオの前に `--` を置きます（`godra test -- -x.scenario.json` が通ることを確認済み）。
- サードパーティ Action（`chickensoft-games/setup-godot@v2`、`actions/*@v4`）のコミット SHA での固定は、ここでは行っていません（各タグが指す SHA を、外部（GitHub）で確かめる必要があるため）。やるなら、`gh api repos/<owner>/<repo>/git/ref/tags/<tag>` で SHA を取り、`uses: owner/repo@<sha> # v2` の形にします。

## supervisor・core

- **C7**: `lock.js` は、ハードリンクが使えない FS（`ENOTSUP` など）で `openSync(lockFile, 'wx', 0o600)` にフォールバックします。書き込み中の一瞬、lock が空に見えるので、できてから 3 秒以内の壊れた・空の lock は、残骸とみなさず「持ち主がいる」として扱います。`src/supervisor/main.js` は、`acquireLock`（と、その前のフォルダ作成）の例外でも、結果ファイルに構造化エラー（`ctx.fail`）を残します。
- **C8**: `src/core/gui.js` の `withLock` は、ロックに `<pid>:<乱数>` を書き、手放すとき・古いロックを奪うときは、中身が同じときだけ消します（`session.js` の `withFileLock` と同じ流儀）。作成は `linkNoReplace` で、link が使えない FS は `wx` にフォールバックします。従来の PID だけのロックも読めます。二つの実装は、待ち方と期限の意味（`withFileLock` は期限で奪う、`withLock` は期限で諦める）が違うので、共通化はしていません。
- **C9**: `godot.log` / `import.log` / `supervisor.log` は 0600 で作ります。隔離データ `dataHome` の作成は 0700。`runImport` は `spawn` の失敗（`error` イベント・同期の例外）で fd を閉じ、`IMPORT_FAILED` で断ります（以前は Promise が解決しませんでした）。
- **M1**: `savestate.js` の一時フォルダは `mkdtemp`（予測できない名前・0700）。置き換えは、元のセーブを脇へ寄せ → 新しいものを置く → 脇を消す、の順で、置けなかったときは戻します（途中で失敗しても、元のセーブは失われません）。`testkit-minimize.js` の一時ファイルは乱数つきの名前で、毎回消してから `wx` で作り、`finally` で `process.off('exit', …)` します。
- **S15**: `godra doctor` が、状態フォルダの権限が緩い（group / other に何か付いている）か、他人の所有のとき、`state perms` を警告（`WARN`、JSON は `warn: true`）します。doctor の成否（終了コード）は変えず、`stateDir()` も止めません。

## 直していないもの

- **C5**（sandbox の式）: 実 Godot 4.7 で、`1 + "a"`・`1[0]`・`[][0]`・`-"a"`・`{}["x"]`・`null + 1` などは、いずれも数 ms で `RUNTIME_ERROR` が返り、直後の式も動きます（`_cap` は残りません）。GDScript の実行時エラーは、その関数を打ち切って `null` を返すだけで、呼び出し元は続くためです。再現しないので、事前検査は足していません。回帰を m56 に入れました。
