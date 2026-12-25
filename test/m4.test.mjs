// M4: --merge-override / TTL / doctor / clean / stop --all / mcp / 強制終了の繰り返し
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mergeAutoload } from '../src/core/inject.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m4-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
const A = path.join(root, 'a');
const B = path.join(root, 'b');
const godra = (args, cwd = A, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 400_000, input });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const git = (cwd, args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]).toString().trim();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sessionOf = (cwd) => JSON.parse(godra(['ps', '--json'], cwd).out).result.find((s) => s.project === fs.realpathSync(cwd));

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  git(A, ['init', '-q', '-b', 'main']);
  git(A, ['add', '-A']);
  git(A, ['commit', '-qm', 'init']);
  git(A, ['worktree', 'add', '-q', '-b', 'b', B]);
  // import が作る .uid などを baseline に入れる
  assert.equal(godra(['start']).code, 0);
  godra(['stop']);
  git(A, ['add', '-A']);
  git(A, ['commit', '-qm', 'imported', '--allow-empty']);
});
after(() => {
  godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('mergeAutoload: [autoload] があれば直後に、無ければ末尾に足す', () => {
  assert.equal(mergeAutoload('[a]\nx=1\n[autoload]\nFoo="*res://foo.gd"\n', 'B="*res://b.gd"'), '[a]\nx=1\n[autoload]\nB="*res://b.gd"\nFoo="*res://foo.gd"\n');
  assert.equal(mergeAutoload('[a]\nx=1', 'B="*res://b.gd"'), '[a]\nx=1\n\n[autoload]\n\nB="*res://b.gd"\n');
});

test('既存の override.cfg は --merge-override でだけ使え、終わると 1 バイトも変わらず戻る', () => {
  const ov = path.join(A, 'override.cfg');
  const original = '[display]\n\nwindow/size/viewport_width=320\n';
  fs.writeFileSync(ov, original);
  let r = godra(['start']);
  assert.equal(r.code, 7);
  assert.match(r.err, /OVERRIDE_EXISTS/);
  assert.equal(fs.readFileSync(ov, 'utf8'), original);

  r = godra(['start', '--merge-override']);
  assert.equal(r.code, 0, r.err);
  // 読み込み済みなので、もう元に戻っている。ゲームから設定も読めるはず
  assert.equal(fs.readFileSync(ov, 'utf8'), original);
  const w = godra(['exec', 'ProjectSettings.get_setting("display/window/size/viewport_width")']);
  assert.equal(w.out, '320', w.err);
  assert.equal(godra(['stop']).code, 0);
  assert.equal(fs.readFileSync(ov, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(A, '.godra_bridge')), false);
  fs.rmSync(ov);
});

test('supervisor を kill -9 しても、merge した override.cfg は ps / clean で元に戻る', async () => {
  const ov = path.join(A, 'override.cfg');
  const original = '[display]\n\nwindow/size/viewport_width=480\n';
  fs.writeFileSync(ov, original);
  assert.equal(godra(['start', '--merge-override']).code, 0);
  const s = sessionOf(A);
  process.kill(s.pid, 'SIGKILL');
  await sleep(300);
  godra(['ps']);
  assert.equal(fs.readFileSync(ov, 'utf8'), original);
  fs.rmSync(ov);
});

test('--ttl: 無操作が続くと自動で止まり、次のコマンドが exit 6 IDLE_TTL で理由を知らせる', async () => {
  assert.equal(godra(['start', '--ttl', '4s']).code, 0);
  await sleep(2000);
  assert.equal(godra(['state']).code, 0); // 操作で延びる
  await sleep(2500);
  assert.equal(godra(['state']).code, 0);
  await sleep(8000);
  const r = godra(['state']);
  assert.equal(r.code, 6, r.err);
  assert.match(r.err, /IDLE_TTL/);
  assert.equal(godra(['state']).code, 3);
  assert.equal(sessionOf(A), undefined);
});

test('doctor: 正常なら exit 0。残骸があると exit 1 で、clean が戻す', () => {
  let r = godra(['doctor']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /godot/);
  fs.writeFileSync(path.join(A, 'override.cfg'), '; godra-managed id=dead pid=1\n[autoload]\n');
  fs.symlinkSync(path.join(root, 'nowhere', 'bridge'), path.join(A, '.godra_bridge'));
  r = godra(['doctor']);
  assert.equal(r.code, 1);
  assert.match(r.out, /override\.cfg/);
  r = godra(['clean']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.existsSync(path.join(A, 'override.cfg')), false);
  assert.equal(fs.existsSync(path.join(A, '.godra_bridge')), false);
  assert.equal(godra(['doctor']).code, 0);
});

test('clean は他人の override.cfg には触らない', () => {
  const ov = path.join(A, 'override.cfg');
  fs.writeFileSync(ov, '[display]\n');
  assert.equal(godra(['clean']).code, 0);
  assert.equal(fs.readFileSync(ov, 'utf8'), '[display]\n');
  fs.rmSync(ov);
});

test('stop --all: 複数の worktree のセッションをまとめて止める', () => {
  assert.equal(godra(['start'], B).code, 0); // 初回の import が作る .uid は Godot の成果物
  godra(['stop'], B);
  const base = [A, B].map((d) => git(d, ['status', '--porcelain']));
  assert.equal(godra(['start'], A).code, 0);
  assert.equal(godra(['start'], B).code, 0);
  assert.equal(JSON.parse(godra(['ps', '--json']).out).result.length, 2);
  const r = godra(['stop', '--all']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(godra(['ps', '--json']).out).result.length, 0);
  [A, B].forEach((d, i) => assert.equal(git(d, ['status', '--porcelain']), base[i]));
});

test('godra mcp: initialize → tools/list → start → state → exec → stop', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env: { ...env, GODRA_MCP_ALLOW_EXEC: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(m.id)?.(m);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++n;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'godra');
    const list = await rpc('tools/list', {});
    const names = list.result.tools.map((t) => t.name);
    for (const t of ['godra_start', 'godra_state', 'godra_exec', 'godra_step', 'godra_shot', 'godra_stop']) assert.ok(names.includes(t), t);
    const call = (name, args) => rpc('tools/call', { name, arguments: { cwd: A, ...args } });
    let r = await call('godra_start', {});
    assert.ok(!r.result.isError, JSON.stringify(r));
    r = await call('godra_exec', { code: '1 + 2' });
    assert.match(r.result.content[0].text, /3/);
    r = await call('godra_state', { path: '/root/Main/Player', fields: 'position' });
    assert.ok(!r.result.isError, JSON.stringify(r));
    r = await call('godra_find', {});
    assert.equal(r.result.isError, true); // pattern が必須
    r = await call('godra_shot', {});
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /WRONG_MODE/);
    r = await call('godra_stop', {});
    assert.ok(!r.result.isError, JSON.stringify(r));
  } finally {
    child.stdin.end();
  }
});

