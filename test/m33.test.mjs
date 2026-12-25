// M33: ブリッジ単体 — GODRA_KEEP_ALIVE（supervisor が居なくても終わらず、つなぎ直す）と、書き出し後の拡張（.remap）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { findGodot } from '../src/core/godot.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

let godot = null;
try { godot = findGodot(); } catch { /* 見つからなければ skip */ }
const skip = godot ? false : 'Godot が見つからないため';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m33-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ブリッジを autoload として入れた、最小のプロジェクト（supervisor 抜き）
let n = 0;
function makeProject(extFiles = {}) {
  const dir = path.join(root, `p${n++}`);
  fs.cpSync(path.resolve('test/fixtures/counter'), dir, { recursive: true });
  fs.cpSync(path.resolve('bridge'), path.join(dir, 'godra_bridge'), { recursive: true });
  fs.appendFileSync(path.join(dir, 'project.godot'), '\n[autoload]\n\nGodraBridge="*res://godra_bridge/bridge.gd"\n');
  for (const [name, body] of Object.entries(extFiles)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

function runGame(dir, env) {
  const child = spawn(godot, ['--headless', '--path', dir], {
    env: { ...process.env, GODRA_TOKEN: 'm33', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const o = { out: '', exited: null };
  child.stdout.on('data', (d) => { o.out += d; });
  child.stderr.on('data', (d) => { o.out += d; });
  child.on('exit', (code) => { o.exited = code ?? 'signal'; });
  o.child = child;
  o.stop = () => { if (o.exited === null) child.kill('SIGKILL'); };
  return o;
}

test('既定: supervisor が居ないと、ブリッジはゲームごと終わる', { skip, timeout: 60_000 }, async () => {
  const port = await freePort(); // 誰も待ち受けていない port が要る（バインドして待ち受けると、つながってしまう）
  const g = runGame(makeProject(), { GODRA_URL: `ws://127.0.0.1:${port}` });
  try {
    for (let i = 0; i < 100 && g.exited === null; i++) await sleep(100);
    assert.notEqual(g.exited, null, `終わるはず\n${g.out}`);
  } finally { g.stop(); }
});

test('GODRA_KEEP_ALIVE=1: supervisor が居なくても終わらず、あとから起動した supervisor につながる', { skip, timeout: 60_000 }, async () => {
  const port = await freePort(); // あとから同じ port を使うので、先に確保はできない
  const g = runGame(makeProject(), { GODRA_URL: `ws://127.0.0.1:${port}`, GODRA_KEEP_ALIVE: '1' });
  let wss;
  try {
    await sleep(4000); // 既定なら、これより前に終わっている
    assert.equal(g.exited, null, `終わらないはず\n${g.out}`);
    const hello = new Promise((resolve) => {
      wss = new WebSocketServer({ host: '127.0.0.1', port });
      wss.on('connection', (ws) => ws.on('message', (m) => { const j = JSON.parse(String(m)); if (j.ev === 'hello') resolve(j); }));
    });
    const j = await Promise.race([hello, sleep(15_000).then(() => null)]);
    assert.ok(j, `つなぎ直して hello が届くはず\n${g.out}`);
    assert.equal(j.token, 'm33');
    assert.equal(g.exited, null);
  } finally { g.stop(); wss?.close(); }
});

test('書き出し後の拡張: .gd.remap だけが残っていても読み込まれる', { skip, timeout: 60_000 }, async () => {
  const dir = makeProject({
    'real_ext.gd': 'extends RefCounted\nconst COMMANDS := ["m33_probe"]\nfunc setup(_b) -> void:\n\tprint("M33_EXT_LOADED")\nfunc handle(_b, _id, _cmd, _args) -> void:\n\tpass\n',
    'godra_bridge/ext/m33_ext.gd.remap': '[remap]\n\npath="res://real_ext.gd"\n',
  });
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }); // 先に作って、OS が選んだ port を使う（取得→閉じる→再バインドの競合を避ける）
  await new Promise((resolve) => wss.on('listening', resolve));
  const port = wss.address().port;
  const g = runGame(dir, { GODRA_URL: `ws://127.0.0.1:${port}`, GODRA_KEEP_ALIVE: '1' });
  try {
    for (let i = 0; i < 100 && !g.out.includes('M33_EXT_LOADED'); i++) await sleep(100);
    assert.match(g.out, /M33_EXT_LOADED/, g.out);
  } finally { g.stop(); wss.close(); }
});
