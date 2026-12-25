// M13: input の種類（double_click / long_press / drag / scroll / mouse_move / touch / swipe / pinch / joy_*）、SubViewport の中の *_node
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
// 画面座標 → ウィンドウ座標の換算を試すので、小さいウィンドウ（拡大縮小が効く）で起動する。headless の既定は、プロジェクトの基準サイズ
const START = ['start', '--frozen', '--resolution', '64x64'];
const FIXTURE = path.resolve('test/fixtures/input-kinds');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m13-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const A = path.join(root, 'a'); // 800x600 を、64x64 の headless ウィンドウに stretch（canvas_items / expand）
const B = path.join(root, 'b'); // 同じ。ただし aspect=keep（レターボックスで、ウィンドウ座標に平行移動が入る）
const godra = (args, cwd = A, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: baseEnv, encoding: 'utf8', timeout: 300_000, input });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const near = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} は ${b} に近いはず`);

// 画面（ビューポート）の 800x600 に作ったシーン。Pad (20,20)-(280,180)、Btn 中心 (360,45)、Scroll (450,20)-(650,170)、
// Stretch（SubViewportContainer、stretch=true shrink=2）の Inner、Plain の Inner、コンテナの無い Orphan の Inner
const exec = (code, cwd = A) => {
  const r = godra(['exec', code], cwd);
  assert.equal(r.code, 0, `${code}: ${r.err}`);
  return JSON.parse(r.out);
};
const log = (cwd = A) => exec('get_tree().current_scene.log', cwd);
const gui = (cwd = A) => exec('get_tree().current_scene.gui', cwd);
const reset = (cwd = A) => exec('get_tree().current_scene.reset()', cwd);
const send = (argv, step = 6, cwd = A) => {
  const r = godra(['input', ...argv, '--then-step', String(step)], cwd);
  assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
  return r;
};
const kinds = (ev, k) => ev.filter((e) => e.k === k);

before(() => {
  for (const d of [A, B]) {
    fs.cpSync(FIXTURE, d, { recursive: true });
    execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
  }
  const pg = path.join(B, 'project.godot');
  fs.writeFileSync(pg, fs.readFileSync(pg, 'utf8').replace('"expand"', '"keep"'));
  assert.equal(godra(START).code, 0);
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('前提: ウィンドウは 64x64 で、画面は 800 幅に拡大されている（画面座標→ウィンドウ座標の換算が効く構成）', () => {
  assert.equal(exec('get_tree().root.size.x'), 64);
  near(exec('get_tree().root.get_final_transform().get_scale().x'), 0.08, 0.001);
});

test('click / long_press / double_click: 位置は画面座標のまま届き、フレームと double_click の印が正しい', () => {
  reset();
  send(['click', '100,100', '--button', '2'], 4);
  let ev = log();
  let mb = kinds(ev, 'mb');
  assert.deepEqual(mb.map((e) => [e.b, e.p, e.mask]), [[2, true, 2], [2, false, 0]]);
  near(mb[0].x, 100); near(mb[0].y, 100);

  reset();
  send(['long_press', '100,100'], 40);
  mb = kinds(log(), 'mb');
  assert.deepEqual(mb.map((e) => e.p), [true, false]);
  assert.equal(mb[1].f - mb[0].f, 30, 'long_press の既定は 30f');

  reset();
  send(['long_press', '100,100', '--hold', '200ms'], 20);
  mb = kinds(log(), 'mb');
  assert.equal(mb[1].f - mb[0].f, 12, '200ms は 60fps で 12f');

  reset();
  send(['double_click', '100,100'], 8);
  ev = log();
  mb = kinds(ev, 'mb');
  assert.deepEqual(mb.map((e) => [e.p, e.dbl]), [[true, false], [false, false], [true, true], [false, false]]);
  assert.ok(mb[0].f < mb[1].f && mb[1].f < mb[2].f && mb[2].f < mb[3].f, 'フレームをまたぐ');
  // Control の gui_input にも、double_click つきで届く
  const pad = gui().filter((e) => e.n === 'Pad' && e.k === 'mb' && e.p);
  assert.deepEqual(pad.map((e) => e.dbl), [false, true]);
  near(pad[0].x, 80); near(pad[0].y, 80); // Pad (20,20) からのローカル座標
});

test('drag: 押す → 途中の motion（relative と button_mask つき、フレームごと）→ 離す。--steps で補間する', () => {
  reset();
  send(['drag', '100,100', '200,160', '--steps', '4'], 10);
  const ev = log().filter((e) => e.k === 'mb' || e.k === 'mm');
  const downAt = ev.findIndex((e) => e.k === 'mb' && e.p);
  const upAt = ev.findIndex((e) => e.k === 'mb' && !e.p);
  assert.ok(downAt >= 0 && upAt > downAt);
  const moves = ev.slice(downAt + 1, upAt);
  assert.equal(moves.length, 4);
  assert.ok(moves.every((e) => e.k === 'mm' && e.mask === 1));
  assert.deepEqual(moves.map((e) => e.f), [...moves.map((e) => e.f)].sort((a, b) => a - b));
  assert.equal(new Set(moves.map((e) => e.f)).size, 4, '1 フレームに 1 つ');
  near(moves[0].x, 125); near(moves[0].y, 115);
  near(moves[3].x, 200); near(moves[3].y, 160);
  near(moves.reduce((s, e) => s + e.rx, 0), 100); near(moves.reduce((s, e) => s + e.ry, 0), 60);
  near(moves[1].rx, 25); near(moves[1].ry, 15); // relative は画面座標の差（拡大の影響を受けない）
  near(ev[upAt].x, 200); near(ev[upAt].y, 160);
  assert.ok(ev[upAt].f > moves[3].f, '最後の motion のあとで離す');
});

test('scroll: ホイールの press と release が同じフレームで、factor が --amount。ScrollContainer が実際に動く', () => {
  reset();
  send(['scroll', '500,80', 'down', '--amount', '2'], 3);
  let mb = kinds(log(), 'mb');
  assert.deepEqual(mb.map((e) => [e.b, e.p, e.fac]), [[5, true, 2], [5, false, 2]]);
  assert.equal(mb[0].f, mb[1].f);
  const after1 = exec('get_tree().current_scene.get_node("Scroll").scroll_vertical');
  assert.ok(after1 > 0, `スクロールした: ${after1}`);
  send(['scroll', '500,80', 'up'], 3);
  assert.ok(exec('get_tree().current_scene.get_node("Scroll").scroll_vertical') < after1);
  reset();
  send(['scroll', '500,80', 'left'], 3);
  send(['scroll', '500,80', 'right', '--amount', '0.5'], 3);
  mb = kinds(log(), 'mb');
  assert.deepEqual(mb.map((e) => [e.b, e.p, e.fac]), [[6, true, 1], [6, false, 1], [7, true, 0.5], [7, false, 0.5]]);
});

test('mouse_move: motion だけを送り、relative は直前の位置との差', () => {
  reset();
  send(['mouse_move', '100,100'], 2);
  send(['mouse_move', '300,160'], 2);
  const ev = log();
  assert.ok(ev.every((e) => e.k === 'mm'));
  near(ev.at(-1).x, 300); near(ev.at(-1).y, 160);
  near(ev.at(-1).rx, 200); near(ev.at(-1).ry, 60);
});

test('touch / swipe: ScreenTouch と ScreenDrag（relative つき）。emulate_mouse_from_touch により、マウスのイベントも一緒に届く', () => {
  reset();
  send(['touch', '100,100'], 4);
  let ev = log();
  let t = kinds(ev, 'touch');
  assert.deepEqual(t.map((e) => [e.i, e.p]), [[0, true], [0, false]]);
  near(t[0].x, 100); near(t[0].y, 100);
  assert.deepEqual(kinds(ev, 'mb').map((e) => e.p), [true, false], '指 0 から、マウスのボタンが合成される');

  reset();
  send(['swipe', '100,100', '300,100', '--steps', '2'], 8);
  ev = log();
  t = kinds(ev, 'touch');
  const d = kinds(ev, 'sdrag');
  assert.deepEqual(t.map((e) => e.p), [true, false]);
  assert.equal(d.length, 2);
  near(d[0].x, 200); near(d[0].rx, 100); near(d[1].x, 300); near(d[1].rx, 100); near(d[1].ry, 0);
  assert.deepEqual(kinds(ev, 'mm').map((e) => e.mask), [1, 1], 'ドラッグはマウスの motion にも');
});

test('マルチタッチ: touch_down / touch_move / touch_up を index つきで重ねられる', () => {
  reset();
  send(['touch_down', '100,100', '--index', '0'], 1);
  send(['touch_down', '300,100', '--index', '1'], 1);
  send(['touch_move', '350,100', '--index', '1'], 2);
  send(['touch_up', '350,100', '--index', '1'], 1);
  send(['touch_up', '100,100', '--index', '0'], 1);
  const ev = log();
  assert.deepEqual(kinds(ev, 'touch').map((e) => [e.i, e.p]), [[0, true], [1, true], [1, false], [0, false]]);
  const d = kinds(ev, 'sdrag');
  assert.equal(d.length, 1);
  assert.equal(d[0].i, 1);
  near(d[0].x, 350); near(d[0].rx, 50, 0.01);
});

test('pinch: 既定は MagnifyGesture と 2 点のタッチの両方。--mode で片方だけにでき、factor の積は to/from', () => {
  reset();
  send(['pinch', '400,300', '--from', '100', '--to', '200', '--steps', '2'], 6);
  let ev = log();
  const mg = kinds(ev, 'magnify');
  assert.equal(mg.length, 2, 'ジェスチャは 1 ステップに 1 つ（二重に届かない）');
  near(mg.reduce((p, e) => p * e.fct, 1), 2, 1e-4);
  near(mg[0].x, 400); near(mg[0].y, 300);
  assert.deepEqual(kinds(ev, 'touch').map((e) => [e.i, e.p]), [[0, true], [1, true], [0, false], [1, false]]);
  const d = kinds(ev, 'sdrag');
  assert.equal(d.length, 4);
  const last = d.filter((e) => e.i === 0).at(-1);
  const last1 = d.filter((e) => e.i === 1).at(-1);
  near(last1.x - last.x, 200); near(last.y, 300);

  reset();
  send(['pinch', '400,300', '--from', '200', '--to', '100', '--steps', '1', '--mode', 'touches', '--angle', '90'], 5);
  ev = log();
  assert.equal(kinds(ev, 'magnify').length, 0);
  const dd = kinds(ev, 'sdrag');
  near(dd[0].x, 400); near(dd[1].x, 400);
  near(Math.abs(dd[1].y - dd[0].y), 100);

  reset();
  send(['pinch', '400,300', '--from', '100', '--to', '300', '--steps', '1', '--mode', 'gesture'], 4);
  ev = log();
  assert.equal(kinds(ev, 'magnify').length, 1);
  near(kinds(ev, 'magnify')[0].fct, 3);
  assert.equal(kinds(ev, 'touch').length + kinds(ev, 'sdrag').length + kinds(ev, 'mb').length, 0);
});

test('joy_button / joy_axis: 押す → 離す、軸は値を送って --hold のあと 0 に戻る。アクションにも反映される', () => {
  reset();
  send(['joy_button', '0'], 3);
  send(['joy_button', '3', '--device', '2'], 3);
  let ev = log();
  assert.deepEqual(kinds(ev, 'jbtn').map((e) => [e.d, e.b, e.p]), [[0, 0, true], [0, 0, false], [2, 3, true], [2, 3, false]]);
  assert.equal(exec('get_tree().current_scene.fires'), 1, 'InputMap の fire（ジョイパッドのボタン 0）が 1 回');

  reset();
  send(['joy_axis', '0', '-1', '--hold', '3f'], 6);
  send(['joy_axis', '5', '0.75'], 3);
  ev = log();
  const ax = kinds(ev, 'jaxis');
  assert.deepEqual(ax.map((e) => [e.a, e.v]), [[0, -1], [0, 0], [5, 0.75], [5, 0]]);
  assert.equal(ax[1].f - ax[0].f, 3);
  near(exec('get_tree().current_scene.axis_max'), 1);
});

test('*_node: ノードの中心（画面座標）を指す。click / double_click / long_press / mouse_move / scroll / drag', () => {
  reset();
  send(['click_node', '/root/Main/Btn'], 4);
  assert.equal(exec('get_tree().current_scene.presses'), 1);
  send(['double_click_node', '/root/Main/Btn'], 8);
  assert.equal(exec('get_tree().current_scene.presses'), 3);
  reset();
  send(['long_press_node', '/root/Main/Btn', '--hold', '4f'], 8);
  let mb = kinds(log(), 'mb');
  near(mb[0].x, 360); near(mb[0].y, 45);
  assert.equal(mb[1].f - mb[0].f, 4);
  reset();
  send(['mouse_move_node', '/root/Main/Pad'], 2);
  near(log().at(-1).x, 150); near(log().at(-1).y, 100);
  reset();
  send(['scroll_node', '/root/Main/Scroll', 'down'], 3);
  mb = kinds(log(), 'mb');
  near(mb[0].x, 550); near(mb[0].y, 95);
  assert.equal(mb[0].b, 5);
  reset();
  send(['drag_node', '/root/Main/Btn', '/root/Main/Pad', '--steps', '2'], 8);
  const mm = kinds(log(), 'mm');
  near(mm.at(-1).x, 150); near(mm.at(-1).y, 100);
});

test('SubViewport の中のノード: SubViewportContainer（stretch あり・なし）を通って、ローカル座標の中心に届く', () => {
  reset();
  for (const n of ['Stretch/Sv/Inner', 'Plain/Sv/Inner']) {
    const r = send(['click_node', `/root/Main/${n}`], 4);
    assert.doesNotMatch(r.out, /warning/);
  }
  assert.deepEqual(exec('get_tree().current_scene.inner'), { stretch: 1, plain: 1, orphan: 0 });
  const g = gui().filter((e) => e.n.startsWith('inner_') && e.k === 'mb' && e.p);
  assert.deepEqual(g.map((e) => e.n), ['inner_stretch', 'inner_plain']);
  for (const e of g) { near(e.x, 50, 0.05); near(e.y, 20, 0.05); } // ボタン（100x40）の中心
  // ルートのビューポートには届いていない（SubViewport の中の Button が受けた）
  send(['double_click_node', '/root/Main/Stretch/Sv/Inner'], 8);
  assert.equal(exec('get_tree().current_scene.inner.stretch'), 3);
  assert.deepEqual(gui().filter((e) => e.n === 'inner_stretch' && e.k === 'mb' && e.p).map((e) => e.dbl), [false, false, true]);
  // ホイールとドラッグも同じ経路
  send(['drag_node', '/root/Main/Plain/Sv/Inner', '/root/Main/Plain/Sv/Inner', '--steps', '2'], 8);
  send(['mouse_move_node', '/root/Main/Plain/Sv/Inner'], 2);
});

test('SubViewport: コンテナが無いときは push_input で直接送り警告する。コンテナ経由で届かない条件（IGNORE など）は、理由と hint つきのエラー', () => {
  reset();
  let r = send(['click_node', '/root/Main/Orphan/Inner'], 4);
  assert.match(r.out, /warning: .*SubViewportContainer の無い SubViewport.*push_input/);
  assert.equal(exec('get_tree().current_scene.inner.orphan'), 1);
  const g = gui().filter((e) => e.n === 'inner_orphan' && e.k === 'mb' && e.p);
  near(g[0].x, 50); near(g[0].y, 20);

  exec('get_tree().current_scene.get_node("Plain").mouse_filter = Control.MOUSE_FILTER_IGNORE');
  r = godra(['input', 'click_node', '/root/Main/Plain/Sv/Inner']);
  assert.equal(r.code, 1);
  assert.match(r.err, /SUBVIEWPORT_UNREACHABLE/);
  assert.match(r.err, /mouse_filter=IGNORE/);
  assert.match(r.err, /hint: .*STOP/);
  assert.equal(exec('get_tree().current_scene.inner.plain'), 0, '届かないものは送らない');
  exec('get_tree().current_scene.get_node("Plain").visible = false');
  r = godra(['input', 'click_node', '/root/Main/Plain/Sv/Inner']);
  assert.equal(r.code, 1);
  assert.match(r.err, /SUBVIEWPORT_UNREACHABLE.*表示されていません|表示されていません/s);
  exec('get_tree().current_scene.get_node("Plain").visible = true');
  exec('get_tree().current_scene.get_node("Plain").mouse_filter = Control.MOUSE_FILTER_STOP');

  exec('get_tree().current_scene.get_node("Plain/Sv").gui_disable_input = true');
  r = godra(['input', 'click_node', '/root/Main/Plain/Sv/Inner']);
  assert.equal(r.code, 1);
  assert.match(r.err, /VIEWPORT_INPUT_DISABLED/);
  assert.match(r.err, /Disable Input/);
  exec('get_tree().current_scene.get_node("Plain/Sv").gui_disable_input = false');

  // コンテナ経由なら、ルートの座標に直るので、ルートのノードから SubViewport 内のノードへのドラッグもできる
  assert.equal(godra(['input', 'drag_node', '/root/Main/Btn', '/root/Main/Plain/Sv/Inner', '--steps', '2', '--then-step', '8']).code, 0);
  // 始点と終点が別のビューポート（ルートと、コンテナの無い SubViewport）の drag は送れない
  r = godra(['input', 'drag_node', '/root/Main/Btn', '/root/Main/Orphan/Inner']);
  assert.equal(r.code, 1);
  assert.match(r.err, /DIFFERENT_VIEWPORTS/);

  // Window の中のノードは未対応（理由つき）
  exec('var w := Window.new()\nw.name = "W"\nvar b := Button.new()\nb.name = "B"\nw.add_child(b)\nget_tree().current_scene.add_child(w)\nreturn 1');
  r = godra(['input', 'click_node', '/root/Main/W/B']);
  assert.equal(r.code, 1);
  assert.match(r.err, /NOT_IN_ROOT_VIEWPORT/);
  assert.match(r.err, /Window/);
  exec('get_tree().current_scene.get_node("W").free()');
});

test('seq: 新しい種類がすべて入り、at で時間をずらせる', () => {
  reset();
  const body = JSON.stringify([
    { kind: 'drag', x: 100, y: 100, x2: 160, y2: 100, steps: 2 },
    { kind: 'scroll', x: 500, y: 80, direction: 'down', amount: 1.5, at: '6f' },
    { kind: 'joy_button', index: 1, at: '8f' },
    { kind: 'joy_axis', axis: 1, value: -0.5, at: '9f', hold: '2f' },
    { kind: 'pinch', x: 400, y: 300, from: 100, to: 150, steps: 1, mode: 'gesture', at: '12f' },
    { kind: 'touch', x: 50, y: 50, index: 0, at: '14f' },
    { kind: 'long_press_node', path: '/root/Main/Btn', hold: '3f', at: '18f' },
  ]);
  const r = godra(['input', 'seq', '-', '--then-step', '30'], A, body);
  assert.equal(r.code, 0, r.err);
  const ev = log();
  assert.equal(kinds(ev, 'mb').filter((e) => e.b === 5).length, 2);
  assert.equal(kinds(ev, 'jbtn').length, 2);
  assert.deepEqual(kinds(ev, 'jaxis').map((e) => [e.a, e.v]), [[1, -0.5], [1, 0]]);
  near(kinds(ev, 'magnify')[0].fct, 1.5);
  assert.equal(kinds(ev, 'touch').length, 2);
  const frames = kinds(ev, 'jbtn')[0].f - kinds(ev, 'mb')[0].f;
  assert.ok(frames >= 5, `at が効く（${frames}f 後）`);
  assert.equal(exec('get_tree().current_scene.presses'), 1);
});

test('範囲外の座標は、既存の click と同じ警告（exit 0）。位置は変えずに送る', () => {
  for (const argv of [['click', '5000,5000'], ['drag', '10,10', '9000,9000'], ['touch', '-500,10'], ['scroll', '7000,10', 'down'], ['pinch', '9000,9000', '--from', '10', '--to', '20'], ['mouse_move', '1,99999']]) {
    const r = godra(['input', ...argv, '--then-step', '14']); // 最後のイベントまで進める（残すと、次のテストに混ざる）
    assert.equal(r.code, 0, `${argv.join(' ')}: ${r.err}`);
    assert.match(r.out, /warning: .*ウィンドウの外です/, argv.join(' '));
  }
});

test('不正な値は exit 2 で、メッセージは日本語（NaN・範囲外・未知の kind・パスの形・未知の項目）', () => {
  const bad = [
    [['click', 'NaN,5'], /数値/], [['click', '1,Infinity'], /数値/], [['click', '1,'], /x,y/], [['click', '5'], /x,y/],
    [['bogus', '1,1'], /不明/], [[], /不明/], [['drag', '1,1'], /足りません/], [['drag', '1,1', '2,2', '--steps', '0'], /1〜1000/],
    [['drag', '1,1', '2,2', '--steps', '2.5'], /整数/], [['scroll', '1,1', 'sideways'], /up \| down \| left \| right/],
    [['scroll', '1,1', 'up', '--amount', '0'], /より大きく/], [['scroll', '1,1', 'up', '--amount', '-1'], /より大きく/],
    [['click_node', 'Main/Btn'], /絶対パス/], [['drag_node', '/a', '/b/'], /絶対パス/], [['double_click_node', '/a//b'], /絶対パス/],
    [['joy_axis', '0', '1.5'], /-1 以上/], [['joy_axis', '0', '-2'], /-1 以上/], [['joy_axis', '10', '0'], /0〜9/], [['joy_axis', '0', 'NaN'], /数値/],
    [['joy_button', '128'], /0〜127/], [['joy_button', '-1'], /0〜127/], [['joy_button', '1', '--device', '99'], /0〜15/],
    [['pinch', '1,1'], /from が必要/], [['pinch', '1,1', '--from', '0', '--to', '5'], /より大きく/], [['pinch', '1,1', '--from', '5', '--to', '9', '--mode', 'wide'], /both \| gesture \| touches/],
    [['touch', '1,1', '--index', '16'], /0〜15/], [['touch', '1,1', '--steps', '3'], /使えません/], [['click', '1,1', '--button', '10'], /1〜9/],
    [['long_press', '1,1', '--hold', 'abc'], /読めません/],
  ];
  for (const [argv, re] of bad) {
    const r = godra(['input', ...argv]);
    assert.equal(r.code, 2, `${argv.join(' ')} は exit 2 のはず（${r.code}）: ${r.err}`);
    assert.match(r.err, re, argv.join(' '));
  }
  // seq: 未知の項目、型違い、未知の kind、配列でない、必須の欠け
  for (const body of ['[{"kind":"click","x":1,"y":1,"bogus":1}]', '[{"kind":"click","x":"abc","y":1}]', '[{"kind":"nope"}]', '{"kind":"click"}', '[{"kind":"drag","x":1,"y":1}]',
    '[{"kind":"joy_axis","axis":0,"value":2}]', '[{"kind":"scroll","x":1,"y":1,"direction":"up","amount":null}]', '[{"kind":"click_node","path":"nope"}]', '[1]']) {
    const r = godra(['input', 'seq', '-'], A, body);
    assert.equal(r.code, 2, `${body}: ${r.err}`);
  }
  // 負の数は、オプションとして誤読されない
  assert.equal(godra(['input', 'joy_axis', '0', '-0.5', '--hold', '1f', '--then-step', '3']).code, 0);
  assert.equal(godra(['input', 'drag', '-10,-10', '20,20', '--then-step', '10']).code, 0);
  assert.equal(godra(['input', 'pinch', '100,100', '--from', '10', '--to', '20', '--angle', '-45', '--then-step', '12']).code, 0);
});

test('help と MCP の説明に、新しい種類がある', async () => {
  const h = godra(['input', '--help']).out;
  for (const w of ['double_click', 'long_press', 'drag', 'scroll', 'mouse_move', 'touch', 'swipe', 'pinch', 'joy_button', 'joy_axis', 'SubViewport']) assert.match(h, new RegExp(w), w);
  const { TOOLS } = await import('../src/mcp/server.js');
  for (const k of ['double_click', 'long_press', 'drag_node', 'scroll_node', 'mouse_move', 'touch', 'swipe', 'pinch', 'joy_button', 'joy_axis']) assert.ok(TOOLS.godra_input.props.kind.enum.includes(k), k);
  assert.match(TOOLS.godra_input.description, /SubViewport/);
  assert.match(TOOLS.godra_input_seq.props.events.description, /pinch|joy_axis/);
});

test('MCP: godra_input と godra_input_seq から、新しい種類を送れる（負の値・小数・2 つ以上の引数）。不正な値は isError', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env: baseEnv, stdio: ['pipe', 'pipe', 'inherit'] });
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
  const call = (name, args) => new Promise((resolve) => {
    const id = ++n;
    pending.set(id, (m) => resolve(m.result));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { cwd: A, ...args } } })}\n`);
  });
  try {
    reset();
    let r = await call('godra_input', { kind: 'drag', value: '100,100 160,100', steps: 2, thenStep: '6f' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(kinds(log(), 'mm').filter((e) => e.mask === 1).length, 2);
    r = await call('godra_input', { kind: 'joy_axis', value: '0 -0.5', hold: '3f', thenStep: '6f' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.deepEqual(kinds(log(), 'jaxis').map((e) => e.v), [-0.5, 0]);
    r = await call('godra_input', { kind: 'scroll', value: '500,80 down', amount: '2.5', thenStep: '3f' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(kinds(log(), 'mb').find((e) => e.b === 5).fac, 2.5);
    r = await call('godra_input', { kind: 'pinch', value: '400,300', from: '100', to: '200', mode: 'touches', angle: '-30', thenStep: '10f' });
    assert.ok(!r.isError, JSON.stringify(r));
    r = await call('godra_input', { kind: 'click_node', value: '/root/Main/Stretch/Sv/Inner', thenStep: '4f' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(exec('get_tree().current_scene.inner.stretch'), 1);
    r = await call('godra_input_seq', { events: [{ kind: 'swipe', x: 100, y: 100, x2: 200, y2: 100, steps: 2 }, { kind: 'joy_button', index: 2 }], thenStep: '8f' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.ok(kinds(log(), 'sdrag').length >= 2 && kinds(log(), 'jbtn').length === 2);
    // 不正な値
    r = await call('godra_input', { kind: 'drag', value: '1,1' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /exit 2/);
    assert.match(r.content[0].text, /足りません/);
    r = await call('godra_input', { kind: 'joy_axis', value: '0 9' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /-1 以上/);
    r = await call('godra_input', { kind: 'bogus', value: '1' });
    assert.equal(r.isError, true);
    r = await call('godra_input_seq', { events: [{ kind: 'drag', x: 1 }] });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /exit 2/);
  } finally {
    child.stdin.end();
  }
});

test('レターボックス（aspect=keep、ウィンドウ座標に平行移動が入る）でも、座標・relative・SubViewport が正しい', () => {
  assert.equal(godra(START, B).code, 0);
  try {
    const t = exec('get_tree().root.get_final_transform().origin.y', B);
    assert.ok(t > 1, `平行移動がある: ${t}`);
    reset(B);
    send(['click', '360,45'], 4, B);
    assert.equal(exec('get_tree().current_scene.presses', B), 1);
    const mb = kinds(log(B), 'mb');
    near(mb[0].x, 360, 0.05); near(mb[0].y, 45, 0.05);
    reset(B);
    send(['drag', '100,100', '200,150', '--steps', '2'], 8, B);
    const mm = kinds(log(B), 'mm').filter((e) => e.mask === 1);
    near(mm[1].x, 200, 0.05); near(mm[1].y, 150, 0.05);
    near(mm[0].rx, 50, 0.05); near(mm[0].ry, 25, 0.05);
    send(['click_node', '/root/Main/Stretch/Sv/Inner'], 4, B);
    send(['click_node', '/root/Main/Plain/Sv/Inner'], 4, B);
    assert.deepEqual(exec('get_tree().current_scene.inner', B), { stretch: 1, plain: 1, orphan: 0 });
    reset(B);
    send(['pinch', '400,300', '--from', '100', '--to', '200', '--steps', '1', '--mode', 'touches'], 5, B);
    const d = kinds(log(B), 'sdrag');
    near(d[1].x - d[0].x, 200, 0.05);
  } finally {
    godra(['stop'], B);
  }
});
