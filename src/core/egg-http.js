// godra egg push が、プロジェクト（pck と project.godot）を Egg に取りに来てもらうための、使い捨ての HTTP サーバー。
// 外に開く窓なので、守ることをここで一箇所にまとめる（test/m45.test.mjs が 1 つずつ確かめる）:
//  1. 待ち受けるアドレスは、呼ぶ側が決める（egg serve と同じアドレス）。全アドレス（0.0.0.0 / ::）は断る。ポートは空きを自動
//  2. URL に、1 回限りの乱数（32 バイト）のパスを含める。それ以外のパスは、すべて 404（理由も、何が配られているかも返さない）
//  3. 配るのは、渡された 2 つのファイル（固定の名前）だけ。リクエストのパスから、ファイルの場所は作らない（トラバーサルの余地が無い）
//  4. 各ファイルは 1 回しか取れない（取得中は、同時の 2 本目も 404。途中で切れたときだけ、期限内にやり直せる）。すべて配り終えるか、期限が来たら閉じる
//  5. GET 以外、クエリ付き、長いヘッダ、遅い接続は断る・切る。同時の接続数にも上限がある（全体と、同じ相手（IP）ごと）。
//     送信の途中で、通信が一定時間（既定 30 秒）まったく進まない接続（半開・電波断・読まない相手）も切り、配りかけのものは、期限の中でやり直せる状態（ready）に戻す
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { EXIT, GodraError } from './errors.js';
import { isUnspecified } from './netaddr.js';

export const TOKEN_BYTES = 32;
export const MAX_CONNECTIONS = 8;
export const MAX_CONNECTIONS_PER_IP = 4; // 同じ相手（IP）が持てる同時接続。端末は、2 つのファイルを取るだけなので足りる。LAN の 1 台が全体の枠を使い切れないようにする
export const IDLE_TIMEOUT_MS = 30_000; // 通信が、この間まったく進まない接続は切る（送信の途中も含む）

// 全アドレス（0.0.0.0・::・::0・0::・::ffff:0.0.0.0・[::] など、どの書き方でも。egg-serve.js の isAnyAddress と同じ判定）
export const isWildcard = (host) => isUnspecified(host);

export const urlHost = (host) => (net.isIPv6(host) ? `[${host}]` : host);

// 環境変数（GODRA_EGG_HTTP_IDLE_MS / GODRA_EGG_HTTP_PER_IP）で、既定を変えられる。0 は、その制限を使わない。読めない値は、既定のまま
const limitFromEnv = (name, fallback) => {
  const v = process.env[name];
  if (v === undefined || v === '' || !/^\d+$/.test(v)) return fallback;
  return Math.min(Number(v), 2 ** 31 - 1);
};

// 乱数のパスを、先に一定時間で比べる（長さが違うものは、比べずに落とす）
const sameSecret = (given, secretBuf) => {
  const got = Buffer.from(given);
  return got.length === secretBuf.length && crypto.timingSafeEqual(got, secretBuf);
};

