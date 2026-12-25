// M39: 外部監査の指摘（godra egg serve・supervisor・ブリッジ）の修正。
//  S3: userdir_info の dir を検証する（egg では断る。ローカルでも、期待する場所の外は走査しない）。shotkit は、指定したパスを読む
//  S6: 認証前の接続の上限を IP ごとに絞る（1 台が全体の枠を使い切れない）。拒否中の相手の接続も絞る
//  S9: 起動の待機中の SIGINT / SIGTERM で、supervisor を孤児にせず、トークン入りのファイルを残さない
//  C3: コマンド名は、自分のプロパティだけ（toString などは UNKNOWN_CMD）
//  C4: retry_pairing は、半開の接続の close を待たずに、新しい接続を作る（実際の Godot）
//  C7: OS.add_logger のロガーを、終了時に外す（実際の Godot）
// Godot の要らないものは、偽の Godot（GODRA_GODOT に差す node のスクリプト）と、偽のクライアント（ws）で確かめる。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { findGodot, isolatedEnv } from '../src/core/godot.js';
import { inject, retract } from '../src/core/inject.js';
import { ctlRequest } from '../src/core/ctl.js';
import {
  MAX_BLOCKED_PER_IP, MAX_PRE_AUTH, MAX_PRE_AUTH_PER_IP, createPreAuthTracker, preAuthPerIpFrom,
} from '../src/core/egg-serve.js';
import { USERDIR_ALLOW_ENV, allowedRoots, checkUserDir } from '../src/core/userdir-guard.js';
import { dataHome } from '../src/core/paths.js';
import { capture } from '../src/core/shotkit.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ Godot を使うテストは skip */ }
const skipGodot = godotPath ? false : 'Godot が見つからないため';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m39-')));
const state = path.join(root, 'state');
process.env.GODRA_HOME = state; // dataHome() などの単体のテストが、本物の状態ディレクトリに書かないように
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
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

