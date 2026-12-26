// supervisor の状態（ctx）の作成。依存の一番下（core/ の外の兄弟は読まない）。
//
// supervisor の状態は、1 つのプロセスの 1 つの ctx オブジェクトに集めてある（以前は supervise() のクロージャの変数だった）。
// 持ち主（書き込む側）は、下の表のとおり。読むのは、どのファイルでもよい。表に無いファイルが書くときは、先に表を直す。
//
//   不変（createCtx が決める）: p remote sdir lockFile journalFile resultFile logFile stackFile
//   結果ファイル:      finished（finish が書く）。finish / fail はこのファイルが持つ（start / egg serve は、結果ファイルが現れた瞬間に読む）
//   main.js:           token tokenOk proofCheck sock port（port は listen のあと）
//   godot-proc.js:     godotPath env godot startTimer
//   hang.js:           udp hbPort hb hung hangPromise hangTimer stacks（stacks は createCtx が作る）
//   remote.js:         limiter notifier preAuth legacyWarn listenOn httpServers pingTimer wss（remote のとき）
//   bridge-link.js:    wss（remote でないとき）bridge ready pending nextId viewers（remote のとき。--viewer のときだけ。閲覧者の接続は viewer.js が持つ）
//   ctl-server.js:     ctl lastActivity（ping 以外の要求のたび）
//   ctl-handlers.js:   lastCmd recordOnExit draining（stop）
//   lifecycle.js:      shutdownPromise ttlTimer rotateTimer recordOnExit ready lastActivity（onReady）shuttingDown
//                      shuttingDown は hang.js（ハングの確定）・godot-proc.js（起動のタイムアウト）・main.js（起動の失敗）も立てる
//   上から差し込まれる関数（下のファイルが、上を import せずに呼ぶための口）:
//                      die(code) shutdown() onReady(msg)（lifecycle.js の installLifecycle が入れる）  crashed(e)（main.js が入れる）
//
// 状態の読み書きの順序と、イベントの登録順は、main.js の supervise() の並びが決める（並びを変えると、起動と終了の競合が変わる）。
import path from 'node:path';
import { sessionDir } from '../core/paths.js';
import { writeJsonAtomic } from '../core/session.js';
import { nativeStack, stallSampler } from '../core/ops2-hang.js';

export function createCtx(p) {
  const sdir = sessionDir(p.id);
  const stackFile = path.join(sdir, 'native-stack.txt');
  const ctx = {
    p,
    remote: p.remote ?? null, // あれば Egg 待ち受け（godra egg serve）: Godot は起動せず、{ host, port, token } で待ち受ける
    sdir,
    lockFile: path.join(sdir, 'lock'),
    journalFile: path.join(sdir, 'journal.json'),
    resultFile: path.join(sdir, `result-${p.nonce}.json`),
    logFile: path.join(sdir, 'godot.log'),
    stackFile,

    finished: false,
    godotPath: null,
    env: null,
    godot: null,
    bridge: null,
    ready: false,
    shuttingDown: false,
    wss: null,
    httpServers: [], // remote のとき、ws の下の HTTP サーバ（待ち受けるアドレスごとに 1 つ。認証前の接続を絞るため、自前で持つ。ws は 1 つを共有する）
    pingTimer: null,
    startTimer: null,
    ctl: null,
    sock: null,
    nextId: 1,
    pending: new Map(),
    udp: null,
    hb: { frames: -1, changedAt: Date.now(), beatAt: 0 },
    hung: null,
    hangPromise: null,
    shutdownPromise: null,
    draining: false,
    hangTimer: null,
    lastCmd: null,
    lastActivity: Date.now(),
    ttlTimer: null,
    recordOnExit: false, // 正常に stop されたときだけ、シナリオの実行時間を記録する
    rotateTimer: null,
    token: null,
    tokenOk: null,
    proofCheck: null, // remote のとき: proto 2（チャレンジ応答）の proof の検証と welcome の proof
    legacyWarn: null, // remote のとき: proto 1 を受けた警告（起動中 1 回だけ）
    hbPort: null,
    limiter: null,
    notifier: null,
    preAuth: null,
    viewers: null, // remote のとき: 閲覧者（viewer）の受け入れ（godra egg serve --viewer のときだけ。viewer.js）
    listenOn: [],
    port: null,
    // 上から差し込まれる（lifecycle.js の installLifecycle）
    die: null,
    crashed: null,
    shutdown: null,
    onReady: null,
  };
  ctx.stacks = stallSampler(stackFile, () => nativeStack(ctx.godot?.pid)); // 「止まり」は hb.changedAt で見分ける

  // 結果ファイル: start は、ファイルが現れた瞬間に読む。最初の 1 回だけ書く
  ctx.finish = (obj) => {
    if (ctx.finished) return;
    ctx.finished = true;
    writeJsonAtomic(ctx.resultFile, obj);
  };
  ctx.fail = (code, message, exit, hint) => ctx.finish({ ok: false, error: { code, message, exit, hint } });
  return ctx;
}
