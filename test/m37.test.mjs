// M37: ペアリングが無効になったことを、Egg に伝える仕組み（godra egg serve）。
// サーバー側: 認証に失敗した接続を、close フレームのコード（4401 / 4408 / 4429）付きで閉じる。Mac の画面に、失敗があったことを 1 行出す。
// クライアント側（bridge/bridge.gd）: 4401 で自動の再接続を止め、シグナル pairing_rejected とメタ godra_pair_state を立てる。4408 / 4429 は間隔を伸ばす。
// 実際の Godot（Mac の headless）を端末の代わりのクライアントにする（m34 と同じ。override.cfg でブリッジを差し込み、GODRA_URL / GODRA_TOKEN / GODRA_KEEP_ALIVE=1 で逆接続させる）。
// Godot の要らないもの（close コード・理由の文字列・知らせの間引き）は、ws の偽クライアントと単体で確かめる。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import WebSocket, { WebSocketServer } from 'ws';
import { spawnInPty, shQuote, skipTty } from './helpers/pty.mjs';
import { findGodot, isolatedEnv } from '../src/core/godot.js';
import { inject, retract } from '../src/core/inject.js';
import { challengeMessage, makeProofCheck, newNonce, welcomeMessage } from '../src/core/egg-serve.js';
import {
  CLOSE_HELLO_TIMEOUT, CLOSE_REASONS, CLOSE_TOO_MANY, CLOSE_UNAUTHORIZED, authFailureLine, closeWith, createNotifier, peerLabel,
} from '../src/core/egg-serve.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ Godot を使うテストは skip */ }
const skipGodot = godotPath ? false : 'Godot が見つからないため';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m37-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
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

function godra(args, { cwd = root, env = {}, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}

const running = new Set(); // 後片付け用
// egg serve を前面で起動する。json: true なら --json（起動時の JSON を読む）。false なら text 出力（生成したトークンを画面から読む）
async function serve({ args = [], env = {}, cwd = root, json = true } = {}) {
  if (!args.includes('--token') && !env.GODRA_TOKEN) fs.rmSync(path.join(state, 'egg-token'), { force: true }); // 保存済みのトークン（m36 が確かめる）を持ち越さない。この m37 は、起動ごとに生成される前提
  const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', '0', '--host', '127.0.0.1', ...(json ? ['--json'] : []), ...args], { cwd, env: { ...baseEnv, ...env } });
  const s = { child, port: 0, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  if (json) {
    const first = await Promise.race([until(() => s.out.includes('\n') && s.out.split('\n')[0], { what: 'egg serve の起動' }), s.closed.then(() => null)]);
    s.info = JSON.parse(first).result;
    s.id = s.info.id; s.url = s.info.url; s.token = s.info.token; s.port = Number(new URL(s.url).port);
  } else {
    await until(() => /待ち受けを始めました/.test(s.out) && /セッション: [0-9a-f]{8} /.test(s.out), { what: 'egg serve の起動（text）' });
    s.id = /セッション: ([0-9a-f]{8}) /.exec(s.out)[1];
    s.token = /トークン: ([0-9a-f]{64})/.exec(s.out)[1];
    s.port = Number(/接続先:\s+ws:\/\/127\.0\.0\.1:(\d+)/.exec(s.out)[1]);
    s.url = `ws://127.0.0.1:${s.port}`;
  }
  s.session = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8')); } catch { return null; } };
  s.log = () => { try { return fs.readFileSync(path.join(state, 'sessions', s.id, 'supervisor.log'), 'utf8'); } catch { return ''; } };
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}
const statusIs = (s, st) => () => s.session()?.status === st;

after(async () => {
  for (const s of [...running]) { try { s.child?.kill('SIGKILL'); s.stop?.(); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// 偽のクライアント: つないで、hello を送って（send があれば、それを送って）、閉じられたときの { code, reason, ms } を返す
function probe(url, { token, send, opts = {} } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, opts);
    const t = Date.now();
    ws.on('error', () => {});
    ws.on('open', () => {
      const m = send !== undefined ? send : JSON.stringify({ ev: 'hello', token, proto: 1, godot: '4.7-fake', headless: false });
      if (m !== null) ws.send(m);
    });
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString(), ms: Date.now() - t }));
  });
}

// ------------------------------------------------------------ 単体