const running = new Set();
after(async () => {
  for (const s of [...running]) { try { s.child?.kill('SIGKILL'); s.stop?.(); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// egg serve を前面で起動する（--json）。host は、IPv4 と IPv6 の両方で受けるときは '::'
async function serve({ host = '127.0.0.1', env = {}, args = [] } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', String(port), '--host', host, '--json', ...args], { cwd: root, env: { ...baseEnv, ...env } });
  const s = { child, port, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  const first = await Promise.race([until(() => s.out.includes('\n') && s.out.split('\n')[0], { what: 'egg serve の起動' }), s.closed.then(() => null)]);
  if (!first) throw new Error(`egg serve が起動しませんでした: ${s.err}`);
  s.info = JSON.parse(first).result;
  s.id = s.info.id; s.token = s.info.token ?? fs.readFileSync(path.join(state, 'egg-token'), 'utf8').trim();
  s.session = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8')); } catch { return null; } };
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}

// ------------------------------------------------------------ 単体: 認証前の接続の枠（S6）

test('認証前の枠: 1 つの IP は perIp 本まで。ほかの IP は、その影響を受けない。全体の上限も残る。release は何度呼んでも 1 回だけ', () => {
  assert.equal(MAX_PRE_AUTH_PER_IP, 4);
  assert.equal(MAX_PRE_AUTH, 16);
  const t = createPreAuthTracker();
  const mine = [];
  for (let i = 0; i < MAX_PRE_AUTH_PER_IP; i++) { const r = t.enter('100.64.0.1'); assert.equal(typeof r, 'function'); mine.push(r); }
  assert.deepEqual(t.enter('100.64.0.1'), { refused: 'ip' }, '5 本目は断る');
  assert.equal(typeof t.enter('100.64.0.2'), 'function', '別の IP は通る（正規の Egg）');
  mine[0](); mine[0](); mine[0]();
  assert.equal(t.countOf('100.64.0.1'), MAX_PRE_AUTH_PER_IP - 1, '二重に release しても、1 回分だけ戻る');
  assert.equal(typeof t.enter('100.64.0.1'), 'function', '空いた分は、また使える');
  // 全体: 4 本ずつ 4 つの IP で 16 本。17 本目は、新しい IP でも断る
  const u = createPreAuthTracker();
  for (let ip = 0; ip < 4; ip++) for (let i = 0; i < 4; i++) assert.equal(typeof u.enter(`10.0.0.${ip}`), 'function');
  assert.equal(u.total, 16);
  assert.deepEqual(u.enter('10.0.0.99'), { refused: 'total' });
});

test('認証前の枠: 拒否中（blocked）の相手は、全体の枠を使わず、同時に MAX_BLOCKED_PER_IP 本まで。数えた分は release で戻り、IP の記録は残らない', () => {
  assert.equal(MAX_BLOCKED_PER_IP, 2);
  const t = createPreAuthTracker();
  const a = t.enter('9.9.9.9', { blocked: true });
  const b = t.enter('9.9.9.9', { blocked: true });
  assert.equal(typeof a, 'function'); assert.equal(typeof b, 'function');
  assert.deepEqual(t.enter('9.9.9.9', { blocked: true }), { refused: 'blocked' });
  assert.equal(t.total, 0, '全体の枠は使わない');
  a(); b();
  assert.equal(t.size, 0, '全部戻ったら、記録は残らない');
  assert.equal(typeof t.enter('9.9.9.9', { blocked: true }), 'function');
});

test('GODRA_EGG_MAX_PRE_AUTH_PER_IP: 既定 4。1〜64 の整数で変えられる。それ以外は USAGE（黙って既定に戻さない）', () => {
  assert.equal(preAuthPerIpFrom({}), 4);
  assert.equal(preAuthPerIpFrom({ GODRA_EGG_MAX_PRE_AUTH_PER_IP: '' }), 4);
  assert.equal(preAuthPerIpFrom({ GODRA_EGG_MAX_PRE_AUTH_PER_IP: '1' }), 1);
  assert.equal(preAuthPerIpFrom({ GODRA_EGG_MAX_PRE_AUTH_PER_IP: '64' }), 64);
  for (const bad of ['0', '65', '-1', '2.5', 'abc', '4 ', '１']) {
    assert.throws(() => preAuthPerIpFrom({ GODRA_EGG_MAX_PRE_AUTH_PER_IP: bad }), (e) => e.code === 'USAGE' && /GODRA_EGG_MAX_PRE_AUTH_PER_IP/.test(e.message), bad);
  }
});

// ------------------------------------------------------------ 単体: user:// の場所の検証（S3）

test('userdir の検証: 隔離データ・--data のパス・shared それぞれで、期待する場所の中だけ通る。.. と symlink での抜け出し・相対パス・空・NUL は断る', () => {
  const id = 'abcd1234';
  const home = dataHome(id);
  const inHome = path.join(home, 'Library', 'Application Support', 'Godot', 'app_userdata', 'proj');
  fs.mkdirSync(inHome, { recursive: true });
  const opt = { data: 'isolated', id, env: {} };
  assert.equal(checkUserDir(inHome, opt), fs.realpathSync(inHome));
  assert.equal(checkUserDir(home, opt), fs.realpathSync(home), '隔離データそのもの');
  assert.equal(checkUserDir(path.join(home, 'まだ無い', 'dir'), opt) !== null, true, '無い場所でも、期待する場所の下なら通る（走査は空になる）');
  for (const bad of ['/', '/etc', os.homedir(), path.join(home, '..'), path.join(home, '..', 'x'), `${home}-evil`, 'relative/path', '', undefined, null, 5, `${home}/a\0b`]) {
    assert.equal(checkUserDir(bad, opt), null, String(bad));
  }
  // symlink で外へ抜ける
  const outside = path.join(root, 'outside-secret');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(home, 'escape'));
  assert.equal(checkUserDir(path.join(home, 'escape'), opt), null);
  assert.equal(checkUserDir(path.join(home, 'escape', 'deeper'), opt), null);
  // --data <パス>
  const custom = path.join(root, 'custom-data');
  fs.mkdirSync(path.join(custom, 'x'), { recursive: true });
  assert.ok(checkUserDir(path.join(custom, 'x'), { data: custom, id, env: {} }));
  assert.equal(checkUserDir(inHome, { data: custom, id, env: {} }), null, '別の場所は通らない');
  // shared: 実際の Godot の user:// の置き場（OS ごとの Godot/app_userdata だけ。アプリデータ全体ではない。m55 で詳しく）
  const fakeHome = path.join(root, 'fake-home');
  fs.mkdirSync(path.join(fakeHome, 'Library', 'Application Support', 'Godot', 'app_userdata', 'p'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
  const sh = (env = {}, platform = 'darwin') => ({ data: 'shared', id, env, home: fakeHome, platform });
  assert.ok(checkUserDir(path.join(fakeHome, 'Library', 'Application Support', 'Godot', 'app_userdata', 'p'), sh()));
  assert.ok(checkUserDir(path.join(fakeHome, '.local', 'share', 'godot', 'app_userdata', 'p'), sh({}, 'linux')));
  assert.equal(checkUserDir(path.join(fakeHome, '.ssh'), sh()), null, 'ホームのほかの場所（.ssh など）は通らない');
  assert.equal(checkUserDir(fakeHome, sh()), null);
  assert.ok(checkUserDir(path.join(root, 'xdg', 'godot', 'app_userdata', 'p'), sh({ XDG_DATA_HOME: path.join(root, 'xdg') }, 'linux')));
  // GODRA_USERDIR_ALLOW: 置き場を変えている人が、明示して許す（絶対パスだけ。: 区切り）
  const extra = path.join(root, 'extra-allowed');
  fs.mkdirSync(extra, { recursive: true });
  assert.equal(checkUserDir(path.join(extra, 'g'), opt), null);
  assert.ok(checkUserDir(path.join(extra, 'g'), { ...opt, env: { [USERDIR_ALLOW_ENV]: `relative:${extra}` } }));
  assert.equal(allowedRoots({ ...opt, env: { [USERDIR_ALLOW_ENV]: 'relative' } }).length, 1, '相対パスは無視する');
});

// ------------------------------------------------------------ 偽のクライアント（Egg）と、偽の Godot

// 認証して ready まで送り、来たコマンドに応答する偽のブリッジ
function fakeBridge(url, token, { onCmd } = {}) {
  const ws = new WebSocket(url);
  const c = { ws, cmds: [], closed: null, opened: false };
  ws.on('error', () => {});
  ws.on('open', () => {
    c.opened = true;
    ws.send(JSON.stringify({ ev: 'hello', token, proto: 1, godot: '4.7-fake', headless: false }));
    ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
  });
  ws.on('message', (d) => {
    const req = JSON.parse(String(d));
    c.cmds.push(req.cmd);
    const result = onCmd ? onCmd(req) : {};
    ws.send(JSON.stringify({ id: req.id, ok: true, result }));
  });
  ws.on('close', (code) => { c.closed = code; });
  return c;
}

test('S3: egg（remote）のセッションでは userdir は WRONG_MODE。偽のクライアントが /etc を返そうとしても、ブリッジには聞かず、基準も作らない', async () => {
  const s = await serve();
  let c;
  try {
    c = fakeBridge(`ws://127.0.0.1:${s.port}`, s.token, { onCmd: (req) => (req.cmd === 'userdir_info' ? { dir: '/etc' } : {}) });
    await until(() => s.session()?.status === 'ready', { what: 'ready' });
    for (const flag of ['--snapshot', '--diff']) {
      const r = await godra(['userdir', flag, '-s', s.id]);
      assert.equal(r.code, 4, `${flag}: WRONG_MODE（${r.err}）`);
      assert.match(r.err, /WRONG_MODE/);
    }
    assert.ok(!c.cmds.includes('userdir_info'), 'ブリッジには、聞いてもいない');
    assert.ok(!fs.existsSync(path.join(state, 'userdir', s.id, 'baseline.json')), '基準は作られない');
    assert.ok(!fs.existsSync(path.join(state, 'userdir')) || fs.readdirSync(path.join(state, 'userdir')).every((n) => n !== s.id));
  } finally { c?.ws.terminate(); await s.stop(); }
});

test('C3: コマンド名は自分のプロパティだけ。toString / constructor / __proto__ / hasOwnProperty は UNKNOWN_CMD（成功してしまわない）', async () => {
  const s = await serve();
  try {
    const sock = s.session().sock;
    for (const cmd of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', '__defineGetter__']) {
      await assert.rejects(ctlRequest(sock, cmd, {}, 5000), (e) => e.code === 'UNKNOWN_CMD', cmd);
    }
    await assert.rejects(ctlRequest(sock, 123, {}, 5000), (e) => e.code === 'UNKNOWN_CMD', '文字列でないコマンド名');
    assert.deepEqual(await ctlRequest(sock, 'ping', {}, 5000), { pong: true }, '本物のコマンドは動く');
  } finally { await s.stop(); }
});

// 偽の Godot: --version に答え、GODRA_URL に逆接続して hello / ready を送り、userdir_info には FAKE_USERDIR_FILE の中身を返す
const FAKE_GODOT = path.join(root, 'fake-godot.mjs');
fs.writeFileSync(FAKE_GODOT, `#!${process.execPath}
import fs from 'node:fs';
import WebSocket from ${JSON.stringify(import.meta.resolve('ws'))};
if (process.argv.includes('--version')) { console.log('4.7.stable.fake'); process.exit(0); }
const ws = new WebSocket(process.env.GODRA_URL);
ws.on('open', () => {
  ws.send(JSON.stringify({ ev: 'hello', token: process.env.GODRA_TOKEN, proto: 1, godot: '4.7-fake', headless: true }));
  ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
});
ws.on('message', (d) => {
  const req = JSON.parse(String(d));
  let result = {};
  if (req.cmd === 'userdir_info') result = { dir: fs.readFileSync(process.env.FAKE_USERDIR_FILE, 'utf8').trim() };
  ws.send(JSON.stringify({ id: req.id, ok: true, result }));
});
ws.on('close', () => process.exit(0));
ws.on('error', () => process.exit(1));
`, { mode: 0o755 });

const project = path.join(root, 'fake-project');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'project.godot'), 'config_version=5\n[application]\nconfig/name="m39-fake"\n');

async function startFake(name, { data, dirFile }) {
  fs.writeFileSync(dirFile, '');
  const dir = path.join(root, `proj-${name}`);
  fs.cpSync(project, dir, { recursive: true });
  const r = await godra(['start', '--godot', FAKE_GODOT, '--import', 'never', '--hang-after', '0', ...(data ? ['--data', data] : []), '--json'], { cwd: dir, env: { FAKE_USERDIR_FILE: dirFile } });
  assert.equal(r.code, 0, r.err || r.out);
  return { dir, id: JSON.parse(r.out).result.id ?? JSON.parse(r.out).result.session?.id };
}
const userdir = (s, flag) => godra(['userdir', flag, '-s', s.id, '--json'], { cwd: s.dir });

test('S3: ローカルのセッション（偽の Godot）: 隔離データの中は通る。外（/etc・.. ・symlink・相対・ホーム）は USERDIR_OUTSIDE で、走査せず、基準も作らない', async () => {
  const dirFile = path.join(root, 'userdir-iso.txt');
  const s = await startFake('iso', { dirFile });
  try {
    const home = dataHome(s.id);
    const inside = path.join(home, 'Library', 'Application Support', 'Godot', 'app_userdata', 'm39');
    fs.mkdirSync(inside, { recursive: true });
    fs.writeFileSync(path.join(inside, 'save.txt'), 'hello');
    const baseline = path.join(state, 'userdir', s.id, 'baseline.json');

    fs.writeFileSync(dirFile, inside);
    const ok = await userdir(s, '--snapshot');
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(ok.out).result.files, 1);
    assert.ok(fs.existsSync(baseline));
    fs.writeFileSync(path.join(inside, 'save.txt'), 'changed');
    const diff = await userdir(s, '--diff');
    assert.equal(diff.code, 0, diff.err);
    assert.equal(JSON.parse(diff.out).result.changed.length, 1);
    fs.rmSync(baseline);

    const secret = path.join(root, 'mac-secret');
    fs.mkdirSync(secret, { recursive: true });
    fs.writeFileSync(path.join(secret, 'id_rsa'), 'PRIVATE KEY');
    fs.symlinkSync(secret, path.join(home, 'link-out'));
    for (const bad of ['/etc', os.homedir(), secret, path.join(home, '..'), path.join(home, 'link-out'), 'relative/dir', '/']) {
      fs.writeFileSync(dirFile, bad);
      const r = await userdir(s, '--snapshot');
      assert.equal(r.code, 1, `${bad}: ${r.err}`);
      assert.match(r.err, /USERDIR_OUTSIDE/, bad);
      assert.ok(!fs.existsSync(baseline), `${bad}: 基準が作られた`);
    }
    // --diff も、外なら断る（基準を取った場所と違う、ではなく、外であること）
    fs.writeFileSync(dirFile, inside);
    assert.equal((await userdir(s, '--snapshot')).code, 0);
    fs.writeFileSync(dirFile, '/etc');
    const d = await userdir(s, '--diff');
    assert.equal(d.code, 1);
    assert.match(d.err, /USERDIR_OUTSIDE/);
    // 置き場を変えている人は、GODRA_USERDIR_ALLOW で明示して許せる（supervisor の環境）。ここでは別セッションで確かめる
  } finally { await godra(['stop', '--all', '--force']); }
});

test('S3: --data <パス> のセッションは、そのパスの中だけ。--data shared は、実際の Godot の置き場の中だけ。GODRA_USERDIR_ALLOW で、明示して足せる', async () => {
  const custom = path.join(root, 'custom-data-session');
  fs.mkdirSync(custom, { recursive: true });
  const f1 = path.join(root, 'userdir-custom.txt');
  const s1 = await startFake('custom', { data: custom, dirFile: f1 });
  try {
    fs.mkdirSync(path.join(custom, 'sub'), { recursive: true });
    fs.writeFileSync(f1, path.join(custom, 'sub'));
    assert.equal((await userdir(s1, '--snapshot')).code, 0);
    fs.writeFileSync(f1, root);
    const r = await userdir(s1, '--snapshot');
    assert.match(r.err, /USERDIR_OUTSIDE/);
  } finally { await godra(['stop', '--all', '--force']); }

  const f2 = path.join(root, 'userdir-shared.txt');
  const s2 = await startFake('shared', { data: 'shared', dirFile: f2 });
  try {
    // 実際の置き場は、OS ごとに違う（macOS: Library/Application Support/Godot、Linux: $XDG_DATA_HOME か ~/.local/share の godot）
    const xdg = process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME) ? process.env.XDG_DATA_HOME : path.join(os.homedir(), '.local', 'share');
    const realUserData = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'Godot', 'app_userdata') : path.join(xdg, 'godot', 'app_userdata');
    fs.writeFileSync(f2, path.join(realUserData, 'm39-not-exist'));
    assert.equal((await userdir(s2, '--snapshot')).code, 0, 'shared: 実際の置き場の下は通る');
    for (const bad of ['/etc', path.join(os.homedir(), '.ssh'), os.homedir()]) {
      fs.writeFileSync(f2, bad);
      assert.match((await userdir(s2, '--snapshot')).err, /USERDIR_OUTSIDE/, bad);
    }
  } finally { await godra(['stop', '--all', '--force']); }

  const f3 = path.join(root, 'userdir-allow.txt');
  const extra = path.join(root, 'extra-allowed-session');
  fs.mkdirSync(extra, { recursive: true });
  // GODRA_USERDIR_ALLOW は、start のときの環境が supervisor に引き継がれる
  fs.writeFileSync(f3, '');
  const dir = path.join(root, 'proj-allow2');
  fs.cpSync(project, dir, { recursive: true });
  const started = await godra(['start', '--godot', FAKE_GODOT, '--import', 'never', '--hang-after', '0', '--json'], { cwd: dir, env: { FAKE_USERDIR_FILE: f3, [USERDIR_ALLOW_ENV]: extra } });
  assert.equal(started.code, 0, started.err);
  const s4 = { dir, id: JSON.parse(started.out).result.id };
  try {
    fs.writeFileSync(f3, path.join(extra, 'g'));
    assert.equal((await userdir(s4, '--snapshot')).code, 0, '許した場所は通る');
    fs.writeFileSync(f3, '/etc');
    assert.match((await userdir(s4, '--snapshot')).err, /USERDIR_OUTSIDE/);
  } finally { await godra(['stop', '--all', '--force']); }
});

test('C3: ローカルのセッションでも toString などは UNKNOWN_CMD', async () => {
  const s = await startFake('c3', { dirFile: path.join(root, 'userdir-c3.txt') });
  try {
    const sock = JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8')).sock;
    for (const cmd of ['toString', 'constructor', '__proto__']) {
      await assert.rejects(ctlRequest(sock, cmd, {}, 5000), (e) => e.code === 'UNKNOWN_CMD', cmd);
    }
  } finally { await godra(['stop', '--all', '--force']); }
});

test('S3: 実際の Godot: 隔離データ・--data <パス> のどちらでも、本物の user:// の場所は検証を通り、userdir --snapshot / --diff が使える（誤って断らない）', { skip: skipGodot, timeout: 180_000 }, async () => {
  for (const mode of ['isolated', 'path']) {
    const dir = path.join(root, `real-${mode}`);
    fs.cpSync(path.resolve('test/fixtures/counter'), dir, { recursive: true });
    const custom = path.join(root, `real-data-${mode}`);
    const r = await godra(['start', '--json', ...(mode === 'path' ? ['--data', custom] : [])], { cwd: dir });
    assert.equal(r.code, 0, r.err || r.out);
    const id = JSON.parse(r.out).result.id;
    try {
      const snap = await godra(['userdir', '--snapshot', '--json'], { cwd: dir });
      assert.equal(snap.code, 0, `${mode}: ${snap.err}`);
      const got = JSON.parse(snap.out).result.dir;
      const want = mode === 'path' ? custom : dataHome(id);
      assert.ok(fs.realpathSync(got).startsWith(fs.realpathSync(want)), `${mode}: ${got} は ${want} の中`);
      assert.equal((await godra(['exec', 'FileAccess.open("user://m39.txt", FileAccess.WRITE).store_string("x")', '-s', id], { cwd: dir })).code, 0);
      const diff = await godra(['userdir', '--diff', '--json'], { cwd: dir });
      assert.equal(diff.code, 0, diff.err);
      assert.ok(JSON.parse(diff.out).result.added.some((e) => e.path === 'user://m39.txt'), diff.out);
    } finally { await godra(['stop', '--all', '--force']); }
  }
});

test('S3: shotkit の capture は、ブリッジの応答の path ではなく、こちらが指定したパスを読む（ブリッジが別の場所を返しても、Mac のファイルを読まない）', async () => {
  const decoy = path.join(root, 'decoy.png');
  fs.writeFileSync(decoy, 'not a png, but a Mac file the bridge wants us to read');
  const sock = path.join(root, 'c.sock');
  const asked = [];
  const srv = net.createServer((c) => {
    c.on('data', (d) => {
      const req = JSON.parse(String(d).split('\n')[0]);
      asked.push(req.args.path);
      c.write(`${JSON.stringify({ id: req.id, ok: true, result: { path: decoy } })}\n`); // 指定とは別の場所を返す。指定したパスには、何も書かない
    });
  });
  await new Promise((r) => srv.listen(sock, r));
  try {
    await assert.rejects(capture({ sock }), (e) => e.code === 'ENOENT' && !String(e.message).includes('decoy'), '指定したパス（一時フォルダの shot.png）を読もうとして、無いので失敗する');
    assert.equal(asked.length, 1);
    assert.match(asked[0], /godra-shotkit-.*shot\.png$/);
  } finally { srv.close(); }
});

// ------------------------------------------------------------ S6: 実際のサーバーに、接続を溜める

// 接続して、何もしない（hello を送らない）。開いたか・サーバーに切られたかを記録する
function idleWs(url) {
  const ws = new WebSocket(url);
  const c = { ws, opened: false, openedAt: null, closedAt: null, code: null, t0: Date.now() };
  ws.on('error', () => {});
  ws.on('open', () => { c.opened = true; c.openedAt = Date.now(); });
  ws.on('close', (code) => { c.closedAt = Date.now(); c.code = code; });
  return c;
}

test('S6: 1 つの IP が hello を送らずに 16 本つないでも、持てるのは 4 本まで。ほかの IP（正規の Egg）は、つながって ready になる', async () => {
  // '::' で待ち受けると、::1（攻撃側）と 127.0.0.1（Egg 側）が、別の IP として見える
  const s = await serve({ host: '::', args: ['--legacy-auth'] }); // 全アドレスでは、proto 1 の偽ブリッジを受けるために --legacy-auth（ここは認証前の制限を確かめる）
  const attackers = [];
  let legit;
  try {
    const bad = `ws://[::1]:${s.port}`;
    for (let i = 0; i < 16; i++) attackers.push(idleWs(bad));
    await sleep(1500);
    const held = attackers.filter((a) => a.opened && a.closedAt === null).length;
    assert.ok(held <= MAX_PRE_AUTH_PER_IP, `保持できたのは ${held} 本（上限 ${MAX_PRE_AUTH_PER_IP}）`);
    assert.ok(held >= 1);
    assert.ok(attackers.filter((a) => !a.opened).length >= 16 - MAX_PRE_AUTH_PER_IP, '残りは、upgrade の前に切られる');

    // 攻撃が続いている間に、別の IP の Egg がつながる
    legit = fakeBridge(`ws://127.0.0.1:${s.port}`, s.token);
    await until(() => s.session()?.status === 'ready', { ms: 5000, what: '正規の接続（ready）' });
    assert.equal(legit.closed, null);

    // 5 秒の猶予が切れると（4408）、攻撃側の枠も空く。また 4 本までつながる
    await until(() => attackers.every((a) => a.closedAt !== null), { ms: 10_000, what: '攻撃側の接続が切れる' });
    const again = [idleWs(bad), idleWs(bad)];
    await sleep(500);
    assert.ok(again.every((a) => a.opened), '枠が空けば、また持てる');
    again.forEach((a) => a.ws.terminate());
  } finally { attackers.forEach((a) => a.ws.terminate()); legit?.ws.terminate(); await s.stop(); }
});

test('S6: TCP だけつないで HTTP を送らない接続（upgrade が済まない）も、IP ごとに数える。ほかの IP は影響を受けない', async () => {
  const s = await serve({ host: '::', args: ['--legacy-auth'] }); // 全アドレスでは、proto 1 の偽ブリッジを受けるために --legacy-auth（ここは認証前の制限を確かめる）
  const socks = [];
  let legit;
  try {
    for (let i = 0; i < 12; i++) {
      const k = net.connect({ host: '::1', port: s.port });
      const rec = { k, closed: false };
      k.on('error', () => {}); k.on('close', () => { rec.closed = true; });
      socks.push(rec);
    }
    await sleep(800);
    const alive = socks.filter((r) => !r.closed).length;
    assert.ok(alive <= MAX_PRE_AUTH_PER_IP, `生きている TCP 接続は ${alive} 本（上限 ${MAX_PRE_AUTH_PER_IP}）`);
    legit = fakeBridge(`ws://127.0.0.1:${s.port}`, s.token);
    await until(() => s.session()?.status === 'ready', { ms: 5000, what: '正規の接続（ready）' });
  } finally { socks.forEach((r) => r.k.destroy()); legit?.ws.terminate(); await s.stop(); }
});

test('S6: GODRA_EGG_MAX_PRE_AUTH_PER_IP で上限を変えられる（2 にすると 3 本目から断る）。不正な値は、起動前に USAGE', async () => {
  const bad = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1'], { env: { GODRA_EGG_MAX_PRE_AUTH_PER_IP: '0' } });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /GODRA_EGG_MAX_PRE_AUTH_PER_IP/);
  assert.ok(!fs.existsSync(path.join(state, 'sessions')) || fs.readdirSync(path.join(state, 'sessions')).every((id) => !fs.existsSync(path.join(state, 'sessions', id, 'session.json'))), '何も起動していない');

  const s = await serve({ env: { GODRA_EGG_MAX_PRE_AUTH_PER_IP: '2' } });
  const socks = [];
  try {
    for (let i = 0; i < 6; i++) {
      const k = net.connect({ host: '127.0.0.1', port: s.port });
      const rec = { k, closed: false };
      k.on('error', () => {}); k.on('close', () => { rec.closed = true; });
      socks.push(rec);
    }
    await sleep(800);
    assert.equal(socks.filter((r) => !r.closed).length, 2);
  } finally { socks.forEach((r) => r.k.destroy()); await s.stop(); }
});

test('S6: 正規の Egg の再接続（0.2 秒ごと・古い接続は開いたまま）は、通常の利用で断られない。認証が通れば枠は戻る', async () => {
  const s = await serve();
  const conns = [];
  try {
    for (let i = 0; i < 25; i++) {
      conns.push(fakeBridge(`ws://127.0.0.1:${s.port}`, s.token));
      await sleep(200);
    }
    await until(() => s.session()?.status === 'ready', { ms: 5000, what: 'ready' });
    const last = conns[conns.length - 1];
    assert.equal(last.opened, true);
    assert.equal(last.closed, null, '最後の接続は、開いたまま');
    // 古い接続は、サーバーが差し替えのために閉じる。認証前の枠で断られたもの（open しなかったもの）は、無い
    assert.ok(conns.every((c) => c.opened), '全部の接続が upgrade まで通った');
    assert.ok(conns.slice(0, -1).every((c) => c.closed === null || c.closed === 1006), '差し替えられた古い接続は、認証前の拒否（4xxx）ではない');
    assert.equal(s.exited, null);
  } finally { conns.forEach((c) => c.ws.terminate()); await s.stop(); }
});

test('S6: 拒否中（4429）の相手は、同時に 2 本までしか TCP を持てない。洪水の最中も、ほかの IP は通る。supervisor は落ちない', async () => {
  const s = await serve({ host: '::', args: ['--legacy-auth'] }); // 全アドレスでは、proto 1 の偽ブリッジを受けるために --legacy-auth（ここは認証前の制限を確かめる）
  let legit;
  const flood = [];
  try {
    const bad = `ws://[::1]:${s.port}`;
    // 10 回の失敗で、::1 を拒否中にする
    for (let i = 0; i < 10; i++) {
      const ws = new WebSocket(bad);
      ws.on('error', () => {});
      ws.on('open', () => ws.send(JSON.stringify({ ev: 'hello', token: `wrong-token-${i}`.padEnd(20, 'x') })));
      await new Promise((r) => ws.on('close', r));
    }
    // 拒否中の相手が 40 本を同時につなぐ
    for (let i = 0; i < 40; i++) flood.push(idleWs(bad));
    await sleep(300);
    const open = flood.filter((c) => c.opened).length;
    const refusedEarly = flood.filter((c) => !c.opened).length;
    // 通った本数は、閉じ終わった分の入れ替わりで、環境（CI の遅い runner）によって増える。確かめるのは「同時に持てる数」と「upgrade の前に切られたこと」
    const now = Date.now();
    const marks = flood.filter((c) => c.opened).flatMap((c) => [[c.openedAt, 1], [c.closedAt ?? now, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0; let maxSimultaneous = 0;
    for (const [, d] of marks) { cur += d; maxSimultaneous = Math.max(maxSimultaneous, cur); }
    assert.ok(maxSimultaneous <= 4, `同時に開いていたのは最大 ${maxSimultaneous} 本（上限 2 本。クライアントが閉じを見るまでの遅れで、数本は多く見える。通ったのは延べ ${open} 本）`);
    assert.ok(refusedEarly >= 10, `残りは upgrade の前に切られた（${refusedEarly} 本）`);
    // 通ったものは、4429 で閉じられる
    await sleep(1500);
    for (const c of flood.filter((x) => x.opened)) assert.equal(c.code, 4429);
    // 洪水のあとでも、別の IP は通る。拒否は 1 分で解ける（ここでは待たない）
    legit = fakeBridge(`ws://127.0.0.1:${s.port}`, s.token);
    await until(() => s.session()?.status === 'ready', { ms: 5000, what: '正規の接続（ready）' });
    assert.equal(s.exited, null);
  } finally { flood.forEach((c) => c.ws.terminate()); legit?.ws.terminate(); await s.stop(); }
});

// ------------------------------------------------------------ S9: 起動の待機中の中断

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`S9: 起動の待機中に ${sig} を受けても、supervisor は孤児にならず、トークン入りの start-*.json も残らない`, async () => {
    const port = await freePort();
    const home = path.join(root, `s9-${sig}`);
    // supervisor の起動を遅らせて、待機ループの中にいる時間をつくる（NODE_OPTIONS で、起動時に 2 秒止める）
    const delay = path.join(root, 's9-delay.cjs');
    fs.writeFileSync(delay, `if (process.argv.includes('__supervise')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);\n`);
    const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', String(port), '--host', '127.0.0.1', '--json'], {
      cwd: root, env: { ...baseEnv, GODRA_HOME: home, NODE_OPTIONS: `--require ${delay}` },
    });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const closed = new Promise((r) => child.on('close', (code, signal) => r({ code, signal })));
    try {
      const sessions = path.join(home, 'sessions');
      // start-*.json が書かれるまで待つ
      const findParam = () => {
        try { for (const id of fs.readdirSync(sessions)) for (const f of fs.readdirSync(path.join(sessions, id))) if (/^start-.*\.json$/.test(f)) return path.join(sessions, id, f); } catch { /* まだ */ }
        return null;
      };
      const paramFile = await until(findParam, { ms: 10_000, step: 20, what: 'start-*.json' });
      assert.match(fs.readFileSync(paramFile, 'utf8'), /"token"/, '待機中は、トークン入りのファイルがある');
      child.kill(sig);
      const r = await Promise.race([closed, sleep(15_000).then(() => 'timeout')]);
      assert.notEqual(r, 'timeout', '前面のプロセスが終わらない');
      assert.equal(out, '', `何も出力しない（${out}）`);
      assert.ok(!fs.existsSync(paramFile), 'start-*.json が残っている');
      // supervisor（子）が居なくなっている: セッションを持つプロセスが無い
      const ps = spawnSync('ps', ['-axo', 'pid,command'], { encoding: 'utf8' }).stdout;
      assert.ok(!ps.split('\n').some((l) => l.includes('__supervise') && l.includes(home)), `supervisor が残っている:\n${ps.split('\n').filter((l) => l.includes('__supervise')).join('\n')}`);
      for (const id of fs.readdirSync(sessions)) {
        const files = fs.readdirSync(path.join(sessions, id));
        assert.ok(!files.some((f) => /^(start|result)-.*\.json$/.test(f)), `残りのファイル: ${files}`);
      }
      assert.equal(err.includes('Error'), false, err);
    } finally { child.kill('SIGKILL'); await godra(['stop', '--all', '--force'], { env: { GODRA_HOME: home } }); }
  });
}

