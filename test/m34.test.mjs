// M34: godra egg serve — Egg の待ち受け。Godot は起動せず、後から逆接続してくるブリッジを受ける。
// 実際の Godot（Mac の headless）を端末の代わりのクライアントにする（override.cfg でブリッジを差し込み、GODRA_URL / GODRA_TOKEN / GODRA_KEEP_ALIVE=1 で逆接続させる）。
// 認証・上限・つなぎ直しのように、Godot が要らないものは、ws の偽ブリッジで確かめる。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { assertBundleClean } from './helpers/unzip.mjs';
import { findGodot, isolatedEnv } from '../src/core/godot.js';
import { inject, retract } from '../src/core/inject.js';
import {
  checkHost, createLimiter, hostWarnings, isTailscaleAddress, makeTokenCheck, parseHello, pickHost, resolveToken, tailscaleFromCli, tailscaleFromInterfaces,
} from '../src/core/egg-serve.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ Godot を使うテストは skip */ }
const skipGodot = godotPath ? false : 'Godot が見つからないため';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m34-')));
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

// 起動中の supervisor を待たせないよう、CLI はすべて非同期で動かす（偽ブリッジは、このプロセスの中で応答する）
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
const json = (r) => JSON.parse(r.out).result;
const errJson = (r) => JSON.parse(r.err).error;

const running = new Set(); // 後片付け用
// egg serve を前面で起動して、起動時の JSON（--json）を読む
async function serve({ args = [], env = {}, cwd = root, host = '127.0.0.1', port } = {}) {
  port ??= 0; // --port 0（OS に選ばせる）。実際の port は、起動時の JSON の url から読む（freePort の、取得→閉じる→再バインドの競合を避ける）
  fs.rmSync(path.join(state, 'egg-token'), { force: true }); // 保存済みのトークン（m36 が確かめる）を持ち越さない。この m34 は、起動ごとに生成される前提
  const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', String(port), ...(host ? ['--host', host] : []), '--json', ...args], { cwd, env: { ...baseEnv, ...env } });
  const s = { child, port, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  const first = await Promise.race([
    until(() => s.out.includes('\n') && s.out.split('\n')[0], { ms: 20_000, what: 'egg serve の起動' }),
    s.closed.then(() => null),
  ]);
  s.info = first ? JSON.parse(first).result : null;
  if (s.info) { s.id = s.info.id; s.url = s.info.url; s.token = s.info.token; s.port = Number(new URL(s.info.url).port); }
  s.session = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8')); } catch { return null; } };
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}

// ws の偽ブリッジ。hello → ready を送り、コマンドには handler の戻り値で答える
const FAKE_STATE = { scene: 'res://fake.tscn', frames: 1, time: 0.5, paused: false, nodes: 3 };
function fakeBridge(url, token, { handler, autoPong = true, ready = true, hello = {} } = {}) {
  const ws = new WebSocket(url, { autoPong });
  const b = { ws, got: [], opened: false };
  b.closed = new Promise((res) => ws.on('close', (code) => res(code)));
  ws.on('open', () => {
    b.opened = true;
    ws.send(JSON.stringify({ ev: 'hello', token, proto: 1, godot: '4.7-fake', headless: false, ...hello }));
    if (ready) ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
  });
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    b.got.push(m);
    const r = handler ? handler(m) : defaultHandler(m);
    if (r !== undefined) ws.send(JSON.stringify({ id: m.id, ok: true, result: r }));
  });
  ws.on('error', () => {});
  b.close = () => ws.terminate();
  return b;
}
function defaultHandler(m) {
  if (m.cmd === 'state') return FAKE_STATE;
  if (m.cmd === 'dx_state') return { nodes: [], plugins: {} };
  if (m.cmd === 'exec') return { value: 42 };
  if (m.cmd === 'freeze' || m.cmd === 'thaw') return {};
  return {};
}
const statusIs = (s, st) => () => s.session()?.status === st;

after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------ 単体（待ち受けアドレス・トークン・検証・制限）

