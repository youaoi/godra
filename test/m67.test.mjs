// M67: 3D 対応 — input look（相対マウス移動）、godra space、*_node の 3D ノード（すべて headless。1 本だけ GUI）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';
import { eventFromCli, normalizeEvent, protectNegatives } from '../src/core/input-kinds.js';
import { parseRegion } from '../src/cli/cmd/space.js';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m67-')));
const A = path.join(root, 'a');
const baseEnv = { ...process.env, GODRA_HOME: path.join(root, 'state'), NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const M = '/root/Main';

const godra = (args, { input, env = {} } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 180_000, input });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, opts) => {
  const r = godra(args, opts);
  assert.equal(r.code, 0, `${args.join(' ')}: exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out.slice(0, 4000)}`);
  return r;
};
const json = (args, opts) => JSON.parse(ok([...args, '--json'], opts).out).result;
const fail = (args, code, opts) => {
  const r = godra([...args, '--json'], opts);
  assert.notEqual(r.code, 0, `${args.join(' ')} が成功しました`);
  const e = JSON.parse(r.err.split('\n').at(-1)).error;
  assert.equal(e.code, code, r.err);
  return e;
};
const exec = (code) => json(['exec', `var m = get_tree().current_scene; ${code}`]).value;
const near = (a, b, eps = 0.02) => a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) <= eps, `${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`));
// 画面は基準（800x600）の 2 倍のウィンドウ。relative（画面の座標）と screen_relative（ウィンドウのピクセル）の違いが見える
const start = (...args) => { ok(['start', '--restart', '--frozen', '--resolution', '1600x1200', ...args]); ok(['step', '3']); };
const reset = () => exec('m.looks = []; m.picks = []; m.follow = false; m.get_node("Head").rotation = Vector3.ZERO; m.get_node("Head/Cam").rotation = Vector3.ZERO; return 0');