test('close コードと理由: 4401 unauthorized / 4408 hello timeout / 4429 too many failures（4000 番台。理由は固定）', () => {
  assert.equal(CLOSE_UNAUTHORIZED, 4401);
  assert.equal(CLOSE_HELLO_TIMEOUT, 4408);
  assert.equal(CLOSE_TOO_MANY, 4429);
  assert.deepEqual(CLOSE_REASONS, { 4401: 'unauthorized', 4408: 'hello timeout', 4429: 'too many failures' });
  assert.throws(() => closeWith({ readyState: 1, close() {}, terminate() {} }, 4999), /未定義/);
});

test('closeWith: 開いていれば close フレーム（コードと固定の理由）。閉じかけ・例外なら terminate。相手が閉じなければ、猶予の後に terminate', async () => {
  const calls = [];
  const mk = (readyState, closeFn) => {
    const handlers = {};
    return { readyState, close: closeFn ?? ((c, r) => calls.push(['close', c, r])), terminate: () => calls.push(['terminate']), once: (e, f) => { handlers[e] = f; }, handlers };
  };
  closeWith(mk(1), 4401);
  assert.deepEqual(calls.splice(0), [['close', 4401, 'unauthorized']]);
  closeWith(mk(2), 4401); // CLOSING
  assert.deepEqual(calls.splice(0), [['terminate']]);
  closeWith(mk(1, () => { throw new Error('x'); }), 4408);
  assert.deepEqual(calls.splice(0), [['terminate']]);
  // 猶予: 閉じなければ terminate、閉じれば何もしない
  closeWith(mk(1), 4429, { graceMs: 30 });
  assert.deepEqual(calls.splice(0), [['close', 4429, 'too many failures']]);
  await sleep(120);
  assert.deepEqual(calls.splice(0), [['terminate']]);
  const closed = mk(1);
  closeWith(closed, 4429, { graceMs: 30 });
  calls.splice(0);
  closed.handlers.close();
  await sleep(120);
  assert.deepEqual(calls, []);
});

test('知らせの間引き: 同じ相手には 1 分に 1 回まで。別の相手は別。記録の数に上限がある', () => {
  let t = 1000;
  const n = createNotifier({ now: () => t, maxEntries: 3 });
  assert.equal(n.allow('100.1.1.1'), true);
  assert.equal(n.allow('100.1.1.1'), false);
  t += 59_999;
  assert.equal(n.allow('100.1.1.1'), false);
  assert.equal(n.allow('100.1.1.2'), true, '別の相手は別に数える');
  t += 1;
  assert.equal(n.allow('100.1.1.1'), true, '1 分たてば、また知らせる');
  assert.equal(n.allow('100.1.1.2'), false);
  for (let i = 0; i < 20; i++) n.allow(`100.9.9.${i}`);
  assert.ok(n.size <= 3, `記録は上限を超えない（${n.size}）`);
});

test('知らせの 1 行: 相手のアドレスだけ。制御文字などは表示できる文字に直し、長さを切る。トークンの項目は無い', () => {
  assert.equal(authFailureLine('100.64.0.9'), 'godra egg serve: 認証に失敗した接続がありました（相手: 100.64.0.9）。Egg のトークンが古いかもしれません。QR を読み直してください');
  assert.equal(peerLabel('1.2.3.4\n\u001b[31mx'), '1.2.3.4??[31mx');
  assert.equal(peerLabel('a'.repeat(200)).length, 64);
  assert.equal(peerLabel(undefined), 'unknown');
});

// ------------------------------------------------------------ サーバー: 偽クライアント

test('認証の失敗は close フレームで返す: トークン違い・hello の形が不正は 4401 unauthorized。理由にトークンの情報は入らない', async () => {
  const s = await serve();
  try {
    const wrong = 'wrong-token-'.repeat(4);
    const a = await probe(s.url, { token: wrong });
    assert.equal(a.code, 4401);
    assert.equal(a.reason, 'unauthorized');
    assert.ok(a.ms < 2000, `すぐ閉じる（${a.ms}ms）`);
    // トークンの一部だけ合っている（先頭が同じ）ものも、同じ応答。違いは見えない
    const near = await probe(s.url, { token: s.token.slice(0, -1) + (s.token.endsWith('0') ? '1' : '0') });
    assert.deepEqual([near.code, near.reason], [4401, 'unauthorized']);
    const short = await probe(s.url, { token: s.token.slice(0, 8) });
    assert.deepEqual([short.code, short.reason], [4401, 'unauthorized']);
    const multi = await probe(s.url, { token: '€'.repeat(64) });
    assert.deepEqual([multi.code, multi.reason], [4401, 'unauthorized']);
    // 形が不正: JSON でない・オブジェクトでない・hello でない・token が無い
    for (const send of ['{ not json', '[1,2]', '"str"', JSON.stringify({ ev: 'ready', scene: 'x' }), JSON.stringify({ ev: 'hello', proto: 1 }), JSON.stringify({ ev: 'hello', token: 123 })]) {
      const r = await probe(s.url, { send });
      assert.deepEqual([r.code, r.reason], [4401, 'unauthorized'], send);
    }
    // 理由に、正しいトークンも、送られたトークンも、トークンの長さに当たる数も入らない
    for (const r of [a, near, short, multi]) {
      assert.ok(!r.reason.includes(s.token) && !r.reason.includes(wrong), r.reason);
      assert.match(r.reason, /^[a-z ]{1,32}$/);
    }
    // ここまでで supervisor は生きていて、正しい接続を受けられる（ただし、失敗が 10 回に達する手前までで止めてある）
    assert.equal(s.exited, null);
  } finally { await s.stop(); }
});