test('--host の選び方: Tailscale（100.64.0.0/10）→ tailscale ip -4 → 127.0.0.1。ネットワークインターフェースの一覧を差し込める', () => {
  assert.equal(isTailscaleAddress('100.64.0.1'), true);
  assert.equal(isTailscaleAddress('100.127.255.254'), true);
  assert.equal(isTailscaleAddress('100.63.255.255'), false);
  assert.equal(isTailscaleAddress('100.128.0.1'), false);
  assert.equal(isTailscaleAddress('10.0.0.1'), false);
  assert.equal(isTailscaleAddress('100.64.0.1.2'), false);

  const lan = [{ address: '192.168.1.5', family: 'IPv4', internal: false }];
  const ts = [{ address: 'fe80::1', family: 'IPv6', internal: false }, { address: '100.101.102.103', family: 'IPv4', internal: false }];
  const never = () => { throw new Error('tailscale なし'); };
  // インターフェースにあれば、それ（family が数値の古い Node の形も読む）
  assert.deepEqual(pickHost({ interfaces: { en0: lan, utun4: ts }, tailscaleRun: never }), { host: '100.101.102.103', source: 'tailscale', via: 'interface utun4' });
  assert.equal(pickHost({ interfaces: { utun4: [{ address: '100.100.1.1', family: 4, internal: false }] }, tailscaleRun: never }).host, '100.100.1.1');
  // 内部（loopback など）のものは使わない
  assert.equal(pickHost({ interfaces: { lo: [{ address: '100.100.1.1', family: 'IPv4', internal: true }] }, tailscaleRun: never }).host, '127.0.0.1');
  // インターフェースに無ければ tailscale ip -4（複数行なら先頭）
  assert.deepEqual(pickHost({ interfaces: { en0: lan }, tailscaleRun: () => '100.90.80.70\nfd7a::1\n' }), { host: '100.90.80.70', source: 'tailscale', via: 'tailscale ip -4' });
  // どちらも無ければ 127.0.0.1 に戻し、理由を知らせる
  const none = pickHost({ interfaces: { en0: lan }, tailscaleRun: never });
  assert.equal(none.host, '127.0.0.1');
  assert.equal(none.source, 'fallback');
  assert.match(none.notice, /Tailscale が見つからないので 127\.0\.0\.1 で待ち受けます。LAN から使うときは --host を指定してください/);
  // tailscale の出力が Tailscale のアドレスでなければ使わない
  assert.equal(tailscaleFromCli(() => 'not-an-ip'), null);
  assert.equal(tailscaleFromCli(() => '192.168.0.9'), null);
  assert.equal(tailscaleFromInterfaces(undefined), null);
  // --host の明示が最優先（インターフェースは見ない）
  assert.deepEqual(pickHost({ host: '192.168.1.5', interfaces: { utun4: ts } }), { host: '192.168.1.5', source: 'flag' });
});

test('--host の警告と形式の確認: 0.0.0.0 や Tailscale 以外のアドレスは警告、127.0.0.1 と Tailscale は警告なし', () => {
  assert.deepEqual(hostWarnings('127.0.0.1'), []);
  assert.deepEqual(hostWarnings('localhost'), []);
  assert.deepEqual(hostWarnings('100.101.102.103'), []);
  assert.match(hostWarnings('0.0.0.0')[0], /0\.0\.0\.0.*すべてのネットワーク.*トークンは送られませんが、通信の内容は暗号化されません/);
  assert.match(hostWarnings('192.168.1.5')[0], /Tailscale のアドレスではありません/);
  assert.doesNotThrow(() => checkHost('100.64.0.1'));
  assert.doesNotThrow(() => checkHost('my-mac.local'));
  assert.doesNotThrow(() => checkHost('::1'));
  for (const bad of ['', ' ', 'a b', 'x;y', '-bad']) assert.throws(() => checkHost(bad), (e) => e.code === 'USAGE' && e.exit === 2, JSON.stringify(bad));
});

test('トークン: --token > GODRA_TOKEN > 生成（32 バイトの hex）。弱いものは断る。検証は多バイト文字でも例外にならない', () => {
  const g = resolveToken({});
  assert.equal(g.source, 'generated');
  assert.match(g.token, /^[0-9a-f]{64}$/);
  assert.notEqual(resolveToken({}).token, g.token);
  assert.deepEqual(resolveToken({ flag: 'f'.repeat(24), env: 'e'.repeat(24) }), { token: 'f'.repeat(24), source: 'flag' });
  assert.deepEqual(resolveToken({ env: 'e'.repeat(24) }), { token: 'e'.repeat(24), source: 'env' });
  assert.equal(resolveToken({ env: '' }).source, 'generated');
  for (const bad of ['short', 'a b'.repeat(8), 'あ'.repeat(20), 'x'.repeat(300)]) assert.throws(() => resolveToken({ flag: bad }), (e) => e.code === 'USAGE', bad.slice(0, 10));

  const ok = makeTokenCheck('a'.repeat(64));
  assert.equal(ok('a'.repeat(64)), true);
  assert.equal(ok('a'.repeat(63)), false);
  assert.equal(ok('b'.repeat(64)), false);
  assert.equal(ok('€'.repeat(64)), false, '文字数は同じでもバイト長が違うものでも、例外にしない');
  assert.equal(ok(undefined), false);
  assert.equal(ok(['a']), false);
});

