// M19: 観測（watch / signals / focus / scenes / timers）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/watch');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m19-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const M = '/root/Main';

const godra = (args, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env, encoding: 'utf8', timeout: 300_000, input });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args) => {
  const r = godra(args);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
  return r.out;
};
const json = (args) => JSON.parse(ok([...args, '--json'])).result;
const fail = (args, code, exit) => {
  const r = godra([...args, '--json']);
  assert.equal(r.code, exit, `${args.join(' ')}: ${r.out}${r.err}`);
  assert.equal(JSON.parse(r.err.split('\n').pop()).error.code, code);
};
const exec = (code) => ok(['exec', code]);
// 戻り値の無いメソッドは、式として読むと exec が失敗するので、文にして送る
const run = (code) => exec(`${code}\npass`);
const step = (n) => ok(['step', String(n)]);
const changes = (target) => json(['watch', '--log', '--limit', '0']).changes.filter((c) => c.target === target);
const events = () => json(['signals', '--log', '--limit', '0']).events;

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  fs.writeFileSync(path.join(A, '.gitignore'), '.godot/\n');
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', A, 'add', '-A']);
  execFileSync('git', ['-C', A, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init']);
  ok(['start', '--frozen']);
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('watch: 追加・一覧・誤りの指定', () => {
  const r = json(['watch', `${M}.proc_count`, `${M}.phys_count`, `${M}.steady`, `${M}.items`, `${M}/Box.position.x`]);
  assert.equal(r.added.length, 5);
  assert.equal(json(['watch', `${M}.steady`]).added.length, 0, '二重には足さない');
  assert.deepEqual(json(['watch', '--list']).watches.map((w) => [w.target, w.value]), [
    [`${M}.proc_count`, 0], [`${M}.phys_count`, 0], [`${M}.steady`, 7], [`${M}.items`, []], [`${M}/Box.position.x`, 0],
  ]);
  fail(['watch', `${M}.nope`], 'PROP_NOT_FOUND', 1);
  fail(['watch', `${M}/Box.position.z`], 'PROP_NOT_FOUND', 1);
  fail(['watch', '/root/Nope.x'], 'NODE_NOT_FOUND', 1);
  fail(['watch', 'Main'], 'BAD_ARGS', 1);
  fail(['watch'], 'USAGE', 2);
  fail(['watch', '--list', '--log'], 'USAGE', 2);
});

test('watch / signals: process と physics の変化が、起きた tick に付く。凍結中の変化も記録する', () => {
  json(['signals', '--on', M, '--only', 'scored']);
  const t0 = json(['watch', '--log']).tick;
  run(`get_tree().current_scene.counting = true`);
  run(`get_tree().current_scene.emitting = true`);
  step(3);
  const want = [1, 2, 3].map((i) => [t0 + i, i - 1, i]);
  const proc = changes(`${M}.proc_count`);
  const phys = changes(`${M}.phys_count`);
  assert.deepEqual(proc.map((c) => [c.tick, c.old, c.new]), want, 'process');
  assert.deepEqual(phys.map((c) => [c.tick, c.old, c.new]), want, 'physics');
  assert.ok(proc.every((c) => c.frame > 0 && c.time > 0));
  assert.deepEqual(changes(`${M}.steady`), [], '変わらないものは記録しない');
  // シグナルの tick / frame は、同じフレームの値の変化と一致する
  const ev = events();
  for (const [who, log] of [['process', proc], ['physics', phys]]) {
    assert.deepEqual(ev.filter((e) => e.args[1] === who).map((e) => [e.tick, e.frame, e.args[0]]), log.map((c) => [c.tick, c.frame, c.new]), who);
  }
  run(`get_tree().current_scene.counting = false`);
  run(`get_tree().current_scene.items.append("a")`);
  const items = changes(`${M}.items`);
  assert.deepEqual(items.map((c) => [c.tick, c.old, c.new]), [[t0 + 3, [], ['a']]]);
});

test('watch: ノードが消える・戻る、--stop は指定だけ、記録は残る', () => {
  run(`get_tree().current_scene.get_node("Box").name = "Box2"`);
  run(`get_tree().current_scene.get_node("Box2").name = "Box"`);
  const box = changes(`${M}/Box.position.x`);
  assert.deepEqual(box.map((c) => c.node), ['missing', 'found']);
  fail(['watch', '--stop', `${M}.unknown`], 'NOT_WATCHED', 1);
  assert.deepEqual(json(['watch', '--stop', `${M}/Box.position.x`]).stopped, [`${M}/Box.position.x`]);
  assert.equal(json(['watch', '--list']).watches.length, 4);
  assert.equal(json(['watch', '--stop']).stopped.length, 4);
  assert.ok(json(['watch', '--log']).total > 0);
  json(['watch', '--clear']);
  assert.equal(json(['watch', '--log']).total, 0);
});

test('signals: 引数つき・引数なし・--only・--stop', () => {
  json(['signals', '--clear']);
  json(['signals', '--on', `${M}/BtnA`, '--only', 'button_down', '--only', 'pressed']);
  ok(['input', 'click_node', `${M}/BtnA`, '--then-step', '3']);
  ok(['emit', M, 'scored', '--arg', '5', '--arg', '"manual"']);
  assert.deepEqual(events().map((e) => [e.node, e.signal, e.args]), [
    [`${M}/BtnA`, 'button_down', []], [`${M}/BtnA`, 'pressed', []], [M, 'scored', [5, 'manual']],
  ]);
  assert.match(ok(['signals', '--log']), /tick \d+ {2}frame \d+ .*scored\(5, "manual"\)/);
  fail(['signals', '--on', M, '--only', 'nope'], 'SIGNAL_UNKNOWN', 1);
  fail(['signals', '--on', '/root/Nope'], 'NODE_NOT_FOUND', 1);
  fail(['signals'], 'USAGE', 2);
  assert.equal(json(['signals', '--stop', '--on', `${M}/BtnA`]).stopped, 2);
  assert.deepEqual(json(['signals', '--list']).hooks.map((h) => h.node), [M]);
  // --only が無ければ、全部のシグナル
  assert.ok(json(['signals', '--on', `${M}/BtnB`]).added.includes('pressed'));
  json(['signals', '--stop']);
  ok(['emit', M, 'scored', '--arg', '1', '--arg', '"x"']);
  assert.equal(events().length, 3, 'やめた後は増えない');
});

test('signals: 記録には上限があり、古いものから捨てる', () => {
  json(['signals', '--clear']);
  json(['signals', '--on', M, '--only', 'scored']);
  run(`for i in 2100:\n\tget_tree().current_scene.scored.emit(i, "x")`);
  const r = json(['signals', '--log', '--limit', '0']);
  assert.equal(r.total, 2000);
  assert.equal(r.dropped, 100);
  assert.equal(r.events[0].args[0], 100);
  assert.equal(r.events.at(-1).args[0], 2099);
  assert.equal(json(['signals', '--log', '--limit', '3']).events.length, 3);
  json(['signals', '--stop']);
});

test('focus: フォーカス・マウスの下・mouse_filter で遮るもの・モーダルなポップアップ', () => {
  run(`get_tree().current_scene.get_node("BtnA").grab_focus()`);
  ok(['input', 'mouse_move_node', `${M}/BtnB`, '--then-step', '2']);
  let r = json(['focus']);
  assert.equal(r.focused.path, `${M}/BtnA`);
  assert.equal(r.hovered.path, `${M}/BtnB`);
  assert.deepEqual(r.windows, []);
  assert.deepEqual(r.blocking, []);
  run(`get_tree().current_scene.get_node("Cover").visible = true`);
  r = json(['focus']);
  assert.deepEqual(r.blocking.map((b) => [b.path, b.mouse_filter, b.blocks]), [[`${M}/Cover`, 'stop', [`${M}/BtnB`]]]);
  run(`get_tree().current_scene.get_node("Cover").visible = false`);
  run(`get_tree().current_scene.get_node("Dialog").popup(Rect2i(200, 150, 200, 100))`);
  step(2);
  r = json(['focus']);
  assert.deepEqual(r.windows.map((w) => [w.path, w.type, w.modal]), [[`${M}/Dialog`, 'PopupPanel', true]]);
  assert.match(ok(['focus']), /モーダル/);
  run(`get_tree().current_scene.get_node("Dialog").hide()`);
});

test('timers: Timer の残り、AnimationPlayer の位置とクリップ名、Tween の数', () => {
  let r = json(['timers']);
  assert.deepEqual(r.timers.map((t) => [t.path, t.stopped]), [[`${M}/Wait`, true]]);
  assert.equal(r.tweens.count, 0);
  run(`get_tree().current_scene.start_motion()`);
  step(60);
  r = json(['timers']);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.06, `${a} は ${b} に近いはず`);
  near(r.timers[0].time_left, 1.0);
  assert.equal(r.timers[0].running, true);
  assert.deepEqual([r.players[0].path, r.players[0].animation, r.players[0].playing, r.players[0].length], [`${M}/Player`, 'walk', true, 3]);
  near(r.players[0].position, 1.0);
  assert.deepEqual([r.tweens.count, r.tweens.running, r.frozen], [1, 1, true]);
  near(r.tweens.list[0].elapsed, 1.0);
  assert.match(ok(['timers']), /Timer \/root\/Main\/Wait {2}残り \d\.\d+s[\s\S]*"walk"[\s\S]*Tween: 1 個/);
});

test('scenes: current_scene の移り変わり（同じシーンの読み直しも）', () => {
  assert.deepEqual(json(['scenes']).history.map((s) => s.scene), ['res://main.tscn']);
  run(`get_tree().change_scene_to_file("res://other.tscn")`);
  step(3);
  run(`get_tree().reload_current_scene()`);
  step(3);
  const r = json(['scenes']);
  assert.deepEqual(r.history.map((s) => s.scene), ['res://main.tscn', 'res://other.tscn', 'res://other.tscn']);
  assert.equal(r.current, 'res://other.tscn');
  assert.ok(r.history[1].tick > r.history[0].tick && r.history[2].frame > r.history[1].frame);
});

test('終了時: ノード全部のシグナルを記録していても、ブリッジがエラーを出さない', () => {
  ok(['start', '--restart']);
  json(['signals', '--on', M]);
  json(['signals', '--on', `${M}/BtnA`]);
  json(['watch', `${M}.steady`]);
  const log = path.join(state, 'sessions', json(['ps'])[0].id, 'godot.log');
  ok(['stop']);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /SCRIPT ERROR|data\.tree/);
});

test('MCP: 読み取り専用の tool は、exec を許さなくても公開・実行できる。--no-exec のセッションでも使える', () => {
  ok(['start', '--restart', '--frozen', '--no-exec']);
  json(['watch', `${M}.steady`]);
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'godra_watch', arguments: { action: 'list', cwd: A } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'godra_signals', arguments: { action: 'on', node: M, only: ['scored'], cwd: A } } },
  ];
  const got = new Map(godra(['mcp'], `${msgs.map((m) => JSON.stringify(m)).join('\n')}\n`).out.split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m.result]));
  const names = got.get(1).tools.map((t) => t.name);
  for (const n of ['godra_watch', 'godra_signals', 'godra_focus', 'godra_scenes', 'godra_timers']) assert.ok(names.includes(n), n);
  assert.equal(JSON.parse(got.get(2).content[0].text).watches[0].value, 7);
  assert.deepEqual(JSON.parse(got.get(3).content[0].text).added, ['scored']);
});
