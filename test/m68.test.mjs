// M68: 3D 対応の外部監査（11 件）＋ 第 5 回の追加分（V-9〜V-12: determinism / type_into の上限、入力の検証の揃え、space の文言、非有限の範囲）— space の探索・引数・NaN・スケールつきの向き、input の上限、シナリオの許可、壊れた journal の再生
//   P-1 探索の上限 / S-1 space の引数 / S-2 input の上限 / C-1 NaN・inf / C-2 スケールつきの向き / C-3 シナリオの許可 / C-4 形状の範囲・GridMap
//   C-5 レイを撃てないプロジェクト / C-6 壊れた journal / S-3 空文字列・引数の前処理 / M-1 細部（Godot なしの検証と、headless の実 Godot。GUI は 1 本だけ）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate, scaled } from './helpers/gate.mjs';
import { checkTotalEvents, expandedCount, MAX_STAGED } from '../src/core/input-kinds.js';
import { readSteps } from '../src/core/determinism.js';
import { parseRegion } from '../src/cli/cmd/space.js';
import { tools as spaceTools } from '../src/mcp/tools/space.js';
import { ctlRequest } from '../src/core/ctl.js';
import * as sg from '../src/mcp/scenario-guard.js';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m68-')));
const state = path.join(root, 'state');
const A = path.join(root, 'a');
const B = path.join(root, 'b'); // physics/3d/run_on_separate_thread=true のプロジェクト
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const M = '/root/Main';
const skipGui = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;

let cwd = A;
const godra = (args, { input, env = {}, dir = cwd } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 240_000, input, maxBuffer: 64 * 1024 * 1024 });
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

// 起動中のセッション（A / B）の ctl ソケット。ブリッジへ直接（CLI の検証を通さず）要求を送るのに使う
let sock = null;
const start = (dir, ...args) => {
  cwd = dir;
  const r = json(['start', '--restart', '--frozen', '--resolution', '1600x1200', ...args]);
  sock = JSON.parse(fs.readFileSync(path.join(state, 'sessions', r.id, 'session.json'), 'utf8')).sock;
  ok(['step', '3']);
  return r;
};
const call = (cmd, args, ms = scaled(30_000)) => ctlRequest(sock, cmd, args, ms);
const failure = (p) => p.then(() => assert.fail('失敗するはずが成功した'), (e) => e);
const near = (a, b, eps = 0.05) => a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) <= eps, `${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`));

