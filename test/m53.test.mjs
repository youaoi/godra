// M53: egg（端末アプリ連携）の再監査の指摘（Node 側）。
//   S1 / S5  待ち受けアドレスの判定: 127.example.com は loopback ではない・::0 / 0:: / ::ffff:0.0.0.0 は全アドレス（IPv4 は net.isIPv4、IPv6 は 16 バイトに直して判定）
//   S2       426 の応答は Connection: close。HTTP の keep-alive や、何も送らない接続で、認証前の枠を持ち続けられない（TCP の接続からの絶対の期限）
//   S3       egg pair --file --force は、新しい 0600 の一時ファイルに書いて rename（既存の権限・リンク先・ハードリンクに触らない）
//   S4       proto 1 の形でない JSON を、旧方式（--legacy-auth を案内する）として扱わない
//   S6       egg push の配信は、乱数のパスを先に一定時間で比べる
//   C2       egg pair --file --qr-host tailscale は、Tailscale が無ければ USAGE。createPairFile が失敗したら、作った一時フォルダを消す
//   C3       配信の読み出し・書き込みのエラーでプロセスを落とさない
//   C4       presetText は改行・NUL を断る。runImport は running に登録・runGodot の fd と running.child・readScenarioFile は通常のファイルだけ
//   P1       egg-id は親フォルダを 0700 で作る。egg serve は ID を 1 回だけ読む
//   P2       配信中の接続の無通信タイムアウト（固着したら ready に戻す）と、同じ相手（IP）ごとの同時接続の上限
// 端末の Godot は要らない。待ち受けは 127.0.0.1 のポート 0（ほかのテストファイルと枠を共有しない）。GODRA_HOME と TMPDIR は一時ディレクトリ。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { addressBytes, isLoopbackAddress, isNumericAlias, isUnspecified, ipv6Bytes } from '../src/core/netaddr.js';
import { checkHost, classifyHost, hostWarnings, isAnyAddress, isLoopback, legacyAllowed, pickPairHost } from '../src/core/egg-serve.js';
import { isWildcard, serveOnce } from '../src/core/egg-http.js';
import { createPairFile, writePairFile } from '../src/core/egg-pairfile.js';
import { loadOrCreateId } from '../src/core/egg-id.js';
import { exportPack, presetText } from '../src/core/egg-pack.js';
import { readScenarioFile } from '../src/core/egg-ops.js';
import { runImport } from '../src/core/godot.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const posix = process.platform !== 'win32';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m53-')));
const state = path.join(root, 'state');
const tmp = path.join(root, 'tmp');
fs.mkdirSync(tmp, { mode: 0o700 });
process.env.GODRA_HOME = state;
const baseEnv = { ...process.env, GODRA_HOME: state, TMPDIR: tmp, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && k !== 'GODRA_HOME') delete baseEnv[k]; // 親の GODRA_* を持ち込まない
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 50, what = '条件' } = {}) {
  const end = Date.now() + scaled(ms); // 負荷が高いときは、期限を延ばす（test/helpers/gate.mjs）
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした（${last instanceof Error ? last.message : JSON.stringify(last)}）`);
    await sleep(step);
  }
}
const mode = (f) => fs.statSync(f).mode & 0o777;

function godra(args, { env = {}, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd: root, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}

const running = new Set();
after(async () => {
  for (const s of [...running]) { try { s.child?.kill('SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// egg serve（--json）を、127.0.0.1 のポート 0 で起動する。毎回、保存済みのトークンを作り直す
async function serve({ args = [], env = {} } = {}) {
  fs.rmSync(path.join(state, 'egg-token'), { force: true });
  const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--json', ...args], { cwd: root, env: { ...baseEnv, ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || s.out.includes('\n'), { what: 'egg serve の起動' });
  if (s.exited !== null) throw new Error(`egg serve が終わりました: ${s.out}${s.err}`);
  s.info = JSON.parse(s.out.split('\n')[0]).result;
  s.id = s.info.id; s.port = Number(new URL(s.info.url).port);
  s.token = fs.readFileSync(path.join(state, 'egg-token'), 'utf8').trim();
  s.log = () => { try { return fs.readFileSync(path.join(state, 'sessions', s.id, 'supervisor.log'), 'utf8'); } catch { return ''; } };
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}

// ================================================================ S1 / S5: アドレスの判定

test('S1: isLoopback は、127. で始まるだけのホスト名を loopback にしない。classifyHost も同じ（proto 1 を既定で受けない）', () => {
  for (const h of ['127.example.com', '127.0.0.1.example.com', '127.evil', '127']) {
    assert.equal(isLoopback(h), false, h);
    assert.equal(classifyHost(h), 'other', h);
    assert.equal(legacyAllowed(classifyHost(h), undefined), false, `${h}: proto 1 を既定で受けない`);
    assert.ok(hostWarnings(h).length > 0, `${h}: 注意を出す`);
  }
  for (const h of ['127.0.0.1', '127.1.2.3', '127.255.255.254', 'localhost', 'LOCALHOST', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::FFFF:7f00:1', '[::1]']) {
    assert.equal(isLoopback(h), true, h);
    assert.equal(classifyHost(h), 'loopback', h);
  }
  for (const h of ['128.0.0.1', '126.255.255.255', '::2', '::ffff:128.0.0.1', '::127.0.0.1', '1::1']) assert.equal(isLoopback(h), false, h);
  assert.deepEqual(hostWarnings('127.0.0.1'), []);
});

test('S1 / S5: 全アドレスは、どの書き方でも any（::0・0::・0:0:0:0:0:0:0:0・::ffff:0.0.0.0・[::]）。egg push の isWildcard も同じ', () => {
  for (const h of ['0.0.0.0', '::', '::0', '0::', '0::0', '0000::', '0:0:0:0:0:0:0:0', '0000:0000:0000:0000:0000:0000:0000:0000', '::ffff:0.0.0.0', '::FFFF:0:0', '[::]', ' ::0 ']) {
    assert.equal(isAnyAddress(h), true, h);
    assert.equal(isWildcard(h), true, `isWildcard ${h}`);
    assert.equal(classifyHost(h.trim()), 'any', h);
    assert.match(hostWarnings(h.trim().replace(/^\[|\]$/g, ''))[0] ?? '', /すべてのネットワーク/, `${h}: 全アドレスの警告`);
  }
  for (const h of ['127.0.0.1', '0.0.0.1', '::1', '::2', '1::', '::ffff:0.0.0.1', '100.101.102.103', 'localhost', 'example.com', '0.example.com']) {
    assert.equal(isAnyAddress(h), false, h);
    assert.equal(isWildcard(h), false, `isWildcard ${h}`);
  }
});

test('IPv6 を 16 バイトに直す: 省略（::）・先頭の 0・大文字・末尾の IPv4・ゾーン・[ ]。IPv4 射影は IPv4 として扱う', () => {
  assert.equal(ipv6Bytes('::1').toString('hex'), '00000000000000000000000000000001');
  assert.equal(ipv6Bytes('fe80::1%en0').toString('hex'), 'fe800000000000000000000000000001');
  assert.equal(ipv6Bytes('[2001:DB8::ff00:42:8329]').toString('hex'), '20010db8000000000000ff0000428329');
  assert.equal(ipv6Bytes('::ffff:1.2.3.4').toString('hex'), '00000000000000000000ffff01020304');
  assert.equal(ipv6Bytes('1:2:3:4:5:6:1.2.3.4').toString('hex'), '00010002000300040005000601020304');
  assert.equal(ipv6Bytes('1.2.3.4'), null);
  assert.equal(ipv6Bytes('example.com'), null);
  assert.deepEqual(addressBytes('::ffff:10.0.0.9'), { v4: Buffer.from([10, 0, 0, 9]) });
  assert.equal(addressBytes('example.com'), null);
  assert.equal(isUnspecified('example.com'), false);
  assert.equal(isLoopbackAddress('127.example.com'), false);
});

test('S1: 0・127.1・2130706433・0x7f.1 のような書き方は、--host として読まない（OS が IPv4 として読んで、判定をすり抜ける）。普通の IP とホスト名は通る', () => {
  for (const h of ['0', '127.1', '2130706433', '0x7f.1', '0x0', '1.2.3', '08.8.8.8']) {
    assert.equal(isNumericAlias(h), true, h);
    assert.throws(() => checkHost(h), (e) => e.code === 'USAGE', h);
  }
  for (const h of ['127.0.0.1', '0.0.0.0', '::', '::0', '100.64.0.1', 'localhost', 'mac.local', 'host-1', '127.example.com', 'a1']) {
    assert.equal(isNumericAlias(h), false, h);
    assert.doesNotThrow(() => checkHost(h), h);
  }
});

const __filename_ = new URL(import.meta.url).pathname;
test('S5: serveOnce は、全アドレスのどの書き方も断る（USAGE）。待ち受けは始めない', async () => {
  for (const host of ['0.0.0.0', '::', '::0', '0::', '::ffff:0.0.0.0', '[::]']) {
    await assert.rejects(serveOnce({ host, files: { 'a.bin': { path: __filename_ } }, ttlMs: 1000 }), (e) => e.code === 'USAGE', host);
  }
});
test('S5: CLI の egg pair --file --host 0::（全アドレスの別の書き方）は USAGE（exit 2）。ファイルを作らない', { timeout: 60_000 }, async () => {
  const s = await serve(); // 保存済みのトークンを作る
  await s.stop();
  for (const h of ['0::', '::0', '::ffff:0.0.0.0']) {
    const out = path.join(root, `wild-${h.replace(/[^0-9a-f]/g, '_')}`);
    const r = await godra(['egg', 'pair', '--file', '--host', h, '--out', out]);
    assert.equal(r.code, 2, `${h}: ${r.err}`);
    assert.match(r.err, /全アドレス/);
    assert.ok(!fs.existsSync(out), 'ファイルを作らない');
  }
});

// ================================================================ S6 / C3 / P2: 配信（egg-http）

function makeFiles(tag) {
  const dir = fs.mkdtempSync(path.join(root, `${tag}-`));
  const a = path.join(dir, 'a.bin');
  const b = path.join(dir, 'b.bin');
  fs.writeFileSync(a, crypto.randomBytes(4096));
  fs.writeFileSync(b, 'project');
  return { dir, a, b, files: { 'game.pck': { path: a }, 'project.godot': { path: b } } };
}
function get(port, p, { host = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const r = http.get({ host, port, path: p, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on('error', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), error: true }));
    });
    r.on('error', (e) => resolve({ status: 0, error: e.code ?? e.message }));
  });
}

test('S6: 乱数のパスは、ファイル名を引く前に、長さの確認 + timingSafeEqual で比べる（乱数が違えば、名前が実在しても無くても同じ 404）', async () => {
  const f = makeFiles('s6');
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: 20_000 });
  const real = crypto.timingSafeEqual;
  let calls = 0;
  crypto.timingSafeEqual = (a, b) => { calls++; return real(a, b); };
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    const same = (c) => `${secret.slice(0, -1)}${c}`;
    const wrongLast = same(secret.endsWith('A') ? 'B' : 'A');
    const probes = [
      { p: `/${wrongLast}/game.pck`, compares: 1, status: 404, why: '乱数が 1 文字違い（名前は実在）' },
      { p: `/${wrongLast}/no-such-file`, compares: 1, status: 404, why: '乱数が違い、名前も無い（名前の有無で、比べる回数が変わらない）' },
      { p: `/${secret}/no-such-file`, compares: 1, status: 404, why: '乱数は合い、名前が無い' },
      { p: `/${secret}x/game.pck`, compares: 0, status: 404, why: '長さが違えば、比べずに落とす（timingSafeEqual は長さが違うと例外）' },
      { p: `/${secret.slice(1)}/game.pck`, compares: 0, status: 404, why: '短い' },
      { p: `/game.pck`, compares: 0, status: 404, why: '形が違う' },
    ];
    for (const { p, compares, status, why } of probes) {
      calls = 0;
      const r = await get(s.port, p);
      assert.equal(r.status, status, `${p}: ${why}`);
      assert.equal(calls, compares, `${why}: timingSafeEqual の呼び出し ${calls}`);
    }
    calls = 0;
    const ok = await get(s.port, `/${secret}/game.pck`);
    assert.equal(ok.status, 200, '正しい乱数と名前は、これまでどおり取れる');
    assert.equal(calls, 1);
    assert.deepEqual(ok.body, fs.readFileSync(f.a));
  } finally { crypto.timingSafeEqual = real; s.close(); await s.done; }
});

test('C3: 読み出しのエラー（ディレクトリを配ろうとした）でプロセスが落ちない。配りかけは ready に戻り、ほかのファイルは配れる', async () => {
  const f = makeFiles('c3');
  const bad = path.join(f.dir, 'isdir');
  fs.mkdirSync(bad);
  const events = [];
  const s = await serveOnce({ host: '127.0.0.1', files: { 'game.pck': { path: bad }, 'project.godot': { path: f.b } }, ttlMs: 20_000, onEvent: (e) => events.push(e.type) });
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    const r = await get(s.port, `/${secret}/game.pck`);
    assert.ok(r.error || r.status !== 200 || r.body.length === 0, '読めないので、まともな 200 にならない');
    await until(() => events.includes('aborted'), { what: '配りかけを ready に戻す' });
    assert.equal((await get(s.port, `/${secret}/project.godot`)).status, 200, '落ちずに、ほかは配れる');
  } finally { s.close(); await s.done; }
});

test('P2: 送信の途中で通信が止まった接続（読まない相手）は、無通信のタイムアウトで切り、配りかけを ready に戻す。やり直せる', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(root, 'p2-'));
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(48 * 1024 * 1024));
  const events = [];
  const s = await serveOnce({ host: '127.0.0.1', files: { 'game.pck': { path: big } }, ttlMs: 50_000, idleMs: 1500, onEvent: (e) => events.push(e.type) });
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    const first = await new Promise((resolve) => {
      const r = http.get({ host: '127.0.0.1', port: s.port, path: `/${secret}/game.pck`, agent: false }, (res) => { res.pause(); resolve({ res, r }); });
    });
    assert.equal(first.res.statusCode, 200);
    assert.equal((await get(s.port, `/${secret}/game.pck`)).status, 404, '送信中は 2 本目を通さない');
    // 読まないまま、無通信のタイムアウトを待つ（クライアントは切らない）
    await until(() => events.includes('aborted'), { ms: 20_000, what: '無通信のタイムアウトで切る' });
    const again = await until(async () => { const r = await get(s.port, `/${secret}/game.pck`); return r.status === 200 ? r : null; }, { ms: 20_000, step: 200, what: '切れたあとの再取得' });
    assert.equal(again.body.length, 48 * 1024 * 1024);
    first.r.destroy();
  } finally { s.close(); await s.done; }
});

test('P2: idleMs: 0 なら、無通信でも切らない（外せる）。環境変数 GODRA_EGG_HTTP_IDLE_MS でも既定を変えられる', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(root, 'p2b-'));
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(48 * 1024 * 1024));
  const events = [];
  const s = await serveOnce({ host: '127.0.0.1', files: { 'game.pck': { path: big } }, ttlMs: 50_000, idleMs: 0, onEvent: (e) => events.push(e.type) });
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    const first = await new Promise((resolve) => {
      const r = http.get({ host: '127.0.0.1', port: s.port, path: `/${secret}/game.pck`, agent: false }, (res) => { res.pause(); resolve({ res, r }); });
    });
    await sleep(3000);
    assert.equal(events.includes('aborted'), false, '無効なら、止まっていても切らない');
    first.res.destroy(); first.r.destroy();
  } finally { s.close(); await s.done; }
  process.env.GODRA_EGG_HTTP_IDLE_MS = '1500';
  try {
    const f = makeFiles('p2c');
    const s2 = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: 20_000 });
    const sock = net.connect(s2.port, '127.0.0.1');
    sock.on('error', () => {});
    const closed = new Promise((r) => sock.on('close', r));
    const t0 = Date.now();
    await closed; // 何も送らない接続が、無通信のタイムアウトで切られる（環境変数の値）
    assert.ok(Date.now() - t0 < 8000, `${Date.now() - t0}ms`);
    s2.close(); await s2.done;
  } finally { delete process.env.GODRA_EGG_HTTP_IDLE_MS; }
});

test('P2: 同じ相手（IP）の同時接続は、上限（既定 4）まで。超えた接続は切る。ほかの接続は影響を受けない。maxPerIp: 0 で外せる', async () => {
  const f = makeFiles('perip');
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: 20_000, maxPerIp: 2 });
  const socks = [];
  try {
    const open = () => new Promise((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1');
      sock.on('error', () => {});
      const c = { sock, closed: false };
      c.gone = new Promise((r) => sock.on('close', () => { c.closed = true; r(); }));
      sock.on('connect', () => resolve(c));
      socks.push(c);
    });
    const c1 = await open(); const c2 = await open(); const c3 = await open();
    await Promise.race([c3.gone, sleep(3000)]);
    assert.equal(c3.closed, true, '3 本目は切る');
    assert.equal(c1.closed || c2.closed, false, '先の 2 本は残る');
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    // 1 本が閉じれば、枠が空く（数え直される）
    c1.sock.destroy();
    await c1.gone;
    const ok = await until(async () => { const r = await get(s.port, `/${secret}/game.pck`); return r.status === 200 ? r : null; }, { what: '枠が空いたあとの取得' });
    assert.deepEqual(ok.body, fs.readFileSync(f.a));
  } finally { for (const c of socks) c.sock.destroy(); s.close(); await s.done; }
  const s0 = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: 20_000, maxPerIp: 0 });
  const many = [];
  try {
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => { const sock = net.connect(s0.port, '127.0.0.1'); sock.on('error', () => {}); sock.on('connect', resolve); many.push(sock); });
    }
    await sleep(300);
    assert.equal(many.filter((x) => x.destroyed).length, 0, 'maxPerIp: 0 なら、IP ごとの上限は無い（全体の 8 本まで）');
  } finally { for (const x of many) x.destroy(); s0.close(); await s0.done; }
});

test('P2: 小さなファイルを取った相手が、サーバーの EOF の読み出しより先に閉じても、配り終えたものとして数える（400 回繰り返して、1 回も timeout にならない）', { timeout: 300_000 }, async () => {
  const f = makeFiles('race');
  let bad = 0;
  for (let i = 0; i < 400; i++) {
    const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: 3000 });
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    await get(s.port, `/${secret}/game.pck`);
    await get(s.port, `/${secret}/game.pck`); // 2 回目は 404
    await get(s.port, `/${secret}/project.godot`);
    const r = await Promise.race([s.done, sleep(2500).then(() => ({ reason: 'stuck' }))]);
    if (r.reason !== 'served') bad++;
    s.close();
  }
  assert.equal(bad, 0, `served にならなかった回数: ${bad} / 400`);
});

// ================================================================ S2: 認証前の枠（remote）

// 生の TCP で、HTTP を話す
function rawHttp(port, send, { waitMs = 12_000 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    const t0 = Date.now();
    sock.on('connect', () => { if (send) sock.write(send); });
    sock.on('data', (d) => { data += d; });
    sock.on('error', () => {});
    sock.on('close', () => resolve({ data, closedAfter: Date.now() - t0 }));
    setTimeout(() => { sock.destroy(); }, waitMs);
  });
}

test('S2: 426 の応答は Connection: close。同じ接続の 2 本目の要求は答えず、接続を閉じる（HTTP の keep-alive で、認証前の枠を使い続けられない）', { timeout: 60_000 }, async () => {
  const s = await serve();
  try {
    const one = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n';
    const r = await rawHttp(s.port, one + one);
    assert.match(r.data, /^HTTP\/1\.1 426 /);
    assert.match(r.data, /\r\nconnection: close\r\n/i);
    assert.equal((r.data.match(/HTTP\/1\.1 426/g) ?? []).length, 1, '2 本目には答えない');
    assert.ok(r.closedAfter < 4000, `すぐ閉じる（${r.closedAfter}ms）`);
  } finally { await s.stop(); }
});

test('S2: 何も送らない TCP の接続は、TCP の接続からの絶対の期限（hello の期限 5 秒 + 余裕）で切れる。枠を占有し続けられない', { timeout: 60_000 }, async () => {
  const s = await serve();
  try {
    const r = await rawHttp(s.port, null, { waitMs: 20_000 });
    assert.ok(r.closedAfter < 12_000, `切れた（${r.closedAfter}ms）`);
    // 枠が戻っている: 同じ相手から、また接続して、WebSocket の challenge を受け取れる
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}`);
    const first = await new Promise((resolve) => { ws.on('message', (d) => resolve(JSON.parse(String(d)))); ws.on('error', () => resolve(null)); });
    assert.equal(first?.ev, 'challenge');
    ws.terminate();
  } finally { await s.stop(); }
});

