// Godot（remote のときは iPhone の Egg）からの逆接続: WebSocket の待ち受け（ローカル）・接続の認証と置き換え・応答の突き合わせ・コマンドの送信（bridgeRequest）。
// 依存: remote.js（認証の失敗の知らせ・接続元のアドレス）・hang.js（応答が来ないときの固まりの判定）（と core/）。
// 上へは、ctx.onReady（lifecycle.js が差し込む）を呼ぶだけ。
// 状態の持ち主: wss（remote でないとき）bridge ready pending nextId（ctx）。
import { WebSocketServer } from 'ws';
import { EXIT } from '../core/errors.js';
import { retract } from '../core/inject.js';
import { procStat } from '../core/ops2-hang.js';
import { writeSession } from '../core/session.js';
import {
  AUTH_MAX_PAYLOAD, AUTH_TIMEOUT_MS, CLOSE_HELLO_TIMEOUT, CLOSE_TOO_MANY, CLOSE_UNAUTHORIZED, closeWith, parseHello, peerOf, raisePayloadLimit,
} from '../core/egg-serve.js';
import { declareHung, hungError, stalledMs } from './hang.js';
import { appendSupervisorLog } from './log.js';
import { localOf, noteAuthFailure } from './remote.js';

// ローカル: Godot（ブリッジ）が逆接続する 127.0.0.1 の WebSocket
export async function listenLocal(ctx) {
  ctx.wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: AUTH_MAX_PAYLOAD });
  await new Promise((r) => ctx.wss.once('listening', r));
}

// 返事を待っているコマンドを、タイムアウトを待たずに失敗させる
export function rejectPending(ctx, message) {
  for (const [, w] of ctx.pending) { clearTimeout(w.timer); w.reject(Object.assign(new Error(message), { code: 'DEAD', exit: EXIT.DEAD })); }
  ctx.pending.clear();
}

export function attachBridge(ctx) {
  const { p, remote, wss, pending } = ctx;
  wss.on('connection', (ws, req) => {
    let authed = false;
    const addr = remote ? peerOf(req) : '';
    const leavePreAuth = () => { req.socket?.godraLeavePreAuth?.(); }; // 認証が通ったら、枠を返す（何度呼んでもよい）
    if (remote) {
      // 逆接続は、つなぎ直しで何度も来る。拒否中の相手だけ断る（認証前の接続の数は、TCP の接続のときに絞ってある）
      if (ctx.limiter.blocked(addr)) { ws.on('error', () => {}); ws.on('message', () => {}); closeWith(ws, CLOSE_TOO_MANY); return; } // 拒否中の相手には、理由（コード）だけ返す
    } else if (ctx.bridge || wss.clients.size > 8) {
      // 逆接続は 1 本だけ。認証済みのあとに来たものは閉じる
      ws.terminate();
      return;
    }
    // 認証の失敗。remote では、数えて、続く相手を拒否する。1 つの接続は 1 回だけ数える。
    // remote では、close フレームにコード（4401 / 4408）を付けて閉じる（理由はコードごとに固定。トークンのヒントは返さない）。
    // 通常のセッション（remote でない）と、サイズ超過・壊れたフレームは、今までどおり黙って切る
    let refused = false;
    const refuse = (code) => {
      if (!refused && !authed && remote) {
        ctx.limiter.fail(addr);
        if (code) noteAuthFailure(ctx, addr, code);
      }
      refused = true;
      if (remote && code && !authed) closeWith(ws, code);
      else ws.terminate();
    };
    // 5 秒以内に認証しないものは閉じる
    const authTimer = setTimeout(() => { if (!authed) refuse(CLOSE_HELLO_TIMEOUT); }, AUTH_TIMEOUT_MS);
    ws.on('close', () => { clearTimeout(authTimer); leavePreAuth(); });
    // maxPayload を超えた、壊れたフレームなど。'error' に listener が無いと supervisor ごと落ちる
    ws.on('error', () => refuse());
    ws.on('pong', () => { ws.alive = true; });
    ws.on('message', (data) => {
      if (refused && !authed) return; // close フレームを送ったあとに来たものは読まない（数え直さない）
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { if (!authed) refuse(CLOSE_UNAUTHORIZED); return; }
      if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) { if (!authed) refuse(CLOSE_UNAUTHORIZED); return; }
      if (!authed) {
        const hello = parseHello(msg);
        if (hello && ctx.tokenOk(hello.token) && (remote || !ctx.bridge)) {
          authed = true;
          clearTimeout(authTimer);
          leavePreAuth();
          if (remote && !raisePayloadLimit(ws)) {
            // 大きな応答（state など）を受けられない。黙って壊さず、残しておく
            appendSupervisorLog(ctx, 'warning: ws の maxPayload を広げられませんでした（4KB を超える応答は受けられません）\n');
          }
          ws.alive = true;
          const old = ctx.bridge;
          ctx.bridge = ws;
          retract(ctx.journalFile); // もう読み込み済み。置いたものはすぐ消す
          if (old) {
            // つなぎ直し: 古い接続が切れたことに、まだ気づいていなくても、正しい新しい接続を優先する
            old.terminate();
            rejectPending(ctx, 'iPhone の接続が新しい接続に切り替わりました。もう一度実行してください');
          }
          ctx.ready = false; // この接続の ready を待つ
          writeSession(p.id, { hello: { godot: hello.godot, headless: hello.headless, proto: hello.proto }, ...(remote ? { status: 'connecting', via: localOf(req) } : {}) });
        } else {
          refuse(CLOSE_UNAUTHORIZED);
        }
        return;
      }
      if (msg.ev === 'ready') {
        ctx.onReady(msg);
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        // 返事の中身は信頼しない。コードは短い文字列だけにする
        const code = typeof msg.error?.code === 'string' ? msg.error.code.slice(0, 64) : undefined;
        const text = typeof msg.error?.message === 'string' ? msg.error.message : 'ゲームがエラーを返しました';
        const hint = typeof msg.error?.hint === 'string' ? msg.error.hint : undefined;
        msg.ok ? resolve(msg.result) : reject(Object.assign(new Error(text), { code, hint, exit: EXIT.GAME }));
      }
    });
    ws.on('close', () => {
      if (ws !== ctx.bridge) return;
      ctx.bridge = null;
      if (ctx.hangPromise || ctx.shuttingDown) return; // 固まりの確定・停止の途中は、それぞれが後始末する
      rejectPending(ctx, 'ゲームとの接続が切れました');
      if (remote) {
        ctx.ready = false;
        writeSession(p.id, { status: 'waiting', via: null }); // 終わらずに、つなぎ直しを待つ
      }
    });
  });
}

