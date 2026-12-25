// M49: godra egg serve のチャレンジ応答認証（proto 2）。トークンを ws:// に流さず、サーバーもトークンを知っていると証明させる（相互認証）。
// 単体（proof・hello の検証・proto 1 の扱い・最小長）→ 偽の Egg（ws）で実サーバー → 実際の Godot のブリッジ（本物のサーバー・偽のサーバー・challenge を送らないサーバー・旧版のブリッジ）。
// 本物の ~/.local/state/godra は使わない（GODRA_HOME は一時フォルダ）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket, { WebSocketServer } from 'ws';
import { findGodot, isolatedEnv } from '../src/core/godot.js';
import { inject, retract } from '../src/core/inject.js';
import {
  CLOSE_REASONS, LABEL_CLIENT, LABEL_SERVER, LEGACY_WARNING, PROTO, TOKEN_MIN, challengeMessage, createLegacyWarner, hostWarnings, isProto2, legacyAllowed, legacyModeFrom,
  makeProofCheck, newNonce, parseHelloV2, proofOf, resolveToken, welcomeMessage,
} from '../src/core/egg-serve.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ Godot を使うテストは skip */ }
const skipGodot = godotPath ? false : 'Godot が見つからないため';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m49-')));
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

// 起動中の supervisor を待たせないよう、CLI は非同期で動かす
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

// 後で、ログ・session.json・出力のどこにも残っていないことを確かめる値（トークン・nonce・cnonce・proof）
const secrets = new Set();
const secretTokens = new Set();
const keep = (...vals) => { for (const v of vals) if (typeof v === 'string' && v.length >= 20) secrets.add(v); };

const running = new Set();
after(async () => {
  for (const s of [...running]) { try { s.child?.kill('SIGKILL'); s.stop?.(); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// テストの外で作る、独立した実装（src の関数に頼らない）。仕様のラベルと形を、ここに直接書く
const spec = (token, who, nonce, cnonce) => crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`godra-egg/v2 ${who}|${nonce}|${cnonce}`).digest('hex');
const hex = (n) => crypto.randomBytes(n).toString('hex');

// egg serve を前面で起動する（--json）
async function serve({ args = [], env = {}, host = '127.0.0.1', cwd = root } = {}) {
  if (!args.includes('--token') && !env.GODRA_TOKEN) fs.rmSync(path.join(state, 'egg-token'), { force: true });
  const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', '0', '--host', host, '--json', ...args], { cwd, env: { ...baseEnv, ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  const first = await Promise.race([until(() => s.out.includes('\n') && s.out.split('\n')[0], { what: 'egg serve の起動' }), s.closed.then(() => null)]);
  if (!first) throw new Error(`egg serve が起動しませんでした: ${s.err}`);
  s.info = JSON.parse(first).result;
  s.id = s.info.id; s.token = s.info.token; s.port = Number(new URL(s.info.url).port);
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host; // 全アドレスで待ち受けても、つなぐのは 127.0.0.1
  s.url = `ws://${connectHost.includes(':') ? `[${connectHost}]` : connectHost}:${s.port}`;
  s.sdir = path.join(state, 'sessions', s.id);
  if (typeof s.token === 'string') secretTokens.add(s.token);
  s.session = () => { try { return JSON.parse(fs.readFileSync(path.join(s.sdir, 'session.json'), 'utf8')); } catch { return null; } };
  s.log = () => { try { return fs.readFileSync(path.join(s.sdir, 'supervisor.log'), 'utf8'); } catch { return ''; } };
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}
const statusIs = (s, st) => () => s.session()?.status === st;

const FAKE_STATE = { scene: 'res://fake.tscn', frames: 1, time: 0.5, paused: false, nodes: 3 };
// 偽の Egg（proto 2）。challenge を受けたら、proof 付きの hello を返し、welcome を確かめて ready を送る。
// mutate(hello, c) で、hello を細工できる（proof の取り違え・形の不正など）。proof は、独立した実装（spec）で作る
function eggClient(url, token, { mutate, send = true, ready = true, handler, ws: wsOpts } = {}) {
  const ws = new WebSocket(url, wsOpts);
  const c = { ws, msgs: [], code: null, nonce: null, cnonce: null, hello: null, welcome: null, welcomeOk: null, opened: false };
  c.closed = new Promise((res) => ws.on('close', (code) => { c.code = code; res(code); }));
  ws.on('open', () => { c.opened = true; });
  ws.on('error', () => {});
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    c.msgs.push(m);
    if (m.ev === 'challenge' && !c.hello) {
      c.nonce = m.nonce;
      c.cnonce = hex(16);
      let hello = { ev: 'hello', proto: 2, cnonce: c.cnonce, proof: spec(token, 'client', m.nonce, c.cnonce), godot: '4.7-fake', headless: false };
      if (mutate) hello = mutate(hello, c) ?? hello;
      c.hello = hello;
      keep(c.nonce, c.cnonce, hello.proof);
      if (send) ws.send(JSON.stringify(hello));
    } else if (m.ev === 'welcome') {
      c.welcome = m;
      c.welcomeOk = typeof m.proof === 'string' && m.proof === spec(token, 'server', c.nonce, c.cnonce);
      keep(m.proof);
      if (ready) ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
    } else if (m.id !== undefined) {
      const r = handler ? handler(m) : (m.cmd === 'state' ? FAKE_STATE : m.cmd === 'dx_state' ? { nodes: [], plugins: {} } : m.cmd === 'exec' ? { value: 2 } : {});
      if (r !== undefined) ws.send(JSON.stringify({ id: m.id, ok: true, result: r }));
    }
  });
  c.close = () => ws.terminate();
  return c;
}
// proto 1 の偽ブリッジ（旧方式。challenge は読まずに、すぐ hello を送る）
function legacyClient(url, token, { hello = {} } = {}) {
  const ws = new WebSocket(url);
  const c = { ws, msgs: [], code: null };
  c.closed = new Promise((res) => ws.on('close', (code) => { c.code = code; res(code); }));
  ws.on('error', () => {});
  ws.on('open', () => {
    ws.send(JSON.stringify({ ev: 'hello', token, proto: 1, godot: '4.7-fake', headless: false, ...hello }));
    ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
  });
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    c.msgs.push(m);
    if (m.id !== undefined) ws.send(JSON.stringify({ id: m.id, ok: true, result: {} }));
  });
  c.close = () => ws.terminate();
  return c;
}
const closedWithin = (c, ms = 8000) => Promise.race([c.closed, sleep(ms).then(() => 'timeout')]);

// ------------------------------------------------------------ 単体

