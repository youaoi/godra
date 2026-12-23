# worktree と並列

複数の worktree で、同時に Godot を動かすための機能です。どれも、指定しなければ今までと同じ動きです。

## `godra ps`

```bash
godra ps                     # id 名前 mode 状態 経過 branch@commit cpu mem ラベル シーン
godra ps --label owner=alice # ラベルで絞る（--label owner なら、キーがあるもの。複数指定はすべて満たすもの）
godra ps --json
```

`--json` の各行は、これまでの項目（`id` `name` `mode` `status` `startedAt` `project` `pid` `godotPid`）に、次を足しています。

| 項目 | 内容 |
|---|---|
| `branch` / `commit` | いまの worktree のブランチと短いコミット（detached HEAD なら `branch` は null） |
| `startCommit` | 起動したときのコミット。`commit` と違えば、古いコードで動いています |
| `uptimeMs` | 起動からの時間 |
| `cpu` / `memBytes` | Godot のプロセスの CPU 使用率（%）と常駐メモリ。`ps` の値で、CPU は macOS では直近の平均、Linux では起動からの平均です |
| `labels` | ラベル |
| `scene` | 起動時のシーン |

## ラベルと名前

```bash
godra start --label owner=alice --label task=42
godra label owner=bob --rm task   # 付け替え・削除
godra label                       # 表示
godra start --name checkout-fix   # -s で指す名前を変える（既定はフォルダ名）
```

ラベルは `<状態ディレクトリ>/sessions/<id>/labels.json` に置き、`stop` や再起動をまたいで残ります。`clean --all` と `worktree rm` で消えます。`--name` は、その起動にだけ効きます。

## `.godot/` のインポートキャッシュの共有

```bash
godra start --share-cache ../game        # 元の worktree（の根か、プロジェクトのフォルダ）
```

起動先に `.godot/` が無いときだけ、元の `.godot/` を複製し、続けて `--import` で差分を取り込みます（`--import never` なら複製だけ）。既にあるときは何もしません（上書きしません）。テクスチャ 200 枚のプロジェクトの例では、初回の `start` が約 10〜11 秒から約 4.3 秒になりました（macOS、Godot 4.7）。

方式は、**複製**です。

- symlink や読み取り専用の共有は使いません。Godot は起動や import で `.godot/` に書き込むので、共有すると、片方のブランチの import が、もう片方を壊します。
- macOS は APFS の clone（`cp -c`）です。瞬時で、書き換えた分だけ容量が増えます。Node の `fs.cp` は macOS では clone にならないので、`cp` を呼びます。APFS 以外では通常のコピーになります。
- Linux は、reflink が使えれば reflink、だめなら通常のコピーです（未検証）。
- 一時フォルダに複製してから名前を変えるので、途中の状態が `.godot/` として見えることはありません。`.godot/` の中の symlink は持ち込みません。
- 元の worktree が import の途中でも壊れないように、複製のあとに必ず import します。Godot は内容（md5）が合わないものを作り直します。

`.import` と `.uid` をコミットしていないプロジェクトでは、新しい worktree で作り直されて、import し直しになることがあります。

## `godra worktree new` / `rm`

```bash
godra worktree new feat/x                  # git worktree add → .godot/ の複製 → start
godra worktree new feat/x --base main --gui --label task=42 -- --my-game-arg
godra worktree new feat/x --no-start       # 作って、キャッシュの用意まで
godra worktree rm feat/x                   # セッションを止めて worktree を消す
```