test('hello の検証: 型を確かめ、表示に使う値は切り詰める（ブリッジの値は信頼しない）', () => {
  assert.deepEqual(parseHello({ ev: 'hello', token: 't', godot: '4.7', headless: true, proto: 1 }), { token: 't', godot: '4.7', headless: true, proto: 1 });
  assert.deepEqual(parseHello({ ev: 'hello', token: 't', godot: 7, headless: 'yes', proto: 1.5 }), { token: 't', godot: null, headless: null, proto: null });
  assert.equal(parseHello({ ev: 'hello', token: 't', godot: 'x'.repeat(500) }).godot.length, 64);
  for (const bad of [null, [], 'hello', {}, { ev: 'ready' }, { ev: 'hello' }, { ev: 'hello', token: 5 }, { ev: 'hello', token: '' }, { ev: 'hello', token: 'x'.repeat(513) }]) {
    assert.equal(parseHello(bad), null, JSON.stringify(bad));
  }
});

test('制限: 同じ相手の失敗が 1 分に 10 回で、その相手を 1 分間拒否する。別の相手には影響しない。記録は上限を超えない', () => {
  let t = 1_000_000;
  const lim = createLimiter({ now: () => t });
  for (let i = 0; i < 9; i++) { lim.fail('1.1.1.1'); t += 1000; }
  assert.equal(lim.blocked('1.1.1.1'), false);
  lim.fail('1.1.1.1'); // 10 回目
  assert.equal(lim.blocked('1.1.1.1'), true);
  assert.equal(lim.blocked('2.2.2.2'), false);
  t += 59_000;
  assert.equal(lim.blocked('1.1.1.1'), true, '拒否中');
  lim.fail('1.1.1.1'); // 拒否中の失敗は、拒否を延ばさない
  t += 2000;
  assert.equal(lim.blocked('1.1.1.1'), false, '1 分たてば受け付ける');
  // 窓（1 分）を過ぎた失敗は数えない
  const lim2 = createLimiter({ now: () => t });
  for (let i = 0; i < 9; i++) lim2.fail('3.3.3.3');
  t += 61_000;
  lim2.fail('3.3.3.3');
  assert.equal(lim2.blocked('3.3.3.3'), false);
  // 相手を増やしても、記録は上限を超えない
  const lim3 = createLimiter({ now: () => t, maxEntries: 50 });
  for (let i = 0; i < 500; i++) lim3.fail(`10.0.${i >> 8}.${i & 255}`);
  assert.ok(lim3.size <= 50, `${lim3.size}`);
});

// ------------------------------------------------------------ CLI の確認

test('egg の使い方の誤りと、ポート使用中は、理由つきで止まる（使用中のポート番号を含む）', async () => {
  assert.equal((await godra(['egg'])).code, 2);
  assert.equal((await godra(['egg', 'start'])).code, 2);
  assert.equal((await godra(['egg', 'serve', '--port', 'abc'])).code, 2);
  assert.equal((await godra(['egg', 'serve', '--port', '70000'])).code, 2);
  assert.equal((await godra(['egg', 'serve', '--host', 'bad host'])).code, 2);
  const weak = await godra(['egg', 'serve', '--token', 'short', '--port', '0', '--host', '127.0.0.1']);
  assert.equal(weak.code, 2);
  assert.match(weak.err, /トークン/);
  assert.match((await godra(['egg', '--help'])).out, /egg serve .*--token/);

  // 使用中のポート
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  const port = busy.address().port;
  try {
    const r = await godra(['egg', 'serve', '--port', String(port), '--host', '127.0.0.1', '--json']);
    assert.equal(r.code, 7);
    const e = errJson(r);
    assert.equal(e.code, 'PORT_IN_USE');
    assert.match(e.message, new RegExp(`ポート ${port} は使用中`));
    assert.match(e.hint, /--port/);
    // 残骸が無い（次の起動を邪魔しない）
    assert.equal((await godra(['ps'])).out, '(no sessions)');
  } finally { busy.close(); }
});