test('S2: 認証前の接続が 1 つの相手の上限（4）を、HTTP の要求を繰り返しても、超えて占有し続けない: 426 のあと接続が減る', { timeout: 60_000 }, async () => {
  const s = await serve();
  try {
    const socks = [];
    for (let i = 0; i < 4; i++) {
      const sock = net.connect(s.port, '127.0.0.1');
      sock.on('error', () => {});
      let data = '';
      sock.on('data', (d) => { data += d; });
      const c = { sock, get data() { return data; }, closed: false };
      sock.on('close', () => { c.closed = true; });
      await new Promise((r) => sock.on('connect', r));
      sock.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
      socks.push(c);
    }
    await until(() => socks.every((c) => c.closed), { ms: 5000, what: '426 のあと、すべて閉じる' });
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}`);
    const first = await new Promise((resolve) => { ws.on('message', (d) => resolve(JSON.parse(String(d)))); ws.on('error', () => resolve(null)); });
    assert.equal(first?.ev, 'challenge', '枠は戻っている');
    ws.terminate();
  } finally { await s.stop(); }
});

// ================================================================ S4: proto 1 の形でない JSON

async function legacyProbe(args, sendObj) {
  const s = await serve({ args });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}`);
    const code = await new Promise((resolve) => {
      ws.on('open', () => ws.send(JSON.stringify(sendObj)));
      ws.on('close', (c) => resolve(c));
      ws.on('error', () => {});
    });
    await until(() => /auth failed/.test(s.log()), { what: '認証失敗のログ' });
    await until(() => s.err.includes('認証に失敗') || s.err.includes('legacy') || s.err.includes('auth'), { ms: 5000, what: '前面の知らせ' }).catch(() => {});
    return { code, log: s.log(), err: s.err };
  } finally { await s.stop(); }
}