test('強制終了を繰り返しても、残骸が 0（override.cfg・symlink・孤児の Godot・git status）', async () => {
  const N = Number(process.env.GODRA_KILL_N ?? 30);
  const killed = [];
  for (let i = 0; i < N; i++) {
    const r = godra(['start', '--timeout', '30s']);
    assert.equal(r.code, 0, `${i}: ${r.err}`);
    const s = sessionOf(A);
    killed.push(s.godotPid);
    // supervisor / Godot / 両方 を順に殺す。起動直後の殺し方も混ぜる
    if (i % 3 === 0) process.kill(s.pid, 'SIGKILL');
    else if (i % 3 === 1) process.kill(s.godotPid, 'SIGKILL');
    else { process.kill(s.pid, 'SIGKILL'); process.kill(s.godotPid, 'SIGKILL'); }
    await sleep(150 + (i % 4) * 100);
    godra(['ps']); // reap
  }
  await sleep(500);
  assert.equal(JSON.parse(godra(['ps', '--json']).out).result.length, 0);
  assert.equal(fs.existsSync(path.join(A, 'override.cfg')), false);
  assert.equal(fs.existsSync(path.join(A, '.godra_bridge')), false);
  assert.equal(git(A, ['status', '--porcelain']), '');
  assert.deepEqual(killed.filter(alive), [], '孤児の Godot が残っている');
});