test('--host を省くと Tailscale か 127.0.0.1。0.0.0.0 は警告つき。指定したトークンは画面に出さない', async () => {
  const a = await serve({ host: null });
  try {
    assert.ok(a.info.host === '127.0.0.1' || isTailscaleAddress(a.info.host), a.info.host);
    assert.equal(a.info.url, `ws://${a.info.host}:${a.port}`);
    assert.match(a.info.token, /^[0-9a-f]{64}$/);
    assert.equal(a.info.tokenSource, 'generated');
    if (a.info.host === '127.0.0.1') assert.match(a.info.warnings.join('\n'), /Tailscale が見つからないので 127\.0\.0\.1 で待ち受けます/);
  } finally { await a.stop(); }

  const w = await serve({ host: '0.0.0.0' });
  try {
    assert.equal(w.info.host, '0.0.0.0');
    assert.match(w.info.warnings.join('\n'), /0\.0\.0\.0/);
  } finally { await w.stop(); }

  const given = 'g'.repeat(32);
  const env = await serve({ env: { GODRA_TOKEN: given } });
  try {
    assert.equal(env.info.tokenSource, 'env');
    assert.equal(env.info.token, undefined, '指定されたトークンは出さない');
    // 画面の文字としては出ない。QR の中身（result.pairUri）にだけ入る（M35）
    assert.doesNotMatch(env.out.replace(env.info.pairUri, ''), new RegExp(given));
    assert.equal(new URL(env.info.pairUri).searchParams.get('token'), given);
    const b = fakeBridge(env.url, given);
    await until(statusIs(env, 'ready'), { what: '環境変数のトークンでの接続' });
    b.close();
  } finally { await env.stop(); }

  const flagTok = 'h'.repeat(32);
  const flag = await serve({ args: ['--token', flagTok], env: { GODRA_TOKEN: given } });
  try {
    assert.equal(flag.info.tokenSource, 'flag');
    const bad = fakeBridge(flag.url, given); // 環境変数のほうは、効かない
    assert.notEqual(await bad.closed, undefined);
    assert.notEqual(flag.session()?.status, 'ready');
    const b = fakeBridge(flag.url, flagTok);
    await until(statusIs(flag, 'ready'), { what: '--token での接続' });
    b.close();
  } finally { await flag.stop(); }

  // 前面では、トークンを人が読める形で出す（生成したとき）
  const text = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', '0', '--host', '127.0.0.1'], { env: baseEnv });
  let out = '';
  text.stdout.on('data', (d) => { out += d; });
  try {
    await until(() => /停止: Ctrl-C/.test(out), { what: '起動の表示' });
    assert.match(out, /接続先:\s+ws:\/\/127\.0\.0\.1:[1-9]\d*/);
    assert.match(out, /トークン:\s+[0-9a-f]{64}/);
    assert.match(out, /GODRA_URL.*GODRA_TOKEN.*GODRA_KEEP_ALIVE=1/);
  } finally {
    text.kill('SIGINT');
    await new Promise((r) => text.on('close', r));
  }
});

// ------------------------------------------------------------ 偽ブリッジ: 認証・切断・つなぎ直し・上限

test('認証前の接続: 間違ったトークン・hello なし・壊れた入力・大きすぎる入力・多バイトのトークンは、すぐ閉じられ、supervisor は落ちない', async () => {
  const s = await serve();
  try {
    // 切断中のコマンドは、固まらずに分かりやすいエラー
    const t0 = Date.now();
    const r = await godra(['state', '-s', s.id, '--json']);
    assert.equal(r.code, 6);
    assert.ok(Date.now() - t0 < 5000, '待たされない');
    assert.equal(errJson(r).code, 'NOT_CONNECTED');
    assert.match(errJson(r).message, /Egg が接続していません（待ち受け中）/);
    const text = await godra(['exec', '1', '-s', s.id]);
    assert.equal(text.code, 6);
    assert.match(text.err, /Egg が接続していません（待ち受け中）/);

    const rawClosed = (open) => new Promise((resolve) => {
      const ws = new WebSocket(s.url);
      const t = Date.now();
      ws.on('error', () => {});
      ws.on('open', () => open(ws));
      ws.on('close', (code) => resolve({ code, ms: Date.now() - t }));
    });
    const wrong = await rawClosed((ws) => ws.send(JSON.stringify({ ev: 'hello', token: 'wrong'.repeat(13), proto: 1 })));
    assert.ok(wrong.ms < 2000, `間違ったトークンはすぐ閉じる（${wrong.ms}ms）`);
    const bytes = await rawClosed((ws) => ws.send('{ not json'));
    assert.ok(bytes.ms < 2000);
    const notHello = await rawClosed((ws) => ws.send(JSON.stringify({ ev: 'ready', scene: 'x' })));
    assert.ok(notHello.ms < 2000);
    const big = await rawClosed((ws) => ws.send(JSON.stringify({ ev: 'hello', token: 'x', pad: 'p'.repeat(5000) })));
    assert.ok(big.ms < 2000, `4KB を超える認証前の入力はすぐ閉じる（${big.ms}ms）`);
    const multi = await rawClosed((ws) => ws.send(JSON.stringify({ ev: 'hello', token: '€'.repeat(64), proto: 1 })));
    assert.ok(multi.ms < 2000);
    // hello を送らない接続は、5 秒で切られる
    const silent = await rawClosed(() => {});
    assert.ok(silent.ms >= 4000 && silent.ms < 9000, `${silent.ms}ms`);

    // ここまでで supervisor は生きていて、正しい接続を受けられる
    assert.equal((await godra(['ps', '--json'])).code, 0);
    assert.equal(s.exited, null, 'supervisor は終了していない');
    const b = fakeBridge(s.url, s.token);
    await until(statusIs(s, 'ready'), { what: 'ready' });
    assert.equal(s.session().hello.godot, '4.7-fake');
    assert.equal(s.session().hello.proto, 1);
    b.close();
  } finally { await s.stop(); }
});