export function bridgeRequest(ctx, cmd, args = {}, timeoutMs = 10_000) {
  const { p, remote, pending } = ctx;
  return new Promise((resolve, reject) => {
    if (ctx.hangPromise) { ctx.hangPromise.then(() => reject(hungError(ctx))); return; }
    if (remote && (!ctx.bridge || ctx.bridge.readyState !== 1 || !ctx.ready)) { // 1 = OPEN（閉じかけの接続には送らない）
      const waiting = !ctx.bridge || ctx.bridge.readyState !== 1;
      return reject(Object.assign(new Error(waiting ? 'iPhone が接続していません（待ち受け中）' : 'iPhone は接続しましたが、まだ準備中です（ready を待っています）'), {
        code: 'NOT_CONNECTED', exit: EXIT.DEAD,
        hint: waiting ? `Egg を開いて、接続先 ws://${ctx.listenOn[0].host}:${ctx.port} とトークンを設定してください。GODRA_KEEP_ALIVE=1 なら、つなぎ直します` : 'しばらく待ってからやり直してください',
      }));
    }
    if (!ctx.bridge) return reject(Object.assign(new Error('ゲームに接続していません'), { code: 'DEAD', exit: EXIT.DEAD }));
    const id = ctx.nextId++;
    const timer = setTimeout(async () => {
      pending.delete(id);
      if (p.hangAfterMs > 0 && stalledMs(ctx) >= p.hangAfterMs - 500) { // 判定の周期（500ms）ぶん早める
        await declareHung(ctx);
        return reject(hungError(ctx));
      }
      // SIGSTOP やデバッガで止められていると、心拍も届かないので HUNG にはならない。理由を添える
      const hint = ctx.godot && procStat(ctx.godot.pid)?.stopped ? `Godot（pid ${ctx.godot.pid}）は停止しています（SIGSTOP やデバッガ）。kill -CONT ${ctx.godot.pid} で再開できます` : undefined;
      reject(Object.assign(new Error(`${cmd} が ${timeoutMs}ms 以内に返りませんでした`), { code: 'TIMEOUT', exit: EXIT.TIMEOUT, hint }));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ctx.bridge.send(JSON.stringify({ id, cmd, args }));
  });
}