before(() => {
  for (const d of [A, B]) {
    fs.cpSync(path.resolve('test/fixtures/space3d'), d, { recursive: true, filter: (p) => path.basename(p) !== '.godot' });
    fs.writeFileSync(path.join(d, '.gitignore'), '.godot/\n*.uid\n');
    execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
  }
  // 物理を別スレッドで動かすプロジェクトでは、_process から物理の空間を借りられない
  fs.appendFileSync(path.join(B, 'project.godot'), '\n[physics]\n\n3d/run_on_separate_thread=true\n');
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ---------------------------------------------------------------- Godot なし

test('S-1 / S-2 / S-3（Godot なし）: --region の上限、展開後のイベント数、空文字列、シナリオの許可（C-3）', () => {
  // S-1: float32 を超える値は、CLI で断る（1e40）。上限は input-kinds.js の COORD_MAX と同じ
  assert.throws(() => parseRegion(`0,0,0,1${'0'.repeat(40)},1,1`), { code: 'USAGE' });
  assert.throws(() => parseRegion('-1000001,0,0,1,1,1'), { code: 'USAGE' });
  assert.deepEqual(parseRegion('-1000000,0,0,1000000,1,1'), [-1000000, 0, 0, 1000000, 1, 1]);
  // S-2: 展開後の総数。look の steps 1000 を 1,000 件は断る。上限ちょうど（50 件）は通る。text の 10,000 文字（20,000 個）も 1 件なら通る
  const look = { kind: 'look', dx: 1, dy: 0, steps: 1000 };
  assert.throws(() => checkTotalEvents(Array.from({ length: 1000 }, () => look)), { code: 'USAGE' });
  assert.equal(checkTotalEvents(Array.from({ length: 50 }, () => look)), MAX_STAGED);
  assert.throws(() => checkTotalEvents(Array.from({ length: 51 }, () => look)), { code: 'USAGE' });
  assert.ok(expandedCount({ kind: 'text', text: 'x'.repeat(10_000) }) <= MAX_STAGED);
  const r = godra(['input', 'seq', '-', '--json'], { input: JSON.stringify(Array.from({ length: 1000 }, () => look)) });
  assert.equal(r.code, 2, `セッションが無くても、送る前に USAGE（exit 2）: ${r.err}`);
  assert.match(r.err, /多すぎます/);
  // S-3: 空文字列は、黙って無視せず、そのまま CLI に渡して断る
  const argv = spaceTools.godra_space.argv({ path: `${M}/Target`, region: '', type: '' });
  assert.ok(argv.includes('--region=') && argv.includes('--type='), JSON.stringify(argv));
  assert.equal(fail(['space', `${M}/Target`, '--children', '--type', ''], 'USAGE').message.includes('--type'), true);
  fail(['space', `${M}/Target`, '--children', '--region='], 'USAGE');
  fail(['space', `${M}/Target`, '--type', 'Node3D'], 'USAGE'); // --children なしの --type
  // C-3: 既定の MCP 権限（input）のシナリオに space を入れても、断られない
  for (const a of [['space'], ['space', `${M}/Target`, '--children', '--max', '5'], ['space', '--region=-5,0,-5,10,3,10', '--type', 'StaticBody3D'], ['space', '--', `${M}/Target`]]) assert.equal(sg.restrictedStepProblem(a, { dir: A }), null, a.join(' '));
  // それでも、書き込み・任意コードのものは断る（許可リストは緩んでいない）
  assert.match(sg.restrictedStepProblem(['exec', '1'], { dir: A }) ?? '', /MCP の input 以下|exec の権限/);
});

test('C-3: MCP の input 権限で走らせるシナリオに space の step があっても、loadScenario が受け付ける', async () => {
  const { loadScenario } = await import('../src/core/scenario.js');
  const file = path.join(root, 'space.scenario.json');
  fs.writeFileSync(file, JSON.stringify({ godra: 1, name: 'space', steps: [['space', `${M}/Target`], ['input', 'look', '1,1'], ['space']] }));
  const old = process.env.GODRA_SCENARIO_RESTRICT;
  process.env.GODRA_SCENARIO_RESTRICT = '1';
  try {
    assert.equal(loadScenario(file).steps.length, 3);
    fs.writeFileSync(file, JSON.stringify({ godra: 1, name: 'x', steps: [['space'], ['exec', '1']] }));
    assert.throws(() => loadScenario(file), { code: 'USAGE' });
  } finally {
    if (old === undefined) delete process.env.GODRA_SCENARIO_RESTRICT; else process.env.GODRA_SCENARIO_RESTRICT = old;
  }
});

// ---------------------------------------------------------------- 実 Godot（headless）

test('C-2: スケールのあるノードの rotation_deg は、スケールを除いた向き（スケール 2・X 30°、スケール 0.5・Y 40°）', () => {
  start(A);
  const by = Object.fromEntries(json(['space', '--type', 'Node3D', '--max', '1000']).nodes.map((n) => [n.path.replace(`${M}/`, ''), n]));
  near(by.Scaled.rotation_deg, [30, 0, 0]);
  near(by.Scaled.scale, [2, 2, 2]);
  near(by.Squashed.rotation_deg, [0, 40, 0]);
  near(by.Squashed.scale, [0.5, 0.5, 0.5]);
  // 回転のない、非一様なスケールだけのノードは 0
  exec('m.get_node("Side").rotation_degrees = Vector3(0, 0, 0); m.get_node("Side").scale = Vector3(3, 1, 0.5); return 0');
  near(json(['space', `${M}/Side`]).nodes[0].rotation_deg, [0, 0, 0]);
  // 反転（負のスケール）でも、回転が有限の数で出る（スケール 0 は nan）
  exec('m.get_node("Side").scale = Vector3(-1, 1, 1); return 0');
  assert.ok(json(['space', `${M}/Side`]).nodes[0].rotation_deg.every(Number.isFinite));
  exec('m.get_node("Side").scale = Vector3(0, 1, 1); return 0');
  assert.deepEqual(json(['space', `${M}/Side`]).nodes[0].rotation_deg, ['nan', 'nan', 'nan']);
});

test('C-1: 位置が NaN・inf のノードは、見えない扱い（screen null・in_view false・touches_view false・blocked_by null）。カメラの変換が壊れていれば view を出さない', () => {
  start(A);
  exec('m.get_node("Side").position.x = NAN; m.get_node("Behind").position.x = INF; return 0');
  for (const n of ['Side', 'Behind']) {
    const v = json(['space', `${M}/${n}`]).nodes[0].view;
    assert.deepEqual([v.screen, v.in_view, v.touches_view, v.blocked_by, v.behind], [null, false, false, null, false], n);
  }
  assert.match(fail(['input', 'click_node', `${M}/Side`], 'OFFSCREEN').message, /画面の外/);
  // 壊れた Camera3D（位置が NaN）。view が出せないことを、notes で知らせる
  exec('m.get_node("Head/Cam").position.x = NAN; return 0');
  const r = json(['space', `${M}/Target`]);
  assert.equal(r.nodes[0].view, null);
  assert.ok(r.notes.some((x) => /変換が壊れている/.test(x)), JSON.stringify(r.notes));
  fail(['input', 'click_node', `${M}/Target`], 'NO_CAMERA_3D');
});

test('C-4: 形状の範囲は寸法から（Box / Sphere / Capsule / Cylinder / Convex / Concave / HeightMap）。GridMap の空メッシュは範囲に入れない', () => {
  start(A);
  exec(`var mk := func(nm, shape, x):
	var b := StaticBody3D.new(); b.name = nm; b.position = Vector3(x, 0, -50); m.add_child(b)
	var cs := CollisionShape3D.new(); cs.shape = shape; b.add_child(cs)
var bx := BoxShape3D.new(); bx.size = Vector3(2, 4, 6); mk.call("SBox", bx, -20)
var sp := SphereShape3D.new(); sp.radius = 1.5; mk.call("SSphere", sp, -15)
var ca := CapsuleShape3D.new(); ca.radius = 0.5; ca.height = 3.0; mk.call("SCapsule", ca, -10)
var cy := CylinderShape3D.new(); cy.radius = 2.0; cy.height = 1.0; mk.call("SCylinder", cy, -5)
var cv := ConvexPolygonShape3D.new(); cv.points = PackedVector3Array([Vector3(0, 0, 0), Vector3(1, 2, 3), Vector3(-1, 0, 1), Vector3(0, -2, 0)]); mk.call("SConvex", cv, 0)
var cc := ConcavePolygonShape3D.new(); cc.set_faces(PackedVector3Array([Vector3(0, 0, 0), Vector3(2, 0, 0), Vector3(0, 3, 0)])); mk.call("SConcave", cc, 5)
mk.call("SHeight", HeightMapShape3D.new(), 10)
var g := GridMap.new(); g.name = "Grid"; var lib := MeshLibrary.new(); lib.create_item(0); lib.set_item_mesh(0, BoxMesh.new()); lib.create_item(1); lib.set_item_mesh(1, ArrayMesh.new())
g.mesh_library = lib; g.cell_size = Vector3(2, 2, 2); m.add_child(g); g.set_cell_item(Vector3i(0, 0, -3), 0); g.set_cell_item(Vector3i(20, 0, -3), 1)
return g.get_meshes().size()`);
  assert.equal(exec('return m.get_node("Grid").get_meshes().size()'), 4, '空のメッシュも get_meshes() に入っている（前提）');
  const by = Object.fromEntries(json(['space', '--type', 'StaticBody3D', '--max', '1000']).nodes.map((n) => [n.path.replace(`${M}/`, ''), n]));
  for (const [n, size] of [['SBox', [2, 4, 6]], ['SSphere', [3, 3, 3]], ['SCapsule', [1, 3, 1]], ['SCylinder', [4, 1, 4]], ['SConvex', [2, 4, 3]], ['SConcave', [2, 3, 0]], ['SHeight', [1, 0, 1]]]) {
    assert.equal(by[n].bounds_from, 'collision', n);
    near(by[n].bounds.size, size, 0.01);
  }
  near(by.SBox.bounds.center, [-20, 0, -50], 0.01);
  // GridMap: 空のメッシュのセル（x=20 のセル）が、原点側に範囲を広げない
  const g = json(['space', `${M}/Grid`]).nodes[0];
  near(g.bounds.min, [0.5, 0.5, -5.5], 0.01);
  near(g.bounds.size, [1, 1, 1], 0.01);
});

test('P-1: 大きなシーン（約 21,300 ノード・深さ 1,200 の鎖）でも、応答が時間内に返る。5 万ノードを超えたら truncated', () => {
  start(A);
  // 深さ 1,200 の鎖の先に、メッシュ 2 万個（100 グループ × 200）。鎖のノードごとに配下を走り直すと、2,000 万回以上の訪問になる
  exec(`var big := Node3D.new(); big.name = "Big"; m.add_child(big)
var cur: Node = big
for k in 1200:
	var d := Node3D.new(); cur.add_child(d); cur = d
for i in 100:
	var c := Node3D.new(); c.name = "C%d" % i; cur.add_child(c)
	for j in 200:
		var mi := MeshInstance3D.new(); mi.mesh = BoxMesh.new(); mi.position = Vector3(i, 0, -j - 40); c.add_child(mi)
return 0`);
  let t0 = Date.now();
  const r = json(['space', `${M}/Big`, '--children', '--max', '1000', '--timeout', '60s']);
  const took = Date.now() - t0;
  assert.ok(took < scaled(15_000), `応答に ${took}ms かかりました`);
  assert.equal(r.nodes.length, 1000);
  assert.equal(r.total, 21_301);
  assert.equal(r.bounds_nodes, 20_000, 'bounds は 1 回の走査で、メッシュ 2 万個を合わせる');
  assert.equal(r.scan_truncated, false);
  // 全体（--max を省く）でも返る
  t0 = Date.now();
  assert.equal(json(['space', '--timeout', '60s']).nodes.length, 50);
  assert.ok(Date.now() - t0 < scaled(15_000));
  // 5 万ノードを超える: 打ち切って、truncated と notes
  exec('var huge := Node3D.new(); huge.name = "Huge"; m.add_child(huge)\nfor i in 55000:\n\thuge.add_child(Node3D.new())\nreturn 0');
  t0 = Date.now();
  const h = json(['space', `${M}/Huge`, '--children', '--max', '5', '--timeout', '60s']);
  assert.ok(Date.now() - t0 < scaled(15_000));
  assert.deepEqual([h.scan_truncated, h.truncated, h.nodes.length], [true, true, 5]);
  assert.ok(h.total <= 50_000 && h.total > 49_000, `total ${h.total}`);
  assert.ok(h.notes.some((x) => /50000 個を超えた/.test(x)), JSON.stringify(h.notes));
});

test('P-1: 遮蔽のレイは、画面の中のノードだけ・1 回の space で 200 回まで。超えた分は blocked_by が null で、notes に出る', () => {
  start(A);
  exec(`var r := Node3D.new(); r.name = "Rays"; m.add_child(r)
var wall := StaticBody3D.new(); wall.name = "W"; wall.position = Vector3(0, 0, -60); r.add_child(wall)
var ws := CollisionShape3D.new(); var wb := BoxShape3D.new(); wb.size = Vector3(1000, 1000, 1); ws.shape = wb; wall.add_child(ws)
for i in 300:
	var b := StaticBody3D.new(); b.name = "N%d" % i; b.position = Vector3((i % 20) - 10, int(i / 20) - 7, -100); r.add_child(b)
	var s := CollisionShape3D.new(); var bs := BoxShape3D.new(); bs.size = Vector3(0.1, 0.1, 0.1); s.shape = bs; b.add_child(s)
return 0`);
  ok(['step', '3']);
  const r = json(['space', `${M}/Rays`, '--children', '--type', 'StaticBody3D', '--max', '1000']); // CollisionShape3D も Node3D なので、StaticBody3D だけにする
  const items = r.nodes.filter((n) => /\/N\d+$/.test(n.path));
  assert.equal(items.length, 300);
  assert.ok(items.every((n) => n.view.in_view), '300 個とも画面の中');
  const blocked = items.filter((n) => n.view.blocked_by === `${M}/Rays/W`).length;
  assert.ok(blocked >= 190 && blocked <= 200, `遮られたもの ${blocked}（上限 200 回の中）`);
  assert.equal(items.at(-1).view.blocked_by, null, '上限を超えた分は調べない');
  assert.ok(r.notes.some((x) => /200 回の上限/.test(x)), JSON.stringify(r.notes));
  // 画面の外のノードには、レイを撃たない（blocked_by は null のまま・上限を使わない）
  exec('for n in m.get_node("Rays").get_children(): n.position.x += 100000.0\nreturn 0');
  ok(['step', '3']);
  const far = json(['space', `${M}/Rays`, '--children', '--type', 'StaticBody3D', '--max', '1000']);
  assert.ok(!far.notes.some((x) => /上限/.test(x)), JSON.stringify(far.notes));
  assert.ok(far.nodes.every((n) => n.view === null || !n.view.in_view));
});

test('S-1: ブリッジへ直接送る space の region / max の不正は、固まらず BAD_ARGS で返る。max は 1〜1000 に丸める', async () => {
  start(A);
  for (const region of [['x', 0, 0, 1, 1, 1], [null, 0, 0, 1, 1, 1], [0, 0, 0, 1, 1], [0, 0, 0, 1, 1, 1, 1], [0, 0, 0, -1, 1, 1], [0, 0, 0, 1e40, 1, 1], [1e308, 0, 0, 1, 1, 1], 'a,b', null, 5, {}, [true, 0, 0, 1, 1, 1]]) {
    const e = await failure(call('space', { region, timeoutMs: scaled(10_000) }));
    assert.equal(e.code, 'BAD_ARGS', JSON.stringify(region));
  }
  for (const max of [null, 'x', true, [1], {}]) assert.equal((await failure(call('space', { max, timeoutMs: scaled(10_000) }))).code, 'BAD_ARGS', JSON.stringify(max));
  // 範囲外の数は、丸める。-1 や 0 で、全件が返ることはない
  assert.equal((await call('space', { max: -1, timeoutMs: scaled(10_000) })).nodes.length, 1);
  assert.equal((await call('space', { max: 0, timeoutMs: scaled(10_000) })).nodes.length, 1);
  const big = await call('space', { max: 1e9, timeoutMs: scaled(10_000) });
  assert.ok(big.nodes.length <= 1000 && big.nodes.length === big.total);
  // 正しい region は通る
  assert.equal((await call('space', { region: [-5, -1, -6, 10, 2, 2], type: 'StaticBody3D', timeoutMs: scaled(10_000) })).nodes.length, 2);
  // --region の値が負で始まっても、CLI が読める（--region の直後・-- の後ろ）
  assert.equal(json(['space', '--children', '--region', '-5,-1,-6,10,2,2', '--type', 'StaticBody3D']).nodes.length, 2);
  assert.equal(JSON.parse(ok(['space', '--json', '--region=-5,-1,-6,10,2,2', '--type', 'StaticBody3D', '--children', '--', '/']).out).result.nodes.length, 2); // -- の後ろは、パス
  // M-1: '/' は /root。--timeout も受け付ける
  assert.equal(json(['space', '/', '--children', '--max', '1', '--timeout', '30s']).root, '/root');
});

test('S-2: ブリッジへ直接送る input の steps / dx / dy / text / 総数の不正は、固まらず返る', async () => {
  start(A);
  const input = (events) => call('input', { events, timeoutMs: scaled(20_000) });
  // steps: 1e7 は、1000 に丸める（ループが 1,000 万回回らない）。警告つき
  const r = await input([{ kind: 'look', dx: 1, dy: 0, steps: 1e7 }]);
  assert.equal(r.queued, 1000);
  assert.match(JSON.stringify(r.warnings), /1000 に丸め/);
  for (const steps of [null, 'x', true, [], 1e400]) assert.equal((await failure(input([{ kind: 'drag', x: 1, y: 1, x2: 5, y2: 5, steps }]))).code, 'BAD_ARGS', JSON.stringify(steps));
  assert.equal((await input([{ kind: 'look', dx: 1, dy: 0, steps: -5 }])).queued, 1, '負の steps は 1');
  for (const [dx, dy] of [[1e308, 0], [0, -1e308], [1_000_001, 0], [null, 0], ['1', 0], [0, undefined]]) assert.equal((await failure(input([{ kind: 'look', dx, dy }]))).code, 'BAD_ARGS', `${dx},${dy}`);
  assert.equal((await input([{ kind: 'look', dx: 1_000_000, dy: -1_000_000 }])).queued, 1, '上限ちょうどは通る');
  assert.equal((await failure(input([{ kind: 'text', text: 'a'.repeat(10_001) }]))).code, 'BAD_ARGS');
  // 1 回の要求の総数（look × steps 1000 を 60 件 = 6 万個）
  start(A);
  const e = await failure(input(Array.from({ length: 60 }, () => ({ kind: 'look', dx: 1, dy: 0, steps: 1000 }))));
  assert.equal(e.code, 'TOO_MANY_EVENTS');
  assert.equal((await input(Array.from({ length: 50 }, () => ({ kind: 'look', dx: 1, dy: 0, steps: 1000 })))).queued, MAX_STAGED, '上限ちょうどは通る');
  // 待ち行列の総数: 凍結したまま積み続けると、3 回目で止まる（5 万 + 5 万 = 10 万までは入る）
  assert.equal((await input(Array.from({ length: 50 }, () => ({ kind: 'look', dx: 1, dy: 0, steps: 1000 })))).queued, MAX_STAGED);
  const q = await failure(input([{ kind: 'look', dx: 1, dy: 0 }]));
  assert.equal(q.code, 'TOO_MANY_EVENTS');
  assert.match(q.message, /待ち行列/);
});

test('C-5: 物理のレイを撃てないプロジェクトでは、遮蔽判定を丸ごとスキップして notes に書く（エンジンのエラーは 1 回だけ）', () => {
  start(B);
  const r = json(['space', '--max', '1000']);
  assert.ok(r.notes.some((x) => /遮蔽判定.*スキップ/.test(x)), JSON.stringify(r.notes));
  assert.ok(r.nodes.every((n) => n.view === null || n.view.blocked_by === null));
  assert.equal(json(['space', `${M}/Hidden`]).nodes[0].view.blocked_by, null, 'ふつうのプロジェクトなら Wall');
  // エンジンのエラーは、1 回の space で 1 回だけ（画面の中のノードごとに出ない）
  const count = () => (ok(['logs', '--errors']).out.match(/Space state is inaccessible/g) ?? []).length;
  const before = count();
  json(['space', '--max', '1000']);
  assert.ok(count() - before <= 1, `エンジンのエラーが ${count() - before} 回（ノードごとに出ている）`);
  start(A);
  assert.equal(json(['space', `${M}/Hidden`]).nodes[0].view.blocked_by, `${M}/Wall`);
  assert.ok(!json(['space']).notes.some((x) => /スキップ/.test(x)));
});

test('C-6: look の印がついたイベントが MouseMotion でなくても（壊れた journal の再生）、スクリプトエラーにならない', () => {
  start(A);
  const keyEv = exec('return Marshalls.variant_to_base64(InputEventKey.new(), true)');
  assert.equal(typeof keyEv, 'string');
  ok(['input', 'look', '10,0', '--steps', '3', '--then-step', '4']);
  ok(['save', 'broken']);
  const saves = path.join(state, 'saves');
  const file = fs.readdirSync(saves).map((id) => path.join(saves, id, 'broken', 'journal.json')).find((f) => fs.existsSync(f));
  assert.ok(file, 'journal.json が見つかりません');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  let n = 0;
  for (const e of [...j.tape, ...(j.pending ?? [])]) if (e.look === true) { e.ev = keyEv; n++; }
  assert.ok(n >= 3, `look の印のついたエントリ ${n} 個`);
  fs.writeFileSync(file, JSON.stringify(j));
  ok(['restore', 'broken']);
  ok(['step', '4']);
  assert.doesNotMatch(ok(['logs', '--errors']).out, /SCRIPT ERROR|Invalid assignment|Nil/);
  assert.equal(exec('return 1 + 1'), 2, '再生のあとも、ブリッジが応答する');
});

test('M-1: 直交カメラの size が、人間向けの出力に出る。ログにスクリプトエラーが出ていない', () => {
  start(A);
  exec('var c: Camera3D = m.get_node("Head/Cam"); c.projection = Camera3D.PROJECTION_ORTHOGONAL; c.size = 20.0; return 0');
  assert.match(ok(['space', `${M}/Target`]).out, /orthogonal size=20/);
  assert.doesNotMatch(ok(['logs', '--errors']).out, /SCRIPT ERROR|Parse Error/);
});

test('M-1（--gui）: drag_node の始点と終点が両方 3D でも、マウスキャプチャの警告は 1 回', { skip: skipGui, timeout: 240_000 }, () => {
  cwd = A;
  godra(['stop']); // 前のテストのセッションがあれば止める
  ok(['start', '--gui', '--scenario', 'm68', '--expect', '1m', '--wait', '2m', '--frozen']);
  ok(['step', '3']);
  exec('Input.mouse_mode = Input.MOUSE_MODE_CAPTURED; return 0');
  ok(['step', '2']);
  const r = json(['input', 'drag_node', `${M}/Target`, `${M}/Wall`, '--then-step', '9']);
  const caps = (r.warnings ?? []).filter((w) => /キャプチャ/.test(w));
  assert.equal(caps.length, 1, JSON.stringify(r.warnings));
});

// ---------------------------------------------------------------- 監査 第 5 回（V-9〜V-12）

test('V-9（Godot なし）: godra determinism --steps の seq も、展開後の総数の上限（50,000）を通る', () => {
  const file = path.join(root, 'huge-steps.json');
  const look = { kind: 'look', dx: 1, dy: 0, steps: 1000 };
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 1000 }, () => look)));
  assert.throws(() => readSteps(file), (e) => e.code === 'USAGE' && /多すぎます/.test(e.message));
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 50 }, () => look)));
  assert.equal(readSteps(file).events.length, 50, '上限ちょうどは通る');
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 1000 }, () => look)));
  const r = godra(['determinism', '--steps', file, '--json']);
  assert.equal(r.code, 2, `セッションを起動する前に USAGE: ${r.err}`);
  assert.match(r.err, /多すぎます/);
});