test('仕様のラベルと proof: client / server の向きでラベルが違い、独立した実装（HMAC-SHA256）と一致する。取り違えた proof は通らない（反射攻撃）', () => {
  assert.equal(PROTO, 2);
  assert.equal(LABEL_CLIENT, 'godra-egg/v2 client|');
  assert.equal(LABEL_SERVER, 'godra-egg/v2 server|');
  const token = 'unit-test-token-0123456789abcdef-XYZ';
  const nonce = hex(16);
  const cnonce = hex(16);
  assert.equal(proofOf(token, LABEL_CLIENT, nonce, cnonce), spec(token, 'client', nonce, cnonce));
  assert.equal(proofOf(token, LABEL_SERVER, nonce, cnonce), spec(token, 'server', nonce, cnonce));
  assert.notEqual(spec(token, 'client', nonce, cnonce), spec(token, 'server', nonce, cnonce));
  // key は UTF-8 のバイト列（ASCII 以外のトークンでも、バイト列で決まる）
  assert.equal(proofOf('あ'.repeat(10), LABEL_CLIENT, nonce, cnonce), crypto.createHmac('sha256', Buffer.from('あ'.repeat(10), 'utf8')).update(`godra-egg/v2 client|${nonce}|${cnonce}`).digest('hex'));

  const chk = makeProofCheck(token);
  assert.equal(chk.verifyClient(nonce, cnonce, spec(token, 'client', nonce, cnonce)), true);
  assert.equal(chk.welcomeProof(nonce, cnonce), spec(token, 'server', nonce, cnonce));
  assert.equal(chk.verifyClient(nonce, cnonce, spec(token, 'server', nonce, cnonce)), false, 'server のラベルの proof を、client として通さない');
  assert.equal(chk.verifyClient(nonce, cnonce, spec(token, 'client', cnonce, nonce)), false, 'nonce と cnonce の取り違え');
  assert.equal(chk.verifyClient(hex(16), cnonce, spec(token, 'client', nonce, cnonce)), false, '別の nonce（使い回し）');
  assert.equal(chk.verifyClient(nonce, hex(16), spec(token, 'client', nonce, cnonce)), false, '別の cnonce');
  assert.equal(chk.verifyClient(nonce, cnonce, spec('another-token-another-token-xx', 'client', nonce, cnonce)), false, '別のトークン');
  for (const bad of [undefined, null, 5, [], {}, '', 'a'.repeat(63), 'a'.repeat(65), spec(token, 'client', nonce, cnonce).toUpperCase(), 'g'.repeat(64), `${spec(token, 'client', nonce, cnonce)}\n`]) {
    assert.equal(chk.verifyClient(nonce, cnonce, bad), false, JSON.stringify(bad));
  }
  assert.notEqual(newNonce(), newNonce());
  assert.match(newNonce(), /^[0-9a-f]{32}$/);
  assert.deepEqual(JSON.parse(challengeMessage('a'.repeat(32))), { ev: 'challenge', v: 2, nonce: 'a'.repeat(32) });
  assert.deepEqual(JSON.parse(welcomeMessage('b'.repeat(64))), { ev: 'welcome', proof: 'b'.repeat(64) });
  // close の理由（固定の文字列）は、これまでどおり。proof・nonce は入らない
  assert.deepEqual(CLOSE_REASONS, { 4401: 'unauthorized', 4408: 'hello timeout', 4429: 'too many failures' });
});

test('proto 2 の hello の検証: 形・型・長さ・形式。token が載っていれば不正（平文のトークンを proto 2 の hello に載せない）', () => {
  const good = { ev: 'hello', proto: 2, cnonce: 'a'.repeat(32), proof: 'b'.repeat(64), godot: '4.7', headless: true };
  assert.deepEqual(parseHelloV2(good), { cnonce: 'a'.repeat(32), proof: 'b'.repeat(64), godot: '4.7', headless: true, proto: 2 });
  // 表示に使う値は、型を確かめて切り詰める（形が違っても、認証そのものは止めない。parseHello と同じ）
  assert.deepEqual(parseHelloV2({ ...good, godot: 7, headless: 'yes' }), { cnonce: 'a'.repeat(32), proof: 'b'.repeat(64), godot: null, headless: null, proto: 2 });
  assert.equal(parseHelloV2({ ...good, godot: 'x'.repeat(500) }).godot.length, 64);
  const bads = [
    null, [], 'hello', {}, { ...good, ev: 'ready' }, { ...good, proto: 1 }, { ...good, proto: '2' }, { ...good, proto: 3 },
    { ...good, token: 'x'.repeat(30) }, { ...good, token: '' }, { ...good, token: null },
    { ...good, cnonce: undefined }, { ...good, cnonce: 'a'.repeat(31) }, { ...good, cnonce: 'a'.repeat(33) }, { ...good, cnonce: 'A'.repeat(32) }, { ...good, cnonce: 'g'.repeat(32) }, { ...good, cnonce: 5 },
    { ...good, proof: undefined }, { ...good, proof: 'b'.repeat(63) }, { ...good, proof: 'b'.repeat(65) }, { ...good, proof: 'B'.repeat(64) }, { ...good, proof: 'z'.repeat(64) }, { ...good, proof: ['b'.repeat(64)] },
  ];
  for (const bad of bads) assert.equal(parseHelloV2(bad), null, JSON.stringify(bad));
  assert.equal(isProto2({ proto: 2 }), true);
  assert.equal(isProto2({ proto: 1 }), false);
  assert.equal(isProto2({ proto: '2' }), false);
  assert.equal(isProto2([2]), false);
  assert.equal(isProto2(null), false);
});

test('proto 1 を受けるか: 既定は loopback と Tailscale だけ（LAN・全アドレス・その他は断る）。--legacy-auth はすべて受け、--no-legacy-auth はすべて断る', () => {
  for (const kind of ['loopback', 'tailscale']) assert.equal(legacyAllowed(kind, undefined), true, kind);
  for (const kind of ['lan', 'any', 'other', undefined, 'unknown']) assert.equal(legacyAllowed(kind, undefined), false, String(kind));
  for (const kind of ['loopback', 'tailscale', 'lan', 'any', 'other']) {
    assert.equal(legacyAllowed(kind, true), true, `--legacy-auth ${kind}`);
    assert.equal(legacyAllowed(kind, false), false, `--no-legacy-auth ${kind}`);
  }
  assert.equal(legacyModeFrom({}), undefined);
  assert.equal(legacyModeFrom({ setting: '' }), undefined);
  assert.equal(legacyModeFrom({ setting: 'auto' }), undefined);
  assert.equal(legacyModeFrom({ allowFlag: true }), true);
  assert.equal(legacyModeFrom({ denyFlag: true }), false);
  assert.equal(legacyModeFrom({ setting: 'allow' }), true);
  assert.equal(legacyModeFrom({ setting: '1' }), true);
  assert.equal(legacyModeFrom({ setting: 'deny' }), false);
  assert.equal(legacyModeFrom({ setting: '0' }), false);
  assert.equal(legacyModeFrom({ setting: 'deny', allowFlag: true }), true, 'フラグが優先');
  assert.equal(legacyModeFrom({ setting: 'allow', denyFlag: true }), false, 'フラグが優先');
  assert.throws(() => legacyModeFrom({ allowFlag: true, denyFlag: true }), (e) => e.code === 'USAGE' && e.exit === 2);
  assert.throws(() => legacyModeFrom({ setting: 'maybe' }), (e) => e.code === 'USAGE' && e.exit === 2 && /allow/.test(e.hint));
});

test('proto 1 を受けた警告は、起動中 1 回だけ（接続のたびに出さない）。警告にトークンも相手の値も入らない', () => {
  const lines = [];
  const warn = createLegacyWarner((t) => lines.push(t));
  assert.equal(warn(), true);
  for (let i = 0; i < 5; i++) assert.equal(warn(), false);
  assert.deepEqual(lines, [LEGACY_WARNING]);
  assert.match(LEGACY_WARNING, /proto 1/);
  assert.match(LEGACY_WARNING, /平文/);
  // 別の起動（別のインスタンス）は、また 1 回
  const lines2 = [];
  createLegacyWarner((t) => lines2.push(t))();
  assert.equal(lines2.length, 1);
});