test('接続後は普通のセッション: ps に出て、-s で指定でき、4KB を超える応答も受けられる。切れたら待ち受けに戻り、つなぎ直せる', async () => {
  const s = await serve();
  try {
    const b1 = fakeBridge(s.url, s.token, {
      handler: (m) => (m.cmd === 'exec' ? { value: 'x'.repeat(300_000) } : defaultHandler(m)),
    });
    await until(statusIs(s, 'ready'), { what: 'ready' });
    // ps と ctl ソケット
    const ps = json(await godra(['ps', '--json']));
    assert.equal(ps.length, 1);
    assert.equal(ps[0].id, s.id);
    assert.equal(ps[0].mode, 'egg');
    assert.equal(ps[0].status, 'ready');
    assert.ok(fs.statSync(s.session().sock).isSocket());
    assert.equal(s.session().listen.port, s.port);
    // 名前でも指定できる
    assert.match((await godra(['state', '-s', s.info.name])).out, /fake\.tscn/);
    // 認証後は 16MB まで受けられる（認証前は 4KB）
    const big = await godra(['exec', '1', '-s', s.id, '--json']);
    assert.equal(big.code, 0, big.err);
    assert.equal(json(big).value.length, 300_000);
    // shot は、画像が端末の側に保存されてしまうので、まだ使えない（分かりやすく断る）
    const shot = await godra(['shot', '-s', s.id, '--json']);
    assert.equal(shot.code, 4);
    assert.equal(errJson(shot).code, 'WRONG_MODE');

    // 切れると、終わらずに待ち受けに戻る。コマンドは固まらずにエラー
    b1.close();
    await until(statusIs(s, 'waiting'), { what: '待ち受けに戻る' });
    assert.equal(s.exited, null, 'supervisor は終了しない');
    const gone = await godra(['state', '-s', s.id, '--json']);
    assert.equal(gone.code, 6);
    assert.equal(errJson(gone).code, 'NOT_CONNECTED');

    // つなぎ直して、同じセッションで通る
    const b2 = fakeBridge(s.url, s.token);
    await until(statusIs(s, 'ready'), { what: '再接続の ready' });
    assert.equal((await godra(['state', '-s', s.id])).code, 0);
    assert.equal(json(await godra(['ps', '--json'])).length, 1);
    b2.close();
  } finally { await s.stop(); }
});

test('古い接続が切れたことに気づく前に新しい接続が来ても、正しい新しい接続を優先する。待っていたコマンドは、すぐ失敗する', async () => {
  const s = await serve();
  try {
    const silent = (m) => (m.cmd === 'dx_state' || m.cmd === 'state' ? defaultHandler(m) : undefined); // exec には答えない
    const old = fakeBridge(s.url, s.token, { handler: silent });
    await until(statusIs(s, 'ready'), { what: '最初の ready' });
    const pendingExec = godra(['exec', '1', '-s', s.id, '--json']); // old が返事をしないまま
    await until(() => old.got.some((m) => m.cmd === 'exec'), { what: 'exec が old に届く' });

    const fresh = fakeBridge(s.url, s.token);
    assert.equal(await old.closed, 1006, '古い接続は、close フレームなしで切られる（terminate）');
    const r = await pendingExec;
    assert.equal(r.code, 6);
    assert.match(errJson(r).message, /切り替わりました/);
    await until(statusIs(s, 'ready'), { what: '新しい接続の ready' });
    assert.equal((await godra(['state', '-s', s.id])).code, 0);
    assert.ok(fresh.got.some((m) => m.cmd === 'state'));
    assert.ok(!old.got.some((m) => m.cmd === 'state'));
    assert.equal(s.exited, null);
    // 間違ったトークンの接続は、いまの接続を追い出さない
    const bad = fakeBridge(s.url, 'z'.repeat(64));
    await bad.closed;
    assert.equal(fresh.ws.readyState, WebSocket.OPEN);
    assert.equal(s.session().status, 'ready');
    fresh.close();
  } finally { await s.stop(); }
});

test('認証の失敗が続く相手は、一定時間、正しいトークンでも受け付けない', async () => {
  const s = await serve();
  try {
    for (let i = 0; i < 10; i++) {
      const bad = fakeBridge(s.url, `wrong-${i}`.padEnd(20, 'x'));
      await bad.closed;
    }
    const good = fakeBridge(s.url, s.token);
    const code = await good.closed;
    assert.equal(code, 4429, '拒否中は 4429（失敗が続いている）で閉じる');
    assert.notEqual(s.session().status, 'ready', '拒否中は、正しいトークンでも受け付けない');
    assert.equal(s.exited, null);
  } finally { await s.stop(); }
});