test('S4: --no-legacy-auth のとき、任意の JSON（{}・配列相当・別の ev・token が文字列でない hello）は、旧方式（why=legacy / --legacy-auth の案内）にしない', { timeout: 120_000 }, async () => {
  for (const obj of [{}, { ev: 'ready' }, { ev: 'hello' }, { ev: 'hello', token: 5 }, { hello: 1, token: 'x' }]) {
    const r = await legacyProbe(['--no-legacy-auth'], obj);
    assert.equal(r.code, 4401, JSON.stringify(obj));
    assert.match(r.log, /auth failed: peer=\S+ code=4401/, JSON.stringify(obj));
    assert.doesNotMatch(r.log, /why=legacy/, `${JSON.stringify(obj)}: 旧方式ではない\n${r.log}`);
    assert.doesNotMatch(r.err, /--legacy-auth/, `${JSON.stringify(obj)}: 利用者に --legacy-auth を案内しない\n${r.err}`);
  }
});

test('S4: proto 1 の形（ev が hello で、token が文字列）は、これまでどおり why=legacy で、--legacy-auth を案内する', { timeout: 60_000 }, async () => {
  const r = await legacyProbe(['--no-legacy-auth'], { ev: 'hello', token: 'wrong-token', proto: 1 });
  assert.equal(r.code, 4401);
  assert.match(r.log, /code=4401 why=legacy/);
  assert.match(r.err, /--legacy-auth/);
});