test('トークンの最小長: 指定する（--token / GODRA_TOKEN）トークンは 24 文字以上。短いものは USAGE（理由と対処つき）。生成するトークンは変えない', () => {
  assert.equal(TOKEN_MIN, 24);
  assert.deepEqual(resolveToken({ flag: 'f'.repeat(24) }), { token: 'f'.repeat(24), source: 'flag' });
  assert.deepEqual(resolveToken({ env: 'e'.repeat(24) }), { token: 'e'.repeat(24), source: 'env' });
  for (const [o, where] of [[{ flag: 'f'.repeat(23) }, '--token'], [{ env: 'e'.repeat(23) }, 'GODRA_TOKEN'], [{ flag: 'x'.repeat(16) }, '--token'], [{ flag: 'x' }, '--token']]) {
    assert.throws(() => resolveToken(o), (e) => e.code === 'USAGE' && e.exit === 2 && e.message.includes(where) && /短すぎ/.test(e.message) && /24 文字以上/.test(e.message) && /総当たり/.test(e.hint) && /指定をやめれば/.test(e.hint), JSON.stringify(o));
  }
  assert.match(resolveToken({}).token, /^[0-9a-f]{64}$/, '生成するトークンは、これまでどおり 32 バイトの hex');
});

test('LAN・全アドレスの警告: トークンは送られないが、通信の内容は暗号化されない', () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.5']) {
    const w = hostWarnings(host).join('\n');
    assert.match(w, /トークンは送られませんが、通信の内容は暗号化されません/, host);
    assert.match(w, /信頼できるネットワークだけで使ってください/, host);
    assert.ok(!/盗聴でトークンが見え/.test(w), 'トークンが見える、とは書かない');
  }
  assert.deepEqual(hostWarnings('127.0.0.1'), []);
  assert.deepEqual(hostWarnings('100.101.102.103'), []);
});

// ------------------------------------------------------------ CLI（最小長・フラグ）

test('CLI: 24 文字未満の --token / GODRA_TOKEN は USAGE（exit 2）で、何も起動しない。--legacy-auth と --no-legacy-auth の併用・読めない環境変数も USAGE', async () => {
  const short = 'short-token-23-chars-xx'; // 23 文字
  assert.equal(short.length, 23);
  const a = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--token', short, '--json']);
  assert.equal(a.code, 2, a.err);
  const e1 = JSON.parse(a.err).error;
  assert.equal(e1.code, 'USAGE');
  assert.match(e1.message, /--token/);
  assert.match(e1.message, /24 文字以上/);
  assert.match(e1.hint, /指定をやめれば/);
  assert.ok(!a.err.includes(short) && !a.out.includes(short), '短いトークンの値そのものを出さない');
  const b = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--json'], { env: { GODRA_TOKEN: short } });
  assert.equal(b.code, 2, b.err);
  assert.match(JSON.parse(b.err).error.message, /GODRA_TOKEN/);
  const c = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--legacy-auth', '--no-legacy-auth', '--json']);
  assert.equal(c.code, 2, c.err);
  assert.match(JSON.parse(c.err).error.message, /同時に使えません/);
  const d = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--json'], { env: { GODRA_EGG_LEGACY_AUTH: 'maybe' } });
  assert.equal(d.code, 2, d.err);
  assert.match(JSON.parse(d.err).error.message, /GODRA_EGG_LEGACY_AUTH/);
  assert.ok(!fs.existsSync(path.join(state, 'sessions')) || fs.readdirSync(path.join(state, 'sessions')).every((id) => !fs.existsSync(path.join(state, 'sessions', id, 'session.json'))), '何も起動していない');
  // 24 文字以上なら起動できる（指定したトークンは、そのまま使われる）
  const ok = 'c'.repeat(24);
  const s = await serve({ args: ['--token', ok] });
  try {
    assert.equal(s.info.tokenSource, 'flag');
    const cl = eggClient(s.url, ok);
    await until(statusIs(s, 'ready'), { what: '指定したトークンでの proto 2' });
    assert.equal(cl.welcomeOk, true);
    cl.close();
  } finally { await s.stop(); }
});

// ------------------------------------------------------------ 偽の Egg（ws）で、実際のサーバー

test('proto 2 の通し: challenge（v=2 / 32 文字の hex の nonce・接続ごとに新しい）→ hello（proof・cnonce。token なし）→ welcome（正しい proof）→ ready → コマンド', async () => {
  const s = await serve();
  try {
    const a = eggClient(s.url, s.token);
    await until(statusIs(s, 'ready'), { what: 'proto 2 の ready' });
    const ch = a.msgs[0];
    assert.deepEqual(Object.keys(ch).sort(), ['ev', 'nonce', 'v']);
    assert.equal(ch.ev, 'challenge');
    assert.equal(ch.v, 2);
    assert.match(ch.nonce, /^[0-9a-f]{32}$/);
    // 順序: challenge → welcome。welcome の proof は、独立した実装（spec）で作ったサーバー側の proof と一致する
    assert.equal(a.msgs[1].ev, 'welcome');
    assert.deepEqual(Object.keys(a.msgs[1]).sort(), ['ev', 'proof']);
    assert.equal(a.welcomeOk, true);
    assert.equal(a.msgs[1].proof, spec(s.token, 'server', a.nonce, a.cnonce));
    assert.ok(!('token' in a.hello), 'hello にトークンを載せていない');
    assert.equal(a.hello.proto, 2);
    // 接続ごとに新しい nonce
    const b = eggClient(s.url, s.token, { send: false }); // challenge を読むだけ（hello は送らない）
    await until(() => b.nonce, { what: '2 本目の challenge' });
    assert.notEqual(b.nonce, a.nonce);
    b.close();
    // session.json: proto は 2、トークン・nonce・proof は無い
    const sess = JSON.parse(fs.readFileSync(path.join(s.sdir, 'session.json'), 'utf8'));
    assert.deepEqual(sess.hello, { godot: '4.7-fake', headless: false, proto: 2 });
    // 認証後は、これまでどおりコマンドが通る
    const st = await godra(['state', '-s', s.id]);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /fake\.tscn/);
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id])).code, 0, 'exec（exec.log を作る）');
    a.close();
  } finally { await s.stop(); }
});

// 失敗は同じ相手（IP）につき 1 分に 10 回で拒否される（4429）ので、失敗の種類は、サーバーを分けて確かめる（1 つのサーバーで 9 回まで）
const tryHello = async (s, mutate, label) => {
  const c = eggClient(s.url, s.token, { mutate, ready: false });
  const code = await closedWithin(c);
  assert.equal(code, 4401, label);
  assert.equal(c.welcome, null, `${label}: welcome を返さない`);
  return c;
};

