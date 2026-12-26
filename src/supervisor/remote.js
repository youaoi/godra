// Egg 待ち受け（godra egg serve）のネットワーク側: 複数アドレスのリスナー・認証前の制限（枠・失敗の回数・5 秒の期限）・認証失敗の知らせ・ping・session.json（待ち受け）。
// remote はネットワークに公開するので、認証前は小さい maxPayload（4KB）と 5 秒の期限で読み、失敗が続く相手は一定時間拒否する。
// 依存: log.js（と core/）。接続を受けたあとの扱い（hello・ready・置き換え・close コード）は bridge-link.js が、ここで作った limiter / notifier / preAuth を使って行う。
// 状態の持ち主: limiter notifier preAuth listenOn httpServers pingTimer wss（remote のとき）。閲覧者（ctx.viewers。作るのは bridge-link.js）の ping と、session.json への印は、ここ。
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { EXIT } from '../core/errors.js';
import { writeSession } from '../core/session.js';
import {
  AUTH_TIMEOUT_MS, MAX_PRE_AUTH, MAX_PRE_AUTH_PER_IP, PRE_AUTH_MAX_PAYLOAD,
  addrOfSocket, classifyHost, createLegacyWarner, createLimiter, createNotifier, createPreAuthTracker, peerLabel,
} from '../core/egg-serve.js';
import { appendSupervisorLog } from './log.js';

export const PRE_AUTH_ABSOLUTE_MS = AUTH_TIMEOUT_MS + 2000; // 認証前の接続の、TCP の接続からの絶対の期限（hello の期限 5 秒の 4408 を、先に返せる余裕）

// 認証前の制限の道具と、待ち受けるアドレス（remote でなければ、使わない値）
export function setupRemote(ctx) {
  const { remote } = ctx;
  ctx.limiter = remote ? createLimiter() : null;
  ctx.notifier = remote ? createNotifier() : null;
  // 認証前の接続（TCP の接続から hello が通るまで）は、全体と IP ごとに絞る。数えるのは TCP の接続の時点から（HTTP の upgrade が済まない接続も含む）
  ctx.preAuth = remote ? createPreAuthTracker({ total: MAX_PRE_AUTH, perIp: remote.maxPreAuthPerIp ?? MAX_PRE_AUTH_PER_IP }) : null;
  ctx.listenOn = remote ? (remote.listen ?? [{ host: remote.host }]) : []; // 待ち受けるアドレス（複数のとき、認証前の枠・失敗の回数・接続の置き換えは、すべて共有する）
  // proto 1 を受けた警告は、起動中 1 回だけ（ログと、前面の `godra egg serve`）。出すのは固定の文だけ（トークンも相手の値も入れない）
  ctx.legacyWarn = remote ? createLegacyWarner((text) => {
    appendSupervisorLog(ctx, `${new Date().toISOString()} warning: ${text}\n`);
    try { if (process.connected) process.send({ type: 'legacy-auth', text }); } catch { /* 前面が居ない */ }
  }) : null;
}

// 認証に失敗した接続があったことを、前面の `godra egg serve`（IPC）とログに知らせる。同じ相手には 1 分に 1 回まで。
// 知らせるのは相手のアドレスだけ（トークンも、相手が送った値も入れない）
// why: 'legacy' は、proto 1（トークンを平文で送る旧方式）を、このリスナーでは受けないために断ったとき（トークンの間違いではない）
export function noteAuthFailure(ctx, addr, code, why) {
  if (!ctx.notifier.allow(addr)) return;
  appendSupervisorLog(ctx, `${new Date().toISOString()} auth failed: peer=${peerLabel(addr)} code=${code}${why ? ` why=${why}` : ''}\n`);
  try { if (process.connected) process.send({ type: 'auth-failed', peer: addr, code, ...(why ? { why } : {}) }); } catch { /* 前面が居ない */ }
}

// この接続が、こちらのどのアドレスに来たか（egg push が、端末の使っている経路のアドレスで配るため）。IPv4 射影（::ffff:a.b.c.d）は戻す
export const localOf = (req) => { const a = req.socket?.localAddress; return typeof a === 'string' ? a.replace(/^::ffff:/i, '') : null; };