test('認証の失敗が続いた相手は 4429 too many failures（正しいトークンでも。hello を待たずに）。接続は 1 秒以内に片付く', async () => {
  const s = await serve();
  try {
    for (let i = 0; i < 10; i++) {
      const r = await probe(s.url, { token: `bad-${i}`.padEnd(20, 'x') });
      assert.equal(r.code, 4401, `${i} 回目`);
    }
    const good = await probe(s.url, { token: s.token });
    assert.deepEqual([good.code, good.reason], [4429, 'too many failures']);
    assert.ok(good.ms < 2000);
    assert.notEqual(s.session().status, 'ready');
    // hello を送らなくても同じ（拒否中は、トークンを見ない）
    const mute = await probe(s.url, { send: null });
    assert.deepEqual([mute.code, mute.reason], [4429, 'too many failures']);
    assert.ok(mute.ms < 2000, `拒否中の接続は、5 秒を待たずに閉じる（${mute.ms}ms）`);
    assert.equal(s.exited, null);
    // 拒否中に大きなフレームを送りつけても、supervisor は落ちない
    const big = await probe(s.url, { send: 'p'.repeat(20_000) });
    assert.ok(big.ms < 3000);
    assert.equal(s.exited, null);
    assert.equal((await godra(['ps', '--json'])).code, 0);
  } finally { await s.stop(); }
});

test('hello が 5 秒以内に来ない接続は 4408 hello timeout。サイズ超過は、今までどおり close フレームなしで切る（4401 / 4408 / 4429 ではない）', async () => {
  const s = await serve();
  try {
    const silent = await probe(s.url, { send: null });
    assert.deepEqual([silent.code, silent.reason], [4408, 'hello timeout']);
    assert.ok(silent.ms >= 4000 && silent.ms < 9000, `${silent.ms}ms`);
    const big = await probe(s.url, { send: JSON.stringify({ ev: 'hello', token: 'x', pad: 'p'.repeat(5000) }) });
    assert.ok(![4401, 4408, 4429].includes(big.code), `サイズ超過は close コードを付けない（${big.code}）`);
    assert.ok(big.ms < 2000);
    assert.equal(s.exited, null);
  } finally { await s.stop(); }
});