test('V-9: determinism の計測（ブリッジの _trace_tick）も、MAX_STAGED / MAX_QUEUE を強制する（ブリッジへ直接 boot の job を渡す）。上限内の job は、今までどおり流れる', async () => {
  const trace = (events, name) => {
    const job = path.join(root, `${name}.json`);
    fs.writeFileSync(job, JSON.stringify({ type: 'trace', events, frames: 20, every: 10, out: path.join(root, `${name}-out.json`) }));
    cwd = A;
    const r = json(['start', '--restart', '--frozen', '--data=isolated', '--fresh'], { env: { GODRA_BOOT_JOB: job } });
    sock = JSON.parse(fs.readFileSync(path.join(state, 'sessions', r.id, 'session.json'), 'utf8')).sock;
    return ctlRequest(sock, 'boot_wait', { timeoutMs: scaled(60_000) }, scaled(65_000));
  };
  const look = { kind: 'look', dx: 1, dy: 0, steps: 1000 };
  const e = await failure(trace(Array.from({ length: 1000 }, () => look), 'huge'));
  assert.equal(e.code, 'TOO_MANY_EVENTS', e.message);
  const ok = await trace(Array.from({ length: 3 }, () => ({ kind: 'look', dx: 1, dy: 0, steps: 5 })), 'small');
  assert.equal(ok.interrupted, false);
  assert.ok(ok.frames >= 20, JSON.stringify(ok));
});

