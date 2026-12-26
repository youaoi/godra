// Godot（remote のときは端末の Egg）からの逆接続: WebSocket の待ち受け（ローカル）・接続の認証と置き換え・応答の突き合わせ・コマンドの送信（bridgeRequest）。
// 依存: remote.js（認証の失敗の知らせ・接続元のアドレス）・hang.js（応答が来ないときの固まりの判定）（と core/）。
// 上へは、ctx.onReady（lifecycle.js が差し込む）を呼ぶだけ。
// 閲覧者（role:"viewer" の hello）も、認証はここ（認証前の枠・失敗の回数・5 秒のタイマーは、ブリッジと共有）。通ったものは viewer.js に渡し、ctx.bridge には触らない。
// 状態の持ち主: wss（remote でないとき）bridge ready pending nextId viewers（ctx。viewers は --viewer のときだけ）。
import { WebSocketServer } from 'ws';
import { EXIT } from '../core/errors.js';
import { retract } from '../core/inject.js';
import { procStat } from '../core/ops2-hang.js';
import { writeSession } from '../core/session.js';
import {
  AUTH_MAX_PAYLOAD, AUTH_TIMEOUT_MS, CLOSE_HELLO_TIMEOUT, CLOSE_TOO_MANY, CLOSE_UNAUTHORIZED, challengeMessage, classifyHost, closeWith, isProto2, legacyAllowed,
  newNonce, parseHello, parseHelloV2, parseHelloViewer, peerOf, raisePayloadLimit, welcomeMessage,
} from '../core/egg-serve.js';
import { declareHung, hungError, stalledMs } from './hang.js';
import { appendSupervisorLog } from './log.js';
import { localOf, noteAuthFailure } from './remote.js';
import { createViewers } from './viewer.js';

// この接続が来たリスナーの種類（classifyHost の値）。remote.js の upgrade が付ける。無ければ、接続先のアドレスから決める
const listenerKind = (req) => req.godraListener?.kind ?? classifyHost(localOf(req) ?? '');