test('proof が違えば 4401（1）: トークン違い・nonce の使い回し（別の接続の proof）・client / server のラベルの取り違え（反射）・nonce と cnonce の入れ替え', async () => {
  const s = await serve();
  try {
    // 別の接続で、正しく通った proof（盗聴された想定）
    const spy = eggClient(s.url, s.token);
    await until(() => spy.welcome, { what: '盗聴される側の接続' });
    const stolen = spy.hello; // { cnonce, proof }（別の nonce 用）
    spy.close();
    await tryHello(s, (h, c) => ({ ...h, proof: spec('x'.repeat(40), 'client', c.nonce, c.cnonce) }), 'トークン違い');
    await tryHello(s, (h) => ({ ...h, cnonce: stolen.cnonce, proof: stolen.proof }), 'nonce の使い回し（別の接続の cnonce と proof）');
    await tryHello(s, (h) => ({ ...h, proof: stolen.proof }), 'nonce の使い回し（別の接続の proof だけ）');
    await tryHello(s, (h, c) => ({ ...h, proof: spec(s.token, 'server', c.nonce, c.cnonce) }), 'ラベルの取り違え（サーバー側の proof を client として）');
    await tryHello(s, (h, c) => ({ ...h, proof: spec(s.token, 'client', c.cnonce, c.nonce) }), 'nonce と cnonce の入れ替え');
    await tryHello(s, (h, c) => ({ ...h, proof: spec(s.token, 'client', c.nonce, hex(16)) }), '別の cnonce で作った proof');
    await tryHello(s, (h, c) => ({ ...h, proof: spec(s.token, 'client', c.nonce, c.cnonce).replace(/^./, (x) => (x === '0' ? '1' : '0')) }), '1 文字違いの proof');
    assert.equal(s.session().status, 'waiting', 'どれも認証されていない');
    keep(stolen.proof, stolen.cnonce);
  } finally { await s.stop(); }
});

test('proof が違えば 4401（2）: proof・cnonce の形式の不正（大文字・長さ・hex でない・欠落・型）', async () => {
  const s = await serve();
  try {
    await tryHello(s, (h) => ({ ...h, proof: h.proof.toUpperCase() }), '大文字の proof');
    await tryHello(s, (h) => ({ ...h, proof: h.proof.slice(0, 63) }), '短い proof');
    await tryHello(s, (h) => ({ ...h, proof: `${h.proof}0` }), '長い proof');
    await tryHello(s, (h) => ({ ...h, proof: 'z'.repeat(64) }), 'hex でない proof');
    await tryHello(s, (h) => ({ ...h, proof: undefined }), 'proof が無い');
    await tryHello(s, (h) => ({ ...h, proof: 123 }), '数値の proof');
    await tryHello(s, (h) => ({ ...h, cnonce: 'A'.repeat(32) }), '大文字の cnonce');
    await tryHello(s, (h) => ({ ...h, cnonce: h.cnonce.slice(0, 30) }), '短い cnonce');
    assert.equal(s.session().status, 'waiting');
  } finally { await s.stop(); }
});

test('proof が違えば 4401（3）: ev が違う。proto 2 の hello に token が載っていれば、proof が正しくても拒否する（平文のトークンを受理しない）', async () => {
  const s = await serve();
  try {
    await tryHello(s, (h) => ({ ...h, ev: 'ready' }), 'ev が hello でない');
    const withToken = await tryHello(s, (h) => ({ ...h, token: s.token }), 'proto 2 の hello に token（正しいトークン）');
    assert.equal(withToken.welcome, null);
    await tryHello(s, (h) => ({ ...h, token: '' }), 'proto 2 の hello に token（空）');
    await tryHello(s, (h) => ({ ...h, token: null }), 'proto 2 の hello に token（null）');
    // proto が 2 でなければ proto 1 の扱い: loopback は受けるが、proof だけで token が無いので、通らない
    await tryHello(s, (h) => ({ ...h, proto: 3 }), 'proto 3（未知）');
    assert.equal(s.session().status, 'waiting');
  } finally { await s.stop(); }
});

test('hello のフィールドの型: godot / headless が不正な型でも、proof が正しければ通り、表示用の値は null になる（切り詰めも効く）', async () => {
  const s = await serve();
  try {
    const a = eggClient(s.url, s.token, { mutate: (h) => ({ ...h, godot: 12345, headless: 'yes' }) });
    await until(statusIs(s, 'ready'), { what: 'ready' });
    assert.deepEqual(s.session().hello, { godot: null, headless: null, proto: 2 });
    a.close();
    await until(statusIs(s, 'waiting'), { what: '切断' });
    const b = eggClient(s.url, s.token, { mutate: (h) => ({ ...h, godot: 'g'.repeat(500) }) });
    await until(statusIs(s, 'ready'), { what: 'ready（2 本目）' });
    assert.equal(s.session().hello.godot.length, 64);
    b.close();
  } finally { await s.stop(); }
});

test('認証前の制限は proto 2 でも効く: 4KB の上限・5 秒の期限（4408）・失敗の回数制限（10 回 / 分で拒否 4429）', async () => {
  const s = await serve();
  try {
    // 4KB を超える hello（proof が正しくても）は、読まずに切る（4401 でも 4408 でもない）
    const big = eggClient(s.url, s.token, { mutate: (h) => ({ ...h, pad: 'p'.repeat(5000) }), ready: false });
    const bigCode = await closedWithin(big);
    assert.notEqual(bigCode, 'timeout');
    assert.notEqual(bigCode, 4408);
    assert.equal(big.welcome, null);
    // 5 秒以内に hello が来なければ 4408（challenge は受けたが答えない）
    const t0 = Date.now();
    const idle = eggClient(s.url, s.token, { send: false });
    assert.equal(await closedWithin(idle, 12_000), 4408);
    const ms = Date.now() - t0;
    assert.ok(ms >= 4500 && ms < 9000, `約 5 秒（${ms}ms）`);
    assert.equal(idle.msgs.length, 1, 'challenge だけ受けた');
    assert.equal(s.session().status, 'waiting');
    // 失敗（間違った proof）が続くと、その相手を拒否する。ここまでの失敗: 4KB・4408 の 2 回 → あと 8 回で 10 回
    for (let i = 0; i < 8; i++) {
      const c = eggClient(s.url, s.token, { mutate: (h) => ({ ...h, proof: hex(32) }) });
      assert.equal(await closedWithin(c), 4401, `${i} 回目の失敗`);
    }
    const blocked = eggClient(s.url, s.token);
    assert.equal(await closedWithin(blocked), 4429, '10 回の失敗のあとは、正しい proof でも拒否中（4429）');
    assert.equal(blocked.msgs.length, 0, '拒否中の相手には、challenge も送らない（理由のコードだけ）');
    assert.match(s.log(), /auth failed: peer=127\.0\.0\.1 code=44/, '知らせ（同じ相手には 1 分に 1 回）');
    assert.equal(s.session().status, 'waiting');
  } finally { await s.stop(); }
});

test('proto 1 の扱い（loopback）: 既定で受ける。受けたら警告 1 行（起動中 1 回だけ。ログと画面）。旧ブリッジが challenge を無視して、先に hello を送ってきても落ちない', async () => {
  const s = await serve();
  try {
    const a = legacyClient(s.url, s.token);
    await until(statusIs(s, 'ready'), { what: 'proto 1 の ready' });
    assert.equal(a.msgs[0].ev, 'challenge', 'proto 1 のブリッジにも、challenge は送られる（未知の ev として無視される）');
    assert.equal(a.msgs.some((m) => m.ev === 'welcome'), false, 'proto 1 には welcome を返さない');
    assert.deepEqual(s.session().hello, { godot: '4.7-fake', headless: false, proto: 1 });
    a.close();
    await until(statusIs(s, 'waiting'), { what: '切断' });
    const b = legacyClient(s.url, s.token); // 2 本目
    await until(statusIs(s, 'ready'), { what: '2 本目の proto 1' });
    b.close();
    await sleep(300);
    assert.equal((s.log().match(/proto 1/g) ?? []).length, 1, `ログの警告は 1 回: ${s.log()}`);
    assert.equal((s.err.match(/proto 1 のブリッジ（トークンを平文で送る旧方式）の接続を受け入れました/g) ?? []).length, 1, `画面の警告も 1 回: ${s.err}`);
    // 間違ったトークンは、これまでどおり 4401
    const bad = legacyClient(s.url, 'wrong-token-wrong-token-wrong-0');
    assert.equal(await closedWithin(bad), 4401);
  } finally { await s.stop(); }
});