// ================================================================ S3: --force の上書き

test('S3: writePairFile --force は、新しい 0600 のファイルに置き換える。既存のハードリンクの中身・権限は変わらず、シンボリックリンクはリンク先を書き換えない', { skip: !posix && 'POSIX の権限とリンク' }, () => {
  const dir = fs.mkdtempSync(path.join(root, 's3-'));
  const file = path.join(dir, 'godra-egg.godraegg');
  // 既存: 0644 のファイルと、そのハードリンク（同じ inode）
  fs.writeFileSync(file, 'OLD-CONTENT', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  const alias = path.join(dir, 'alias');
  fs.linkSync(file, alias);
  const uri = 'godra-egg://pair?host=127.0.0.1&token=SECRET-TOKEN-VALUE-0123456789';
  writePairFile(dir, uri, { force: true });
  assert.equal(fs.readFileSync(file, 'utf8'), uri);
  assert.equal(mode(file), 0o600);
  assert.equal(fs.readFileSync(alias, 'utf8'), 'OLD-CONTENT', '古い inode（緩い権限）には、トークンを書かない');
  assert.equal(mode(alias), 0o644);
  assert.notEqual(fs.statSync(file).ino, fs.statSync(alias).ino);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['alias', 'godra-egg.godraegg'], '一時ファイルを残さない');
  // シンボリックリンク
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'KEEP', { mode: 0o644 });
  fs.rmSync(file);
  fs.symlinkSync(victim, file);
  writePairFile(dir, uri, { force: true });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'KEEP', 'リンク先は書き換えない');
  assert.equal(mode(victim), 0o644);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false, 'リンクごと置き換える');
  assert.equal(fs.readFileSync(file, 'utf8'), uri);
  assert.equal(mode(file), 0o600);
  // --force なしは、これまでどおり、既存を上書きしない
  assert.throws(() => writePairFile(dir, uri), (e) => e.code === 'EXISTS');
});

