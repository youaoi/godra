// M14: 操作系の新コマンド — wait_for / emit / call / type_into / press / monkey（bridge/ext/ops.gd、src/cli/cmd/ops.js、src/mcp/tools/ops.js）
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/ops');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m14-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const A = path.join(root, 'a');
const godra = (args, extraEnv = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env: { ...baseEnv, ...extraEnv }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
// --json の結果（成功は result、失敗は error）
const J = (args) => {
  const r = godra([...args, '--json']);
  return { code: r.code, data: r.code === 0 && r.out ? JSON.parse(r.out).result : null, error: r.code !== 0 && r.err ? JSON.parse(r.err.split('\n').pop()).error : null, raw: r };
};
const start = (...extra) => assert.equal(godra(['start', '--restart', ...extra]).code, 0);
const startFrozen = (...extra) => start('--frozen', ...extra);
const exec = (code) => godra(['exec', code]).out;
const node = (p) => `get_tree().root.get_node("${p}")`;
const scene = (expr) => exec(`get_tree().current_scene.${expr}`);
const disableBoom = () => assert.equal(godra(['exec', `${node('Main/BtnBoom')}.disabled = true`]).code, 0);

function mcpClient(extraEnv = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env: { ...baseEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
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
  return { rpc, call: (name, args) => rpc('tools/call', { name, arguments: { cwd: A, ...args } }).then((m) => m.result), close: () => child.stdin.end() };
}

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
  assert.equal(godra(['start']).code, 0); // 最初の import を済ませておく
  godra(['stop']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ---------------------------------------------------------------- wait_for

test('wait_for --node: 凍結中は 1 フレームずつ進めて待ち、かかったフレーム数を返す。満たされていれば 0 フレーム', () => {
  startFrozen();
  let r = J(['wait_for', '--node', '/root/Main/Late', '--visible']);
  assert.equal(r.code, 0, r.raw.err);
  assert.equal(r.data.met, true);
  assert.equal(r.data.frozen, true);
  assert.ok(r.data.frames >= 18 && r.data.frames <= 25, `frames=${r.data.frames}`); // Late は 20 フレーム目で現れる
  assert.ok(r.data.ms > 0);
  r = J(['wait_for', '--node', '/root/Main/Late', '--visible']);
  assert.equal(r.data.frames, 0);
  r = J(['wait_for', '--node', '/root/Main/Spawned']); // --exists は既定。25 フレーム目で増える
  assert.equal(r.code, 0, r.raw.err);
  r = J(['wait_for', '--node', '/root/Main/Gone', '--missing']);
  assert.equal(r.code, 0);
  assert.equal(r.data.frames, 0); // もう消えている
  assert.equal(J(['wait_for', '--node', '/root/Main/Late', '--hidden', '--frames', '3']).code, 5, '見えているので hidden は満たされない');
  assert.equal(J(['wait_for', '--node', '/root/Main/BtnGhost', '--hidden']).data.frames, 0, 'visible=false のノードは hidden');
  assert.equal(J(['wait_for', '--node', '/root/Main/Nope', '--hidden']).data.frames, 0, '無いノードも hidden（見えていない）');
});

test('wait_for --node: 満たされなければ WAIT_TIMEOUT（exit 5）。凍結中は --timeout をゲームの時間（フレーム）に直して数える', () => {
  startFrozen();
  const r = J(['wait_for', '--node', '/root/Main/Nope', '--frames', '5']);
  assert.equal(r.code, 5);
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
  assert.match(r.error.message, /\+5f/);
  assert.match(r.error.message, /存在=false/);
  // --timeout 1s は 60 フレーム
  const t = J(['wait_for', '--node', '/root/Main/Nope', '--timeout', '1s']);
  assert.equal(t.code, 5);
  assert.match(t.error.message, /\+60f/);
  // 凍結したまま（待っている間も、終わったあとも）
  assert.equal(JSON.parse(godra(['state', '--json']).out).result.paused, true);
});

test('wait_for: 条件の指定ミスは exit 2', () => {
  startFrozen();
  assert.equal(godra(['wait_for']).code, 2);
  assert.equal(godra(['wait_for', '--node', '/root/Main/Late', '--idle', '3']).code, 2, '条件は 1 つだけ');
  assert.equal(godra(['wait_for', '--node', '/root/Main/Late', '--visible', '--hidden']).code, 2);
  assert.equal(godra(['wait_for', '--idle', '3', '--visible']).code, 2, '--visible は --node と一緒に');
  assert.equal(godra(['wait_for', '--node', 'Late']).code, 2, '絶対パス');
  assert.equal(godra(['wait_for', '--signal', '/root/Main/Svc']).code, 2);
  assert.equal(godra(['wait_for', '--idle', '0']).code, 2);
  assert.match(godra(['wait_for', '--help']).out, /--node <path>/);
});

test('wait_for --signal: 凍結中でも、シグナルが発火するまで進めて待つ。引数つきのシグナルでも待てる', () => {
  startFrozen();
  const r = J(['wait_for', '--signal', '/root/Main/Svc:done', '--timeout', '5s']);
  assert.equal(r.code, 0, r.raw.err);
  assert.ok(r.data.frames >= 25 && r.data.frames <= 35, `frames=${r.data.frames}`); // Svc は 30 フレーム目で done を出す
  assert.equal(J(['wait_for', '--signal', '/root/Main/Svc:plain', '--frames', '10']).code, 5);
  assert.equal(J(['wait_for', '--signal', '/root/Main/Svc:nope']).error.code, 'SIGNAL_UNKNOWN');
  assert.equal(J(['wait_for', '--signal', '/root/Main/Nope:done']).error.code, 'NODE_NOT_FOUND');
  // 待ったあとにシグナルを切断している（後始末）
  assert.equal(exec(`${node('Main/Svc')}.get_signal_connection_list("done").size()`), '0');
});

test('wait_for --signal: 凍結していなければ、別のプロセスが発火したシグナルを実時間で待てる（引数つき）', async () => {
  start();
  const child = spawn(process.execPath, [BIN, 'wait_for', '--signal', '/root/Main/Svc:pinged', '--timeout', '30s', '--json'], { cwd: A, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const closed = new Promise((r) => child.on('close', r));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(godra(['emit', '/root/Main/Svc', 'pinged', '--arg', '7']).code, 0);
  assert.equal(await closed, 0);
  const r = JSON.parse(out).result;
  assert.equal(r.met, true);
  assert.equal(r.frozen, false);
});

test('wait_for: 凍結していなければ実時間で待つ。満たされるのを待てるし、時間切れは exit 5', () => {
  start();
  assert.equal(J(['wait_for', '--node', '/root/Main/Late', '--visible', '--timeout', '10s']).code, 0);
  const t0 = Date.now();
  const r = J(['wait_for', '--node', '/root/Main/Nope', '--timeout', '700ms']);
  assert.equal(r.code, 5);
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
  assert.ok(Date.now() - t0 < 10_000);
  assert.match(r.error.message, /実時間 \d+ms/);
});

test('wait_for --expr: 式が真になるまで進めて待つ。偽のままなら WAIT_TIMEOUT、式の誤りは理由つき', () => {
  startFrozen();
  const r = J(['wait_for', '--expr', 'get_tree().current_scene.ticks >= 10']);
  assert.equal(r.code, 0, r.raw.err);
  assert.ok(r.data.frames >= 9 && r.data.frames <= 11, `frames=${r.data.frames}`);
  const f = J(['wait_for', '--expr', 'get_tree().current_scene.ticks < 0', '--frames', '4']);
  assert.equal(f.code, 5);
  assert.match(f.error.message, /式の値: false/);
  assert.equal(J(['wait_for', '--expr', 'nonsense(']).error.code, 'COMPILE_ERROR');
  const bad = J(['wait_for', '--expr', `${node('Main/Nope')}.name`]);
  assert.equal(bad.error.code, 'RUNTIME_ERROR');
});

test('wait_for --idle: state（watch ノードの状態とノード数）が、N フレーム続けて変わらないまで待つ', () => {
  startFrozen();
  const r = J(['wait_for', '--idle', '5']);
  assert.equal(r.code, 0, r.raw.err);
  // Svc の level は 30 フレームまで変わり続けるので、静止して 5 フレーム = 35 前後
  assert.ok(r.data.frames >= 33 && r.data.frames <= 42, `frames=${r.data.frames}`);
  // 静止したあとは、すぐ満たされる（N フレーム）
  assert.equal(J(['wait_for', '--idle', '3']).data.frames, 3);
});

test('--no-exec: wait_for --expr / emit / call は拒否（exit 4）。式を使わない wait_for・press・type_into・monkey は動く', () => {
  startFrozen('--no-exec');
  for (const a of [['wait_for', '--expr', 'true'], ['emit', '/root/Main/Svc', 'plain'], ['call', '/root/Main/Svc', 'add', '--arg', '1', '--arg', '2']]) {
    const r = godra(a);
    assert.equal(r.code, 4, `${a.join(' ')}: ${r.err}`);
    assert.match(r.err, /EXEC_DISABLED/);
  }
  assert.equal(godra(['wait_for', '--node', '/root/Main/Late', '--visible']).code, 0);
  assert.equal(godra(['wait_for', '--signal', '/root/Main/Svc:done']).code, 0);
  assert.equal(godra(['press', 'Alpha', '--then-step', '2']).code, 0);
  assert.equal(godra(['type_into', '/root/Main/Name', 'x', '--then-step', '2']).code, 0);
  assert.equal(godra(['monkey', '--seed', '2', '--steps', '3', '--only-buttons']).code, 0, 'seed=2 は 3 手では Boom を踏まない');
});

test('exec 扱いのコマンド（wait_for --expr / emit / call）は exec.log に残る。式を使わないものは残らない', () => {
  startFrozen();
  assert.equal(godra(['emit', '/root/Main/Svc', 'plain']).code, 0);
  assert.equal(godra(['call', '/root/Main/Svc', 'add', '--arg', '1', '--arg', '2']).code, 0);
  assert.equal(godra(['wait_for', '--expr', 'true']).code, 0);
  assert.equal(godra(['wait_for', '--node', '/root/Main/Late']).code, 0);
  assert.equal(godra(['press', 'Alpha']).code, 0);
  const id = JSON.parse(godra(['ps', '--json']).out).result[0].id;
  const log = fs.readFileSync(path.join(state, 'sessions', id, 'exec.log'), 'utf8');
  assert.match(log, / emit \{"path":"\/root\/Main\/Svc","signal":"plain"/);
  assert.match(log, / call \{"path":"\/root\/Main\/Svc","method":"add"/);
  assert.match(log, / wait_for_expr \{/);
  assert.doesNotMatch(log, / wait_for \{/);
  assert.doesNotMatch(log, / press /);
});

// ---------------------------------------------------------------- emit / call

test('emit: シグナルを引数つきで発火する（JSON）。引数の数・存在の誤りは理由つき', () => {
  startFrozen();
  assert.equal(J(['emit', '/root/Main/Svc', 'pinged', '--arg', '3']).data.receivers, 1);
  assert.equal(scene('get_node("Svc").last_ping'), '3');
  assert.equal(godra(['emit', '/root/Main/Svc', 'pinged', '--arg', '"abc"']).code, 0);
  assert.equal(scene('get_node("Svc").last_ping'), 'abc');
  assert.equal(godra(['emit', '/root/Main/Svc', 'plain']).code, 0);
  assert.equal(scene('get_node("Svc").plain_count'), '1');
  // 凍結中でも、受け手はその場で動く（時間は進まない）
  assert.equal(scene('ticks'), '0');
  assert.equal(J(['emit', '/root/Main/Svc', 'nope']).error.code, 'SIGNAL_UNKNOWN');
  assert.equal(J(['emit', '/root/Main/Svc', 'pinged']).error.code, 'ARGS_MISMATCH');
  assert.equal(J(['emit', '/root/Main/Svc', 'plain', '--arg', '1']).error.code, 'ARGS_MISMATCH');
  assert.equal(J(['emit', '/root/Main/Nope', 'plain']).error.code, 'NODE_NOT_FOUND');
  assert.equal(godra(['emit', '/root/Main/Svc', 'pinged', '--arg', 'abc']).code, 2, 'JSON でない引数');
  assert.equal(godra(['emit', 'Svc', 'plain']).code, 2);
});

test('call: メソッドを呼んで戻り値を返す。日本語・JSON・既定引数・型つきの値', () => {
  startFrozen();
  assert.equal(J(['call', '/root/Main/Svc', 'add', '--arg', '2', '--arg', '3']).data.value, 5);
  assert.equal(godra(['call', '/root/Main/Svc', 'add', '--arg', '2.5', '--arg=-1']).out, '1.5');
  assert.equal(godra(['call', '/root/Main/Svc', 'greet', '--arg', '"世界"']).out, 'こんにちは、世界');
  assert.equal(godra(['call', '/root/Main/Svc', 'set_flag']).code, 0);
  assert.equal(scene('get_node("Svc").flag'), 'true');
  assert.equal(godra(['call', '/root/Main/Svc', 'set_flag', '--arg', 'false']).code, 0);
  assert.equal(scene('get_node("Svc").flag'), 'false');
  assert.deepEqual(J(['call', '/root/Main/Svc', 'echo', '--arg', '{"a":[1,2.5,"x"],"b":null}']).data.value, { a: [1, 2.5, 'x'], b: null });
  assert.deepEqual(J(['call', '/root/Main/Svc', 'echo', '--arg', '{"$":"Vector2","v":[1,2]}']).data.value, [1, 2]);
  assert.equal(godra(['call', '/root/Main/Svc', 'echo', '--arg', 'null']).out, 'null');
});

test('call: 式は評価しない（識別子だけ）。private は --allow-private、メタな呼び出し（call など）は不可。誤りは理由つき', () => {
  startFrozen();
  assert.equal(godra(['call', '/root/Main/Svc', 'add(1,2)']).code, 2);
  assert.match(godra(['call', '/root/Main/Svc', 'add(1,2)']).err, /BAD_METHOD/);
  const p = godra(['call', '/root/Main/Svc', '_secret']);
  assert.equal(p.code, 2);
  assert.match(p.err, /PRIVATE_METHOD/);
  assert.equal(godra(['call', '/root/Main/Svc', '_secret', '--allow-private']).out, '42');
  assert.equal(J(['call', '/root/Main/Svc', 'call', '--arg', '"_secret"']).error.code, 'METHOD_BLOCKED');
  assert.equal(J(['call', '/root/Main/Svc', 'nope']).error.code, 'METHOD_NOT_FOUND');
  assert.equal(J(['call', '/root/Main/Svc', 'add', '--arg', '1']).error.code, 'ARGS_MISMATCH');
  assert.equal(J(['call', '/root/Main/Nope', 'add']).error.code, 'NODE_NOT_FOUND');
  const f = J(['call', '/root/Main/Svc', 'fail']);
  assert.equal(f.error.code, 'RUNTIME_ERROR');
  assert.match(f.error.message, /svc\.gd:\d+/);
});

// ---------------------------------------------------------------- type_into

test('type_into: LineEdit に、ASCII も日本語も入る。追記・--clear・--submit。凍結中は step で届く', () => {
  startFrozen();
  const q = J(['type_into', '/root/Main/Name', 'hello']);
  assert.equal(q.code, 0, q.raw.err);
  assert.equal(q.data.frozen, true);
  assert.equal(exec(`${node('Main/Name')}.text`), '', 'step するまで届かない');
  assert.equal(godra(['step', '2']).code, 0);
  assert.equal(exec(`${node('Main/Name')}.text`), 'hello');
  assert.equal(godra(['type_into', '/root/Main/Name', 'こんにちは世界', '--then-step', '2']).code, 0);
  assert.equal(exec(`${node('Main/Name')}.text`), 'helloこんにちは世界', '追記される');
  assert.equal(godra(['type_into', '/root/Main/Name', '日本語ab', '--clear', '--submit', '--then-step', '2']).code, 0);
  assert.equal(exec(`${node('Main/Name')}.text`), '日本語ab');
  assert.equal(scene('submitted'), '日本語ab', '--submit は Enter（text_submitted）');
  assert.equal(godra(['type_into', '/root/Main/Name', '', '--clear', '--then-step', '2']).code, 0);
  assert.equal(exec(`${node('Main/Name')}.text`), '');
});

test('type_into: TextEdit は改行も入る。入力できないものは理由つきのエラー', () => {
  startFrozen();
  assert.equal(godra(['type_into', '/root/Main/Notes', 'line1\nline2 日本', '--then-step', '2']).code, 0);
  assert.equal(exec(`${node('Main/Notes')}.text`), 'line1\nline2 日本');
  const locked = J(['type_into', '/root/Main/Locked', 'x']);
  assert.equal(locked.error.code, 'NOT_EDITABLE');
  assert.equal(J(['type_into', '/root/Main/BtnA', 'x']).error.code, 'NOT_TEXT_INPUT');
  assert.equal(J(['type_into', '/root/Main/Nope', 'x']).error.code, 'NODE_NOT_FOUND');
  assert.equal(godra(['exec', `${node('Main/Name')}.visible = false`]).code, 0);
  assert.equal(J(['type_into', '/root/Main/Name', 'x']).error.code, 'NOT_VISIBLE');
  assert.equal(godra(['type_into', '/root/Main/Name']).code, 2);
  assert.equal(godra(['type_into', '/root/Main/Name', '']).code, 2, '空の文字列だけ（--clear なし）は使い方の誤り');
});

test('type_into: 凍結していなければ、そのまま届く', () => {
  start();
  assert.equal(godra(['type_into', '/root/Main/Name', 'ライブ入力']).code, 0);
  const w = godra(['wait_for', '--expr', `${node('Main/Name')}.text == "ライブ入力"`, '--timeout', '10s']);
  assert.equal(w.code, 0, w.err);
});

// ---------------------------------------------------------------- press

test('press: 表示テキストで探して押す。完全一致が優先、なければ部分一致。--then-step で続けて進められる', () => {
  startFrozen();
  const r = J(['press', 'Alpha']);
  assert.equal(r.code, 0, r.raw.err);
  assert.equal(r.data.path, '/root/Main/BtnA');
  assert.equal(r.data.frozen, true);
  assert.deepEqual(r.data.warnings, []);
  assert.equal(scene('a_presses'), '0', 'step するまで届かない');
  assert.equal(godra(['step', '2']).code, 0);
  assert.equal(scene('a_presses'), '1');
  assert.equal(godra(['press', 'eta', '--then-step', '2']).code, 0, '部分一致');
  assert.equal(scene('b_presses'), '1');
  assert.equal(godra(['press', 'Boom', '--type', 'Button', '--within', '/root/Main', '--then-step', '2']).code, 0);
  assert.match(godra(['logs', '--errors']).out, /boom!/);
});

test('press: 複数見つかれば AMBIGUOUS（候補を列挙。exit 2）。--index で選ぶ', () => {
  startFrozen();
  const r = godra(['press', 'Dup']);
  assert.equal(r.code, 2);
  assert.match(r.err, /AMBIGUOUS/);
  assert.match(r.err, /\[0\] \/root\/Main\/BtnDup1/);
  assert.match(r.err, /\[1\] \/root\/Main\/BtnDup2/);
  assert.equal(godra(['press', 'Dup', '--index', '1', '--then-step', '2']).code, 0);
  assert.equal(scene('dup_presses'), '10');
  assert.equal(godra(['press', 'Dup', '--index', '2']).code, 1, '範囲外');
  assert.equal(godra(['press', 'Dup', '--within', '/root/Main/BtnDup1']).code, 0, '--within で絞れば 1 つ');
});

test('press: 見つからなければ NOT_FOUND（見えているテキストの一覧）。隠れているもの・押せないもの（Label）は対象外', () => {
  startFrozen();
  const r = godra(['press', 'Nope']);
  assert.equal(r.code, 1);
  assert.match(r.err, /NOT_FOUND/);
  assert.match(r.err, /見えているテキスト: .*"Alpha"\(Button\)/);
  assert.doesNotMatch(r.err, /Ghost/, 'visible=false のものは一覧にも出ない');
  assert.match(godra(['press', 'Ghost']).err, /NOT_FOUND/);
  assert.match(godra(['press', 'Ops']).err, /NOT_FOUND/, 'Label は mouse_filter=IGNORE なので押せない');
  assert.equal(godra(['press', 'Alpha', '--within', '/root/Main/BtnB']).code, 1);
  assert.match(godra(['press', 'Alpha', '--within', '/root/Main/Nope']).err, /NODE_NOT_FOUND/);
  assert.equal(godra(['press', 'Alpha', '--type', 'LineEdit']).code, 1);
  // 見えるようになれば押せる
  assert.equal(godra(['exec', `${node('Main/BtnGhost')}.visible = true`]).code, 0);
  assert.equal(godra(['press', 'Ghost']).code, 0);
});

test('press: 凍結していなければ、そのまま届く', () => {
  start();
  assert.equal(godra(['press', 'Alpha']).code, 0);
  const w = godra(['wait_for', '--expr', 'get_tree().current_scene.a_presses == 1', '--timeout', '10s']);
  assert.equal(w.code, 0, w.err);
});

// ---------------------------------------------------------------- monkey

const seqOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('monkey: 同じシードなら、同じ操作の列（決定的）。シードが違えば違う列。godra input seq に渡せる形', () => {
  const run = (seed, name) => {
    startFrozen();
    disableBoom();
    const out = path.join(root, name);
    const r = J(['monkey', '--seed', String(seed), '--steps', '40', '--out', out]);
    assert.equal(r.code, 0, r.raw.err);
    assert.equal(r.data.seed, seed);
    assert.equal(r.data.steps, 40);
    assert.equal(r.data.frames, 240, '40 手 × 6 フレーム（100ms）');
    assert.equal(r.data.seqFile, out);
    return out;
  };
  const a1 = run(5, 'a1.json');
  const a2 = run(5, 'a2.json');
  const b = run(6, 'b.json');
  assert.equal(fs.readFileSync(a1, 'utf8'), fs.readFileSync(a2, 'utf8'));
  assert.notEqual(fs.readFileSync(a1, 'utf8'), fs.readFileSync(b, 'utf8'));
  const seq = seqOf(a1);
  assert.ok(seq.length >= 40);
  assert.ok(seq.every((e) => ['click', 'text', 'key'].includes(e.kind) && /^\d+f$/.test(e.at)));
  // click は絶対座標。ボタンの中心を押している
  assert.ok(seq.filter((e) => e.kind === 'click').every((e) => Number.isFinite(e.x) && Number.isFinite(e.y)));
  // input seq にそのまま渡せる
  startFrozen();
  const r = godra(['input', 'seq', a1, '--then-step', '250']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /queued \d+ ev/);
});

test('monkey: ゲームのエラーを検出して止まり、そこまでの操作の列とエラーを報告する。その列で再現できる', () => {
  startFrozen();
  const out = path.join(root, 'boom.json');
  const r = J(['monkey', '--seed', '1', '--steps', '60', '--out', out]);
  assert.equal(r.code, 1);
  assert.equal(r.error.code, 'MONKEY_ERROR');
  assert.match(r.error.message, /seed=1/);
  assert.match(r.error.message, /boom!/);
  assert.match(r.error.message, /main\.gd:\d+/, 'GDScript の場所');
  assert.match(r.error.message, /直前の操作: .*BtnBoom/);
  assert.match(r.error.hint, /godra input seq/);
  const seq = seqOf(out);
  assert.ok(seq.length >= 1 && seq.length < 60, '最初のエラーで止まる');
  assert.equal(seq.at(-1).note, '/root/Main/BtnBoom');
  // 同じ列を、新しいセッションで再生すると、同じエラーが出る
  startFrozen();
  assert.doesNotMatch(godra(['logs', '--errors']).out, /boom!/);
  assert.equal(godra(['input', 'seq', out, '--then-step', '60']).code, 0);
  assert.match(godra(['logs', '--errors']).out, /boom!/);
});

test('monkey --no-stop-on-error: エラーが出ても最後まで続け、まとめて報告する（exit 1）', () => {
  startFrozen();
  const r = J(['monkey', '--seed', '1', '--steps', '12', '--no-stop-on-error']);
  assert.equal(r.code, 1);
  assert.equal(r.error.code, 'MONKEY_ERROR');
  assert.match(r.error.message, /12 手/);
  assert.match(r.error.message, /\/ 72f/);
});

test('monkey: --only-buttons はボタンだけ。--keys でキーも押す。--duration はゲームの時間で止まる', () => {
  startFrozen();
  disableBoom();
  const only = J(['monkey', '--seed', '2', '--steps', '30', '--only-buttons']);
  assert.equal(only.code, 0, only.raw.err);
  assert.ok(only.data.seq.every((e) => e.kind === 'click' && /^\/root\/Main\/Btn(A|B|Dup1|Dup2)$/.test(e.note)), JSON.stringify(only.data.seq.map((e) => e.note)));
  assert.equal(only.data.texts, 0);
  const keys = J(['monkey', '--seed', '2', '--steps', '60', '--keys', 'Space,Enter']);
  assert.equal(keys.code, 0, keys.raw.err);
  const ks = keys.data.seq.filter((e) => e.kind === 'key');
  assert.ok(ks.length > 5 && ks.every((e) => ['Space', 'Enter'].includes(e.key)), `keys=${ks.length}`);
  assert.equal(keys.data.keys, ks.length);
  assert.ok(keys.data.seq.some((e) => e.kind === 'text'), '入力欄には文字も入れる');
  const dur = J(['monkey', '--seed', '4', '--duration', '2s', '--ms-per-step', '100ms']);
  assert.equal(dur.code, 0, dur.raw.err);
  assert.equal(dur.data.frames, 120);
  assert.equal(dur.data.steps, 20);
  assert.equal(J(['monkey', '--keys', 'NopeKey', '--steps', '2']).error.code, 'KEY_UNKNOWN');
  assert.equal(godra(['monkey', '--steps', '0']).code, 2);
  assert.equal(godra(['monkey', '--ms-per-step', '0f']).code, 2);
  assert.equal(godra(['monkey', '--out', path.join(root, 'no-such-dir', 'x.json')]).code, 2);
});

test('monkey: 凍結していなければ実時間で進む。操作できるものが無いときは、何もせず手を数える', () => {
  start();
  disableBoom();
  const r = J(['monkey', '--seed', '9', '--steps', '6', '--ms-per-step', '50ms']);
  assert.equal(r.code, 0, r.raw.err);
  assert.equal(r.data.steps, 6);
  assert.equal(r.data.frames, 18, '50ms = 3 フレーム × 6 手');
  // 操作できるものが無い
  startFrozen();
  assert.equal(godra(['exec', 'for c in get_tree().current_scene.get_children():\n\tif c is Control:\n\t\tc.visible = false']).code, 0);
  const idle = J(['monkey', '--seed', '1', '--steps', '5']);
  assert.equal(idle.code, 0, idle.raw.err);
  assert.equal(idle.data.idle, 5);
  assert.deepEqual(idle.data.seq, []);
});

// ---------------------------------------------------------------- MCP / help

test('MCP: 既定では emit / call と wait_for の expr は出ない。それ以外は使える', async () => {
  startFrozen();
  const c = mcpClient();
  try {
    const list = (await c.rpc('tools/list', {})).result.tools;
    const names = list.map((t) => t.name);
    for (const n of ['godra_wait_for', 'godra_type_into', 'godra_press', 'godra_monkey']) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('godra_emit') && !names.includes('godra_call'));
    assert.ok(!('expr' in list.find((t) => t.name === 'godra_wait_for').inputSchema.properties));
    assert.doesNotMatch(JSON.stringify(list), /gated/);
    let r = await c.call('godra_call', { path: '/root/Main/Svc', method: 'add' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /GODRA_MCP_ALLOW_EXEC/);
    r = await c.call('godra_wait_for', { expr: 'true' });
    assert.equal(r.isError, true);
    r = await c.call('godra_wait_for', { node: '/root/Main/Late', state: 'visible' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(JSON.parse(r.content[0].text).met, true);
    r = await c.call('godra_wait_for', { node: '/root/Main/Nope', frames: 3 });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /WAIT_TIMEOUT/);
    r = await c.call('godra_press', { text: 'Alpha', thenStep: '2f' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(scene('a_presses'), '1');
    r = await c.call('godra_press', { text: 'Dup' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /AMBIGUOUS/);
    r = await c.call('godra_type_into', { path: '/root/Main/Name', text: '日本語', clear: true, thenStep: '2f' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(exec(`${node('Main/Name')}.text`), '日本語');
    disableBoom();
    r = await c.call('godra_monkey', { seed: 3, steps: 5, onlyButtons: true });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(JSON.parse(r.content[0].text).steps, 5);
  } finally {
    c.close();
  }
});

test('MCP: GODRA_MCP_ALLOW_EXEC=1 で emit / call / wait_for の expr が使える', async () => {
  startFrozen();
  const c = mcpClient({ GODRA_MCP_ALLOW_EXEC: '1' });
  try {
    const list = (await c.rpc('tools/list', {})).result.tools;
    assert.ok(list.some((t) => t.name === 'godra_emit') && list.some((t) => t.name === 'godra_call'));
    assert.ok('expr' in list.find((t) => t.name === 'godra_wait_for').inputSchema.properties);
    let r = await c.call('godra_call', { path: '/root/Main/Svc', method: 'add', args: ['2', '3'] });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(JSON.parse(r.content[0].text).value, 5);
    r = await c.call('godra_call', { path: '/root/Main/Svc', method: '_secret' });
    assert.equal(r.isError, true);
    r = await c.call('godra_call', { path: '/root/Main/Svc', method: '_secret', allowPrivate: true });
    assert.equal(JSON.parse(r.content[0].text).value, 42);
    r = await c.call('godra_emit', { path: '/root/Main/Svc', signal: 'pinged', args: ['9'] });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(scene('get_node("Svc").last_ping'), '9');
    r = await c.call('godra_wait_for', { expr: 'get_tree().current_scene.ticks >= 3' });
    assert.ok(!r.isError, JSON.stringify(r));
  } finally {
    c.close();
  }
});

test('godra --help / コマンドごとの --help に、新コマンドが出る', () => {
  const all = godra(['--help']).out;
  for (const c of ['wait_for', 'emit <nodepath>', 'call <nodepath>', 'type_into', "press '<表示テキスト>'", 'monkey']) assert.ok(all.includes(c), c);
  assert.match(godra(['monkey', '--help']).out, /--seed N/);
  assert.match(godra(['press', '--help']).out, /--within/);
  assert.doesNotMatch(godra(['press', '--help']).out, /wait_for/);
});