test('close フレームを送っても、相手が閉じ返さなければ 1 秒ほどで切る（接続が居座らない）。そのあとのフレームは数え直さない', async () => {
  const s = await serve();
  try {
    // 生の TCP で WebSocket の握手をして、hello（間違ったトークン）を送り、close フレームを受けても返さない
    const sock = net.connect(s.port, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    const chunks = [];
    sock.on('data', (d) => chunks.push(d));
    sock.on('error', () => {});
    const ended = new Promise((r) => sock.on('close', r));
    await new Promise((r) => sock.on('connect', r));
    sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await until(() => Buffer.concat(chunks).includes('\r\n\r\n'), { what: '握手' });
    const mask = crypto.randomBytes(4);
    const payload = Buffer.from(JSON.stringify({ ev: 'hello', token: 'wrong'.repeat(5), proto: 1 }));
    const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
    const t0 = Date.now();
    sock.write(frame);
    // close フレーム（0x88、コード 4401）が届く
    // 最初のフレームは challenge（テキスト 0x81。長さ 126 未満）。それを読み飛ばした先に close フレーム
    const closeAt = () => { const b = Buffer.concat(chunks); const h = b.indexOf('\r\n\r\n') + 4; return b[h] === 0x81 ? h + 2 + b[h + 1] : h; };
    await until(() => { const b = Buffer.concat(chunks); const i = closeAt(); return b.length >= i + 4 && b[i] === 0x88; }, { what: 'close フレーム' });
    const b = Buffer.concat(chunks); const i = closeAt();
    assert.equal(b.readUInt16BE(i + 2), 4401);
    assert.equal(b.subarray(i + 4, i + 2 + b[i + 1]).toString(), 'unauthorized');
    // 返さずに、同じ接続に、もう 1 通 hello を送りつける（数え直されない）
    sock.write(frame);
    await Promise.race([ended, sleep(4000)]);
    const ms = Date.now() - t0;
    assert.ok(sock.destroyed || sock.readyState === 'closed', 'サーバーが切った');
    assert.ok(ms < 3000, `1 秒ほどで切る（${ms}ms）`);
    sock.destroy();
    // 1 つの接続の失敗は 1 回だけ（10 回目までは、まだ拒否されない: 9 回足しても正しい接続は通る）
    for (let k = 0; k < 8; k++) await probe(s.url, { token: `bad-${k}`.padEnd(20, 'x') });
    const { default: WS } = { default: WebSocket };
    const ok = new WS(s.url);
    ok.on('error', () => {});
    await new Promise((r) => ok.on('open', r));
    ok.send(JSON.stringify({ ev: 'hello', token: s.token, proto: 1, godot: '4.7-fake', headless: false }));
    ok.send(JSON.stringify({ ev: 'ready', scene: 'res://x.tscn' }));
    await until(statusIs(s, 'ready'), { what: 'ready（失敗は 1 + 8 = 9 回で、まだ拒否されていない）' });
    ok.terminate();
  } finally { await s.stop(); }
});

test('Mac の画面（stderr）に、認証に失敗した接続があったことを 1 行出す。同じ相手には 1 回まで。トークンも、相手が送った値も出ない', async () => {
  const s = await serve();
  try {
    const sent = ['secret-sent-one-xxxxxxxx', 'secret-sent-two-xxxxxxxx', 'secret-sent-three-xxxxxx'];
    for (const t of sent) assert.equal((await probe(s.url, { token: t })).code, 4401);
    await until(() => s.err.includes('認証に失敗'), { what: '知らせ' });
    await sleep(300);
    const lines = s.err.split('\n').filter((l) => l.includes('認証に失敗'));
    assert.equal(lines.length, 1, `3 回失敗しても、同じ相手には 1 行だけ: ${JSON.stringify(s.err)}`);
    assert.equal(lines[0], 'godra egg serve: 認証に失敗した接続がありました（相手: 127.0.0.1）。Egg のトークンが古いかもしれません。QR を読み直してください');
    for (const secret of [s.token, ...sent]) {
      assert.ok(!s.err.includes(secret), '知らせに、トークンも送られた値も入らない');
      assert.ok(!s.out.includes(secret) || secret === s.token, '送られた値が stdout にも出ない');
    }
    // --json の stdout は壊れない（1 行の JSON だけ）
    assert.equal(s.out.trim().split('\n').length, 1);
    assert.doesNotThrow(() => JSON.parse(s.out.trim()));
    // ログには、相手の IP と close コードだけ（トークンは無い）。セッションのファイルにもトークンは無い
    const log = s.log();
    assert.match(log, /auth failed: peer=127\.0\.0\.1 code=4401/);
    assert.equal((log.match(/auth failed/g) ?? []).length, 1, 'ログも 1 分に 1 回');
    for (const secret of [s.token, ...sent]) assert.ok(!log.includes(secret));
    const files = [];
    const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.isFile()) files.push(p); } };
    walk(state);
    for (const f of files) {
      if (path.basename(f) === 'egg-token') continue; // 保存したトークンそのもの（置き場所の検証は m36）
      const body = fs.readFileSync(f);
      for (const secret of [s.token, ...sent]) assert.ok(!body.includes(secret), `${f} にトークン・送られた値が残っている`);
    }
  } finally { await s.stop(); }
});