test('S3: CLI の egg pair --file --out --force も、シンボリックリンクを追わず、リンク先に触らない', { timeout: 90_000, skip: !posix && 'POSIX のリンク' }, async () => {
  const s = await serve();
  try {
    const out = path.join(root, 's3-cli');
    fs.mkdirSync(out, { mode: 0o700 });
    const victim = path.join(root, 's3-victim.txt');
    fs.writeFileSync(victim, 'KEEP');
    fs.symlinkSync(victim, path.join(out, 'godra-egg.godraegg'));
    const r = await godra(['egg', 'pair', '--file', '--out', out, '--force', '--json']);
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'KEEP');
    assert.equal(fs.lstatSync(path.join(out, 'godra-egg.godraegg')).isSymbolicLink(), false);
    assert.match(fs.readFileSync(path.join(out, 'godra-egg.godraegg'), 'utf8'), /^godra-egg:\/\/pair\?host=127\.0\.0\.1%3A\d+&token=/);
  } finally { await s.stop(); }
});

// ================================================================ C2

test('C2: --qr-host tailscale は、Tailscale が無ければ USAGE（127.0.0.1 に黙って変えない）。あれば、そのアドレス。指定なしは、これまでどおり 127.0.0.1 に倒れる', async () => {
  const none = { interfaces: { lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] }, tailscaleRun: () => { throw new Error('no tailscale'); } };
  await assert.rejects(pickPairHost({ want: 'tailscale', ...none }), (e) => e.code === 'USAGE' && /Tailscale/.test(e.message));
  assert.equal((await pickPairHost({ ...none })).host, '127.0.0.1', '指定なしは、従来どおり（注意つき）');
  const ts = { interfaces: { utun3: [{ address: '100.88.1.2', family: 'IPv4', internal: false }] }, tailscaleRun: () => { throw new Error('x'); } };
  assert.equal((await pickPairHost({ want: 'tailscale', ...ts })).host, '100.88.1.2');
  const viaCli = { interfaces: {}, tailscaleRun: () => '100.99.1.1\n' };
  assert.equal((await pickPairHost({ want: 'tailscale', ...viaCli })).host, '100.99.1.1');
  const lan = { interfaces: { en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }] }, defaultAddress: '192.168.1.5' };
  assert.equal((await pickPairHost({ want: 'lan', ...lan })).host, '192.168.1.5');
  await assert.rejects(pickPairHost({ want: 'lan', ...none, defaultAddress: null }), (e) => e.code === 'USAGE');
  assert.equal((await pickPairHost({ want: 'loopback', ...none })).host, '127.0.0.1');
  assert.equal((await pickPairHost({ want: '100.1.2.3', ...none })).host, '100.1.2.3');
  assert.equal((await pickPairHost({ host: '10.1.2.3', ...none })).host, '10.1.2.3');
});

