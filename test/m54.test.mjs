// M54: egg（端末アプリ連携）の再監査の指摘（ブリッジ側。実際の Godot で確かめる）。
//   C1  bridge/lib/pairing.gd: 再接続の待ち（wait_step）を 0 に戻すのは、認証が確立した（established）あとだけ。
//       proto 2 の認証が通らず 4408 で閉じられる状況では、再接続の間隔が伸びる（2 → 5 → 10 → 30 秒）
//   C6  bridge/ext/debug.gd の _poll（ブレークポイントで止まっている間の受け答え）: bridge.gd と同じく、認証が確立するまで ready を送らず、
//       受け取ったものは _auth.consume を通してから _answer へ渡す（GODRA_HB_PORT が無い・GODRA_EGG_PROTO2_ONLY=1 の起動で、認証前にコマンドを受け付けない）
// 偽のサーバー（ws）に、実際のブリッジを逆接続させる。待ち受けは 127.0.0.1 のポート 0（ほかのテストファイルと枠を共有しない）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { findGodot, isolatedEnv } from '../src/core/godot.js';
import { inject, retract } from '../src/core/inject.js';
import { challengeMessage, newNonce, welcomeMessage } from '../src/core/egg-serve.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ skip */ }
const skipGodot = godotPath ? false : 'Godot が見つからないため';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m54-')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 100, what = '条件' } = {}) {
  const end = Date.now() + scaled(ms); // 負荷が高いときは、期限を延ばす（test/helpers/gate.mjs）
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした（${last instanceof Error ? last.message : JSON.stringify(last)}）`);
    await sleep(step);
  }
}

const running = new Set();
after(() => {
  for (const c of [...running]) { try { c.stop(); } catch { /* 無視 */ } }
  fs.rmSync(root, { recursive: true, force: true });
});

// 独立した実装（src に頼らない）: proto 2 の proof
const spec = (token, who, nonce, cnonce) => crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`godra-egg/v2 ${who}|${nonce}|${cnonce}`).digest('hex');

// 実際のブリッジ（Godot）を、フィクスチャのプロジェクトで起動する
let clientN = 0;
function startClient({ url, token, env: extra = {}, keepAlive = false }) {
  const n = clientN++;
  const dir = path.join(root, `client-${n}`);
  fs.cpSync(path.resolve('test/fixtures/egg-break'), dir, { recursive: true });
  const journalFile = path.join(root, `journal-${n}.json`);
  inject({ projectDir: dir, bridgeDir: path.resolve('bridge'), sessionId: 'm54client', journalFile });
  const logFile = path.join(root, `client-${n}.log`);
  const fd = fs.openSync(logFile, 'a');
  const env = { ...isolatedEnv(path.join(root, 'client-home')), GODRA_URL: url, GODRA_TOKEN: token, GODRA_SESSION: 'm54client', GODRA_FIXED_FPS: '60', GODRA_FROZEN: '0', ...extra };
  delete env.GODRA_HB_PORT; // 親の値を持ち込まない（ローカルのセッションではない = proto 2 の認証が要る）
  if (keepAlive) env.GODRA_KEEP_ALIVE = '1';
  const child = spawn(godotPath, ['--headless', '--fixed-fps', '60', '--path', dir], { env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const c = { child, dir, logFile, exited: null };
  child.on('exit', (code, signal) => { c.exited = code ?? signal; });
  c.log = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  c.stop = () => { if (c.exited === null) child.kill('SIGKILL'); retract(journalFile); running.delete(c); };
  running.add(c);
  return c;
}

// 偽のサーバー。受信した全メッセージを記録する。
//   welcome: 'none'（返さない）| 'correct'（正しい welcome を返す）
//   afterHello(ws, hello): hello（proto 2）を受けたときに、さらに送る（コマンドを送りつける）
//   closeAfterMs: 接続してから、この時間で、closeCode で閉じる
async function fakeServer({ token, welcome = 'none', afterHello, closeAfterMs, closeCode = 4408 }) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1 << 20 });
  await new Promise((r) => wss.once('listening', r));
  const times = [];
  const received = [];
  wss.on('connection', (ws) => {
    times.push(Date.now());
    ws.on('error', () => {});
    const nonce = newNonce();
    ws.send(challengeMessage(nonce));
    if (closeAfterMs !== undefined) setTimeout(() => { try { ws.close(closeCode, 'test'); } catch { /* 閉じている */ } }, closeAfterMs);
    ws.on('message', (d) => {
      const text = String(d);
      let m = null;
      try { m = JSON.parse(text); } catch { /* 無視 */ }
      received.push(m ?? text);
      if (m?.ev === 'hello' && m.proto === 2) {
        if (afterHello) afterHello(ws, m);
        if (welcome === 'correct') ws.send(welcomeMessage(spec(token, 'server', nonce, m.cnonce)));
      }
    });
  });
  const port = wss.address().port;
  return { url: `ws://127.0.0.1:${port}`, times, received, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}