test('V-9: type_into も、text の長さ・待ち行列の上限を通る。断るときは、フォーカスも内容も変えない', async () => {
  start(A);
  exec('var le = LineEdit.new(); le.name = "Line"; le.text = "keep"; m.add_child(le); return 0');
  const type = (text, ...flags) => godra(['type_into', ...flags, `${M}/Line`, text, '--json']);
  const bad = type('a'.repeat(10_001), '--clear');
  assert.notEqual(bad.code, 0);
  assert.equal(JSON.parse(bad.err.split('\n').at(-1)).error.code, 'BAD_ARGS');
  assert.equal(exec('return m.get_node("Line").text'), 'keep', '--clear も、断ったときは実行しない');
  assert.equal(exec('return m.get_node("Line").has_focus()'), false, 'フォーカスも変えない');
  // 1 回 10,000 文字 = 20,000 個。凍結したまま 5 回で 10 万個（ちょうど）、6 回めで待ち行列の上限
  for (let i = 0; i < 5; i++) assert.equal(JSON.parse(ok(['type_into', `${M}/Line`, 'x'.repeat(10_000), '--json']).out).result.queued, 20_000);
  const q = type('y');
  assert.notEqual(q.code, 0);
  const qe = JSON.parse(q.err.split('\n').at(-1)).error;
  assert.equal(qe.code, 'TOO_MANY_EVENTS');
  assert.match(qe.message, /待ち行列/);
});