test('生存確認（ping）: 返事のない接続は閉じ、返事のある接続は保つ', async () => {
  const s = await serve({ env: { GODRA_EGG_PING_MS: '300' } });
  try {
    const alive = fakeBridge(s.url, s.token);
    await until(statusIs(s, 'ready'), { what: 'ready' });
    const connectedAt = s.session().connectedAt;
    await sleep(2500);
    assert.equal(alive.ws.readyState, WebSocket.OPEN);
    assert.equal(s.session().connectedAt, connectedAt);
    alive.close();
    await until(statusIs(s, 'waiting'), { what: '待ち受け' });

    const dead = fakeBridge(s.url, s.token, { autoPong: false });
    await until(statusIs(s, 'ready'), { what: 'ready' });
    const t0 = Date.now();
    await dead.closed;
    assert.ok(Date.now() - t0 < 3000, `pong の無い接続は、数周期で閉じる（${Date.now() - t0}ms）`);
    await until(statusIs(s, 'waiting'), { what: '待ち受けに戻る' });
  } finally { await s.stop(); }
});

// ------------------------------------------------------------ 安全設定

test('--no-exec: exec と step の --until は拒否され、それ以外は使える。環境変数・プロファイルの既定も同じ。--allow-exec で外せる', async () => {
  const s = await serve({ args: ['--no-exec'] });
  try {
    const b = fakeBridge(s.url, s.token);
    await until(statusIs(s, 'ready'), { what: 'ready' });
    const ex = await godra(['exec', '1', '-s', s.id, '--json']);
    assert.equal(ex.code, 4);
    assert.equal(errJson(ex).code, 'EXEC_DISABLED');
    const st = await godra(['step', '1', '--until', 'true', '-s', s.id, '--json']);
    assert.equal(st.code, 4);
    assert.equal(errJson(st).code, 'EXEC_DISABLED');
    assert.equal((await godra(['state', '-s', s.id])).code, 0);
    assert.ok(!b.got.some((m) => m.cmd === 'exec'), '拒否したものは、ブリッジへ送らない');
    b.close();
  } finally { await s.stop(); }

  for (const extra of [{ env: { GODRA_NO_EXEC: '1' } }, { args: ['--profile', 'strict'] }]) {
    const e = await serve(extra);
    try {
      const b = fakeBridge(e.url, e.token);
      await until(statusIs(e, 'ready'), { what: 'ready' });
      assert.equal((await godra(['exec', '1', '-s', e.id])).code, 4, JSON.stringify(extra));
      b.close();
    } finally { await e.stop(); }
  }
  const allow = await serve({ args: ['--allow-exec'], env: { GODRA_NO_EXEC: '1' } });
  try {
    const b = fakeBridge(allow.url, allow.token);
    await until(statusIs(allow, 'ready'), { what: 'ready' });
    assert.equal((await godra(['exec', '1', '-s', allow.id])).code, 0);
    b.close();
  } finally { await allow.stop(); }
});

test('godra.toml は安全設定を緩められない（GODRA_TRUST_PROJECT=1 が無い限り）。プロジェクトの中なら、そのセッションとして -s なしで使える', async () => {
  const proj = path.join(root, 'proj-toml');
  fs.cpSync(path.resolve('test/fixtures/counter'), proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'godra.toml'), '[exec]\ndisable = false\n');
  fs.mkdirSync(state, { recursive: true });
  const cfg = path.join(state, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ exec: { disable: true } }));
  try {
    const s = await serve({ cwd: proj });
    try {
      assert.equal(s.info.noExec, true, 'config.json の exec.disable を、godra.toml は外せない');
      assert.match(s.err, /GODRA_TRUST_PROJECT=1/);
      const b = fakeBridge(s.url, s.token);
      await until(statusIs(s, 'ready'), { what: 'ready' });
      const ex = await godra(['exec', '1', '--json'], { cwd: proj }); // -s なし
      assert.equal(ex.code, 4);
      assert.equal(errJson(ex).code, 'EXEC_DISABLED');
      assert.match((await godra(['state'], { cwd: proj })).out, /fake\.tscn/);
      b.close();
    } finally { await s.stop(); }
    // 信頼すれば、godra.toml が効く
    const t = await serve({ cwd: proj, env: { GODRA_TRUST_PROJECT: '1' } });
    try { assert.equal(t.info.noExec, false); } finally { await t.stop(); }
  } finally { fs.rmSync(cfg, { force: true }); }
});