before(() => {
  fs.cpSync(path.resolve('test/fixtures/space3d'), A, { recursive: true, filter: (p) => path.basename(p) !== '.godot' });
  fs.writeFileSync(path.join(A, '.gitignore'), '.godot/\n*.uid\n');
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
  start();
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('look と --region の引数の検証（Godot なし）', () => {
  const p = protectNegatives(['look', '-10,5.5']);
  assert.deepEqual(eventFromCli('look', [p.restore(p.args[1])], { steps: '4' }), { kind: 'look', dx: -10, dy: 5.5, steps: 4 });
  for (const e of [{ kind: 'look', dx: 1 }, { kind: 'look', dx: NaN, dy: 0 }, { kind: 'look', x: 1, y: 1 }, { kind: 'look', dx: 1, dy: 1, steps: 0 }]) assert.throws(() => normalizeEvent(e), { code: 'USAGE' }, JSON.stringify(e));
  assert.deepEqual(parseRegion('-1,0,-2.5,3,4,5'), [-1, 0, -2.5, 3, 4, 5]);
  for (const s of ['', '1,2,3', '1,2,3,4,5,-6', '1,2,3,4,5,x', '1,2,3,4,5,6,7']) assert.throws(() => parseRegion(s), { code: 'USAGE' }, s);
});

test('look: 相対移動だけが、指定した値で届く。--steps は 1 フレームに 1 つ。カーソルは動かない', () => {
  reset();
  const r = json(['input', 'look', '-100,50', '--steps', '4', '--then-step', '6']);
  assert.match(JSON.stringify(r), /headless では/);
  let looks = exec('return m.looks');
  assert.equal(looks.length, 4);
  for (const l of looks) near(l.slice(0, 3), [-25, 12.5, -50]);
  assert.equal(new Set(looks.map((l) => l[3])).size, 1, 'カーソルの位置は同じ');
  // --space window は、ウィンドウのピクセルのまま
  reset();
  ok(['input', 'look', '40,0', '--space', 'window', '--then-step', '2']);
  near(exec('return m.looks')[0].slice(0, 3), [20, 0, 40]);
  // 直前の位置を覚えていて、look のあとの mouse_move の relative も正しい。右ボタンを押したままの look は button_mask を持つ
  ok(['input', 'mouse_move', '100,100', '--then-step', '2']);
  reset();
  ok(['input', 'seq', '-', '--then-step', '9'], { input: JSON.stringify([{ kind: 'click', x: 100, y: 100, button: 2, hold: '5f' }, { kind: 'look', dx: 10, dy: 0, at: '2f' }, { kind: 'mouse_move', x: 130, y: 100, at: '7f' }]) });
  looks = exec('return m.looks');
  const held = looks.find((l) => Math.abs(l[0] - 10) < 0.01);
  assert.equal(held[4], 2, JSON.stringify(looks));
  near([held[3]], [100]);
  near([looks.at(-1)[0]], [30]);
});

test('space: 位置・範囲・カメラからの見え方', () => {
  reset();
  ok(['step', '1']);
  const all = json(['space']);
  const by = Object.fromEntries(all.nodes.map((n) => [n.path.replace(`${M}/`, ''), n]));
  assert.equal(all.camera.path, `${M}/Head/Cam`);
  near(all.camera.forward, [0, 0, -1]);
  // 範囲はメッシュから（光源の影響範囲は入れない）。画面の座標は、範囲の中心
  near(by.Target.bounds.min, [1.5, 0, -10.5]);
  near(by.Target.bounds.max, [2.5, 2, -9.5]);
  assert.deepEqual([by.Target.bounds_from, by.Target.view.in_view, by.Target.view.blocked_by], ['mesh', true, null]);
  const f = 300 / Math.tan((75 / 2) * (Math.PI / 180));
  near(by.Target.view.screen, [400 + (f * 2) / 10, 300 - (f * 1) / 10], 0.1);
  near(by.Target.view.turn_deg, [11.31, 5.6]);
  assert.equal(by.Hidden.view.blocked_by, `${M}/Wall`);
  assert.deepEqual([by.Behind.view.behind, by.Behind.view.screen, by.Behind.view.in_view], [true, null, false]);
  assert.deepEqual([by.Side.view.in_view, by.Side.view.touches_view], [false, false]);
  assert.equal(by.Off.visible, false);
  assert.equal(by.Trigger.bounds_from, 'collision');
  assert.equal(by['Head/Cam'].view, null, 'カメラ自身');
  assert.equal(by['Ui/Box/Sv/Inner'].view.viewport, `${M}/Ui/Box/Sv`);
  // 絞り込み
  assert.deepEqual(json(['space', '--region', '-5,-1,-6,10,2,2', '--type', 'StaticBody3D']).nodes.map((n) => n.path), [`${M}/Wall`, `${M}/Ui/Box/Sv/Inner`]);
  assert.equal(json(['space', '--type', 'SpaceMain']).total, 1, 'class_name でも絞れる');
  const cut = json(['space', '--max', '2']);
  assert.deepEqual([cut.nodes.length, cut.total, cut.truncated], [2, all.total, true]);
  assert.equal(json(['space', `${M}/Target`]).nodes.length, 1);
  assert.equal(json(['space', `${M}/Target`, '--children']).nodes.length, 4);
  assert.equal(fail(['space', `${M}/Ui`], 'NOT_NODE3D').hint.includes('--children'), true);
  fail(['space', `${M}/Nope`], 'NODE_NOT_FOUND');
  fail(['space', `${M}/Target`, '--type', 'Node3D'], 'USAGE');
  assert.match(ok(['space', `${M}/Hidden`]).out, /手前に \/root\/Main\/Wall/);
});

test('space: 直交カメラ・GridMap・壊れた変換・カメラなし', () => {
  start();
  exec(`var g := GridMap.new(); g.name = "Grid"; var lib := MeshLibrary.new(); lib.create_item(0); lib.set_item_mesh(0, BoxMesh.new()); g.mesh_library = lib; g.cell_size = Vector3(2, 2, 2); m.add_child(g); g.set_cell_item(Vector3i(0, 0, -3), 0); g.set_cell_item(Vector3i(2, 0, -3), 0)
var c: Camera3D = m.get_node("Head/Cam"); c.projection = Camera3D.PROJECTION_ORTHOGONAL; c.size = 20.0
return 0`);
  const g = json(['space', `${M}/Grid`]);
  near(g.bounds.min, [0.5, 0.5, -5.5]);
  near(g.bounds.max, [5.5, 1.5, -4.5]);
  assert.deepEqual([g.camera.projection, g.camera.size, g.camera.fov], ['orthogonal', 20, null]);
  near(g.nodes[0].view.screen, [400 + 3 * 30, 300 - 30]);
  assert.match(json(['space', `${M}/Hidden`]).nodes[0].view.blocked_by ?? 'なし', /なし/, '直交では、奥の箱（x=-4）の手前に壁（x=-3〜-1）は無い');
  exec('m.get_node("Side").position.x = NAN; return 0');
  assert.equal(json(['space', `${M}/Side`]).nodes[0].position[0], 'nan');
  exec('m.get_node("Head/Cam").current = false; m.get_node("Head/Cam").free(); return 0');
  const n = json(['space', `${M}/Target`]);
  assert.deepEqual([n.camera, n.nodes[0].view], [null, null]);
  fail(['input', 'click_node', `${M}/Target`], 'NO_CAMERA_3D');
  start();
});

test('click_node など: 3D ノードの中心を押し、実際の当たり判定に届く。SubViewport の中も', () => {
  reset();
  for (const n of ['Target', 'Trigger', 'Ui/Box/Sv/Inner']) ok(['input', 'click_node', `${M}/${n}`, '--then-step', '4']);
  assert.deepEqual(exec('return m.picks'), ['Target', 'Trigger', 'Inner']);
  // 遮られているときは、送ったうえで警告する。届くのは手前の壁
  reset();
  assert.match(JSON.stringify(json(['input', 'click_node', `${M}/Hidden`, '--then-step', '4'])), /Hidden の手前に \/root\/Main\/Wall/);
  assert.deepEqual(exec('return m.picks'), ['Wall']);
  ok(['input', 'drag_node', `${M}/Target`, `${M}/Wall`, '--then-step', '9']);
  // 画面に無いものは、送らずにエラー
  reset();
  for (const [n, code, re] of [['Behind', 'OFFSCREEN', /背後/], ['Side', 'OFFSCREEN', /画面の外.*右へ 71\.6 度/], ['Off', 'NOT_VISIBLE', /visible/], ['Ui', 'NOT_CLICKABLE', /Node3D/]]) assert.match(fail(['input', 'click_node', `${M}/${n}`], code).message, re, n);
  ok(['step', '3']);
  assert.deepEqual(exec('return [m.looks, m.picks]'), [[], []]);
});

test('調べる → 視点を向ける → 押す、がつながる', () => {
  reset();
  exec('m.follow = true; return 0');
  const [right, up] = json(['space', `${M}/Side`]).nodes[0].view.turn_deg;
  ok(['input', 'look', `${right * 10},${-up * 10}`, '--steps', '8', '--then-step', '10']); // フィクスチャの感度は 1px = 0.1 度
  const v = json(['space', `${M}/Side`]).nodes[0].view;
  assert.equal(v.in_view, true);
  near(v.screen, [400, 300], 1);
  near(v.turn_deg, [0, 0], 0.05);
  ok(['input', 'click_node', `${M}/Side`, '--then-step', '3']);
});

test('save / restore と シナリオの記録でも、look が同じ値で再生される', () => {
  ok(['start', '--restart', '--frozen']); // restore は --resolution を引き継がないので、既定の大きさで確かめる
  ok(['step', '3']);
  exec('m.follow = true; return 0');
  ok(['record', 'start', '--name', 'view']);
  ok(['input', 'look', '200,-40', '--steps', '3', '--then-step', '5']);
  ok(['input', 'look', '90,0', '--steps', '3', '--then-step', '1']); // 残りは、未送信のまま保存する
  ok(['record', 'stop', 'view.scenario.json']);
  assert.match(fs.readFileSync(path.join(A, 'view.scenario.json'), 'utf8'), /"look"/);
  ok(['save', 'v']);
  ok(['step', '4']);
  const want = exec('return m.looks');
  assert.equal(want.length, 6);
  ok(['restore', 'v']);
  ok(['step', '4']);
  const got = exec('return m.looks');
  assert.equal(got.length, 6);
  got.forEach((l, i) => near(l.slice(0, 3), want[i].slice(0, 3)));
});

test('MCP: read で space が使え、look は input の権限で使える。--no-exec でも動く', () => {
  start('--no-exec');
  // 1 回の起動に 1 つずつ（同時に送ると、step が重なって STEP_BUSY になる）
  const call = (perm, calls) => calls.map(([name, args]) => {
    const req = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { ...args, cwd: A } } }];
    const out = ok(['mcp'], { input: `${req.map((x) => JSON.stringify(x)).join('\n')}\n`, env: { GODRA_MCP_PERMISSION: perm } }).out;
    return out.split('\n').map((l) => JSON.parse(l)).find((x) => x.id === 1).result;
  });
  const [s, l] = call('read', [['godra_space', { path: `${M}/Target` }], ['godra_input', { kind: 'look', value: '1,1' }]]);
  assert.ok(!s.isError, s.content[0].text);
  assert.match(s.content[0].text, /in_view/);
  assert.ok(l.isError);
  const rs = call('input', [['godra_input', { kind: 'look', value: '-10,5', steps: 2, thenStep: '3f' }], ['godra_input_seq', { events: [{ kind: 'look', dx: 3, dy: -4 }], thenStep: '2f' }], ['godra_input', { kind: 'click_node', value: `${M}/Target`, thenStep: '3f' }], ['godra_space', { region: '-5,-1,-6,10,2,2', type: 'StaticBody3D' }]]);
  for (const r of rs) assert.ok(!r.isError, r.content[0].text);
});

test('ログにスクリプトエラーが出ていない', () => {
  assert.doesNotMatch(ok(['logs', '--errors']).out, /SCRIPT ERROR|Parse Error/);
});

test('--gui でも look と click_node が届く（マウスはキャプチャしない）', { skip: process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false, timeout: 180_000 }, () => {
  ok(['stop']);
  ok(['start', '--gui', '--scenario', 'm67', '--expect', '1m', '--wait', '2m', '--frozen']);
  ok(['step', '3']);
  reset();
  assert.doesNotMatch(JSON.stringify(json(['input', 'look', '12,-6', '--then-step', '2'])), /headless/);
  const l = exec('return m.looks').find((x) => Math.abs(x[0] - 12) < 0.05);
  assert.ok(l, 'look が届いた');
  ok(['input', 'click_node', `${M}/Target`, '--then-step', '4']);
  assert.ok(exec('return m.picks').includes('Target'));
});