test('V-10: ブリッジへ直接送る input の検証: events が配列でない・座標が大きすぎる・pinch の from / to / angle が数値でない、は BAD_ARGS', async () => {
  start(A);
  const input = (events) => call('input', { events, timeoutMs: scaled(20_000) });
  for (const events of [null, 123, 'x', true, { kind: 'key', key: 'A' }]) assert.equal((await failure(input(events))).code, 'BAD_ARGS', JSON.stringify(events));
  const err = (spec) => failure(input([spec])).then((e) => e.code);
  for (const [x, y] of [[1e308, 0], [0, -1e308], [1_000_001, 0], [0, 1_000_001]]) assert.equal(await err({ kind: 'click', x, y }), 'BAD_ARGS', `click ${x},${y}`);
  assert.equal(await err({ kind: 'drag', x: 1, y: 1, x2: 1e308, y2: 0 }), 'BAD_ARGS', 'drag の終点');
  for (const bad of [{ from: 'x' }, { to: [] }, { angle: {} }, { from: 1e308 }, { to: 1_000_001 }, { angle: 1e308 }, { from: null }]) {
    assert.equal(await err({ kind: 'pinch', x: 100, y: 100, from: 50, to: 100, ...bad }), 'BAD_ARGS', JSON.stringify(bad));
  }
  // 上限ちょうど・ふつうの値は通る
  assert.ok((await input([{ kind: 'click', x: 1_000_000, y: -1_000_000 }])).queued >= 1);
  assert.ok((await input([{ kind: 'pinch', x: 100, y: 100, from: 50, to: 100, angle: 45 }])).queued >= 1);
  // 失敗のあとも、ブリッジは生きている
  assert.equal(exec('return 1 + 1'), 2);
});