test('C2: createPairFile が失敗したら、作った一時フォルダを消す。--out のフォルダは消さない', () => {
  const t = fs.mkdtempSync(path.join(root, 'c2-'));
  const tooLong = `godra-egg://pair?host=127.0.0.1&token=${'x'.repeat(5000)}`;
  assert.throws(() => createPairFile(tooLong, { tmp: t }), (e) => e.code === 'PAIR_FILE_TOO_LONG');
  assert.deepEqual(fs.readdirSync(t), [], '一時フォルダを残さない');
  const out = path.join(t, 'mine');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'keep.txt'), 'x');
  assert.throws(() => createPairFile(tooLong, { out }), (e) => e.code === 'PAIR_FILE_TOO_LONG');
  assert.deepEqual(fs.readdirSync(out), ['keep.txt'], '利用者が指定したフォルダは、消さない');
  const ok = createPairFile('godra-egg://pair?host=127.0.0.1&token=abc', { tmp: t });
  assert.equal(ok.temporary, true);
  assert.ok(fs.existsSync(ok.file));
});

// ================================================================ P1

test('P1: loadOrCreateId は、親フォルダが無くても作る（0700）。2 回目は同じ ID', { skip: !posix && 'POSIX の権限' }, () => {
  const file = path.join(root, 'p1', 'deep', 'egg-id');
  const a = loadOrCreateId({ file });
  assert.equal(a.created, true);
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.equal(mode(path.dirname(file)), 0o700);
  assert.equal(mode(file), 0o600);
  const b = loadOrCreateId({ file });
  assert.deepEqual([b.id, b.created], [a.id, false]);
});