// ws の upgrade を受ける WebSocketServer（noServer）と、アドレスごとの HTTP サーバ
export async function listenRemote(ctx) {
  const { remote, listenOn, httpServers, preAuth, limiter } = ctx;
  ctx.wss = new WebSocketServer({ noServer: true, maxPayload: PRE_AUTH_MAX_PAYLOAD });
  ctx.wss.on('error', () => { /* 待ち受けの失敗は、下の listen で受ける */ });
  const listenOne = async (host, port, kind = classifyHost(host)) => {
    // WebSocket 以外の要求（426）は、1 回で閉じる。HTTP の keep-alive で、認証前の枠を、使い続けさせない
    const server = http.createServer((req, res) => { res.writeHead(426, { 'content-type': 'text/plain', connection: 'close' }); res.end('WebSocket only\n'); });
    server.headersTimeout = AUTH_TIMEOUT_MS; // HTTP の upgrade が済まない接続も、数秒で切る
    server.requestTimeout = AUTH_TIMEOUT_MS;
    server.keepAliveTimeout = 0;
    server.maxConnections = 64;
    server.on('connection', (sock) => {
      sock.on('error', () => {});
      // 拒否中の相手は、理由（4429）を返す分だけ許す。数が多ければ、upgrade を待たずに、すぐ切る
      const entry = preAuth.enter(addrOfSocket(sock), { blocked: limiter.blocked(addrOfSocket(sock)) });
      if (typeof entry !== 'function') { sock.destroy(); return; }
      // TCP の接続からの絶対の期限。要求の単位の期限（上の headersTimeout など）は、要求を送るたびに数え直されるので、
      // 何も送らない・ゆっくり送り続ける接続が、枠を持ち続けられる。hello の期限（AUTH_TIMEOUT_MS。4408 を返す）より少し後に、必ず切る。認証が通れば（枠を返せば）外す
      const absolute = setTimeout(() => sock.destroy(), PRE_AUTH_ABSOLUTE_MS);
      absolute.unref?.();
      const leave = () => { clearTimeout(absolute); entry(); };
      sock.godraLeavePreAuth = leave;
      sock.once('close', leave);
    });
    // どのリスナー（アドレスの種類）に来た接続かを、req に付ける（proto 1 を受けるかを、リスナーごとに決める。bridge-link.js）
    server.on('upgrade', (req, socket, head) => { req.godraListener = { host, kind }; ctx.wss.handleUpgrade(req, socket, head, (ws) => ctx.wss.emit('connection', ws, req)); });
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
  await listenOne(listenOn[0].host, remote.port, listenOn[0].kind);
  for (const l of listenOn.slice(1)) await listenOne(l.host, httpServers[0].address().port, l.kind);
}

// 切れたことに気づけない接続（携帯回線の切り替えなど）を、ping で見つけて閉じる。remote の認証済みのブリッジ 1 本と、閲覧者（別に数える。互いに影響しない）
export function startPing(ctx) {
  ctx.pingTimer = setInterval(() => {
    ctx.viewers?.ping();
    const { bridge } = ctx;
    if (!bridge) return;
    if (bridge.alive === false) { bridge.terminate(); return; } // 前の ping に pong が返らなかった
    bridge.alive = false;
    try { bridge.ping(); } catch { /* 閉じかけ */ }
  }, ctx.remote.pingMs ?? 15_000);
}

// 待ち受けの session.json（つながるのは、あと）
export function writeEggSession(ctx) {
  const { p, listenOn, port, sock } = ctx;
  writeSession(p.id, {
    id: p.id, name: p.name, project: p.projectDir, pid: process.pid, mode: 'egg', realtime: true, git: p.git,
    listen: { host: listenOn[0].host, port }, listeners: listenOn.map((l) => ({ host: l.host, port, ...(l.kind ? { kind: l.kind } : {}) })), ports: { ws: port }, status: 'waiting', startedAt: new Date().toISOString(), sock,
    ...(ctx.viewers ? { viewer: { enabled: true, control: ctx.viewers.control, max: ctx.viewers.max } } : {}), // 閲覧者を受けるときだけ（egg serve --viewer）。トークンや、接続中の閲覧者の情報は入れない
  });
}