test('V-11: space の「--max で増やせます」は、該当が --max より多いときだけ。走査の上限で打ち切ったときは、別の文言', () => {
  start(A);
  // 該当 4 件（StaticBody3D）を --max 2 で見る → 増やせる
  const t = ok(['space', '--children', '--type', 'StaticBody3D', '--max', '2']).out;
  assert.match(t, /nodes 2\/\d+（--max で増やせます）/);
  assert.doesNotMatch(t, /走査の上限/);
  // 全部入っているときは出ない
  assert.doesNotMatch(ok(['space', '--children', '--type', 'StaticBody3D', '--max', '50']).out, /増やせます|走査の上限/);
  // 走査の打ち切り（5 万ノード）: 非対象ノードを 5 万個以上にして、該当は --max 以下
  exec('var n = Node.new(); n.name = "Many"; m.add_child(n)\nfor i in 50100:\n\tn.add_child(Node.new())\nreturn 0');
  const r = json(['space', '--children', '--type', 'StaticBody3D', '--max', '50']);
  assert.equal(r.scan_truncated, true);
  assert.equal(r.nodes.length, r.total, '該当は --max 以下');
  const u = ok(['space', '--children', '--type', 'StaticBody3D', '--max', '50']).out;
  assert.match(u, /走査の上限で打ち切りました/);
  assert.doesNotMatch(u, /--max で増やせます/, '--max では増やせない');
});