test('proto 1 の扱い（LAN・全アドレス・その他）: 既定は断る（4401。hello の中身は見ない）。--legacy-auth で受け、--no-legacy-auth は loopback でも断る。proto 2 はどこでも通る', async () => {
  // 全アドレス（0.0.0.0）のリスナー。127.0.0.1 から来ても、リスナーの種類（any）で決める
  const any = await serve({ host: '0.0.0.0' });
  try {
    const good = legacyClient(any.url, any.token);
    assert.equal(await closedWithin(good), 4401, '正しいトークンの proto 1 も、全アドレスのリスナーでは断る');
    assert.equal(good.msgs.some((m) => m.ev !== 'challenge'), false);
    // 中身を見ずに断る: トークンが無い・壊れた hello も、同じ 4401（ただし JSON として読めないものは、これまでどおり 4401）
    const noTok = legacyClient(any.url, undefined);
    assert.equal(await closedWithin(noTok), 4401);
    assert.match(any.log(), /auth failed: peer=127\.0\.0\.1 code=4401 why=legacy/);
    assert.match(any.err, /proto 1（トークンを平文で送る旧方式）の接続を断りました（相手: 127\.0\.0\.1）。Egg を更新してください/);
    assert.ok(!any.err.includes(any.token), '画面にトークンは出ない');
    assert.equal(any.log().includes(LEGACY_WARNING), false, '受けていないので、受け入れの警告は無い');
    // proto 2 は、全アドレスでも通る
    const p2 = eggClient(any.url, any.token);
    await until(statusIs(any, 'ready'), { what: '全アドレスでの proto 2' });
    assert.equal(p2.welcomeOk, true);
    p2.close();
  } finally { await any.stop(); }

  // --legacy-auth: 全アドレスでも受ける（警告つき）
  const allow = await serve({ host: '0.0.0.0', args: ['--legacy-auth'] });
  try {
    const c = legacyClient(allow.url, allow.token);
    await until(statusIs(allow, 'ready'), { what: '--legacy-auth の proto 1' });
    c.close();
    await until(() => allow.log().includes('proto 1'), { what: '警告' });
  } finally { await allow.stop(); }

  // 環境変数 GODRA_EGG_LEGACY_AUTH=allow も同じ。設定ファイル（config.json の egg.legacyAuth）も同じ
  const envAllow = await serve({ host: '0.0.0.0', env: { GODRA_EGG_LEGACY_AUTH: 'allow' } });
  try {
    const c = legacyClient(envAllow.url, envAllow.token);
    await until(statusIs(envAllow, 'ready'), { what: '環境変数の proto 1' });
    c.close();
  } finally { await envAllow.stop(); }
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ egg: { legacyAuth: 'allow' } }));
  const confAllow = await serve({ host: '0.0.0.0' });
  try {
    const c = legacyClient(confAllow.url, confAllow.token);
    await until(statusIs(confAllow, 'ready'), { what: '設定ファイルの proto 1' });
    c.close();
    // フラグは設定より優先
  } finally { await confAllow.stop(); }
  const flagDeny = await serve({ host: '0.0.0.0', args: ['--no-legacy-auth'] });
  try { assert.equal(await closedWithin(legacyClient(flagDeny.url, flagDeny.token)), 4401, '--no-legacy-auth が設定の allow に勝つ'); } finally { await flagDeny.stop(); fs.rmSync(path.join(state, 'config.json')); }

  // --no-legacy-auth: loopback のリスナーでも断る。proto 2 は通る
  const deny = await serve({ args: ['--no-legacy-auth'] });
  try {
    assert.equal(await closedWithin(legacyClient(deny.url, deny.token)), 4401);
    const p2 = eggClient(deny.url, deny.token);
    await until(statusIs(deny, 'ready'), { what: '--no-legacy-auth の proto 2' });
    p2.close();
  } finally { await deny.stop(); }
});

test('proto 1 の扱い（Tailscale / LAN の実アドレス）: このマシンに Tailscale があれば既定で受け、LAN のプライベート IPv4 があれば既定で断る', async (t) => {
  const addrs = Object.values(os.networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === 'IPv4').map((a) => a.address);
  const ts = addrs.find((a) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a));
  const lan = addrs.find((a) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a));
  if (!ts && !lan) { t.skip('Tailscale も LAN のアドレスも無いので、単体の判定（legacyAllowed）だけで確かめる'); return; }
  if (ts) {
    const s = await serve({ host: ts });
    try {
      assert.equal(s.info.listen[0].kind, 'tailscale');
      const c = legacyClient(s.url, s.token);
      await until(statusIs(s, 'ready'), { what: 'Tailscale の proto 1' });
      c.close();
    } finally { await s.stop(); }
  }
  if (lan) {
    const s = await serve({ host: lan });
    try {
      assert.equal(s.info.listen[0].kind, 'lan');
      assert.equal(await closedWithin(legacyClient(s.url, s.token)), 4401, 'LAN では proto 1 を断る');
      const p2 = eggClient(s.url, s.token);
      await until(statusIs(s, 'ready'), { what: 'LAN の proto 2' });
      assert.equal(p2.welcomeOk, true);
      p2.close();
      assert.ok(s.info.warnings.some((w) => /トークンは送られませんが、通信の内容は暗号化されません/.test(w)), `LAN の警告: ${s.info.warnings.join(' / ')}`);
    } finally { await s.stop(); }
    const a = await serve({ host: lan, args: ['--legacy-auth'] });
    try {
      const c = legacyClient(a.url, a.token);
      await until(statusIs(a, 'ready'), { what: 'LAN の --legacy-auth' });
      c.close();
    } finally { await a.stop(); }
  }
});

// ------------------------------------------------------------ 実際の Godot のブリッジ