const isReady = (m) => m && typeof m === 'object' && m.ev === 'ready';
const isReply = (m) => m && typeof m === 'object' && m.id !== undefined;
const helloCount = (srv) => srv.received.filter((m) => m?.ev === 'hello').length;

// ================================================================ C6

for (const k of [
  { label: 'GODRA_HB_PORT が無い（ローカルのセッションではない）起動', env: {} },
  { label: 'GODRA_EGG_PROTO2_ONLY=1', env: { GODRA_EGG_PROTO2_ONLY: '1' } },
]) {
  test(`C6（${k.label}）: ブレークポイントで止まっている間（_poll）も、welcome を検証できるまで ready を送らず、サーバーからのコマンドに答えない`, { skip: skipGodot, timeout: 120_000 }, async () => {
    const token = `m54-token-${crypto.randomBytes(12).toString('hex')}`;
    // hello を受けたら、welcome を返さずに、コマンド（state）を送りつける。認証が確立していないので、受け付けてはいけない
    const srv = await fakeServer({ token, welcome: 'none', afterHello: (ws) => ws.send(JSON.stringify({ id: 8, cmd: 'state', args: {} })) });
    let client;
    try {
      client = startClient({ url: srv.url, token, env: { M54_POLL_MS: '4000', ...k.env } });
      await until(() => helloCount(srv) >= 1, { ms: 30_000, what: 'hello（proto 2）' });
      await sleep(2500); // _poll が回っている間に、ready が来るなら来る時間
      assert.equal(srv.received.filter(isReady).length, 0, `認証が確立していないのに ready を送った: ${JSON.stringify(srv.received)}`);
      assert.equal(srv.received.filter(isReply).length, 0, `認証前のコマンドに答えた: ${JSON.stringify(srv.received)}`);
      const hello = srv.received.find((m) => m?.ev === 'hello');
      assert.equal(hello.proto, 2, 'challenge を consume できたので、proto 2 の hello が出る');
      assert.equal(hello.token, undefined, 'トークンは送らない');
    } finally { client?.stop(); srv.close(); }
  });
}

test('C6: 認証が確立したあとは、止まっている間も ready を送り、state に答える（start を待たせない）', { skip: skipGodot, timeout: 120_000 }, async () => {
  const token = `m54-token-${crypto.randomBytes(12).toString('hex')}`;
  const srv = await fakeServer({ token, welcome: 'correct', afterHello: (ws) => setTimeout(() => { try { ws.send(JSON.stringify({ id: 9, cmd: 'state', args: {} })); } catch { /* 閉じている */ } }, 600) });
  let client;
  try {
    client = startClient({ url: srv.url, token, env: { M54_POLL_MS: '6000' } });
    await until(() => srv.received.some(isReady), { ms: 30_000, what: '止まっている間の ready' });
    const readyAt = srv.received.findIndex(isReady);
    const helloAt = srv.received.findIndex((m) => m?.ev === 'hello');
    assert.ok(helloAt >= 0 && helloAt < readyAt, 'hello のあとに ready');
    await until(() => srv.received.some((m) => isReply(m) && m.id === 9), { ms: 15_000, what: '止まっている間の state の返事' });
  } finally { client?.stop(); srv.close(); }
});

// ================================================================ C1