test('text 出力のときも、知らせは stderr に出る（stdout の表示は変わらない）。hello の 5 秒切れも、失敗として知らせる（4408）', async () => {
  const s = await serve({ json: false });
  try {
    assert.equal((await probe(s.url, { token: 'text-mode-wrong-token-1' })).code, 4401);
    await until(() => s.err.includes('認証に失敗'), { what: '知らせ' });
    assert.ok(!s.out.includes('認証に失敗'), 'stdout には出ない');
    assert.ok(!s.err.includes(s.token) && !s.err.includes('text-mode-wrong-token-1'));
    const before = s.err.split('\n').filter((l) => l.includes('認証に失敗')).length;
    assert.equal(before, 1);
    // 1 分以内の別の失敗（4408）は、同じ相手なので、知らせない
    assert.equal((await probe(s.url, { send: null })).code, 4408);
    await sleep(300);
    assert.equal(s.err.split('\n').filter((l) => l.includes('認証に失敗')).length, 1);
  } finally { await s.stop(); }
});

test('端末（TTY）でも、QR の下に知らせが 1 行出る。同じ相手には 1 回まで。トークン（指定したもの）と、送られた値は画面に出ない', { skip: skipTty }, async () => {
  const given = 'Tty-Token_0123456789abcdef!';
  const wrong = 'tty-wrong-token-aaaaaaaaaaaa';
  const cmd = `stty cols 100; exec ${[process.execPath, BIN, 'egg', 'serve', '--port', '0', '--host', '127.0.0.1'].map(shQuote).join(' ')}`;
  const child = spawnInPty(cmd, { cwd: root, env: { ...baseEnv, GODRA_TOKEN: given } });
  const s = { out: '' };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.out += d; });
  const closed = new Promise((r) => child.on('close', r));
  const text = () => s.out.replace(/\r/g, '');
  try {
    await until(() => text().includes('停止:'), { what: 'egg serve の起動（TTY）' });
    const id = /セッション: ([0-9a-f]{8}) /.exec(text())[1];
    const port = Number(/ws:\/\/127\.0\.0\.1:(\d+)/.exec(text())[1]);
    assert.ok(text().includes('█') || text().includes('▀'), 'QR が出ている');
    for (let i = 0; i < 3; i++) assert.equal((await probe(`ws://127.0.0.1:${port}`, { token: wrong })).code, 4401);
    await until(() => text().includes('認証に失敗'), { what: '知らせ' });
    await sleep(300);
    const lines = text().split('\n').filter((l) => l.includes('認証に失敗'));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].trim(), 'godra egg serve: 認証に失敗した接続がありました（相手: 127.0.0.1）。Egg のトークンが古いかもしれません。QR を読み直してください');
    assert.ok(!text().includes(given) && !text().includes(wrong), '画面に、トークンも送られた値も出ない');
    await godra(['stop', '-s', id]);
    await Promise.race([closed, sleep(10_000)]);
  } finally { child.kill('SIGKILL'); await godra(['stop', '--all', '--force']); }
});

// ------------------------------------------------------------ クライアント（実際の Godot）