// files: { 名前: { path, size? } }。名前は、URL の最後の部分（例: game.pck）。
// idleMs: 通信が進まない接続を切るまでの時間（0 なら切らない）。maxPerIp: 同じ相手（IP）の同時接続の上限（0 なら、全体の上限だけ）
// 戻り値: { urls: { 名前: URL }, host, port, done: Promise<{ reason, served: [名前…] }>, close(reason?) }
//   done は、全部配り終えた（'served'）・期限（'timeout'）・close() が呼ばれた（その reason）で解決する。必ず 1 回だけ。
export async function serveOnce({ host, files, ttlMs, onServe = () => {}, onEvent = () => {}, idleMs = limitFromEnv('GODRA_EGG_HTTP_IDLE_MS', IDLE_TIMEOUT_MS), maxPerIp = limitFromEnv('GODRA_EGG_HTTP_PER_IP', MAX_CONNECTIONS_PER_IP) }) {
  if (typeof host !== 'string' || host.trim() === '' || isWildcard(host)) {
    throw new GodraError('USAGE', `配信用の待ち受けに、全アドレス（${host}）は使えません`, {
      exit: EXIT.USAGE, hint: '端末から届く、このマシンのアドレス（Tailscale か 127.0.0.1）を指定してください（--host）',
    });
  }
  const names = Object.keys(files);
  if (names.length === 0 || names.some((n) => !/^[A-Za-z0-9._-]+$/.test(n) || n.startsWith('.'))) throw new Error('配るファイルの名前が不正です');
  const secret = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const secretBuf = Buffer.from(secret);
  const base = `/${secret}/`;
  const state = new Map(names.map((n) => [n, { status: 'ready' }])); // ready → sending → served
  const sockets = new Set();
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  let closed = false;

  const server = http.createServer({ maxHeaderSize: 4096, requestTimeout: 10_000, headersTimeout: 10_000, keepAliveTimeout: 1000 }, (req, res) => {
    const reject = () => { res.writeHead(404, { 'Content-Length': '0', Connection: 'close', 'Cache-Control': 'no-store' }); res.end(); };
    // GET だけ。パスは /<乱数>/<名前> の形だけ。乱数を先に一定時間で比べてから、名前でファイルを引く（乱数が違うものには、どの名前があるかも分からせない）。
    // クエリ・フラグメント・エンコードされたパスは、そのままでは一致しないので 404（正規化はしない）
    if (req.method !== 'GET' || typeof req.url !== 'string') return reject();
    const m = /^\/([^/]*)\/([^/]*)$/.exec(req.url);
    if (!m || !sameSecret(m[1], secretBuf)) return reject();
    const name = m[2];
    const entry = Object.hasOwn(files, name) ? state.get(name) : undefined;
    if (!entry || entry.status !== 'ready') return reject();
    let fd;
    try { fd = fs.openSync(files[name].path, 'r'); } catch { return reject(); }
    let size;
    try { size = fs.fstatSync(fd).size; } catch { fs.closeSync(fd); return reject(); }
    entry.status = 'sending';
    onEvent({ type: 'start', name });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close',
    });
    const stream = fs.createReadStream(null, { fd, autoClose: true });
    // 読み出しの失敗（I/O エラーなど）と、書き込み先の失敗は、pipe では伝わらない。'error' に受け口が無いと、プロセスごと落ちる
    stream.on('error', () => { res.destroy(); });
    res.on('error', () => { stream.destroy(); });
    let sent = false;
    let drained = false; // ファイルの最後まで、res に書き終えた
    const markServed = () => {
      if (sent) return;
      sent = true;
      entry.status = 'served';
      onServe(name);
      onEvent({ type: 'served', name });
      if ([...state.values()].every((e) => e.status === 'served')) close('served');
    };
    // 'end'（EOF の読み出しが終わった）を待たず、サイズぶんを res に渡した時点で、書き終えたとする
    // （小さなファイルでは、相手が全部受け取って閉じるほうが、EOF の読み出しより先になりうる。そのとき、配り終えたものを ready に戻してしまっていた）
    let handed = 0;
    stream.on('data', (c) => { handed += c.length; if (handed >= size) drained = true; });
    stream.on('end', () => { drained = true; });
    stream.pipe(res);
    res.on('finish', markServed);
    // 最後まで送れなかった（相手が切った）ときは、期限の中でだけ、やり直せる。
    // ただし、最後まで書き終えたあとに切れたとき（受け取った相手が、finish より先に閉じたとき）は、配り終えたものとして数える。
    // 再び配ると「1 回だけ」が崩れるため。受け取れていなければ、端末が sha256 の不一致で断るので、`push` をやり直せばよい
    res.on('close', () => {
      stream.destroy();
      if (sent || entry.status !== 'sending') return;
      if (drained) { markServed(); return; }
      entry.status = 'ready';
      onEvent({ type: 'aborted', name });
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  // 通信が進まなくなった接続（半開の TCP・電波断・読まない相手）は切る。送信の途中なら、res の 'close' が、配りかけのものを ready に戻す（下）
  server.timeout = idleMs;
  server.on('timeout', (s) => { try { s.destroy(); } catch { /* 閉じている */ } });
  const perIp = new Map(); // 相手（IP）ごとの同時接続の数
  server.on('connection', (s) => {
    const ip = s.remoteAddress ?? '';
    const n = perIp.get(ip) ?? 0;
    if (maxPerIp > 0 && n >= maxPerIp) { s.on('error', () => {}); s.destroy(); return; } // 数えない（閉じるだけ）
    perIp.set(ip, n + 1);
    sockets.add(s);
    s.on('close', () => { sockets.delete(s); const k = (perIp.get(ip) ?? 1) - 1; if (k <= 0) perIp.delete(ip); else perIp.set(ip, k); });
  });
  server.on('clientError', (_e, socket) => { try { socket.destroy(); } catch { /* 閉じている */ } });

  let timer = null;
  function close(reason = 'closed') {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    // 送り終えた直後の接続は、少しだけ待つ（Connection: close なので、すぐ閉じる）。残るものは、強制的に切る
    server.close();
    const t = setTimeout(() => { for (const s of sockets) s.destroy(); }, 500);
    t.unref?.();
    server.once('close', () => clearTimeout(t));
    const served = names.filter((n) => state.get(n).status === 'served');
    server.closeIdleConnections?.();
    finish({ reason, served });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port: 0 }, () => { server.off('error', reject); resolve(); });
  }).catch((e) => {
    throw new GodraError('LISTEN_FAILED', `配信用の待ち受けを始められませんでした（${host}: ${e.code ?? e.message}）`, {
      exit: EXIT.GAME, hint: '--host に、このマシンのアドレス（egg serve の接続先と同じもの）を指定してください',
    });
  });
  server.on('error', () => { /* 待ち受け後のエラーで、プロセスを落とさない（個々の接続は、それぞれが片づける） */ });
  const { port, address: bound } = server.address();
  if (isUnspecified(bound)) { // ホスト名が全アドレスに解決された、など。判定をすり抜けた場合の、最後の確認
    server.close();
    throw new GodraError('USAGE', `配信用の待ち受けが、全アドレス（${bound}）になりました（--host ${host}）`, {
      exit: EXIT.USAGE, hint: '端末から届く、このマシンのアドレス（Tailscale か 127.0.0.1）を、IP アドレスで指定してください（--host）',
    });
  }
  timer = setTimeout(() => close('timeout'), ttlMs);
  const urls = Object.fromEntries(names.map((n) => [n, `http://${urlHost(host)}:${port}${base}${n}`]));
  return { urls, host, port, done, close, get closed() { return closed; } };
}
