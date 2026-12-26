// supervisor の始まりと終わり: ready になったとき（onReady）・停止（shutdown）・後始末（cleanup）・終了（die）・終了の合図（SIGTERM / SIGINT）。
// 想定外の例外（crashed）は、最後の砦なので main.js が持つ（ここの die を呼ぶ）。
// 依存: bridge-link.js（quit を送る）・godot-proc.js（Godot の終わりを待つ）・hang.js（ハング検知の開始）・log.js（と core/）。
// 下のファイルが上のこのファイルを呼ぶときは、installLifecycle が ctx に差し込む関数（ctx.die / ctx.shutdown / ctx.onReady）を使う。
// 状態の持ち主: shutdownPromise ttlTimer rotateTimer（ctx）。ready・lastActivity・shuttingDown・recordOnExit も、ここ（onReady / shutdown / 合図）で書く（state.js の表を参照）。
// cleanup の順序（タイマー → GUI のリース → UDP → ctl → ws の接続と待ち受け → ソケットのファイル → 注入したものの回収 → session.json → lock）は、変えない。
import fs from 'node:fs';
import path from 'node:path';
import { retract } from '../core/inject.js';
import { writeSession } from '../core/session.js';
import { markReady, release } from '../core/gui.js';
import { autoPrune } from '../core/ops2-prune.js';
import { bridgeRequest } from './bridge-link.js';
import { godotExited } from './godot-proc.js';
import { startHangWatch } from './hang.js';
import { startLogRotation, writeTombstone } from './log.js';

// 取り除いたあとの整理（古いセッションの掃除）。失敗しても、止めない
export function scheduleAutoPrune() {
  setImmediate(() => { try { autoPrune(); } catch (e) { process.stderr.write(`auto clean: ${e.message}\n`); } });
}

function cleanup(ctx) {
  const { p, journalFile, lockFile, sdir } = ctx;
  clearInterval(ctx.hangTimer);
  clearInterval(ctx.ttlTimer);
  clearInterval(ctx.rotateTimer);
  clearInterval(ctx.pingTimer);
  if (p.gui) { try { release(p.id, { record: ctx.recordOnExit && !ctx.hung }); } catch { /* 無視 */ } }
  try { ctx.udp?.close(); } catch { /* 無視 */ }
  try { ctx.ctl?.close(); } catch { /* 無視 */ }
  try { ctx.viewers?.close(); } catch { /* 無視 */ } // 閲覧者の接続と、ほかのセッションへの ctl の接続
  try { for (const c of ctx.wss?.clients ?? []) c.terminate(); } catch { /* 無視 */ }
  try { ctx.wss?.close(); } catch { /* 無視 */ }
  for (const h of ctx.httpServers) { try { h.close(); } catch { /* 無視 */ } }
  if (ctx.sock) fs.rmSync(ctx.sock, { force: true });
  retract(journalFile);
  fs.rmSync(path.join(sdir, 'session.json'), { force: true });
  fs.rmSync(lockFile, { force: true });
}

// die / shutdown / onReady を ctx に差し込む
export function installLifecycle(ctx) {
  const { p, remote } = ctx;
  const die = (code = 0) => {
    cleanup(ctx);
    process.exit(code);
  };

  async function doShutdown() {
    ctx.shuttingDown = true;
    if (remote) return; // Egg のゲームは終わらせない（quit を送ると Egg が落ちる）。接続は cleanup が閉じる
    const exited = godotExited(ctx);
    try { await bridgeRequest(ctx, 'quit', {}, 2000); } catch { /* 無視 */ }
    const t1 = setTimeout(() => ctx.godot.kill('SIGTERM'), 3000);
    const t2 = setTimeout(() => ctx.godot.kill('SIGKILL'), 6000);
    await exited;
    clearTimeout(t1);
    clearTimeout(t2);
  }
  const shutdown = () => {
    if (ctx.hangPromise) return ctx.hangPromise; // 固まりの確定が、停止まで行う
    ctx.shutdownPromise ??= doShutdown();
    return ctx.shutdownPromise;
  };

  const onReady = (msg) => {
    if (ctx.ready) return;
    ctx.ready = true;
    const scene = typeof msg.scene === 'string' ? msg.scene.slice(0, 512) : ''; // ブリッジの値は信頼しない
    if (remote) {
      // つなぎ直すたびに来る。最初の 1 回だけの後始末（タイマー）は要らない
      writeSession(p.id, { status: 'ready', scene, connectedAt: new Date().toISOString() });
      return;
    }
    clearTimeout(ctx.startTimer);
    startHangWatch(ctx);
    ctx.lastActivity = Date.now();
    if (p.ttlMs > 0) {
      ctx.ttlTimer = setInterval(() => {
        if (Date.now() - ctx.lastActivity < p.ttlMs) return;
        clearInterval(ctx.ttlTimer);
        writeTombstone(ctx, { reason: 'IDLE_TTL', message: `${Math.round(p.ttlMs / 1000)} 秒間、操作が無かったので自動で止めました`, hint: 'godra start（--ttl 0 で自動停止なし）' });
        shutdown().then(() => die(0)); // 放置された時間はシナリオの実績にしない
      }, Math.min(1000, Math.max(100, p.ttlMs / 4)));
    }
    if (p.gui) markReady(p.id);
    const s = writeSession(p.id, { status: 'ready', scene });
    ctx.finish({ ok: true, session: s });
    startLogRotation(ctx);
    scheduleAutoPrune();
  };

  ctx.die = die;
  ctx.shutdown = shutdown;
  ctx.onReady = onReady;
}

// 終了の合図（godra stop は ctl の stop。こちらは、kill や Ctrl-C）。シナリオの実行時間を記録する
export function installSignalHandlers(ctx) {
  const stop = () => { ctx.recordOnExit = true; ctx.shutdown().then(() => ctx.die(0)); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