// proto 1 の hello の形か（ev が hello で、token が文字列）。中身（トークン）が合っているかは見ない
const isProto1Shape = (msg) => msg.ev === 'hello' && typeof msg.token === 'string';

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
  if (remote?.viewer) ctx.viewers = createViewers(ctx); // 閲覧者（godra egg serve --viewer）。無効なら null のまま（role:"viewer" の hello は 4401 で断る）
  wss.on('connection', (ws, req) => {
    let authed = false;
    let viewer = false; // 閲覧者として認証が通った接続（ブリッジの処理は、いっさい通さない）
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
    const refuse = (code, why) => {
      if (!refused && !authed && remote) {
        ctx.limiter.fail(addr);
        if (code) noteAuthFailure(ctx, addr, code, why);
      }
      refused = true;
      if (remote && code && !authed) closeWith(ws, code);
      else ws.terminate();
    };
    // 5 秒以内に認証しないものは閉じる
    const authTimer = setTimeout(() => { if (!authed) refuse(CLOSE_HELLO_TIMEOUT); }, AUTH_TIMEOUT_MS);
    ws.on('close', () => { clearTimeout(authTimer); leavePreAuth(); });
    // proto 2（チャレンジ応答）: 接続のたびに新しい nonce を送る。proto 1 の旧ブリッジは、未知の ev（id が無いもの）を無視するだけ。
    // 認証前は、challenge の中身（nonce）以外を、相手に何も返さない。nonce は接続ごとの値で、ログ・session.json・close の理由には書かない
    const nonce = remote ? newNonce() : null;
    // 閲覧者を受けるときだけ、challenge に caps: ["viewer"] を付ける（無効のときは、今までと同じキー）
    if (remote) ws.send(challengeMessage(nonce, ctx.viewers ? ['viewer'] : undefined), () => {});
    // maxPayload を超えた、壊れたフレームなど。'error' に listener が無いと supervisor ごと落ちる
    ws.on('error', () => refuse());
    ws.on('pong', () => { ws.alive = true; });
    ws.on('message', (data) => {
      if (refused && !authed) return; // close フレームを送ったあとに来たものは読まない（数え直さない）
      if (viewer) return; // 閲覧者のメッセージは viewer.js が読む。ready や、ブリッジへの要求の返事として扱わない
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { if (!authed) refuse(CLOSE_UNAUTHORIZED); return; }
      if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) { if (!authed) refuse(CLOSE_UNAUTHORIZED); return; }
      if (!authed) {
        // 認証が通ったあとの共通の処理（置き換え・session.json）。hello は表示用の値だけ（トークン・proof は入れない）
        const establish = (hello) => {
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
            rejectPending(ctx, 'Egg の接続が新しい接続に切り替わりました。もう一度実行してください');
          }
          ctx.ready = false; // この接続の ready を待つ
          writeSession(p.id, { hello: { godot: hello.godot, headless: hello.headless, proto: hello.proto }, ...(remote ? { status: 'connecting', via: localOf(req) } : {}) });
        };
        if (remote && isProto2(msg) && msg.role !== undefined) {
          // 閲覧者（role:"viewer"）。ブリッジとは別扱い: establish() は呼ばない（ctx.bridge の置き換えも、session.json の変更もしない）。
          // 閲覧者を受けない設定、role が viewer 以外、proof（ラベルは viewer 用）が違うときは、ふつうの認証の失敗（4401。数える）
          const hv = ctx.viewers && msg.role === 'viewer' ? parseHelloViewer(msg) : null;
          if (hv && ctx.proofCheck.verifyViewer(nonce, hv.cnonce, hv.proof)) {
            authed = true;
            viewer = true;
            clearTimeout(authTimer);
            leavePreAuth();
            ctx.viewers.accept(ws, ctx.proofCheck.viewerWelcomeProof(nonce, hv.cnonce)); // 上限なら、welcome のあとに viewer_busy で閉じる
          } else {
            refuse(CLOSE_UNAUTHORIZED);
          }
          return;
        }
        if (remote && isProto2(msg)) {
          // proto 2: トークンは送られてこない。proof（HMAC）を、この接続の nonce と cnonce で検証する。トークンが載っていれば、平文で送るブリッジなので拒否する
          const hello2 = parseHelloV2(msg);
          if (hello2 && ctx.proofCheck.verifyClient(nonce, hello2.cnonce, hello2.proof)) {
            // 先に welcome（サーバーもトークンを知っているという証明）を返す。そのあと、既存の確立の処理（ready を待つ）
            ws.send(welcomeMessage(ctx.proofCheck.welcomeProof(nonce, hello2.cnonce)), () => {});
            establish(hello2);
          } else {
            refuse(CLOSE_UNAUTHORIZED);
          }
          return;
        }
        // proto 1（トークンを平文で送る旧方式）。remote では、リスナーの種類で受けるか決める。受けないものは、hello の中身は見ずに断る。
        // ただし、proto 1 の形（ev が hello で、token が文字列）でないものは、旧方式のブリッジではない（トークンを知らない相手の、任意の JSON）。
        // 'legacy'（--legacy-auth の案内を出す断り方）にせず、ふつうの認証の失敗にする
        if (remote && msg.role !== undefined) { refuse(CLOSE_UNAUTHORIZED); return; } // proto 1（トークンを送る旧方式）に role は無い。混ぜたものは断る
        if (remote && !legacyAllowed(listenerKind(req), remote.legacyAuth)) { refuse(CLOSE_UNAUTHORIZED, isProto1Shape(msg) ? 'legacy' : undefined); return; }
        const hello = parseHello(msg);
        if (hello && ctx.tokenOk(hello.token) && (remote || !ctx.bridge)) {
          establish(hello);
          if (remote) ctx.legacyWarn();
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
      return reject(Object.assign(new Error(waiting ? 'Egg が接続していません（待ち受け中）' : 'Egg は接続しましたが、まだ準備中です（ready を待っています）'), {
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
