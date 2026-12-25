// ワークツリーごとに 1 つ。Godot を子プロセスとして持ち、CLI（UNIX ソケット）と Godot（WebSocket）を仲立ちする。
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import dgram from 'node:dgram';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { spawn, execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { EXIT } from '../core/errors.js';
import { dataHome, packageRoot, sessionDir, socketPath } from '../core/paths.js';
import { findGodot, isolatedEnv, runImport, startTimeOf } from '../core/godot.js';
import { inject, retract } from '../core/inject.js';
import { isAlive, readSession, writeJsonAtomic, writeSession } from '../core/session.js';
import { markReady, release } from '../core/gui.js';
import { autoPrune, rotateLog } from '../core/ops2-prune.js';
import { nativeStack, procStat, stallSampler } from '../core/ops2-hang.js';
import {
  AUTH_MAX_PAYLOAD, AUTH_TIMEOUT_MS, CLOSE_HELLO_TIMEOUT, CLOSE_TOO_MANY, CLOSE_UNAUTHORIZED, MAX_PRE_AUTH, MAX_PRE_AUTH_PER_IP, PRE_AUTH_MAX_PAYLOAD,
  addrOfSocket, closeWith, createLimiter, createNotifier, createPreAuthTracker, makeTokenCheck, parseHello, peerLabel, peerOf, raisePayloadLimit,
} from '../core/egg-serve.js';
import { checkUserDir } from '../core/userdir-guard.js';
import { execLogArgs } from '../core/egg-call.js';

// p.remote があれば iPhone 待ち受け（godra egg serve）: Godot は起動せず、{ host, port, token } で待ち受けて、
// 後から（何度でも）逆接続してくるブリッジをつなぎ直す。それ以外は、Godot を子プロセスとして起動する
export async function supervise(arg) {
  // 引数は ps に見えるので、パラメータは 0600 のファイルで受け取って、読んだらすぐ消す
  const p = typeof arg === 'string' ? JSON.parse(fs.readFileSync(arg, 'utf8')) : arg;
  if (typeof arg === 'string') fs.rmSync(arg, { force: true });
  const sdir = sessionDir(p.id);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(sdir, 'lock');
  const journalFile = path.join(sdir, 'journal.json');
  const resultFile = path.join(sdir, `result-${p.nonce}.json`);
  const logFile = path.join(sdir, 'godot.log');

  let finished = false;
  const finish = (obj) => {
    if (finished) return;
    finished = true;
    writeJsonAtomic(resultFile, obj); // start は、ファイルが現れた瞬間に読む
  };
  const fail = (code, message, exit, hint) => finish({ ok: false, error: { code, message, exit, hint } });

  // --- 二重起動の確認（lock）
  if (!acquireLock(lockFile)) {
    fail('ALREADY_RUNNING', `${p.name} は既に起動しています`, EXIT.CONFLICT, '再起動するには godra start --restart');
    process.exit(0);
  }

  fs.rmSync(path.join(sdir, 'last-exit.json'), { force: true });
  const remote = p.remote ?? null;
  let godot = null;
  let bridge = null;
  let ready = false;
  let shuttingDown = false;
  let wss = null;
  const httpServers = []; // remote のとき、ws の下の HTTP サーバ（待ち受けるアドレスごとに 1 つ。認証前の接続を絞るため、自前で持つ。ws は 1 つを共有する）
  let pingTimer = null;
  let startTimer = null;
  let ctl = null;
  let sock = null;
  let nextId = 1;
  const pending = new Map();
  let udp = null;
  let hb = { frames: -1, changedAt: Date.now(), beatAt: 0 };
  let hung = null;
  let hangPromise = null;
  let shutdownPromise = null;
  let draining = false;
  let hangTimer = null;
  let lastCmd = null;
  let lastActivity = Date.now();
  let ttlTimer = null;
  let recordOnExit = false; // 正常に stop されたときだけ、シナリオの実行時間を記録する
  let rotateTimer = null;
  const stackFile = path.join(sdir, 'native-stack.txt');
  const stacks = stallSampler(stackFile, () => nativeStack(godot?.pid)); // 「止まり」は hb.changedAt で見分ける

  // exec.log は 0600。大きくなりすぎたら 1 世代だけ残して入れ替える
  const execLog = (line) => {
    const f = path.join(sdir, 'exec.log');
    try { if (fs.statSync(f).size > 5 * 1024 * 1024) fs.renameSync(f, `${f}.1`); } catch { /* まだ無い */ }
    fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  };
  const writeTombstone = (obj) => {
    try { writeJsonAtomic(path.join(sdir, 'last-exit.json'), { ...obj, at: new Date().toISOString() }); } catch { /* 無視 */ }
  };
  const cleanup = () => {
    clearInterval(hangTimer);
    clearInterval(ttlTimer);
    clearInterval(rotateTimer);
    clearInterval(pingTimer);
    if (p.gui) { try { release(p.id, { record: recordOnExit && !hung }); } catch { /* 無視 */ } }
    try { udp?.close(); } catch { /* 無視 */ }
    try { ctl?.close(); } catch { /* 無視 */ }
    try { for (const c of wss?.clients ?? []) c.terminate(); } catch { /* 無視 */ }
    try { wss?.close(); } catch { /* 無視 */ }
    for (const h of httpServers) { try { h.close(); } catch { /* 無視 */ } }
    if (sock) fs.rmSync(sock, { force: true });
    retract(journalFile);
    fs.rmSync(path.join(sdir, 'session.json'), { force: true });
    fs.rmSync(lockFile, { force: true });
  };
  const crashed = (e) => {
    // 想定外の例外。黙って落ちず、理由を残して片付ける
    try { fs.appendFileSync(path.join(sdir, 'supervisor.log'), `uncaught: ${e?.stack ?? e}\n`); } catch { /* 無視 */ }
    writeTombstone({ reason: 'SUPERVISOR_ERROR', message: `supervisor で想定外のエラーが起きました: ${e?.message ?? e}`, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    try { if (godot && godot.exitCode === null) godot.kill('SIGKILL'); } catch { /* 無視 */ }
    die(1);
  };
  process.on('uncaughtException', crashed);
  process.on('unhandledRejection', crashed);
  const die = (code = 0) => {
    cleanup();
    process.exit(code);
  };

  try {
    let godotPath = null;
    let env = null;
    if (!remote) {
      godotPath = findGodot(p.godot);
      if ((p.fresh || p.seed) && p.data === 'isolated') fs.rmSync(dataHome(p.id), { recursive: true, force: true });
      if (p.seed && p.data === 'isolated') {
        // seed は読み取りだけ。毎回きれいなコピーから始める（シンボリックリンクは持ち込まない）
        fs.mkdirSync(path.dirname(dataHome(p.id)), { recursive: true, mode: 0o700 });
        fs.cpSync(p.seed, dataHome(p.id), { recursive: true, filter: (src) => !fs.lstatSync(src).isSymbolicLink() });
        fs.chmodSync(dataHome(p.id), 0o700);
      }
      env = p.data === 'shared' ? { ...process.env } : isolatedEnv(p.data === 'isolated' ? dataHome(p.id) : path.resolve(p.data));

      // --- import（注入より前に）
      const needImport = p.importMode === 'always' || (p.importMode === 'auto' && !fs.existsSync(path.join(p.projectDir, '.godot')));
      if (needImport) {
        if (p.data === 'isolated') fs.mkdirSync(dataHome(p.id), { recursive: true });
        await runImport(godotPath, p.projectDir, p.data === 'shared' ? process.env : isolatedEnv(p.data === 'isolated' ? dataHome(p.id) : path.resolve(p.data)), path.join(sdir, 'import.log'));
      }
    }

    // --- 生存・フレーム数の知らせ（別スレッドから UDP で届く）
    const token = remote ? remote.token : crypto.randomBytes(32).toString('hex');
    const tokenOk = makeTokenCheck(token); // バイト長で比べてから timingSafeEqual（多バイト文字の token で例外にならない）
    let hbPort = null;
    if (!remote) { // iPhone には、別スレッドの心拍（UDP）は無い。固まりの判定もしない
      udp = dgram.createSocket('udp4');
      udp.on('message', (buf) => {
        let m;
        try { m = JSON.parse(buf.toString()); } catch { return; }
        if (typeof m !== 'object' || m === null || m.t !== token || !Number.isFinite(m.f)) return; // 認証前に届くので、形を確かめる
        if (Date.now() - hb.beatAt > 3000) hb.changedAt = Date.now(); // 心拍が途切れていた（スリープ復帰など）。止まっていた時間は数えない
        const now = Date.now();
        if (m.f !== hb.frames || m.p !== hb.beats) hb = { frames: m.f, beats: m.p, changedAt: now, beatAt: now };
        else hb.beatAt = now;
      });
      udp.on('error', () => { /* 心拍が届かないだけ。止めない */ });
      await new Promise((r) => udp.bind(0, '127.0.0.1', r));
      hbPort = udp.address().port;
    }

    // --- Godot（remote のときは iPhone）からの逆接続を受ける WebSocket
    // remote はネットワークに公開するので、認証前は小さい maxPayload（4KB）と 5 秒の期限で読み、失敗が続く相手は一定時間拒否する
    const limiter = remote ? createLimiter() : null;
    const notifier = remote ? createNotifier() : null;
    // 認証に失敗した接続があったことを、前面の `godra egg serve`（IPC）とログに知らせる。同じ相手には 1 分に 1 回まで。
    // 知らせるのは相手のアドレスだけ（トークンも、相手が送った値も入れない）
    const noteAuthFailure = (addr, code) => {
      if (!notifier.allow(addr)) return;
      try { fs.appendFileSync(path.join(sdir, 'supervisor.log'), `${new Date().toISOString()} auth failed: peer=${peerLabel(addr)} code=${code}\n`); } catch { /* 無視 */ }
      try { if (process.connected) process.send({ type: 'auth-failed', peer: addr, code }); } catch { /* 前面が居ない */ }
    };
    // 認証前の接続（TCP の接続から hello が通るまで）は、全体と IP ごとに絞る。数えるのは TCP の接続の時点から（HTTP の upgrade が済まない接続も含む）
    const preAuth = remote ? createPreAuthTracker({ total: MAX_PRE_AUTH, perIp: remote.maxPreAuthPerIp ?? MAX_PRE_AUTH_PER_IP }) : null;
    const listenOn = remote ? (remote.listen ?? [{ host: remote.host }]) : []; // 待ち受けるアドレス（複数のとき、認証前の枠・失敗の回数・接続の置き換えは、すべて共有する）
    if (remote) {
      wss = new WebSocketServer({ noServer: true, maxPayload: PRE_AUTH_MAX_PAYLOAD });
      wss.on('error', () => { /* 待ち受けの失敗は、下の listen で受ける */ });
      const listenOne = async (host, port) => {
        const server = http.createServer((req, res) => { res.writeHead(426, { 'content-type': 'text/plain' }); res.end('WebSocket only\n'); });
        server.headersTimeout = AUTH_TIMEOUT_MS; // HTTP の upgrade が済まない接続も、数秒で切る
        server.requestTimeout = AUTH_TIMEOUT_MS;
        server.maxConnections = 64;
        server.on('connection', (sock) => {
          sock.on('error', () => {});
          // 拒否中の相手は、理由（4429）を返す分だけ許す。数が多ければ、upgrade を待たずに、すぐ切る
          const entry = preAuth.enter(addrOfSocket(sock), { blocked: limiter.blocked(addrOfSocket(sock)) });
          if (typeof entry !== 'function') { sock.destroy(); return; }
          sock.godraLeavePreAuth = entry;
          sock.once('close', entry);
        });
        server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)));
        await new Promise((res, rej) => {
          server.once('error', rej);
          server.listen({ host, port }, () => { server.off('error', rej); res(); });
        }).catch((e) => {
          if (e.code === 'EADDRINUSE') throw Object.assign(new Error(`ポート ${port} は使用中です（${host}:${port} で、別のプロセスが待ち受けています）`), { code: 'PORT_IN_USE', exit: EXIT.CONFLICT, hint: '--port で別のポートを指定してください。別の godra egg serve が動いていないかは godra ps で確認できます' });
          if (e.code === 'EADDRNOTAVAIL' || e.code === 'EACCES') throw Object.assign(new Error(`${host}:${port} で待ち受けられません（${e.code}）`), { code: 'LISTEN_FAILED', exit: EXIT.USAGE, hint: '--host に、このマシンのアドレス（Tailscale の 100.x.y.z、127.0.0.1 など）を指定してください' });
          throw e;
        });
        server.on('error', () => { /* 待ち受け後のエラーで止めない */ });
        httpServers.push(server);
      };
      // 先頭で決まったポート（--port 0 なら空きの 1 つ）を、残りのアドレスでも使う
      await listenOne(listenOn[0].host, remote.port);
      for (const l of listenOn.slice(1)) await listenOne(l.host, httpServers[0].address().port);
    } else {
      wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: AUTH_MAX_PAYLOAD });
      await new Promise((r) => wss.once('listening', r));
    }
    const port = remote ? httpServers[0].address().port : wss.address().port;

    // 返事を待っているコマンドを、タイムアウトを待たずに失敗させる
    const rejectPending = (message) => {
      for (const [, w] of pending) { clearTimeout(w.timer); w.reject(Object.assign(new Error(message), { code: 'DEAD', exit: EXIT.DEAD })); }
      pending.clear();
    };

    // この接続が、こちらのどのアドレスに来たか（egg push が、端末の使っている経路のアドレスで配るため）。IPv4 射影（::ffff:a.b.c.d）は戻す
    const localOf = (req) => { const a = req.socket?.localAddress; return typeof a === 'string' ? a.replace(/^::ffff:/i, '') : null; };
    wss.on('connection', (ws, req) => {
      let authed = false;
      const addr = remote ? peerOf(req) : '';
      const leavePreAuth = () => { req.socket?.godraLeavePreAuth?.(); }; // 認証が通ったら、枠を返す（何度呼んでもよい）
      if (remote) {
        // 逆接続は、つなぎ直しで何度も来る。拒否中の相手だけ断る（認証前の接続の数は、TCP の接続のときに絞ってある）
        if (limiter.blocked(addr)) { ws.on('error', () => {}); ws.on('message', () => {}); closeWith(ws, CLOSE_TOO_MANY); return; } // 拒否中の相手には、理由（コード）だけ返す
      } else if (bridge || wss.clients.size > 8) {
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
          limiter.fail(addr);
          if (code) noteAuthFailure(addr, code);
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
          if (hello && tokenOk(hello.token) && (remote || !bridge)) {
            authed = true;
            clearTimeout(authTimer);
            leavePreAuth();
            if (remote && !raisePayloadLimit(ws)) {
              // 大きな応答（state など）を受けられない。黙って壊さず、残しておく
              try { fs.appendFileSync(path.join(sdir, 'supervisor.log'), 'warning: ws の maxPayload を広げられませんでした（4KB を超える応答は受けられません）\n'); } catch { /* 無視 */ }
            }
            ws.alive = true;
            const old = bridge;
            bridge = ws;
            retract(journalFile); // もう読み込み済み。置いたものはすぐ消す
            if (old) {
              // つなぎ直し: 古い接続が切れたことに、まだ気づいていなくても、正しい新しい接続を優先する
              old.terminate();
              rejectPending('iPhone の接続が新しい接続に切り替わりました。もう一度実行してください');
            }
            ready = false; // この接続の ready を待つ
            writeSession(p.id, { hello: { godot: hello.godot, headless: hello.headless, proto: hello.proto }, ...(remote ? { status: 'connecting', via: localOf(req) } : {}) });
          } else {
            refuse(CLOSE_UNAUTHORIZED);
          }
          return;
        }
        if (msg.ev === 'ready') {
          onReady(msg);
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
        if (ws !== bridge) return;
        bridge = null;
        if (hangPromise || shuttingDown) return; // 固まりの確定・停止の途中は、それぞれが後始末する
        rejectPending('ゲームとの接続が切れました');
        if (remote) {
          ready = false;
          writeSession(p.id, { status: 'waiting', via: null }); // 終わらずに、つなぎ直しを待つ
        }
      });
    });

    // 切れたことに気づけない接続（携帯回線の切り替えなど）を、ping で見つけて閉じる。remote の認証済みの 1 本だけ
    if (remote) {
      pingTimer = setInterval(() => {
        if (!bridge) return;
        if (bridge.alive === false) { bridge.terminate(); return; } // 前の ping に pong が返らなかった
        bridge.alive = false;
        try { bridge.ping(); } catch { /* 閉じかけ */ }
      }, remote.pingMs ?? 15_000);
    }

    const godotExited = () => new Promise((r) => {
      if (godot.exitCode !== null || godot.signalCode !== null) return r();
      godot.once('exit', r);
    });

    const stalledMs = () => (hb.beatAt && Date.now() - hb.beatAt < 3000 ? Date.now() - hb.changedAt : 0);

    function bridgeRequest(cmd, args = {}, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        if (hangPromise) { hangPromise.then(() => reject(hungError())); return; }
        if (remote && (!bridge || bridge.readyState !== 1 || !ready)) { // 1 = OPEN（閉じかけの接続には送らない）
          const waiting = !bridge || bridge.readyState !== 1;
          return reject(Object.assign(new Error(waiting ? 'iPhone が接続していません（待ち受け中）' : 'iPhone は接続しましたが、まだ準備中です（ready を待っています）'), {
            code: 'NOT_CONNECTED', exit: EXIT.DEAD,
            hint: waiting ? `Egg を開いて、接続先 ws://${listenOn[0].host}:${port} とトークンを設定してください。GODRA_KEEP_ALIVE=1 なら、つなぎ直します` : 'しばらく待ってからやり直してください',
          }));
        }
        if (!bridge) return reject(Object.assign(new Error('ゲームに接続していません'), { code: 'DEAD', exit: EXIT.DEAD }));
        const id = nextId++;
        const timer = setTimeout(async () => {
          pending.delete(id);
          if (p.hangAfterMs > 0 && stalledMs() >= p.hangAfterMs - 500) { // 判定の周期（500ms）ぶん早める
            await declareHung();
            return reject(hungError());
          }
          // SIGSTOP やデバッガで止められていると、心拍も届かないので HUNG にはならない。理由を添える
          const hint = godot && procStat(godot.pid)?.stopped ? `Godot（pid ${godot.pid}）は停止しています（SIGSTOP やデバッガ）。kill -CONT ${godot.pid} で再開できます` : undefined;
          reject(Object.assign(new Error(`${cmd} が ${timeoutMs}ms 以内に返りませんでした`), { code: 'TIMEOUT', exit: EXIT.TIMEOUT, hint }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        bridge.send(JSON.stringify({ id, cmd, args }));
      });
    }

    const hungError = () => Object.assign(new Error(hung.message), { code: 'HUNG', exit: EXIT.DEAD, hint: `レポート: ${path.join(sdir, 'hang-report.txt')}` });

    // 固まりの確定: SIGSEGV で GDScript のバックトレースをログに出させ、3 秒待って終わっていなければ SIGKILL
    function declareHung() {
      hangPromise ??= doDeclareHung();
      return hangPromise;
    }
    async function doDeclareHung() {
      const stall = hb.changedAt; // 今回の固まり
      const stalled = Math.round(stalledMs() / 1000);
      let cpu = '?';
      try { cpu = execFileSync('ps', ['-o', '%cpu=', '-p', String(godot.pid)]).toString().trim(); } catch { /* 無視 */ }
      hung = { message: '判定中' };
      shuttingDown = true;
      const exited = godotExited();
      try { process.kill(godot.pid, 'SIGSEGV'); } catch { /* 無視 */ }
      // クラッシュダンプは、macOS では記号解決（atos）で数秒かかる。GDScript のバックトレースは最後に出るので、十分待つ
      const killer = setTimeout(() => { try { godot.kill('SIGKILL'); } catch { /* 無視 */ } }, 15_000);
      await exited;
      clearTimeout(killer);
      const log = tail(logFile, 400);
      // クラッシュダンプの GDScript backtrace（最後のもの）の先頭の行が、固まっている場所
      const all = [...log.matchAll(/GDScript backtrace[^\n]*\n\s*\[0\]\s*(.+)/g)];
      let where = all.length ? all[all.length - 1][1] : null;
      // exec で渡したコードの中なら、生成スクリプトの行（ヘッダが 6 行）を、書いた行に直す
      const ex = where && /^run \(gdscript:\/\/[^:]+:(\d+)\)/.exec(where);
      if (ex && Number(ex[1]) > 6) where += ` = exec の ${Number(ex[1]) - 6} 行目`;
      hung = {
        message: `メインスレッドが ${stalled} 秒以上止まっています（CPU ${cpu}%）${where ? ` at ${where}` : ''}`,
        where, stalled, cpu,
      };
      // 固まりの途中で取っておいた、全スレッドのネイティブのスタック（macOS の sample など）
      const sampled = stacks.read(stall);
      const native = sampled ? `\n--- native stack（固まっている間に取得）\n${sampled}\n` : '';
      fs.writeFileSync(path.join(sdir, 'hang-report.txt'), `HUNG: ${hung.message}\nlast command: ${JSON.stringify(lastCmd)}\nframes: ${hb.frames}\n\n--- godot.log (末尾)\n${log}\n${native}`);
      writeTombstone({ reason: 'HUNG', message: hung.message, hint: `レポート: ${path.join(sdir, 'hang-report.txt')}` });
      for (const [, w] of pending) { clearTimeout(w.timer); w.reject(hungError()); }
      pending.clear();
      setTimeout(() => die(0), 500);
      return hung;
    }

    sock = socketPath(p.id);
    if (remote) {
      writeSession(p.id, {
        id: p.id, name: p.name, project: p.projectDir, pid: process.pid, mode: 'egg', realtime: true, git: p.git,
        listen: { host: listenOn[0].host, port }, listeners: listenOn.map((l) => ({ host: l.host, port, ...(l.kind ? { kind: l.kind } : {}) })), ports: { ws: port }, status: 'waiting', startedAt: new Date().toISOString(), sock,
      });
    } else {
      // Godot 4.5 以上が必要（Logger を使うため）。古いと、60 秒待って TIMEOUT になるので先に断る
      try {
        const ver = execFileSync(godotPath, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).toString().trim();
        const m = /^(\d+)\.(\d+)/.exec(ver);
        if (m && (Number(m[1]) < 4 || (Number(m[1]) === 4 && Number(m[2]) < 5))) {
          throw Object.assign(new Error(`Godot ${ver} は古すぎます（4.5 以上が必要です）`), { code: 'GODOT_TOO_OLD', exit: EXIT.USAGE, hint: '--godot / GODRA_GODOT で新しい Godot を指定してください' });
        }
      } catch (e) {
        if (e.code === 'GODOT_TOO_OLD') throw e;
      }

      // --- 注入して Godot を起動
      inject({ projectDir: p.projectDir, bridgeDir: path.join(packageRoot(), 'bridge'), sessionId: p.id, journalFile, mergeOverride: !!p.mergeOverride });
      // 追記モードで開く（ローテーションで空にしたあと、先頭から続けて書けるように）
      for (const f of [logFile, `${logFile}.1`, path.join(sdir, 'log.jsonl'), path.join(sdir, 'log.jsonl.1'), stackFile]) fs.rmSync(f, { force: true });
      const out = fs.openSync(logFile, 'a');
      const display = p.gui
        ? ['--audio-driver', 'Dummy', ...(process.platform === 'darwin' ? ['--display-driver', 'macos'] : []), '--resolution', p.resolution || '960x540', '--position', p.position || '40,40']
        : ['--headless'];
      const args = [...display, ...(p.realtime ? [] : ['--fixed-fps', '60']), '--path', p.projectDir, ...(p.scene ? [p.scene] : []), ...(p.userArgs?.length ? ['--', ...p.userArgs] : [])];
      godot = spawn(godotPath, args, {
        env: { ...env, GODRA_URL: `ws://127.0.0.1:${port}`, GODRA_TOKEN: token, GODRA_SESSION: p.id, GODRA_HB_PORT: String(hbPort), GODRA_LOG_JSON: path.join(sdir, 'log.jsonl'), GODRA_FIXED_FPS: p.realtime ? '0' : '60', GODRA_FROZEN: p.frozen ? '1' : '0', GODRA_HEADLESS_SIZE: p.gui ? '' : p.resolution || '' },
        stdio: ['ignore', out, out],
      });
      fs.closeSync(out);
      godot.on('error', (e) => crashed(e)); // 起動できなかった（実行権限・ENOENT など）

      writeSession(p.id, {
        id: p.id, name: p.name, project: p.projectDir, pid: process.pid, godotPid: godot.pid,
        mode: p.gui ? 'gui' : 'headless', realtime: !!p.realtime, git: p.git, godotStart: startTimeOf(godot.pid), ports: { ws: port, hb: hbPort }, status: 'starting', startedAt: new Date().toISOString(), sock, godot: godotPath,
      });

      godot.on('exit', (code, signal) => {
        if (!ready && !finished) {
          fail('DEAD', `Godot が起動中に終了しました（${signal ?? `code=${code}`}）`, EXIT.DEAD, `ログ: ${logFile}\n${tail(logFile, 8)}`);
        }
        if (!shuttingDown) {
          writeTombstone({ reason: 'CRASHED', message: `Godot が予期せず終了しました（${signal ?? `code=${code}`}）`, hint: `ログ: ${logFile}` });
          die(0);
        }
        if (hung) return; // declareHung が後片付けまで行う
      });

      startTimer = setTimeout(() => {
        if (ready) return;
        fail('TIMEOUT', `${Math.round(p.timeoutMs / 1000)} 秒以内に ready になりませんでした`, EXIT.TIMEOUT, `ログ: ${logFile}\n${tail(logFile, 8)}`);
        shuttingDown = true;
        godot.kill('SIGKILL');
        die(0);
      }, p.timeoutMs);
    }

    function shutdown() {
      if (hangPromise) return hangPromise; // 固まりの確定が、停止まで行う
      shutdownPromise ??= doShutdown();
      return shutdownPromise;
    }
    async function doShutdown() {
      shuttingDown = true;
      if (remote) return; // iPhone のゲームは終わらせない（quit を送ると Egg が落ちる）。接続は cleanup が閉じる
      const exited = godotExited();
      try { await bridgeRequest('quit', {}, 2000); } catch { /* 無視 */ }
      const t1 = setTimeout(() => godot.kill('SIGTERM'), 3000);
      const t2 = setTimeout(() => godot.kill('SIGKILL'), 6000);
      await exited;
      clearTimeout(t1);
      clearTimeout(t2);
    }
    process.on('SIGTERM', () => { recordOnExit = true; shutdown().then(() => die(0)); });
    process.on('SIGINT', () => { recordOnExit = true; shutdown().then(() => die(0)); });

    // --- CLI からの要求
    const forward = (cmd, a = {}, timeoutMs) => {
      const { timeoutMs: tm, ...rest } = a;
      lastCmd = { cmd, args: rest };
      return bridgeRequest(cmd, rest, timeoutMs ?? tm ?? 10_000);
    };
    // bridge/ext/*.json の manifest: { "commands": { "<コマンド>": { "exec": true|false } } }。
    // 登録されたコマンドは、そのままブリッジへ転送する。exec: true は、--no-exec で無効にして、exec.log に記録する
    const extMeta = {};
    try {
      const extDir = path.join(packageRoot(), 'bridge', 'ext');
      for (const file of fs.readdirSync(extDir).filter((x) => x.endsWith('.json'))) {
        Object.assign(extMeta, JSON.parse(fs.readFileSync(path.join(extDir, file), 'utf8')).commands ?? {});
      }
    } catch { /* ext なし */ }
    // noExec は、セッションが --no-exec のときと、要求に印があるとき（--no-exec のシナリオの step）
    const extHandler = (cmd) => async (a, { noExec }) => {
      if (extMeta[cmd].exec) {
        if (noExec) throw Object.assign(new Error(`このセッションは --no-exec で起動されています（${cmd} は任意の処理を実行します）`), { code: 'EXEC_DISABLED', exit: EXIT.WRONG_MODE });
        execLog(`${cmd} ${execLogArgs(cmd, a)}`); // EggRunner の呼び出しは、1 回きりの URL と大きなシナリオを、そのまま残さない（ほかは JSON のまま）
      }
      return forward(cmd, a);
    };
    const handlers = {
      ping: async () => ({ pong: true }),
      info: async () => readSession(p.id),
      // hang-check 用。ゲームには何も送らない（送ると、固まりの判定でゲームを止めうる）
      health: async () => ({
        ready, frames: hb.frames, beatAgeMs: hb.beatAt ? Date.now() - hb.beatAt : null, frameAgeMs: hb.beatAt ? Date.now() - hb.changedAt : null,
        hangAfterMs: p.hangAfterMs, pending: pending.size, lastCommand: lastCmd?.cmd ?? null, connected: !!bridge,
      }),
      state: async (a) => forward('state', a),
      find: async (a) => forward('find', a),
      freeze: async (a) => forward('freeze', a),
      thaw: async (a) => forward('thaw', a),
      step: async (a, { noExec }) => {
        const code = [a.until, ...(a.reports ?? [])].filter(Boolean);
        if (code.length) {
          // until / report も GDScript の式として評価されるので、exec と同じ扱い（無効化と記録）にする
          if (noExec) throw Object.assign(new Error('このセッションは --no-exec で起動されています（--until / --report は式を評価します）'), { code: 'EXEC_DISABLED', exit: EXIT.WRONG_MODE });
          execLog(`step ${JSON.stringify(code)}`);
        }
        // ブリッジ側にも実時間の期限を渡す（ゲームが自分で pause するなどで進まなくなっても、step が居座らないように）
        return forward('step', { ...a, deadlineMs: Math.max(500, (a.timeoutMs ?? 10_000) - 500) });
      },
      input: async (a) => forward('input', a),
      exec: async (a, { noExec }) => {
        if (noExec) throw Object.assign(new Error('このセッションは --no-exec で起動されています'), { code: 'EXEC_DISABLED', exit: EXIT.WRONG_MODE });
        execLog(JSON.stringify(a.code));
        return forward('exec', { code: a.code }, a.timeoutMs);
      },
      shot: async (a) => {
        // 画像は、指定したパスに「ゲームの側で」保存される。iPhone のファイルシステムに保存されても、Mac からは読めない
        if (remote) throw Object.assign(new Error('iPhone への接続では、shot はまだ使えません（画像が iPhone の側に保存されてしまいます）'), { code: 'WRONG_MODE', exit: EXIT.WRONG_MODE });
        if (!p.gui) throw Object.assign(new Error('headless のセッションではスクリーンショットを撮れません'), { code: 'WRONG_MODE', exit: EXIT.WRONG_MODE, hint: 'godra start --gui --restart' });
        return forward('shot', a);
      },
      // user:// の場所。ブリッジの応答（dir）は信頼しない: CLI がその場所を走査して baseline.json に書くので、期待する場所の外は断る
      userdir_info: async (a) => {
        if (remote) throw Object.assign(new Error('iPhone への接続では、userdir は使えません（user:// は iPhone の側にあり、Mac からは読めません）'), { code: 'WRONG_MODE', exit: EXIT.WRONG_MODE });
        const r = await forward('userdir_info', a);
        const dir = checkUserDir(r?.dir, { data: p.data, id: p.id });
        if (!dir) {
          throw Object.assign(new Error(`ゲームが返した user:// の場所が、このセッションのデータの場所の外です。走査しません（返された場所: ${peerLabel(typeof r?.dir === 'string' ? r.dir : typeof r?.dir)}）`), {
            code: 'USERDIR_OUTSIDE', exit: EXIT.GAME,
            hint: `期待する場所: ${p.data === 'shared' ? 'Godot のユーザーデータの置き場（~/Library/Application Support、~/.local/share、$XDG_DATA_HOME）' : p.data && p.data !== 'isolated' ? '--data で指定したフォルダ' : 'このセッションの隔離データ'}の中。置き場を変えているときは、環境変数 GODRA_USERDIR_ALLOW に、許す場所の絶対パスを指定してください（: 区切り）`,
          });
        }
        return { ...r, dir };
      },
      stop: async () => {
        recordOnExit = true;
        draining = true; // これ以降の新しいコマンドは受けない
        setImmediate(async () => {
          // 実行中のコマンドが終わるのを待つ（上限 10 秒）。超えたら閉じる
          for (let t = Date.now(); pending.size > 0 && Date.now() - t < 10_000;) await new Promise((r) => setTimeout(r, 50));
          shutdown().then(() => die(0));
        });
        return { stopping: true };
      },
    };
    ctl = net.createServer((conn) => {
      let buf = '';
      let chain = Promise.resolve(); // 1 本の接続の中では、届いた順に 1 件ずつ処理する
      conn.setEncoding('utf8'); // チャンクの切れ目をまたぐ多バイト文字（日本語の大きなシナリオなど）を壊さない
      conn.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          chain = chain.then(() => handleLine(line));
        }
      });
      const handleLine = async (line) => {
        {
          let req;
          try { req = JSON.parse(line); } catch { return; }
          if (typeof req !== 'object' || req === null || Array.isArray(req)) return;
          if (draining && req.cmd !== 'ping') {
            conn.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: 'DEAD', message: 'セッションは停止中です', exit: EXIT.DEAD } })}\n`);
            return;
          }
          if (req.cmd !== 'ping') lastActivity = Date.now();
          try {
            // 自分のプロパティだけ（'toString' や '__proto__' のような継承されたものを、コマンドとして実行しない）
            const own = typeof req.cmd === 'string';
            const h = (own && Object.hasOwn(handlers, req.cmd) ? handlers[req.cmd] : undefined) ?? (own && Object.hasOwn(extMeta, req.cmd) ? extHandler(req.cmd) : undefined);
            if (!h) throw Object.assign(new Error(`未対応のコマンド: ${req.cmd}`), { code: 'UNKNOWN_CMD', exit: EXIT.USAGE });
            conn.write(`${JSON.stringify({ id: req.id, ok: true, result: await h(req.args ?? {}, { noExec: p.noExec || !!req.noExec }) })}\n`);
          } catch (e) {
            conn.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: e.code ?? 'ERROR', message: e.message, hint: e.hint, exit: e.exit } })}\n`);
          }
        }
      };
      conn.on('error', () => {});
    });
    fs.rmSync(sock, { force: true });
    const oldMask = process.umask(0o177);
    try {
      await new Promise((r, j) => { ctl.once('error', j); ctl.listen(sock, r); });
    } finally {
      process.umask(oldMask);
    }
    fs.chmodSync(sock, 0o600);
    if (remote) {
      // iPhone を待たずに、待ち受けの開始を知らせる（つながるのは、あと）
      finish({ ok: true, session: readSession(p.id) });
      setImmediate(() => { try { autoPrune(); } catch (e) { process.stderr.write(`auto clean: ${e.message}\n`); } });
    }

    function onReady(msg) {
      if (ready) return;
      ready = true;
      const scene = typeof msg.scene === 'string' ? msg.scene.slice(0, 512) : ''; // ブリッジの値は信頼しない
      if (remote) {
        // つなぎ直すたびに来る。最初の 1 回だけの後始末（タイマー）は要らない
        writeSession(p.id, { status: 'ready', scene, connectedAt: new Date().toISOString() });
        return;
      }
      clearTimeout(startTimer);
      if (p.hangAfterMs > 0) {
        hangTimer = setInterval(() => {
          // 判定の半分まで止まったら、生きているうちにネイティブのスタックを取っておく（判定そのものは遅らせない）
          if (!hung && p.hangAfterMs >= 4000 && stalledMs() >= p.hangAfterMs / 2) stacks.start(hb.changedAt);
          if (!hung && stalledMs() >= p.hangAfterMs) declareHung();
        }, 500);
      }
      lastActivity = Date.now();
      if (p.ttlMs > 0) {
        ttlTimer = setInterval(() => {
          if (Date.now() - lastActivity < p.ttlMs) return;
          clearInterval(ttlTimer);
          writeTombstone({ reason: 'IDLE_TTL', message: `${Math.round(p.ttlMs / 1000)} 秒間、操作が無かったので自動で止めました`, hint: 'godra start（--ttl 0 で自動停止なし）' });
          shutdown().then(() => die(0)); // 放置された時間はシナリオの実績にしない
        }, Math.min(1000, Math.max(100, p.ttlMs / 4)));
      }
      if (p.gui) markReady(p.id);
      const s = writeSession(p.id, { status: 'ready', scene });
      finish({ ok: true, session: s });
      rotateTimer = setInterval(() => rotateLog(logFile), 2000);
      setImmediate(() => { try { autoPrune(); } catch (e) { process.stderr.write(`auto clean: ${e.message}\n`); } });
    }
  } catch (e) {
    fail(e.code ?? 'INTERNAL', e.message, e.exit ?? EXIT.GAME, e.hint);
    shuttingDown = true;
    try { godot?.kill('SIGKILL'); } catch { /* 無視 */ }
    die(0);
  }
}

function acquireLock(lockFile) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // 中身を書いた一時ファイルを link で置く（空の lock を他のプロセスに見せない）
      const tmp = `${lockFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
      try {
        fs.linkSync(tmp, lockFile);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const held = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (isAlive(held.pid) && held.pid !== process.pid) return false;
        // 消す直前にもう一度読み、同じ（死んだ）持ち主のときだけ消す
        const again = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (again.pid !== held.pid || again.at !== held.at) continue;
      } catch { /* 壊れた lock は残骸とみなす */ }
      fs.rmSync(lockFile, { force: true });
    }
  }
  return false;
}

function tail(file, n) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}