test('V-12: 位置が NaN のメッシュがあっても、親・root の範囲（bounds）に NaN が混ざらず、健全なノードの範囲が残る。せん断で潰れた基底の rotation_deg は nan', () => {
  start(A);
  const before = json(['space', '/root/Main']).bounds;
  exec('m.get_node("Wall/Mesh").position.x = NAN; m.get_node("Hidden/Mesh").position.y = INF; return 0');
  const root = json(['space', '/root/Main']);
  const finite = (b) => Object.values(b).flat().every(Number.isFinite);
  assert.ok(finite(root.bounds), JSON.stringify(root.bounds));
  assert.ok(root.bounds.size[0] > before.size[0] / 2 && root.bounds.size[2] > before.size[2] / 2, `健全なノードの範囲が残る（NaN の混入で、ほかのメッシュが落ちない）: ${JSON.stringify(root.bounds)}`);
  for (const n of ['Wall', 'Hidden']) {
    const r = json(['space', `${M}/${n}`]);
    assert.ok(finite(r.bounds), `${n}: ${JSON.stringify(r.bounds)}`); // メッシュが壊れたら、当たり判定の形から
    assert.equal(r.bounds_from, 'collision');
  }
  const kids = json(['space', '--children', '--type', 'Node3D', '--max', '1000']).nodes;
  assert.ok(kids.filter((n) => n.bounds).every((n) => finite(n.bounds)), '集計に NaN が無い');
  // せん断: 2 軸が（ほぼ）平行 → 向きは決まらないので nan。ふつうのせん断（行列式がある）は、有限の向き
  exec('m.get_node("Side").transform = Transform3D(Basis(Vector3(1, 0, 0), Vector3(2, 0, 0), Vector3(0, 0, 1)), Vector3.ZERO); return 0');
  assert.deepEqual(json(['space', `${M}/Side`]).nodes[0].rotation_deg, ['nan', 'nan', 'nan'], '完全に潰れた基底');
  exec('m.get_node("Side").transform = Transform3D(Basis(Vector3(1, 0, 0), Vector3(1, 1e-12, 0), Vector3(0, 0, 1)), Vector3.ZERO); return 0');
  assert.deepEqual(json(['space', `${M}/Side`]).nodes[0].rotation_deg, ['nan', 'nan', 'nan'], 'ほぼ潰れた基底（行列式が 0 に近い）');
  exec('m.get_node("Side").transform = Transform3D(Basis(Vector3(1, 0, 0), Vector3(1, 1, 0), Vector3(0, 0, 1)), Vector3.ZERO); return 0');
  assert.ok(json(['space', `${M}/Side`]).nodes[0].rotation_deg.every(Number.isFinite), 'せん断があっても、つぶれていなければ有限');
});
