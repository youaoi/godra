// godra egg push が、プロジェクト（pck と project.godot）を Egg に取りに来てもらうための、使い捨ての HTTP サーバー。
// 外に開く窓なので、守ることをここで一箇所にまとめる（test/m45.test.mjs が 1 つずつ確かめる）:
//  1. 待ち受けるアドレスは、呼ぶ側が決める（egg serve と同じアドレス）。全アドレス（0.0.0.0 / ::）は断る。ポートは空きを自動
//  2. URL に、1 回限りの乱数（32 バイト）のパスを含める。それ以外のパスは、すべて 404（理由も、何が配られているかも返さない）
//  3. 配るのは、渡された 2 つのファイル（固定の名前）だけ。リクエストのパスから、ファイルの場所は作らない（トラバーサルの余地が無い）
//  4. 各ファイルは 1 回しか取れない（取得中は、同時の 2 本目も 404。途中で切れたときだけ、期限内にやり直せる）。すべて配り終えるか、期限が来たら閉じる
//  5. GET 以外、クエリ付き、長いヘッダ、遅い接続は断る・切る。同時の接続数にも上限がある
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { EXIT, GodraError } from './errors.js';

export const TOKEN_BYTES = 32;
export const MAX_CONNECTIONS = 8;

const WILDCARD = new Set(['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '[::]']);

export const isWildcard = (host) => WILDCARD.has(String(host).trim());

export const urlHost = (host) => (net.isIPv6(host) ? `[${host}]` : host);

// files: { 名前: { path, size? } }。名前は、URL の最後の部分（例: game.pck）。
// 戻り値: { urls: { 名前: URL }, host, port, done: Promise<{ reason, served: [名前…] }>, close(reason?) }
//   done は、全部配り終えた（'served'）・期限（'timeout'）・close() が呼ばれた（その reason）で解決する。必ず 1 回だけ。
export async function serveOnce({ host, files, ttlMs, onServe = () => {}, onEvent = () => {} }) {
  if (typeof host !== 'string' || host.trim() === '' || isWildcard(host)) {
    throw new GodraError('USAGE', `配信用の待ち受けに、全アドレス（${host}）は使えません`, {
      exit: EXIT.USAGE, hint: '端末から届く、このマシンのアドレス（Tailscale か 127.0.0.1）を指定してください（--host）',
    });
  }
  const names = Object.keys(files);
  if (names.length === 0 || names.some((n) => !/^[A-Za-z0-9._-]+$/.test(n) || n.startsWith('.'))) throw new Error('配るファイルの名前が不正です');
  const secret = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const base = `/${secret}/`;
  const state = new Map(names.map((n) => [n, { status: 'ready' }])); // ready → sending → served
  const sockets = new Set();
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  let closed = false;

  const server = http.createServer({ maxHeaderSize: 4096, requestTimeout: 10_000, headersTimeout: 10_000, keepAliveTimeout: 1000 }, (req, res) => {
    const reject = () => { res.writeHead(404, { 'Content-Length': '0', Connection: 'close', 'Cache-Control': 'no-store' }); res.end(); };
    // GET だけ。クエリ・フラグメント・エンコードされたパスは、そのままでは一致しないので 404（正規化はしない）
    if (req.method !== 'GET' || typeof req.url !== 'string' || !req.url.startsWith(base)) return reject();
    const name = req.url.slice(base.length);
    const entry = Object.hasOwn(files, name) ? state.get(name) : undefined;
    if (!entry || entry.status !== 'ready') return reject();
    // 乱数の部分は、一定時間で比べる（長さは同じ。上の startsWith で、長さと前半は一致済みだが、念のため）
    const given = Buffer.from(req.url.slice(1, 1 + secret.length));
    if (given.length !== secret.length || !crypto.timingSafeEqual(given, Buffer.from(secret))) return reject();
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
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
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
    server.listen({ host, port: 0 }, resolve);
  }).catch((e) => {
    throw new GodraError('LISTEN_FAILED', `配信用の待ち受けを始められませんでした（${host}: ${e.code ?? e.message}）`, {
      exit: EXIT.GAME, hint: '--host に、このマシンのアドレス（egg serve の接続先と同じもの）を指定してください',
    });
  });
  const { port } = server.address();
  timer = setTimeout(() => close('timeout'), ttlMs);
  const urls = Object.fromEntries(names.map((n) => [n, `http://${urlHost(host)}:${port}${base}${n}`]));
  return { urls, host, port, done, close, get closed() { return closed; } };
}