// ------------------------------------------------------------ C4 / C7: 実際の Godot

let clientN = 0;
async function startClient({ url, token, out, cmd, bridgeDir = path.resolve('bridge'), env = {}, keepAlive = true, args = [] }) {
  const dir = path.join(root, `client-${clientN++}`);
  fs.cpSync(path.resolve('test/fixtures/pair-invalid'), dir, { recursive: true });
  const journalFile = path.join(root, `journal-${clientN++}.json`);
  inject({ projectDir: dir, bridgeDir, sessionId: 'm39client', journalFile });
  const logFile = path.join(root, `client-${clientN++}.log`);
  const fd = fs.openSync(logFile, 'a');
  const cenv = { ...isolatedEnv(path.join(root, 'client-home')), GODRA_URL: url, GODRA_TOKEN: token, GODRA_SESSION: 'm39client', GODRA_FIXED_FPS: '60', GODRA_FROZEN: '0', M37_OUT: out ?? '', M37_CMD: cmd ?? '', ...env };
  if (keepAlive) cenv.GODRA_KEEP_ALIVE = '1';
  const child = spawn(godotPath, ['--headless', '--fixed-fps', '60', '--path', dir, ...args], { env: cenv, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const c = { child, dir, logFile, out, exited: null };
  child.on('exit', (code, signal) => { c.exited = code ?? signal; });
  c.log = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  c.events = () => { try { return fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  c.stop = () => { if (c.exited === null) child.kill('SIGKILL'); retract(journalFile); };
  running.add({ child, stop: async () => c.stop() });
  return c;
}

// 止められる TCP の中継: pause() で、両方向のデータを黙って捨てる（接続は閉じない = 半開）
async function startProxy(targetPort) {
  const conns = new Set();
  let paused = false;
  const server = net.createServer((c) => {
    const u = net.connect(targetPort, '127.0.0.1');
    conns.add(c); conns.add(u);
    c.on('error', () => {}); u.on('error', () => {});
    c.on('data', (d) => { if (!paused) u.write(d); });
    u.on('data', (d) => { if (!paused) c.write(d); });
    c.on('close', () => u.destroy());
    u.on('close', () => c.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, pause: () => { paused = true; }, close: () => { for (const c of conns) c.destroy(); server.close(); } };
}

async function fakeServer(onHello) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const hellos = [];
  wss.on('connection', (ws) => {
    ws.on('error', () => {});
    ws.once('message', (d) => { let h = null; try { h = JSON.parse(String(d)); } catch { /* 無視 */ } hellos.push({ ...h, t: Date.now() }); onHello?.(ws, h); });
  });
  return { url: `ws://127.0.0.1:${wss.address().port}`, hellos, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}

// 半開（回線の切り替え直後のように、応答がまったく来ない接続）のあとの retry_pairing が、期限内に新しい URL へつなぐか
async function halfOpenRetry(bridgeDir) {
  const first = await fakeServer();
  const second = await fakeServer();
  const proxy = await startProxy(Number(new URL(first.url).port));
  const out = path.join(root, `half-${clientN}.jsonl`);
  const cmd = path.join(root, `half-${clientN}.json`);
  let client;
  try {
    client = await startClient({ url: `ws://127.0.0.1:${proxy.port}`, token: 'half-open-token-0123456789', out, cmd, bridgeDir });
    await until(() => first.hellos.length >= 1, { ms: 60_000, what: '最初の接続（hello）' });
    await sleep(500);
    proxy.pause(); // ここから、応答が来ない（TCP は開いたまま）
    await sleep(500);
    const t0 = Date.now();
    fs.writeFileSync(cmd, JSON.stringify({ url: second.url, token: 'brand-new-token-9876543210' }));
    const got = await until(() => second.hellos.length >= 1 && second.hellos[0], { ms: 30_000, step: 50, what: '新しい URL への接続' }).catch(() => null);
    return { ms: got ? got.t - t0 : null, token: got?.token, exited: client.exited };
  } finally { client?.stop(); proxy.close(); first.close(); second.close(); }
}

test('C4: 半開の接続のあとで retry_pairing を呼ぶと、閉じ終わるのを待たず、すぐ（3 秒以内に）新しい URL・トークンへつなぐ', { skip: skipGodot, timeout: 120_000 }, async () => {
  const r = await halfOpenRetry(path.resolve('bridge'));
  assert.ok(r.ms !== null, '新しい URL につながらなかった');
  assert.ok(r.ms < 3000, `${r.ms}ms で、新しい接続ができた`);
  assert.equal(r.token, 'brand-new-token-9876543210', 'hello は新しいトークン');
  assert.equal(r.exited, null, 'Godot は生きている');
});

test('C4（確認）: 修正前のブリッジ（git の HEAD の bridge.gd）では、同じ状況で、新しい接続が遅れる。このテストが、修正の有無を見分けられることの確認', { skip: skipGodot || process.env.M39_SKIP_OLD === '1', timeout: 120_000 }, async () => {
  const old = path.join(root, 'old-bridge');
  fs.cpSync(path.resolve('bridge'), old, { recursive: true });
  const oldGd = spawnSync('git', ['show', 'fb58f30:bridge/bridge.gd'], { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (oldGd.status !== 0) return; // 履歴が無い環境（浅い clone など）では、確認だけ飛ばす
  fs.writeFileSync(path.join(old, 'bridge.gd'), oldGd.stdout);
  const r = await halfOpenRetry(old);
  assert.ok(r.ms === null || r.ms >= 3000, `修正前は 3 秒より遅いはず（${r.ms}ms）`);
});

test('C7: bridge/ 配下の OS.add_logger は、すべて、終了時の OS.remove_logger と対になっている（静的な確認）', () => {
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (f.endsWith('.gd')) files.push(f); } };
  walk(path.resolve('bridge'));
  const adds = []; const removes = [];
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    for (const m of t.matchAll(/OS\.add_logger\((\w+)\)/g)) adds.push([path.relative('bridge', f), m[1]]);
    for (const m of t.matchAll(/OS\.remove_logger\((\w+)\)/g)) removes.push([path.relative('bridge', f), m[1]]);
  }
  assert.ok(adds.length >= 4, `add_logger が ${adds.length} 件`);
  for (const [f] of adds) assert.ok(removes.some(([g]) => g === f), `${f}: add_logger に対応する remove_logger が無い`);
  assert.equal(removes.length, adds.length);
});

test('C7: 実際の Godot: ブリッジと拡張が OS.remove_logger を呼んでも、終了は正常（コード 0）で、スクリプトのエラーも、ロガー関連の警告も出ない', { skip: skipGodot, timeout: 120_000 }, async () => {
  // 接続できない URL を向けると、keep-alive なしのブリッジは、get_tree().quit() で正常に終わる（終了時に tree_exiting が走る）。
  // 配布版の Godot は、終了時のリーク一覧を出さないので、「残りに出ない」ことまでは、ここでは見えない（debug ビルドの Godot で --verbose にすると見える）
  const dead = await freePort();
  const c = await startClient({ url: `ws://127.0.0.1:${dead}`, token: 'x'.repeat(24), out: path.join(root, 'c7.jsonl'), keepAlive: false, args: ['--verbose'], env: { GODRA_LOG_JSON: path.join(root, 'c7-log.jsonl'), GODRA_INPUT_LOG: '0' } });
  await until(() => c.exited !== null, { ms: 60_000, what: 'Godot の終了' });
  const text = c.log();
  assert.equal(c.exited, 0, text.slice(-2000));
  assert.ok(!/SCRIPT ERROR|Parse Error|remove_logger|Condition ".*" is true/.test(text), text.slice(-3000));
});