- 置き場所は `<主 worktree の隣>/<リポジトリ名>-worktrees/<ブランチ名>`（`/` は `-`）です。`--path <dir>` で直接指定するか、`GODRA_WORKTREE_DIR`（`config.json` の `worktree.dir`）で `<dir>/<リポジトリ名>/<ブランチ名>` にできます。
- プロジェクトの直下には作れません。下の階層（`.worktrees/x` など）に作るときは、元のプロジェクトが読み込まないように `.gdignore` を置きます。
- ブランチが無ければ `--base`（既定 `HEAD`）から作ります。リモートにだけあるブランチは、追跡ブランチを作ります。
- キャッシュは、いまの worktree から複製します（`--share-cache <元>` で変更、`--no-share-cache` で省略）。
- `start` のオプション（`--gui` `--scene` `--frozen` `--wait` `--label` など）は、そのまま渡せます。
- プロジェクトがリポジトリのサブフォルダにあるときは、セッションの名前をブランチ名にします（どの worktree もフォルダ名が同じになるため）。
- 起動に失敗しても、worktree は残します（エラーに場所と消し方を出します）。

`rm` は、安全側に倒しています。

- 未コミットの変更（未追跡のファイルを含む）があれば、`--force` なしでは消しません（`DIRTY`、exit 7）。断るときは、セッションも止めません。Godot が作った未追跡の `.uid` も、変更に数えます。
- ただし、未追跡の `.godot/` だけなら、作り直せるキャッシュなので、そのまま消します。
- **git が無視しているファイル（`.env` など）は、worktree と一緒に消えます。**
- ブランチは残します。ユーザーデータ（`<状態ディレクトリ>/data/<id>`）も残します。
- 主 worktree と、ロックされた worktree は消しません。

## 上限と待ち行列

| 環境変数（`config.json`） | 内容（既定は 0 = 無制限） |
|---|---|
| `GODRA_MAX_SESSIONS`（`limits.maxSessions`） | 同時に動かすセッション数 |
| `GODRA_MAX_CPU`（`limits.maxCpu`） | 動いている Godot の CPU 使用率の合計（%。コア 1 つで 100） |
| `GODRA_MAX_MEMORY`（`limits.maxMemory`） | 動いている Godot の常駐メモリの合計（`4G` `512M`） |
| `GODRA_QUEUE_TIMEOUT`（`limits.wait`） | 待つ時間（既定 10m。`start --wait <時間>` が優先） |

上限に当たった `start` は、待ち行列に入り、空いた順（先着順）に起動します。時間内に空かなければ `LIMIT`（exit 7）です。`godra limits` で、上限・使用量・待ちを見られます。

- 数えるのは、同じ `GODRA_HOME` のセッションです。`godra test --jobs` は、ジョブごとに別の `GODRA_HOME` なので、対象外です。
- CPU とメモリは、**起動を受け付けるかどうか**の判定です。動いている Godot は絞りません。これらを指定したときは、起動は 1 件ずつになります。1 件も動いていなければ、上限が小さくても起動します。
- `--restart` は、自分の枠を使い直すので、待ち行列の順番を飛ばします。ただし、他が上限を超えていれば、止めたあとに待つことになります。

## GUI の複数同時

```bash
GODRA_MAX_GUI=4 godra start --gui        # 既定は 1（今までどおり）
```

- `GODRA_MAX_GUI`（`gui.max`、1〜16）の数だけ、GUI を同時に貸します。埋まっていれば、これまでと同じく `GUI_BUSY`・`--wait`・想定時間を過ぎた貸出を奪う、の順です。
- 2 以上のときは、画面を格子に区切り、貸出の枠ごとに位置を決めます。`--resolution` を省くと、重ならない大きさ（最大 960x540）になります。大きい `--resolution` を指定すると、重なることがある旨を出します。
- 画面の大きさは godra からは分からないので、`GODRA_GUI_SCREEN`（`gui.screen`、既定 `1920x1080`）を使います。
- `godra gui ls --json` は、`lease`（先頭。互換のため）に加えて、`leases` と `max` を返します。
- 同じ状態ディレクトリを使う人は、同じ `GODRA_MAX_GUI` にしてください（値が違うと、各自の値で判定します）。

## MCP

`godra_sessions`（`ps`、ラベルで絞れる）、`godra_label`、`godra_limits`、`godra_worktree_new`。`godra_worktree_rm` は破壊的なので、`GODRA_MCP_ALLOW_EXEC=1` のときだけ公開します。`godra_worktree_new` は、それ以外のとき `--no-exec` で起動します。