test('C1: 認証が通らず 4408 で閉じられ続けるとき、再接続の間隔は伸びる（2 秒の待ちに戻らない）。以前は、1.5 秒で待ちを 0 に戻してしまい、5 秒のまま', { skip: skipGodot, timeout: 150_000 }, async () => {
  const token = `m54-token-${crypto.randomBytes(12).toString('hex')}`;
  // hello は受けるが welcome を返さず、2 秒で 4408（サーバーの hello の期限のときと同じ close コード）で閉じる。ブリッジから見ると、認証は確立しない
  const srv = await fakeServer({ token, welcome: 'none', closeAfterMs: 2000, closeCode: 4408 });
  let client;
  try {
    client = startClient({ url: srv.url, token, keepAlive: true });
    await until(() => srv.times.length >= 3, { ms: 120_000, step: 200, what: '3 回目の接続' });
    const gaps = srv.times.slice(1).map((t, i) => (t - srv.times[i]) / 1000);
    // 1 回目: 2 秒で閉じられ、次の待ち 5 秒 → およそ 7 秒。2 回目: 2 秒 + 10 秒 → およそ 12 秒
    assert.ok(gaps[0] >= 6 && gaps[0] <= 10, `1 つ目の間隔 ${gaps[0].toFixed(1)} 秒（${gaps.map((g) => g.toFixed(1))}）`);
    assert.ok(gaps[1] >= 11 && gaps[1] <= 16, `2 つ目の間隔 ${gaps[1].toFixed(1)} 秒（${gaps.map((g) => g.toFixed(1))}）。伸びている（5 → 10 秒）`);
    assert.ok(gaps[1] - gaps[0] >= 3, '間隔が伸びる');
    assert.equal(srv.received.filter(isReady).length, 0, '認証が確立しないので ready は出ない');
  } finally { client?.stop(); srv.close(); }
});

test('C1: 認証が確立してから 1.5 秒開いたままなら、待ちは 2 秒に戻る（以前の、受け入れられたときの動作は変えない）', { skip: skipGodot, timeout: 150_000 }, async () => {
  const token = `m54-token-${crypto.randomBytes(12).toString('hex')}`;
  // 1 回目: hello を受けても welcome を返さずに 4408（待ちが 5 秒になる）。2 回目以降: 正しい welcome を返し、3 秒つないでから、サーバーが（コード 1001 で）切る
  let connections = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1 << 20 });
  await new Promise((r) => wss.once('listening', r));
  const times = [];
  wss.on('connection', (ws) => {
    const n = ++connections;
    times.push(Date.now());
    ws.on('error', () => {});
    const nonce = newNonce();
    ws.send(challengeMessage(nonce));
    if (n === 1) setTimeout(() => { try { ws.close(4408, 'hello timeout'); } catch { /* 閉じている */ } }, 1500);
    else setTimeout(() => { try { ws.close(1001, 'bye'); } catch { /* 閉じている */ } }, 3500);
    ws.on('message', (d) => {
      let m = null;
      try { m = JSON.parse(String(d)); } catch { /* 無視 */ }
      if (n >= 2 && m?.ev === 'hello' && m.proto === 2) ws.send(welcomeMessage(spec(token, 'server', nonce, m.cnonce)));
    });
  });
  const url = `ws://127.0.0.1:${wss.address().port}`;
  let client;
  try {
    client = startClient({ url, token, keepAlive: true });
    await until(() => times.length >= 3, { ms: 90_000, step: 200, what: '3 回目の接続' });
    const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000);
    // 1 → 2: 1.5 秒 + 5 秒（4408 のあとの待ち）。2 → 3: 認証が確立して 3.5 秒つながったあとの、普通の切断 → 待ちは 2 秒（0 に戻っている）
    assert.ok(gaps[0] >= 5.5 && gaps[0] <= 9, `1 つ目の間隔 ${gaps[0].toFixed(1)} 秒`);
    assert.ok(gaps[1] >= 5 && gaps[1] <= 8, `2 つ目の間隔 ${gaps[1].toFixed(1)} 秒（3.5 + 2 = 5.5 秒前後。10 秒にはならない）`);
  } finally { client?.stop(); for (const c of wss.clients) c.terminate(); wss.close(); }
});