let clientN = 0;
async function startClient({ url, token, dir, out, cmd, keepAlive = true }) {
  if (!dir) {
    dir = path.join(root, `client-${clientN++}`);
    fs.cpSync(path.resolve('test/fixtures/pair-invalid'), dir, { recursive: true });
  }
  const journalFile = path.join(root, `journal-${clientN++}.json`);
  inject({ projectDir: dir, bridgeDir: path.resolve('bridge'), sessionId: 'm37client', journalFile });
  const logFile = path.join(root, `client-${clientN++}.log`);
  const fd = fs.openSync(logFile, 'a');
  const env = { ...isolatedEnv(path.join(root, 'client-home')), GODRA_URL: url, GODRA_TOKEN: token, GODRA_SESSION: 'm37client', GODRA_FIXED_FPS: '60', GODRA_FROZEN: '0', M37_OUT: out ?? '', M37_CMD: cmd ?? '' };
  if (keepAlive) env.GODRA_KEEP_ALIVE = '1';
  const child = spawn(godotPath, ['--headless', '--fixed-fps', '60', '--path', dir], { env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const c = { child, dir, logFile, out, exited: null };
  child.on('exit', (code, signal) => { c.exited = code ?? signal; });
  c.log = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  c.events = () => { try { return fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  c.stop = () => { if (c.exited === null) child.kill('SIGKILL'); retract(journalFile); };
  running.add({ child, stop: async () => c.stop() });
  return c;
}

// TCP の中継。接続の数と時刻を数える。dropAll() で、つながっている接続を全部切る（回線切れと同じ。サーバー側は動いたまま）
async function startProxy(targetPort) {
  const conns = new Set();
  const times = [];
  const server = net.createServer((c) => {
    times.push(Date.now());
    const u = net.connect(targetPort, '127.0.0.1');
    conns.add(c); conns.add(u);
    c.on('error', () => {}); u.on('error', () => {});
    c.pipe(u); u.pipe(c);
    c.on('close', () => u.destroy());
    u.on('close', () => c.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, times, dropAll: () => { for (const c of conns) c.destroy(); conns.clear(); }, close: () => { for (const c of conns) c.destroy(); server.close(); } };
}

// クライアントの挙動を確かめるための、制御できるサーバー。接続ごとに、onConn(n, ws, hello) で何をするかを決める
// proto 2（チャレンジ応答）を話す: 接続したらすぐ challenge を送る。token を渡すと、proof を確かめて（hello.proofOk）、合っていれば welcome を返す
async function fakeServer(onConn, { token } = {}) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1 << 20 });
  await new Promise((r) => wss.once('listening', r));
  const times = [];
  const hellos = [];
  const check = token ? makeProofCheck(token) : null;
  wss.on('connection', (ws) => {
    const n = times.length;
    times.push(Date.now());
    ws.on('error', () => {});
    const nonce = newNonce();
    ws.send(challengeMessage(nonce));
    ws.once('message', (d) => {
      let hello = null;
      try { hello = JSON.parse(String(d)); } catch { /* 無視 */ }
      if (check && hello?.proto === 2) {
        hello.proofOk = check.verifyClient(nonce, hello.cnonce, hello.proof);
        if (hello.proofOk) ws.send(welcomeMessage(check.welcomeProof(nonce, hello.cnonce)));
      }
      hellos.push(hello);
      onConn(n, ws, hello);
    });
  });
  return { port: wss.address().port, url: `ws://127.0.0.1:${wss.address().port}`, times, hellos, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}

test('実クライアント + 実サーバー: 間違ったトークンは 4401 で止まり（再接続しない）、シグナルとメタが立つ。retry_pairing で正しいトークンを渡すとつながる。回線切れでは止まらずにつなぎ直す', { skip: skipGodot, timeout: 240_000 }, async () => {
  const s = await serve();
  const proxy = await startProxy(s.port);
  const url = `ws://127.0.0.1:${proxy.port}`;
  const out = path.join(root, 'e2e-out.jsonl');
  const cmd = path.join(root, 'e2e-cmd.json');
  const wrongToken = 'stale-token-from-yesterday-0123456789abcdef';
  let client;
  try {
    client = await startClient({ url, token: wrongToken, out, cmd });
    // 4401: シグナルが 1 回、メタが "rejected"
    await until(() => client.events().some((e) => e.ev === 'rejected'), { ms: 60_000, what: 'pairing_rejected のシグナル' });
    const ev = client.events();
    assert.equal(ev[0].ev, 'ready');
    assert.equal(ev[0].has_signal, true, 'ブリッジにシグナル pairing_rejected がある');
    assert.equal(ev[0].has_retry, true, 'ブリッジに retry_pairing がある');
    const rej = ev.filter((e) => e.ev === 'rejected');
    assert.equal(rej.length, 1);
    assert.equal(rej[0].code, 4401);
    assert.equal(rej[0].meta, 'rejected', 'シグナルを受けた時点で、メタは立っている');
    assert.match(client.log(), /ペアリングが無効です/, 'push_warning が出ている');
    assert.equal((client.log().match(/ペアリングが無効です/g) ?? []).length, 1, 'warning は 1 回だけ');

    // 止まっている: 2 秒ごとの再接続が、6 秒待っても起きない。クライアントは生きている
    const n = proxy.times.length;
    assert.equal(n, 1, `つないだのは 1 回だけ（${n}）`);
    await sleep(6500);
    assert.equal(proxy.times.length, 1, '古いトークンで試し続けない');
    assert.equal(client.exited, null, 'Godot は終わらずに待っている');
    assert.equal(client.events().filter((e) => e.ev === 'rejected').length, 1, 'シグナルは増えない');
    assert.equal(s.session().status, 'waiting');
    // Mac の画面に知らせが 1 行（相手は 127.0.0.1。トークンは出ない）
    assert.equal(s.err.split('\n').filter((l) => l.includes('認証に失敗')).length, 1);
    assert.match(s.err, /相手: 127\.0\.0\.1/);
    assert.ok(!s.err.includes(wrongToken) && !s.err.includes(s.token));

    // retry_pairing: 新しい URL・トークンで再開（M37_CMD のファイルに書くと、フィクスチャが retry_pairing を呼ぶ）
    fs.writeFileSync(cmd, JSON.stringify({ url, token: s.token }));
    await until(statusIs(s, 'ready'), { ms: 30_000, what: 'retry_pairing 後の接続（ready）' });
    const ev2 = client.events();
    const after = ev2.find((e) => e.ev === 'after_retry');
    assert.ok(after, 'retry_pairing が呼ばれた');
    assert.equal(after.meta, '', 'godra_pair_state のメタは消える');
    assert.equal(proxy.times.length, 2, '再開でつないだのは 1 回');
    const st = await godra(['state', '-s', s.id]);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /main\.tscn/);
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id])).out, '2');
    assert.equal(Number((await godra(['exec', 'OS.get_process_id()', '-s', s.id])).out), client.child.pid, '同じ Godot のプロセス');
    assert.equal((await godra(['exec', 'OS.get_environment("GODRA_TOKEN") == ' + JSON.stringify(s.token), '-s', s.id])).out, 'true', 'GODRA_TOKEN の環境変数も更新される');

    // 回線切れ（TCP の中継を切る）では、止まらずに 2 秒ほどでつなぎ直す。シグナルもメタも立たない
    const connectedAt = s.session().connectedAt;
    const t0 = Date.now();
    const before = proxy.times.length;
    proxy.dropAll();
    await until(async () => s.session().connectedAt !== connectedAt && s.session().status === 'ready', { ms: 30_000, what: '回線切れからの再接続' });
    const gap = proxy.times[before] - t0;
    assert.ok(gap < 5000, `回線切れは、今までどおり 2 秒ほどでつなぎ直す（${gap}ms）`);
    assert.equal(client.events().filter((e) => e.ev === 'rejected').length, 1, '回線切れでは、pairing_rejected は出ない');
    assert.equal((await godra(['state', '-s', s.id])).code, 0);
    assert.equal(s.exited, null);
    assert.equal(client.exited, null);
  } finally {
    client?.stop();
    proxy.close();
    await s.stop();
  }
});