let clientN = 0;
async function startClient({ url, token, out, cmd, keepAlive = true, bridgeDir = path.resolve('bridge'), env: extra = {} }) {
  const dir = path.join(root, `client-${clientN++}`);
  fs.cpSync(path.resolve('test/fixtures/egg-challenge'), dir, { recursive: true });
  const journalFile = path.join(root, `journal-${clientN++}.json`);
  inject({ projectDir: dir, bridgeDir, sessionId: 'm49client', journalFile });
  const logFile = path.join(root, `client-${clientN++}.log`);
  const fd = fs.openSync(logFile, 'a');
  const env = { ...isolatedEnv(path.join(root, 'client-home')), GODRA_URL: url, GODRA_TOKEN: token, GODRA_SESSION: 'm49client', GODRA_FIXED_FPS: '60', GODRA_FROZEN: '0', M49_OUT: out ?? '', M49_CMD: cmd ?? '', ...extra };
  if (keepAlive) env.GODRA_KEEP_ALIVE = '1';
  const child = spawn(godotPath, ['--headless', '--fixed-fps', '60', '--path', dir], { env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const c = { child, dir, logFile, out, exited: null };
  child.on('exit', (code, signal) => { c.exited = code ?? signal; });
  c.log = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  c.events = () => { try { return fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  c.stop = () => { if (c.exited === null) child.kill('SIGKILL'); retract(journalFile); };
  running.add({ child, stop: async () => c.stop() });
  keep(token);
  return c;
}

// 偽のサーバー（なりすまし・旧サーバー）。受信した全メッセージを記録する。トークンは知らない
//   challenge: 'proper'（正しい形の challenge を送る）| 'none'（送らない）
//   welcome: 'wrong'（間違った proof）| 'none'（返さない）| 'bad-shape'（形が違う）
async function impostor({ host = '127.0.0.1', bindHost = host, challenge = 'proper', welcome = 'wrong', execBefore = false, execAfterChallenge = false } = {}) {
  const wss = new WebSocketServer({ host: bindHost, port: 0, maxPayload: 1 << 20 });
  await new Promise((r) => wss.once('listening', r));
  const times = [];
  const received = []; // 受信した全メッセージ（文字列）
  const reqs = []; // upgrade のリクエスト（URL とヘッダー）
  wss.on('connection', (ws, req) => {
    times.push(Date.now());
    reqs.push({ url: req.url, headers: req.headers });
    ws.on('error', () => {});
    const nonce = newNonce();
    keep(nonce);
    if (execAfterChallenge) ws.send(JSON.stringify({ id: 7, cmd: 'exec', args: { code: '1 + 1' } })); // challenge の前に、コマンドを送りつける
    if (challenge === 'proper') ws.send(challengeMessage(nonce));
    ws.on('message', (d) => {
      const text = String(d);
      received.push(text);
      let m = null;
      try { m = JSON.parse(text); } catch { /* 無視 */ }
      if (m?.ev === 'hello' && m.proto === 2) {
        if (execBefore) ws.send(JSON.stringify({ id: 8, cmd: 'exec', args: { code: '2 + 2' } })); // welcome の前に、コマンドを送りつける
        if (welcome === 'wrong') ws.send(JSON.stringify({ ev: 'welcome', proof: hex(32) }));
        else if (welcome === 'bad-shape') ws.send(JSON.stringify({ ev: 'welcome', proof: 5 }));
      }
    });
  });
  const addr = wss.address();
  return { port: addr.port, url: `ws://${host.includes(':') ? `[${host}]` : host}:${addr.port}`, times, received, reqs, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}
const everythingReceived = (srv) => JSON.stringify([srv.received, srv.reqs]);

test('実際のブリッジ + 実際の egg serve: proto 2 の通し（トークンは送らない）。回線を盗聴する側（受信した全バイト）にトークンが現れない', { skip: skipGodot, timeout: 120_000 }, async () => {
  const s = await serve();
  // サーバーとブリッジの間に、全メッセージを記録する中継を置く（ws のメッセージ単位。上り = ブリッジ → サーバー）
  const up = [];
  const down = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (front, req) => {
    const back = new WebSocket(s.url);
    const queue = [];
    front.on('message', (d) => { const t = String(d); up.push(t); if (back.readyState === 1) back.send(t); else queue.push(t); });
    back.on('open', () => { for (const t of queue.splice(0)) back.send(t); });
    back.on('message', (d) => { const t = String(d); down.push(t); front.send(t); });
    front.on('close', () => back.terminate()); back.on('close', () => front.close());
    front.on('error', () => {}); back.on('error', () => {});
  });
  const out = path.join(root, 'e2e-out.jsonl');
  const cmd = path.join(root, 'e2e-cmd.json');
  let client;
  try {
    client = await startClient({ url: `ws://127.0.0.1:${wss.address().port}`, token: s.token, out, cmd });
    await until(statusIs(s, 'ready'), { ms: 60_000, what: 'proto 2 の ready' });
    assert.equal(s.session().hello.proto, 2);
    assert.equal(client.events()[0].signals.server_unverified, true, 'シグナル server_unverified がある');
    assert.equal(client.events()[0].signals.pairing_rejected, true, 'シグナル pairing_rejected は、そのまま');
    assert.equal(client.events().find((e) => e.ev === 'ready').meta, '', 'godra_pair_state は立たない');
    // 上りは hello（proto 2）と ready だけ。トークンは、どこにも無い
    const hello = JSON.parse(up[0]);
    assert.equal(hello.ev, 'hello');
    assert.equal(hello.proto, 2);
    assert.match(hello.cnonce, /^[0-9a-f]{32}$/);
    assert.match(hello.proof, /^[0-9a-f]{64}$/);
    assert.equal('token' in hello, false);
    assert.equal(JSON.parse(down[0]).ev, 'challenge');
    assert.equal(hello.proof, spec(s.token, 'client', JSON.parse(down[0]).nonce, hello.cnonce), 'proof は、仕様どおり（独立した実装と一致）');
    assert.equal(JSON.parse(down[1]).proof, spec(s.token, 'server', JSON.parse(down[0]).nonce, hello.cnonce));
    keep(hello.cnonce, hello.proof, JSON.parse(down[0]).nonce, JSON.parse(down[1]).proof);
    assert.ok(!up.join('\n').includes(s.token), '上りにトークンが現れない');
    // コマンドは、これまでどおり通る
    const st = await godra(['state', '-s', s.id]);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /main\.tscn/);
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id])).out, '2');
    assert.ok(!up.join('\n').includes(s.token) && !down.join('\n').includes(s.token), '全体を通して、トークンが現れない');
  } finally { client?.stop(); wss.close(); for (const c of wss.clients) c.terminate(); await s.stop(); }
});

test('実際のブリッジ + 実際の egg serve: トークン違いは 4401（rejected）で止まる。retry_pairing で再開できる（4401 は、これまでどおり）', { skip: skipGodot, timeout: 120_000 }, async () => {
  const s = await serve();
  const out = path.join(root, 'rej-out.jsonl');
  const cmd = path.join(root, 'rej-cmd.json');
  let client;
  try {
    client = await startClient({ url: s.url, token: 'stale-token-from-yesterday-0123456789abcdef', out, cmd });
    await until(() => client.events().some((e) => e.ev === 'rejected'), { ms: 60_000, what: 'pairing_rejected' });
    const rej = client.events().filter((e) => e.ev === 'rejected');
    assert.equal(rej.length, 1);
    assert.equal(rej[0].code, 4401);
    assert.equal(rej[0].meta, 'rejected', '4401 のメタは "rejected"（server_unverified と区別する）');
    assert.equal(client.events().some((e) => e.ev === 'unverified'), false, 'server_unverified は出ない');
    assert.match(client.log(), /ペアリングが無効です/);
    // 止まっている（自動の再接続をしない）
    await sleep(5000);
    assert.equal(client.events().filter((e) => e.ev === 'rejected').length, 1);
    assert.equal(s.session().status, 'waiting');
    assert.equal(client.exited, null);
    // retry_pairing で、正しいトークン → proto 2 で通る
    fs.writeFileSync(cmd, JSON.stringify({ url: s.url, token: s.token }));
    await until(statusIs(s, 'ready'), { ms: 30_000, what: 'retry_pairing 後の接続' });
    assert.equal(s.session().hello.proto, 2);
    assert.equal(client.events().find((e) => e.ev === 'after_retry').meta, '', 'メタは消える');
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id])).out, '2');
  } finally { client?.stop(); await s.stop(); }
});