// ------------------------------------------------------------ 終了

test('終了: godra stop、前面への SIGINT、supervisor への SIGTERM のどれでも、きれいに終わる（ソケットとセッションが残らない）', async () => {
  const sessionGone = async (s) => until(() => !fs.existsSync(path.join(state, 'sessions', s.id, 'session.json')) && !fs.existsSync(path.join(state, 'sessions', s.id, 'lock')), { what: 'セッションの片付け' });
  // godra stop
  const a = await serve();
  const sockA = a.session().sock;
  const b = fakeBridge(a.url, a.token);
  await until(statusIs(a, 'ready'), { what: 'ready' });
  const stop = await godra(['stop', '-s', a.id]);
  assert.equal(stop.code, 0, stop.err);
  assert.equal(await a.closed, 0);
  await sessionGone(a);
  assert.equal(fs.existsSync(sockA), false);
  assert.notEqual(await b.closed, undefined, '接続も閉じる');
  assert.equal((await godra(['ps'])).out, '(no sessions)');

  // 前面の godra に Ctrl-C（SIGINT）
  const c = await serve();
  c.child.kill('SIGINT');
  assert.equal(await c.closed, 0);
  await sessionGone(c);

  // supervisor に直接 SIGTERM
  const d = await serve();
  process.kill(d.session().pid, 'SIGTERM');
  assert.equal(await d.closed, 0);
  await sessionGone(d);

  // 前面の godra に SIGTERM も、supervisor へ転送される
  const e = await serve();
  const supPid = e.session().pid;
  e.child.kill('SIGTERM');
  assert.equal(await e.closed, 0);
  await until(() => { try { process.kill(supPid, 0); return false; } catch { return true; } }, { what: 'supervisor の終了' });
  assert.equal((await godra(['ps'])).out, '(no sessions)');
  // 止まったあとに、同じポートで、もう一度起動できる
  const again = await serve({ port: e.port });
  await again.stop();
});

// ------------------------------------------------------------ 実際の Godot（Mac の headless）を Egg の代わりにする