test('実クライアント: 4401 のあとの retry_pairing は、別のサーバー（URL）と別のトークンにも向けられる（hello に新しいトークンが入る）', { skip: skipGodot, timeout: 120_000 }, async () => {
  const goodToken = 'brand-new-token-9876543210fedcba';
  const second = await fakeServer((n, ws, hello) => {
    if (!hello?.proofOk) closeWith(ws, 4401); // 合っていれば、何もしない（受け入れて、開いたまま）
  }, { token: goodToken });
  const first = await fakeServer((n, ws) => closeWith(ws, 4401));
  const out = path.join(root, 'retry-out.jsonl');
  const cmd = path.join(root, 'retry-cmd.json');
  let client;
  try {
    client = await startClient({ url: first.url, token: 'old-token-old-token-old-token', out, cmd });
    await until(() => client.events().some((e) => e.ev === 'rejected'), { ms: 60_000, what: 'pairing_rejected' });
    await sleep(3000);
    assert.equal(first.times.length, 1, '止まっている');
    fs.writeFileSync(cmd, JSON.stringify({ url: second.url, token: goodToken }));
    await until(() => second.hellos.length >= 1, { ms: 20_000, what: '新しい URL への接続' });
    assert.equal(second.hellos[0].proofOk, true, 'hello の proof は新しいトークンで作られている');
    assert.equal(second.hellos[0].token, undefined, 'proto 2 の hello に、トークンそのものは載らない');
    assert.equal(second.hellos[0].ev, 'hello');
    assert.equal(first.times.length, 1, '古い URL には、もう行かない');
    // もう一度、別の古いトークンで 4401 → また止まる（2 回目の拒否も、シグナルとメタが立つ）
    fs.writeFileSync(cmd, JSON.stringify({ url: first.url, token: 'another-stale-token-another-stale' }));
    await until(() => client.events().filter((e) => e.ev === 'rejected').length === 2, { ms: 20_000, what: '2 回目の pairing_rejected' });
    assert.equal(client.events().filter((e) => e.ev === 'rejected')[1].meta, 'rejected');
    const n = first.times.length;
    await sleep(4500);
    assert.equal(first.times.length, n, '2 回目の拒否でも、止まる');
  } finally { client?.stop(); first.close(); second.close(); }
});