test('偽のサーバー（なりすまし）: 正しい形の challenge を送るが、トークンを知らない（welcome の proof が違う）。ブリッジは server_unverified で止まり、再接続しない。トークンは、相手に一切届かない。retry_pairing で再開できる', { skip: skipGodot, timeout: 180_000 }, async () => {
  const fake = await impostor({ welcome: 'wrong' });
  const real = await serve();
  const token = real.token;
  const out = path.join(root, 'fake-out.jsonl');
  const cmd = path.join(root, 'fake-cmd.json');
  let client;
  try {
    client = await startClient({ url: fake.url, token, out, cmd });
    await until(() => client.events().some((e) => e.ev === 'unverified'), { ms: 60_000, what: 'server_unverified のシグナル' });
    const ev = client.events().filter((e) => e.ev === 'unverified');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].meta, 'server_unverified', 'メタは "server_unverified"（4401 の "rejected" と区別）');
    assert.equal(client.events().some((e) => e.ev === 'rejected'), false, 'pairing_rejected は出ない');
    assert.match(client.log(), /サーバーを確かめられませんでした/);
    // 受信した全バイトに、トークンも、その導出物（トークンそのもの以外の秘密）も現れない。送ったのは hello（proto 2）1 通だけ（ready も送らない）
    assert.equal(fake.received.length, 1, `hello だけ: ${fake.received}`);
    const hello = JSON.parse(fake.received[0]);
    assert.equal(hello.proto, 2);
    assert.equal('token' in hello, false);
    assert.ok(!everythingReceived(fake).includes(token), '偽のサーバーが受け取った全メッセージ・ヘッダーに、トークンが現れない');
    keep(hello.cnonce, hello.proof);
    // 止まっている: 自動の再接続をしない（6.5 秒待っても、つないだのは 1 回）
    await sleep(6500);
    assert.equal(fake.times.length, 1, '偽のサーバーに、つなぎ直さない');
    assert.equal(client.exited, null, 'Godot は終わらずに待っている');
    assert.equal(client.events().filter((e) => e.ev === 'unverified').length, 1, 'シグナルは増えない');
    // retry_pairing(url, token) で、本物のサーバーへ（URL を直して再開）
    fs.writeFileSync(cmd, JSON.stringify({ url: real.url, token }));
    await until(statusIs(real, 'ready'), { ms: 30_000, what: 'retry_pairing 後の本物のサーバーへの接続' });
    assert.equal(client.events().find((e) => e.ev === 'after_retry').meta, '', 'メタは消える');
    assert.equal(real.session().hello.proto, 2);
    assert.equal((await godra(['exec', '1 + 1', '-s', real.id])).out, '2');
    assert.equal(fake.times.length, 1);
  } finally { client?.stop(); fake.close(); await real.stop(); }
});

test('偽のサーバー（なりすまし）の変種: welcome の形が違う・welcome が来ない（5 秒）・welcome の前にコマンドを送りつける・challenge の前にコマンドを送りつける。どれも server_unverified（またはコマンドを実行しない）', { skip: skipGodot, timeout: 240_000 }, async () => {
  const token = 'impostor-test-token-0123456789abcdef';
  const run = async (opts, label, { wait = 40_000 } = {}) => {
    const fake = await impostor(opts);
    const out = path.join(root, `imp-${clientN}-out.jsonl`);
    const client = await startClient({ url: fake.url, token, out });
    try {
      await until(() => client.events().some((e) => e.ev === 'unverified'), { ms: wait, what: `${label}: server_unverified` });
      assert.equal(client.events().find((e) => e.ev === 'unverified').meta, 'server_unverified', label);
      assert.ok(!everythingReceived(fake).includes(token), `${label}: トークンが現れない`);
      assert.equal(fake.received.some((t) => /"id":\s*[78]\b/.test(t)), false, `${label}: 送りつけたコマンドに、返事をしない（実行しない）`);
      assert.equal(fake.received.some((t) => JSON.parse(t).ev === 'ready'), false, `${label}: ready も送らない`);
      return fake;
    } finally { client.stop(); fake.close(); }
  };
  await run({ welcome: 'bad-shape' }, '形が違う welcome');
  await run({ welcome: 'wrong', execBefore: true }, 'welcome の前のコマンド');
  const silent = await run({ welcome: 'none' }, 'welcome が来ない', { wait: 40_000 });
  assert.equal(silent.times.length, 1);
  // challenge の前に exec を送りつけられても、実行しない（challenge の待ちの間は、コマンドを捨てる）。そのあとの challenge には応じて、welcome の検証で止まる
  await run({ welcome: 'wrong', execAfterChallenge: true }, 'challenge の前のコマンド');
});

test('challenge を送らないサーバー（proto 2 未対応）+ loopback 以外: トークンを送らず、接続を閉じる。自動の再接続は続ける。godra_pair_state は server_unsupported', { skip: skipGodot, timeout: 120_000 }, async () => {
  // loopback 以外を、このマシンのアドレスで作れるなら、実際に LAN のアドレスで確かめる。作れなければ、loopback 判定を厳しくする GODRA_EGG_PROTO2_ONLY=1 で、同じ経路を通す
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.)/.test(a.address))?.address;
  const cases = [{ label: 'GODRA_EGG_PROTO2_ONLY=1（loopback でもフォールバックしない）', host: '127.0.0.1', env: { GODRA_EGG_PROTO2_ONLY: '1' } }];
  if (lan) cases.push({ label: `実際の非 loopback のアドレス（${lan}）`, host: lan, bindHost: '0.0.0.0', env: {} });
  for (const k of cases) {
    const srv = await impostor({ challenge: 'none', welcome: 'none', host: k.host, bindHost: k.bindHost });
    const token = `legacy-server-token-${hex(8)}`;
    const out = path.join(root, `unsup-${clientN}-out.jsonl`);
    let client;
    try {
      client = await startClient({ url: srv.url, token, out, env: k.env });
      await until(() => srv.times.length >= 3, { ms: 90_000, step: 200, what: `${k.label}: 3 回の接続（再接続は続く）` });
      const gaps = srv.times.slice(1).map((t, i) => (t - srv.times[i]) / 1000);
      // challenge を 2 秒待って閉じ、2 秒後につなぎ直す（約 4 秒間隔）
      for (const g of gaps) assert.ok(g >= 3 && g <= 7, `${k.label}: 間隔 ${g.toFixed(2)} 秒（全体: ${gaps.map((x) => x.toFixed(1))}）`);
      // トークンは、どの接続でも送られない（hello も一切送られない）
      assert.equal(srv.received.length, 0, `${k.label}: 何も送らない: ${srv.received}`);
      assert.ok(!everythingReceived(srv).includes(token), `${k.label}: トークンが現れない`);
      const un = client.events().filter((e) => e.ev === 'unsupported');
      assert.equal(un.length, 1, `${k.label}: シグナルは最初の 1 回だけ`);
      assert.equal(un[0].meta, 'server_unsupported');
      assert.equal(client.events().some((e) => e.ev === 'unverified' || e.ev === 'rejected'), false);
      assert.match(client.log(), /proto 2（チャレンジ応答）に未対応/);
      assert.equal(client.exited, null);
    } finally { client?.stop(); srv.close(); }
  }
});