let clientN = 0;
async function startClient({ url, token, dir, fresh = false }) {
  if (!dir) {
    dir = path.join(root, `client-${clientN++}`);
    fs.cpSync(path.resolve('test/fixtures/counter'), dir, { recursive: true });
  }
  const journalFile = path.join(root, `journal-${clientN++}.json`);
  // supervisor が普通のセッションで Godot を起動するときと同じ手順（override.cfg でブリッジを差し込む）
  inject({ projectDir: dir, bridgeDir: path.resolve('bridge'), sessionId: 'm34client', journalFile });
  const logFile = path.join(root, `client-${clientN++}.log`);
  const out = fs.openSync(logFile, 'a');
  const child = spawn(godotPath, ['--headless', '--fixed-fps', '60', '--path', dir], {
    env: { ...isolatedEnv(path.join(root, 'client-home')), GODRA_URL: url, GODRA_TOKEN: token, GODRA_KEEP_ALIVE: '1', GODRA_SESSION: 'm34client', GODRA_FIXED_FPS: '60', GODRA_FROZEN: '0' },
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
  const c = { child, dir, logFile, exited: null };
  child.on('exit', (code, signal) => { c.exited = code ?? signal; });
  c.log = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  c.stop = () => { if (c.exited === null) child.kill('SIGKILL'); retract(journalFile); };
  running.add({ child, stop: async () => c.stop() });
  return c;
}

// TCP の中継。dropAll() で、つながっている接続を全部切る（回線が切り替わったのと同じ。サーバ側は動いたまま）
async function startProxy(targetPort) {
  const conns = new Set();
  const server = net.createServer((c) => {
    const u = net.connect(targetPort, '127.0.0.1');
    conns.add(c); conns.add(u);
    c.on('error', () => {}); u.on('error', () => {});
    c.pipe(u); u.pipe(c);
    c.on('close', () => u.destroy());
    u.on('close', () => c.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, dropAll: () => { for (const c of conns) c.destroy(); conns.clear(); }, close: () => { for (const c of conns) c.destroy(); server.close(); } };
}

test('Godot の実クライアント: 接続後に state / exec / freeze + step / input が使え、つなぎ直し（回線切断・クライアント再起動）をまたいで同じセッションで通る', { skip: skipGodot, timeout: 240_000 }, async () => {
  const s = await serve({ env: { GODRA_EGG_PING_MS: '300' } }); // ping は短くしても、実際の Godot が pong を返して接続を保つ
  const proxy = await startProxy(s.port);
  const url = `ws://127.0.0.1:${proxy.port}`;
  let client;
  try {
    // 待ち受け中: 接続が無いので、コマンドは分かりやすいエラー
    assert.equal(s.session().status, 'waiting');
    assert.equal((await godra(['state', '-s', s.id])).code, 6);

    client = await startClient({ url, token: s.token });
    await until(statusIs(s, 'ready'), { ms: 60_000, what: 'Godot の接続（ready）' });
    const hello = s.session().hello;
    assert.match(hello.godot, /^4\.\d/);
    assert.equal(hello.headless, true);
    assert.equal(hello.proto, 2, '実際のブリッジは proto 2（チャレンジ応答）で通る');

    const st = await godra(['state', '-s', s.id]);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /main\.tscn/);
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id])).out, '2');
    const pidBefore = (await godra(['exec', 'OS.get_process_id()', '-s', s.id])).out;
    assert.equal(Number(pidBefore), client.child.pid);

    // freeze + step + input
    assert.equal((await godra(['freeze', '-s', s.id])).out, 'frozen');
    const step = await godra(['step', '3', '-s', s.id]);
    assert.match(step.out, /^\+3f /);
    const q = await godra(['input', 'action', 'jump', '--then-step', '2', '-s', s.id]);
    assert.equal(q.code, 0, q.err);
    assert.equal((await godra(['exec', 'get_tree().current_scene.jumps', '-s', s.id])).out, '1');
    assert.equal((await godra(['thaw', '-s', s.id])).out.split('\n')[0], 'running');

    // ping に実際の Godot が答える（答えなければ、数周期で追い出されて connectedAt が変わる）
    const connectedAt = s.session().connectedAt;
    await sleep(3000);
    assert.equal(s.session().connectedAt, connectedAt, 'Godot は pong を返して、接続を保つ');

    // 回線が切れても、サーバは動いたまま。同じクライアント（同じ Godot プロセス）がつなぎ直す
    const supPid = s.session().pid;
    proxy.dropAll();
    await until(async () => s.session().connectedAt !== connectedAt && s.session().status === 'ready', { ms: 30_000, what: '同じクライアントの再接続' });
    assert.equal(s.exited, null);
    assert.equal(s.session().pid, supPid);
    assert.equal(client.exited, null);
    const again = await until(async () => { const r = await godra(['exec', 'OS.get_process_id()', '-s', s.id]); return r.code === 0 ? r : null; }, { what: '再接続後の exec' });
    assert.equal(Number(again.out), client.child.pid, '同じ Godot のプロセス');
    assert.equal((await godra(['state', '-s', s.id])).code, 0);

    // クライアントを殺す: supervisor は終了せず、コマンドは固まらずにエラー
    client.child.kill('SIGKILL');
    await until(statusIs(s, 'waiting'), { what: '待ち受けに戻る' });
    assert.equal(s.exited, null);
    const t0 = Date.now();
    const gone = await godra(['state', '-s', s.id, '--json']);
    assert.equal(gone.code, 6);
    assert.equal(errJson(gone).code, 'NOT_CONNECTED');
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(json(await godra(['ps', '--json']))[0].id, s.id);

    // クライアントを起動し直すと、同じセッションで通る
    client.stop();
    client = await startClient({ url, token: s.token, dir: client.dir });
    await until(statusIs(s, 'ready'), { ms: 60_000, what: '起動し直したクライアントの接続' });
    assert.equal(s.session().id, s.id);
    assert.equal((await godra(['exec', '1 + 2', '-s', s.id])).out, '3');
    assert.equal(json(await godra(['ps', '--json'])).length, 1);

    // トークンが、セッションのファイル・ps・ログ・bundle のどこにも出ていない
    const hits = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p);
        else if (f.isFile() && f.name !== 'egg-token' && fs.readFileSync(p).includes(s.token)) hits.push(p); // egg-token は、保存したトークンそのもの（置き場所の検証は m36）
      }
    };
    walk(state);
    assert.deepEqual(hits, [], 'トークンがファイルに残っている');
    assert.ok(!fs.readdirSync(path.join(state, 'sessions', s.id)).some((f) => /^start-/.test(f)), '起動のパラメータのファイルは消えている');
    assert.ok(!(await godra(['ps', '--json'])).out.includes(s.token));
    const zipFile = path.join(root, 'bundle.zip');
    const bundle = await godra(['bundle', '-o', zipFile, '-s', s.id, '--no-shot']);
    assert.equal(bundle.code, 0, bundle.err);
    assertBundleClean(zipFile, s.token, { label: 'bundle' }); // zip を読めない・空のときは、検査ごと失敗する
    assert.ok(!s.err.includes(s.token));

    // 止める
    const stop = await godra(['stop', '-s', s.id]);
    assert.equal(stop.code, 0, stop.err);
    assert.equal(await s.closed, 0);
  } finally {
    client?.stop();
    proxy.close();
    await s.stop();
  }
});
