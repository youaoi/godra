// ワークツリーごとに 1 つ。Godot を子プロセスとして持ち、CLI（UNIX ソケット）と Godot（WebSocket）を仲立ちする。
// 入口は supervise(arg)（bin/godra.js の `__supervise <パラメータのファイル>`。`godra start` と `godra egg serve` が spawn する）。
//
// p.remote があれば Egg 待ち受け（godra egg serve）: Godot は起動せず、{ host, port, token } で待ち受けて、
// 後から（何度でも）逆接続してくるブリッジをつなぎ直す。それ以外は、Godot を子プロセスとして起動する。
//
// このファイルは「起動の順序」だけを持つ。下の並び（状態の読み書きの順序と、イベントの登録順）が、起動と終了の競合を決めるので、並びを変えるときは、
// 起動・終了・つなぎ直しのテスト（test/m47.test.mjs）で確かめる。
//
// 構成（上が下を使う。下は上を import しない。上を呼ぶときは、ctx に差し込まれた関数 die / crashed / shutdown / onReady を使う）:
//   main.js          起動の順序・想定外の例外（crashed。test/m8.test.mjs が、このファイルの文面で確かめている）
//   ├ lifecycle.js   ready・停止・後始末・終了・想定外の例外・合図
//   ├ ctl-server.js  CLI と話す UNIX ソケット（コマンドの表は、ctl-handlers.js が作って渡す）
//   │ └ ctl-handlers.js  ctl のコマンドの表・bridge/ext の転送（← ext-meta.js）
//   ├ bridge-link.js Godot（Egg）からの逆接続・認証と置き換え・bridgeRequest
//   ├ remote.js      egg serve のリスナー・認証前の制限・ping（remote のときだけ）
//   ├ hang.js        心拍（UDP）・ハング検知（ローカルのときだけ）
//   ├ godot-proc.js  ローカルの Godot（データ・import・起動・見張り）
//   └ state.js / log.js / lock.js  状態（ctx）の作成と持ち主の表・記録・二重起動の lock
// 状態は ctx（state.js）に集めてある。どの変数をどのファイルが書くかは、state.js の冒頭の表を見る。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EXIT } from '../core/errors.js';
import { socketPath } from '../core/paths.js';
import { readSession } from '../core/session.js';
import { makeProofCheck, makeTokenCheck } from '../core/egg-serve.js';
import { createCtx } from './state.js';
import { appendSupervisorLog, writeTombstone } from './log.js';
import { acquireLock } from './lock.js';
import { installLifecycle, installSignalHandlers, scheduleAutoPrune } from './lifecycle.js';
import { checkGodotVersion, launchGodot, prepareGodot } from './godot-proc.js';
import { startHeartbeat } from './hang.js';
import { listenRemote, setupRemote, startPing, writeEggSession } from './remote.js';
import { attachBridge, listenLocal } from './bridge-link.js';
import { createCommands } from './ctl-handlers.js';
import { startCtlServer } from './ctl-server.js';

export async function supervise(arg) {
  // 引数は ps に見えるので、パラメータは 0600 のファイルで受け取って、読んだらすぐ消す
  const p = typeof arg === 'string' ? JSON.parse(fs.readFileSync(arg, 'utf8')) : arg;
  if (typeof arg === 'string') fs.rmSync(arg, { force: true });
  const ctx = createCtx(p);

  // --- 二重起動の確認（lock）。ここで失敗しても、結果ファイルに理由を残す（残さないと、親の CLI には原因不明の DEAD に見える）
  let locked;
  try {
    fs.mkdirSync(ctx.sdir, { recursive: true, mode: 0o700 });
    locked = acquireLock(ctx.lockFile);
  } catch (e) {
    ctx.fail(e.code ?? 'LOCK_FAILED', `セッションの lock を作れませんでした: ${e.message}`, EXIT.GAME, `状態フォルダ（${path.dirname(path.dirname(ctx.sdir))}）に書き込めるか、確かめてください`);
    process.exit(0);
  }
  if (!locked) {
    ctx.fail('ALREADY_RUNNING', `${p.name} は既に起動しています`, EXIT.CONFLICT, '再起動するには godra start --restart');
    process.exit(0);
  }

  fs.rmSync(path.join(ctx.sdir, 'last-exit.json'), { force: true });
  installLifecycle(ctx); // die / shutdown / onReady を差し込む
  const crashed = (e) => {
    // 想定外の例外。黙って落ちず、理由を残して片付ける
    appendSupervisorLog(ctx, `uncaught: ${e?.stack ?? e}\n`);
    writeTombstone(ctx, { reason: 'SUPERVISOR_ERROR', message: `supervisor で想定外のエラーが起きました: ${e?.message ?? e}`, hint: `ログ: ${path.join(ctx.sdir, 'supervisor.log')}` });
    try { if (ctx.godot && ctx.godot.exitCode === null) ctx.godot.kill('SIGKILL'); } catch { /* 無視 */ }
    ctx.die(1);
  };
  ctx.crashed = crashed; // godot-proc.js の spawn の 'error' が呼ぶ
  process.on('uncaughtException', crashed);
  process.on('unhandledRejection', crashed);
  const { remote } = ctx;

  try {
    if (!remote) await prepareGodot(ctx);

    ctx.token = remote ? remote.token : crypto.randomBytes(32).toString('hex');
    ctx.tokenOk = makeTokenCheck(ctx.token); // proto 1 の hello 用。バイト長で比べてから timingSafeEqual（多バイト文字の token で例外にならない）
    ctx.proofCheck = makeProofCheck(ctx.token); // proto 2（チャレンジ応答）用
    if (!remote) await startHeartbeat(ctx); // 生存・フレーム数の知らせ（別スレッドから UDP で届く）

    // --- Godot（remote のときは Egg）からの逆接続を受ける WebSocket
    setupRemote(ctx);
    if (remote) await listenRemote(ctx);
    else await listenLocal(ctx);
    ctx.port = remote ? ctx.httpServers[0].address().port : ctx.wss.address().port;

    attachBridge(ctx);
    if (remote) startPing(ctx);

    ctx.sock = socketPath(p.id);
    if (remote) {
      writeEggSession(ctx);
    } else {
      checkGodotVersion(ctx);
      launchGodot(ctx);
    }

    installSignalHandlers(ctx); // SIGTERM / SIGINT

    // --- CLI からの要求
    await startCtlServer(ctx, createCommands(ctx));
    if (remote) {
      // Egg を待たずに、待ち受けの開始を知らせる（つながるのは、あと）
      ctx.finish({ ok: true, session: readSession(p.id) });
      scheduleAutoPrune();
    }
  } catch (e) {
    ctx.fail(e.code ?? 'INTERNAL', e.message, e.exit ?? EXIT.GAME, e.hint);
    ctx.shuttingDown = true;
    try { ctx.godot?.kill('SIGKILL'); } catch { /* 無視 */ }
    ctx.die(0);
  }
}