test('実クライアント: 4408 / 4429 はつなぎ直す（2 秒 → 5 → 10 → 30 秒の上限）。受け入れられたら 2 秒に戻る。それ以外の閉じ方（コードなし・1001 など）は 2 秒ごと', { skip: skipGodot, timeout: 200_000 }, async () => {
  // 1: 4429（→5 秒）2: 4408（→10 秒）3: 4429（→30 秒）4: 受け入れる（2.6 秒開いたままにしてから、回線切れ）5: 1001 で閉じる 6: 受け入れる
  const srv = await fakeServer((n, ws) => {
    if (n === 0) closeWith(ws, 4429);
    else if (n === 1) closeWith(ws, 4408);
    else if (n === 2) closeWith(ws, 4429);
    else if (n === 3) setTimeout(() => ws.terminate(), 2600);
    else if (n === 4) ws.close(1001, 'going away');
    // 6 回目以降は開いたまま
  }, { token: 'whatever-token-whatever-token' });
  const out = path.join(root, 'ladder-out.jsonl');
  let client;
  try {
    client = await startClient({ url: srv.url, token: 'whatever-token-whatever-token', out });
    await until(() => srv.times.length >= 6, { ms: 120_000, step: 250, what: '6 回目の接続' });
    const gaps = srv.times.slice(1).map((t, i) => (t - srv.times[i]) / 1000);
    const near = (v, want, tol = 1.2) => assert.ok(Math.abs(v - want) <= tol, `${v.toFixed(2)} 秒は、${want} 秒 ± ${tol} のはず（全体: ${gaps.map((g) => g.toFixed(1)).join(', ')}）`);
    near(gaps[0], 5); // 4429 のあと
    near(gaps[1], 10); // 4408 のあと
    near(gaps[2], 30, 1.5); // 4429 のあと（上限）
    // 4 回目は受け入れられた（2.6 秒、閉じられずに開いていた）あと、回線切れ。待ちは 2 秒に戻っている
    near(gaps[3], 2.6 + 2, 1.2);
    near(gaps[4], 2); // 1001 で閉じられたあと
    // 4401 ではないので、シグナルもメタも立たない
    assert.equal(client.events().filter((e) => e.ev === 'rejected').length, 0);
    assert.equal(client.exited, null);
  } finally { client?.stop(); srv.close(); }
});

test('実クライアント + 実サーバー: 拒否中（4429）の相手は、間隔を伸ばしながら待ち、再接続の嵐にならない', { skip: skipGodot, timeout: 120_000 }, async () => {
  const s = await serve();
  const proxy = await startProxy(s.port);
  let client;
  try {
    for (let i = 0; i < 10; i++) assert.equal((await probe(s.url, { token: `bad-${i}`.padEnd(20, 'x') })).code, 4401);
    // 正しいトークンのクライアントも、拒否中は 4429 を受ける。そのあとは 5 秒、10 秒と間隔を伸ばす
    client = await startClient({ url: `ws://127.0.0.1:${proxy.port}`, token: s.token, out: path.join(root, 'ban-out.jsonl') });
    await until(() => proxy.times.length >= 3, { ms: 60_000, step: 250, what: '3 回の接続' });
    const gaps = proxy.times.slice(1).map((t, i) => (t - proxy.times[i]) / 1000);
    assert.ok(gaps[0] >= 4.3 && gaps[0] < 7, `1 回目の待ち: ${gaps[0]}`);
    assert.ok(gaps[1] >= 9.3 && gaps[1] < 12.5, `2 回目の待ち: ${gaps[1]}`);
    assert.equal(client.events().filter((e) => e.ev === 'rejected').length, 0, '4429 は 4401 ではない（止まらない）');
    assert.notEqual(s.session().status, 'ready');
  } finally { client?.stop(); proxy.close(); await s.stop(); }
});

test('GODRA_KEEP_ALIVE が無いとき（ふつうの start のブリッジ）は、今までどおり、切れたら Godot が終わる（4401 でも終わる）', { skip: skipGodot, timeout: 60_000 }, async () => {
  const srv = await fakeServer((n, ws) => closeWith(ws, 4401));
  let client;
  try {
    client = await startClient({ url: srv.url, token: 'x'.repeat(24), out: path.join(root, 'nok-out.jsonl'), keepAlive: false });
    await until(() => client.exited !== null, { ms: 30_000, what: 'Godot の終了' });
    assert.equal(srv.times.length, 1);
    assert.ok(!client.log().includes('ペアリングが無効です'), '通常のセッションでは、ペアリングの扱いをしない');
  } finally { client?.stop(); srv.close(); }
});
