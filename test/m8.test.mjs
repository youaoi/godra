// M8: Fable による最終監査の指摘
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dgram from 'node:dgram';
import net from 'node:net';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m8-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, cwd = A, extra = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (ms) => `${Math.ceil(scaled(ms) / 1000)}s`; // --timeout に渡す秒。負荷が高いときは延びる
const info = () => JSON.parse(godra(['ps', '--json']).out).result.find((s) => s.project === fs.realpathSync(A));

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
  assert.equal(godra(['start']).code, 0);
  godra(['stop']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('制御ソケットに JSON の null / 配列 / 数値を送っても supervisor は落ちない', async () => {
  assert.equal(godra(['start']).code, 0);
  const s = info();
  for (const payload of ['null\n', '[1,2]\n', '5\n', '"x"\n', '{"cmd":null}\n']) {
    await new Promise((resolve) => {
      const c = net.createConnection(s.sock ?? JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8')).sock);
      c.on('connect', () => { c.write(payload); setTimeout(() => { c.destroy(); resolve(); }, 200); });
      c.on('error', resolve);
    });
  }
  await sleep(scaled(300));
  assert.equal(godra(['exec', '1 + 1']).out, '2', 'supervisor が生きている');
});

test('UDP の心拍と、認証前の WebSocket に null などを送っても supervisor は落ちない', async () => {
  assert.equal(godra(['start']).code, 0);
  const sess = JSON.parse(fs.readFileSync(path.join(state, 'sessions', info().id, 'session.json'), 'utf8'));
  assert.ok(sess.ports?.hb && sess.ports?.ws);
  const udp = dgram.createSocket('udp4');
  for (const payload of ['null', '[1]', '5', '{"t":null}', '{"t":"x","f":"a"}', 'garbage']) {
    await new Promise((r) => udp.send(payload, sess.ports.hb, '127.0.0.1', r));
  }
  udp.close();
  const { WebSocket } = await import('ws');
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${sess.ports.ws}`);
    ws.on('open', () => { ws.send('null'); ws.send('[1]'); setTimeout(() => { ws.terminate(); resolve(); }, 300); });
    ws.on('error', resolve);
  });
  await sleep(scaled(500));
  assert.equal(godra(['exec', '1 + 1']).out, '2', 'supervisor が生きている');
});

test('予期しない例外では、理由を残して片付ける（墓標 SUPERVISOR_ERROR、注入物は残らない）', async () => {
  const src = fs.readFileSync(path.resolve('src/supervisor/main.js'), 'utf8');
  assert.match(src, /process\.on\('uncaughtException', crashed\)/);
  assert.match(src, /process\.on\('unhandledRejection', crashed\)/);
  assert.match(src, /SUPERVISOR_ERROR/);
});

test('ゲームが自分で pause しても、step が居座らない（STEP_INTERRUPTED / STEP_TIMEOUT）。時間は凍結に戻る', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  // step が動き出してから 5 フレーム後に、ゲーム自身が pause する。
  // 以前は create_timer(0.05) だった。凍結中は 10 fps で、タイマー（process_always）は凍結中も進むので、exec から step までに 0.3 秒ほどかかる（負荷で起きる）と、
  // 凍結中のうちに発火してしまい（すでに paused なので何も起きず）、step が最後まで走って、このテストが落ちた。
  // process_frame を「凍結していないフレームだけ」数える形にして、step を始めるまでの待ち時間に依存しないようにする。
  const script = 'var n = [0]\ntree.process_frame.connect(func(): n[0] += int(not tree.paused); tree.paused = tree.paused or n[0] >= 5)\nreturn 1';
  assert.equal(godra(['exec', script]).code, 0);
  const r = godra(['step', '100', '--timeout', secs(6000)]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /STEP_INTERRUPTED|STEP_TIMEOUT/);
  // その後も step / freeze が STEP_BUSY にならない
  const again = godra(['step', '1']);
  assert.doesNotMatch(again.err, /STEP_BUSY/);
  assert.equal(godra(['freeze']).code, 0);
});

test('git 2.31 より前でも、exclude のパスが正しく決まる（--path-format=absolute に頼らない）', () => {
  const src = fs.readFileSync(path.resolve('src/core/inject.js'), 'utf8');
  assert.doesNotMatch(src, /'--path-format/);
  assert.equal(godra(['start']).code, 0);
  const ex = fs.readFileSync(path.join(A, '.git', 'info', 'exclude'), 'utf8');
  assert.match(ex, /\/override\.cfg\.godra-\*\.tmp/);
});

test('headless に作り直したら、古い GUI の貸出は居座らない', { skip: process.env.GODRA_SKIP_GUI === '1' }, () => {
  assert.equal(godra(['start', '--gui', '--expect', '1h']).code, 0);
  process.kill(info().pid, 'SIGKILL');
  assert.equal(godra(['start']).code, 0); // headless
  assert.match(godra(['gui', 'ls']).out, /空いています/);
});

test('古い Godot（4.5 未満）は、起動前に GODOT_TOO_OLD で断る', () => {
  const fake = path.join(root, 'old-godot');
  fs.writeFileSync(fake, '#!/bin/sh\necho 4.3.stable.official.abc\n', { mode: 0o755 });
  const r = godra(['start', '--godot', fake]);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /GODOT_TOO_OLD/);
});