test('challenge を送らないサーバー + loopback: 2 秒待って、proto 1 の hello（トークン入り）で続ける（今までのサーバー・ローカルの Godot との互換）', { skip: skipGodot, timeout: 120_000 }, async () => {
  const srv = await impostor({ challenge: 'none', welcome: 'none' });
  const token = `loopback-fallback-token-${hex(8)}`;
  const out = path.join(root, 'fallback-out.jsonl');
  let client;
  try {
    client = await startClient({ url: srv.url, token, out });
    await until(() => srv.received.length >= 1, { ms: 60_000, what: 'proto 1 の hello' });
    const waited = (Date.now() - srv.times[0]) / 1000;
    const hello = JSON.parse(srv.received[0]);
    assert.equal(hello.ev, 'hello');
    assert.equal(hello.proto, 1);
    assert.equal(hello.token, token);
    assert.equal(hello.cnonce, undefined);
    assert.ok(waited >= 1.7 && waited < 6, `challenge を約 2 秒待ってから（${waited.toFixed(2)} 秒）`);
    await until(() => srv.received.length >= 2, { what: 'ready' });
    assert.equal(JSON.parse(srv.received[1]).ev, 'ready');
    assert.equal(client.events().some((e) => e.ev === 'unsupported' || e.ev === 'unverified'), false);
  } finally { client?.stop(); srv.close(); }
});

test('旧版のブリッジ（0a592ba の proto 1）: 未知の ev（challenge）で壊れず、loopback の egg serve に、これまでどおりつながる（警告は 1 回）', { skip: skipGodot, timeout: 120_000 }, async (t) => {
  const oldDir = path.join(root, 'old-bridge');
  fs.mkdirSync(oldDir, { recursive: true });
  try {
    const tar = execFileSync('git', ['archive', '0a592ba', 'bridge'], { cwd: path.resolve('.'), maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('tar', ['-x', '-C', oldDir], { input: tar });
  } catch { t.skip('旧版のブリッジ（git の 0a592ba）を取り出せない（履歴が浅い）'); return; }
  assert.ok(fs.existsSync(path.join(oldDir, 'bridge', 'bridge.gd')));
  assert.ok(!fs.readFileSync(path.join(oldDir, 'bridge', 'bridge.gd'), 'utf8').includes('egg_auth'), '旧版（proto 2 の前）のブリッジである');
  const s = await serve();
  const out = path.join(root, 'old-out.jsonl');
  let client;
  try {
    client = await startClient({ url: s.url, token: s.token, out, bridgeDir: path.join(oldDir, 'bridge') });
    await until(statusIs(s, 'ready'), { ms: 60_000, what: '旧版のブリッジの ready' });
    assert.equal(s.session().hello.proto, 1, '旧版は proto 1');
    const st = await godra(['state', '-s', s.id]);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /main\.tscn/);
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id])).out, '2');
    assert.equal(client.exited, null, 'challenge を受けても、Godot は落ちない');
    assert.doesNotMatch(client.log(), /SCRIPT ERROR|Parse Error/);
    assert.equal((s.log().match(/proto 1/g) ?? []).length, 1);
    // 全アドレスのサーバー（既定で proto 1 を断る）には、旧版は入れない（4401。これまでどおり rejected で止まる）
    const any = await serve({ host: '0.0.0.0' });
    const out2 = path.join(root, 'old2-out.jsonl');
    const c2 = await startClient({ url: any.url, token: any.token, out: out2, bridgeDir: path.join(oldDir, 'bridge') });
    try {
      await until(() => c2.events().some((e) => e.ev === 'rejected'), { ms: 60_000, what: '旧版の rejected' });
      assert.equal(any.session().status, 'waiting');
    } finally { c2.stop(); await any.stop(); }
  } finally { client?.stop(); await s.stop(); }
});

test('ローカルのセッション（godra start の Godot とブリッジ）は変わらない: 待たずに proto 1 でつながり、コマンドが通る', { skip: skipGodot, timeout: 120_000 }, async () => {
  const proj = path.join(root, 'local-proj');
  fs.cpSync(path.resolve('test/fixtures/counter'), proj, { recursive: true });
  const t0 = Date.now();
  const r = await godra(['start', '--json'], { cwd: proj, timeout: 90_000 });
  assert.equal(r.code, 0, r.err);
  const info = JSON.parse(r.out).result;
  try {
    const sess = JSON.parse(fs.readFileSync(path.join(state, 'sessions', info.id, 'session.json'), 'utf8'));
    assert.equal(sess.hello.proto, 1, 'ローカルのセッションは、proto 1（challenge を使わない）');
    assert.equal((await godra(['exec', '1 + 1'], { cwd: proj })).out, '2');
    assert.ok(Date.now() - t0 < 60_000);
  } finally { await godra(['stop'], { cwd: proj }); }
});

// ------------------------------------------------------------ 秘密が残らない

test('秘密が残らない: nonce / cnonce / proof / トークンは、ログ・session.json・exec.log・supervisor の出力・--json に残らない（状態フォルダの全ファイルを grep）', async () => {
  const s = await serve();
  try {
    const a = eggClient(s.url, s.token);
    await until(statusIs(s, 'ready'), { what: 'ready' });
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id])).out, '2');
    const bad = eggClient(s.url, s.token, { mutate: (h) => ({ ...h, proof: hex(32) }) });
    assert.equal(await closedWithin(bad), 4401);
    // close の理由は固定の文字列（nonce・proof・トークンを入れない）
    const reasons = [];
    for (let i = 0; i < 2; i++) {
      const ws = new WebSocket(s.url);
      ws.on('error', () => {});
      ws.on('open', () => ws.send(JSON.stringify({ ev: 'hello', proto: 2, cnonce: 'zz', proof: 'zz' })));
      reasons.push(await new Promise((res) => ws.on('close', (code, reason) => res(`${code}:${reason}`))));
    }
    assert.deepEqual(reasons, ['4401:unauthorized', '4401:unauthorized']);
    await sleep(500);
    const info = await godra(['info', '-s', s.id, '--json']);
    keep(a.nonce, a.cnonce, a.hello.proof, a.welcome.proof, bad.nonce, bad.cnonce, bad.hello.proof);
    // egg serve の stdout / stderr（--json の 1 行）: nonce・cnonce・proof は出ない（生成したトークンは、利用者が使うので、起動時の JSON に出る既存の仕様）
    for (const text of [s.out, s.err, info.out, info.err]) {
      for (const v of secrets) assert.ok(!text.includes(v), `出力に秘密が残っている: ${v.slice(0, 8)}…`);
    }
    for (const text of [info.out, info.err, s.err]) assert.ok(!text.includes(s.token), 'トークンは、起動時の JSON 以外に出ない');
    // 状態フォルダの全ファイル
    const files = [];
    const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.isFile()) files.push(p); } };
    walk(state);
    assert.ok(files.some((f) => path.basename(f) === 'exec.log'), 'exec.log が作られている（検査の対象）');
    assert.ok(files.some((f) => path.basename(f) === 'session.json'));
    assert.ok(files.some((f) => path.basename(f) === 'supervisor.log'));
    for (const f of files) {
      const text = fs.readFileSync(f).toString('latin1');
      const utf = fs.readFileSync(f, 'utf8');
      for (const v of secrets) assert.ok(!text.includes(v) && !utf.includes(v), `${path.relative(state, f)} に秘密（nonce / cnonce / proof / トークン）が残っている: ${v.slice(0, 8)}…`);
      if (path.basename(f) === 'egg-token') continue; // 保存したトークンそのもの（置き場所は m36 が確かめる）
      for (const v of secretTokens) assert.ok(!utf.includes(v), `${path.relative(state, f)} にトークンが残っている`);
    }
    a.close();
  } finally { await s.stop(); }
});