test('P1: egg serve は、この Mac の ID を、起動の中で 1 回だけ読む（ペアリング URI と Bonjour で共有する）', () => {
  const src = fs.readFileSync(path.resolve('src/cli/cmd/egg.js'), 'utf8');
  assert.equal((src.match(/loadOrCreateId\(/g) ?? []).length, 1, 'loadOrCreateId の呼び出しは、pairExtrasOf の 1 か所だけ');
  assert.match(src, /extras\.id/);
});

test('P1: ID を保存できないとき（egg-id が空でないフォルダ）、egg serve の警告は 1 回だけ。--json の warnings に重複が出ない', { timeout: 60_000 }, async () => {
  fs.rmSync(path.join(state, 'egg-id'), { recursive: true, force: true });
  fs.mkdirSync(path.join(state, 'egg-id'), { recursive: true });
  fs.writeFileSync(path.join(state, 'egg-id', 'x'), 'x');
  const s = await serve({ args: ['--bonjour'] });
  try {
    const w = s.info.warnings.filter((x) => /ID を保存できません|egg-id/.test(x));
    assert.equal(w.length, 1, JSON.stringify(s.info.warnings));
    assert.equal(s.info.bonjour.advertised, false);
    assert.match(s.info.bonjour.reason, /ID を保存できません/);
  } finally { await s.stop(); fs.rmSync(path.join(state, 'egg-id'), { recursive: true, force: true }); }
});

// ================================================================ C4

test('C4: presetText は、--include の改行・NUL を断る（INI の行を増やせてしまう）。ふつうの値は通る', () => {
  for (const bad of ['*.json\n[preset.1]', 'a\rb', 'a\0b', '*.txt"\nscript_export_mode=2']) {
    assert.throws(() => presetText({ include: [bad] }), (e) => e.code === 'USAGE', JSON.stringify(bad));
  }
  const t = presetText({ include: ['*.json', 'a "b".txt', 'c\\d'] });
  assert.equal((t.match(/^\[preset\.0\]$/gm) ?? []).length, 1);
  assert.match(t, /include_filter="\*\.json,a \\"b\\"\.txt,c\\\\d"/);
  assert.doesNotThrow(() => presetText());
});

function fakeGodot(name, body) {
  const f = path.join(root, name);
  fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return f;
}

test('C4: runImport は running.child に登録する（Ctrl-C の guard が止められる）。終わったら外す', { skip: !posix && 'POSIX のシェル' }, async () => {
  const fake = fakeGodot('fake-import.sh', 'sleep 30');
  const projectDir = fs.mkdtempSync(path.join(root, 'c4-import-'));
  const running = { child: null };
  const p = runImport(fake, projectDir, { ...process.env }, path.join(projectDir, 'import.log'), 60_000, running);
  p.catch(() => {});
  await until(() => running.child !== null, { what: 'running.child の登録' });
  const child = running.child;
  assert.ok(child.pid > 0);
  child.kill('SIGKILL'); // guard が行うこと
  await assert.rejects(p, (e) => e.code === 'IMPORT_FAILED');
  assert.equal(running.child, null, '終わったら外す');
});

test('C4: runGodot（exportPack 経由）: 起動に失敗しても running.child が残らず、fd の二重 close で落ちない。pck ができなければ EXPORT_FAILED', { skip: !posix && 'POSIX のシェル' }, async () => {
  const projectDir = fs.mkdtempSync(path.join(root, 'c4-proj-'));
  fs.writeFileSync(path.join(projectDir, 'project.godot'), 'config_version=5\n');
  fs.mkdirSync(path.join(projectDir, '.godot')); // 取り込みは済んでいる扱い（runImport を通さない）
  // 1) 起動できない（インタプリタが無い）→ spawn の 'error'
  const broken = path.join(root, 'broken-godot');
  fs.writeFileSync(broken, '#!/nonexistent/interpreter\n', { mode: 0o755 });
  let running = { child: null };
  const work1 = fs.mkdtempSync(path.join(root, 'c4-work-'));
  await assert.rejects(exportPack({ projectDir, workDir: work1, godot: broken, running }), (e) => e.code === 'NO_GODOT');
  assert.equal(running.child, null, 'error のあとも running.child が残らない');
  // 2) 起動できるが、pck を作らず終わる（終了コード 0）→ EXPORT_FAILED
  const quiet = fakeGodot('quiet-godot.sh', 'exit 0');
  running = { child: null };
  const work2 = fs.mkdtempSync(path.join(root, 'c4-work-'));
  await assert.rejects(exportPack({ projectDir, workDir: work2, godot: quiet, running }), (e) => e.code === 'EXPORT_FAILED');
  assert.equal(running.child, null);
  assert.ok(fs.existsSync(path.join(work2, 'godot.log')));
  assert.equal(mode(path.join(work2, 'godot.log')), 0o600);
});

test('C4: readScenarioFile は、通常のファイルだけを読む。FIFO で止まらず、大きすぎるものは断る。ふつうの JSON は読める', { skip: !posix && 'POSIX の FIFO' }, () => {
  const dir = fs.mkdtempSync(path.join(root, 'c4-sc-'));
  const ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, JSON.stringify({ egg: 1, name: 'run', events: [] }));
  assert.equal(readScenarioFile(ok).name, 'run');
  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, `{"egg":1,"name":"b","pad":"${'x'.repeat(8 * 1024 * 1024)}"}`);
  assert.throws(() => readScenarioFile(big), (e) => e.code === 'USAGE' && /大きすぎます/.test(e.message));
  // FIFO は、書き手が来るまで開くだけで止まる。別のプロセスで、時間を切って確かめる
  const fifo = path.join(dir, 'pipe.json');
  execFileSync('mkfifo', [fifo]);
  const script = `import { readScenarioFile } from ${JSON.stringify(path.resolve('src/core/egg-ops.js'))};\ntry { readScenarioFile(${JSON.stringify(fifo)}); console.log('NO-ERROR'); } catch (e) { console.log(e.code, e.message); }`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000, env: baseEnv });
  assert.equal(r.signal, null, `止まらない（${r.signal}）`);
  assert.match(r.stdout, /^USAGE .*通常のファイルではありません/);
  // /dev/zero（無限に読める）も、通常のファイルではない
  assert.throws(() => readScenarioFile('/dev/zero'), (e) => e.code === 'USAGE');
});
