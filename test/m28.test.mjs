// M28: デバッグ 1 — ブレークポイント・ステップ実行・変数、エラー時の停止と状態の保存、ホットリロード（docs/features/debug.md）
import { test, before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decodeAny, decodePacket, displayValue, objectIds } from '../src/core/debug-variant.js';
import { encodeVariant } from '../src/core/testkit-debugger.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/debug');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m28-')));
const state = path.join(root, 'state');
const A = path.join(root, 'a b'); // 空白を含むパスでも動くこと
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT', 'GODRA_SKIP_GUI'].includes(k)) delete env[k];

const godra = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env: { ...env, ...extra.env }, input: extra.input, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, extra) => { const r = godra(args, extra); assert.equal(r.code, 0, `godra ${args.join(' ')}\n${r.out}\n${r.err}`); return r; };
const json = (args, extra) => JSON.parse(ok([...args, '--json'], extra).out).result;
const fails = (args, code, exit) => {
  const r = godra([...args, '--json']);
  assert.equal(r.code, exit, `godra ${args.join(' ')}\n${r.out}\n${r.err}`);
  const e = JSON.parse(r.err.split('\n').pop()).error;
  assert.equal(e.code, code, r.err);
  return e;
};
const run = (code) => json(['exec', '-f', '-'], { input: code }).value;
const M = 'var m = get_tree().current_scene\n';
const lineOf = (text, file = 'main.gd') => fs.readFileSync(path.join(FIXTURE, file), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
const at = (text, file = 'main.gd') => `res://${file}:${lineOf(text, file)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10_000) => { for (const t = Date.now(); Date.now() - t < scaled(ms); await sleep(100)) { if (fn()) return true; } return false; };
const statusOf = () => json(['ps'])[0]?.status;
const vars = (r, scope) => Object.fromEntries(r.vars.filter((v) => v.scope === scope).map((v) => [v.name, v.value]));
const mine = () => spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(root) || (l.includes('debug __serve') && l.includes(id())));
const id = () => fs.readdirSync(path.join(state, 'sessions'))[0];
const sdir = () => path.join(state, 'sessions', id());
const edit = (file, fn) => fs.writeFileSync(path.join(A, file), fn(fs.readFileSync(path.join(A, file), 'utf8')));

before(() => { fs.mkdirSync(A, { recursive: true }); fs.cpSync(FIXTURE, A, { recursive: true }); ok(['start']); ok(['stop']); });
beforeEach(() => fs.cpSync(FIXTURE, A, { recursive: true }));
afterEach(() => { godra(['stop', '--all', '--force']); });
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ---------------------------------------------------------------- 単体

test('Variant: 符号化した値を読み戻せて、長いもの・深いものは切る', () => {
  const v = ['x', 1, -5, 1.5, true, null, ['あい', []]];
  assert.deepEqual(decodeAny(encodeVariant(v)).value, v);
  assert.deepEqual(decodePacket(encodeVariant(['debug_enter', 1, [true]])), { name: 'debug_enter', thread: 1, data: [true] });
  assert.equal(decodePacket(Buffer.from([99, 0, 0, 0])), null);
  assert.equal(displayValue(Array(60).fill(0)).at(-1), '…+10');
  assert.match(displayValue('a'.repeat(3000)), /全 3000 文字/);
  assert.deepEqual(displayValue([[[[[1]]]]]), [[[['[…]']]]]);
  const obj = new Map([['k', { $object: '42' }]]);
  assert.deepEqual([...objectIds(obj)], ['42']);
  assert.deepEqual(displayValue(obj, new Map([['42', 'Node(/root/A)']])), { k: 'Node(/root/A)' });
});

// ---------------------------------------------------------------- ブレークポイント

test('break: 止まる・変数・段・ステップ実行・再開。止まっている間は ps に出て、state も使える', () => {
  ok(['debug', 'start', '--frozen']);
  assert.equal(json(['break', at('var doubled')]).breakpoints.length, 1);
  assert.equal(statusOf(), 'ready');
  // step の途中で止まったら、待たせずに返る
  const t0 = Date.now();
  const e = fails(['step', '3'], 'PAUSED_AT_BREAKPOINT', 1);
  assert.match(e.message, /main\.gd:\d+/);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(statusOf(), 'paused-at-breakpoint');

  const l = json(['locals']);
  assert.equal(l.stop.reason, 'breakpoint');
  assert.equal(l.stop.location, at('var doubled'));
  assert.equal(vars(l, 'local').next, 2);
  assert.equal(vars(l, 'member').self, 'Node2D(/root/Main)');
  assert.deepEqual(vars(l, 'member').bag, { a: [1, 2], pos: [1.5, 2] });
  assert.ok(!l.vars.some((v) => v.scope === 'global'));
  assert.ok(json(['locals', '--globals']).vars.some((v) => v.scope === 'global'));

  assert.equal(json(['state', '/root/Main']).node.props.ticks, 1);
  assert.equal(json(['find', 'Foe']).total, 1);
  fails(['exec', '1 + 1'], 'PAUSED_AT_BREAKPOINT', 1);

  const into = json(['stepin']);
  assert.equal(into.stop.func, 'twice');
  assert.equal(into.stop.reason, 'step');
  assert.deepEqual(json(['locals', '--frame', '1']).stop.stack.map((f) => f.func), ['twice', '_process']);
  assert.equal(vars(json(['locals', '--frame', '1']), 'local').next, 2);
  assert.equal(vars(json(['locals']), 'local').v, 2);
  fails(['locals', '--frame', '2'], 'BAD_ARGS', 2);
  assert.equal(json(['stepout']).stop.func, '_process');
  assert.equal(json(['stepover']).stop.location, at('if fail:'));

  // 残りのフレームでも止まる
  const next = json(['continue', '--wait', '5s']);
  assert.equal(next.stop.location, at('var doubled'));
  assert.equal(vars(json(['locals']), 'member').ticks, 2);
  assert.deepEqual(json(['break', '--clear', at('var doubled')]).breakpoints, []);
  ok(['continue']);
  assert.equal(statusOf(), 'ready');
  assert.equal(json(['step', '2']).frames, 2);
  assert.equal(run(`${M}return m.ticks`), 5);
  fails(['locals'], 'NOT_PAUSED', 7);
});

test('break: 関数の終わりまで進めたら、凍結中はすぐ「再開した」と返る。動いていれば次の行で止まる', () => {
  ok(['debug', 'start', '--frozen', '--break', at('if fail:')]);
  fails(['step', '1'], 'PAUSED_AT_BREAKPOINT', 1);
  const t0 = Date.now();
  const r = json(['stepover']);
  assert.deepEqual([r.paused, r.frozen], [false, true]);
  assert.ok(Date.now() - t0 < 3000);
  ok(['thaw']);
  assert.equal(json(['break', '--wait', '5s']).stop.location, at('if fail:'));
  assert.equal(json(['stepover']).stop.location, at('ticks += 1'), 'godra のブリッジを飛ばして、次のフレームのゲームの行で止まる');
});

test('break: いろいろな型の変数を読める', () => {
  ok(['debug', 'start', '--break', at('return 1')]);
  fails(['exec', 'get_tree().current_scene.kinds()'], 'PAUSED_AT_BREAKPOINT', 1);
  const v = vars(json(['locals']), 'local');
  assert.deepEqual(v.typed, [1, 2]);
  assert.deepEqual(v.nodes, ['Node2D(/root/Main)']);
  assert.deepEqual(v.dict, { p: [3, 4] });
  assert.equal(v.big, '9007199254740993');
  assert.equal(v.inf, 'Infinity');
  assert.equal(v.path, '/root/Main:position:x');
  assert.deepEqual(v.names, ['あ', 'bcd', '']);
  assert.deepEqual(v.vecs, [[1, 2]]);
  assert.deepEqual(v.xf, [1, 0, 0, 1, 5, 6]);
  assert.deepEqual(v.color, [1, 0.5, 0, 1]);
  assert.equal(v.fn, '<Callable>');
  assert.equal(v.sig, '<Signal ping>');
  assert.equal(v.res, 'RefCounted');
  assert.deepEqual(v.bytes, [1, 2, 3]);
  assert.equal(v.after, 'end');
});

test('break: 起動の途中（_ready）でも止まり、ハング検知は誤報しない。本当の固まりは検知する', async () => {
  const s = json(['debug', 'start', '--hang-after', '1s', '--break', at('ping.connect')]);
  assert.equal(s.stop.func, '_ready');
  await sleep(4000); // 心拍の猶予（3 秒）も、--hang-after も超える
  assert.equal(statusOf(), 'paused-at-breakpoint');
  assert.equal(json(['locals']).stop.location, at('ping.connect'));
  ok(['continue']);
  // continue の直後は、最初の tick がまだ来ていないことがある（遅い runner）。条件を待つ
  assert.equal(await until(() => run(`${M}return m.ticks > 0`) === true), true, 'continue のあと、ticks が進む');
  const e = fails(['exec', 'get_tree().current_scene.spin()'], 'HUNG', 6);
  assert.match(e.message, /spin \(res:\/\/main\.gd:/);
});

test('break: 別のスレッドで止まっても、ゲームは動き続ける', () => {
  ok(['debug', 'start', '--frozen', '--break', at('worked = mine')]);
  run(`${M}m.start_worker()`);
  const st = json(['break', '--wait', '5s']);
  assert.equal(st.stop.func, 'work');
  assert.notEqual(st.stop.thread, 1);
  assert.equal(vars(json(['locals']), 'local').mine, 11);
  assert.equal(run(`${M}return m.worked`), 0);
  ok(['continue']);
  assert.equal(run(`${M}m.worker.wait_to_finish()\nm.worker = null\nreturn m.worked`), 11);
});

test('break: 場所の誤り・デバッガなしのセッションは、理由と次の手を出して断る', () => {
  ok(['start']);
  const e = fails(['break', at('var doubled')], 'NO_DEBUGGER', 4);
  assert.match(e.hint, /debug start --restart/);
  assert.match(fails(['break', at('func twice')], 'USAGE', 2).hint, new RegExp(`main\\.gd:${lineOf('func twice') + 1}`));
  fails(['break', 'res://main.gd:9999'], 'USAGE', 2);
  fails(['break', 'res://none.gd:1'], 'USAGE', 2);
  fails(['break', '../x.gd:1'], 'USAGE', 2);
  fails(['break', 'res://main.tscn:1'], 'USAGE', 2);
  fails(['debug', 'start', '--max-pause', '0'], 'USAGE', 2);
  fails(['debug', 'start'], 'ALREADY_RUNNING', 7);
});

// ---------------------------------------------------------------- 居座らない

test('止まったまま残らない: 上限で自動的に再開し、continue --all で全部外し、stop で終わる', async () => {
  ok(['debug', 'start', '--break', at('if fail:'), '--max-pause', '1s']);
  // 1 秒で自動的に外れるので、別のコマンドで「止まった」を捕まえようとしない（遅いマシンでは、呼ぶ前に再開している）
  assert.ok(await until(() => /再開しました/.test(json(['break', '--list']).note ?? '')), '止まって、1 秒で再開する');
  const st = json(['break', '--list']);
  assert.deepEqual([st.paused, st.breakpoints], [false, []]);
  assert.equal(statusOf(), 'ready');

  ok(['break', at('if fail:'), '--max-pause', '10m', '--on-error', '--wait', '5s']);
  const all = json(['continue', '--all']);
  assert.equal(all.sessions[0].released, 1);
  const after = json(['break', '--list']);
  assert.deepEqual([after.paused, after.breakpoints, after.onError], [false, [], false]);
  assert.equal(statusOf(), 'ready');

  ok(['break', at('if fail:'), '--wait', '5s']);
  const t0 = Date.now();
  ok(['stop']);
  assert.ok(Date.now() - t0 < 6000, '止まっていても、すぐ終わる');
  assert.ok(await until(() => mine().length === 0), mine().join('\n'));
});

test('止まったまま残らない: supervisor が死んだら、Godot も受け側も終わる', async () => {
  ok(['debug', 'start', '--break', at('if fail:')]);
  ok(['break', '--wait', '5s']);
  process.kill(JSON.parse(fs.readFileSync(path.join(sdir(), 'session.json'), 'utf8')).pid, 'SIGKILL');
  assert.ok(await until(() => mine().length === 0), mine().join('\n'));
});

test('受け側が死んでも、ゲームは止まったままにならない', async () => {
  ok(['debug', 'start', '--break', at('if fail:')]);
  ok(['break', '--wait', '5s']);
  process.kill(JSON.parse(fs.readFileSync(path.join(sdir(), 'debug', 'hub.json'), 'utf8')).pid, 'SIGKILL');
  assert.ok(await until(() => godra(['exec', '1 + 1']).code === 0));
  fails(['break', '--list'], 'NO_DEBUGGER', 4);
});

// ---------------------------------------------------------------- エラー時の停止

test('--break-on-error: スクリプトエラーで止まり、状態を保存して crashes から読める', async () => {
  ok(['debug', 'start', '--break-on-error', '--frozen']);
  ok(['input', 'key', 'A', '--then-step', '3']);
  run(`${M}m.fail = true`);
  fails(['step', '1'], 'PAUSED_AT_BREAKPOINT', 1);
  const st = json(['break', '--wait', '5s']);
  assert.equal(st.stop.reason, 'error');
  assert.match(st.stop.message, /queue_free/);
  assert.equal(vars(json(['locals']), 'local').code, 7);

  const e = json(['crashes']).entries.find((x) => /queue_free/.test(x.message));
  assert.equal(e.location, at('victim.queue_free'));
  assert.equal(e.count, 1);
  assert.deepEqual(e.inputs.map((i) => i.input), ['key A down', 'key A up']);
  assert.deepEqual(e.state.frames.map((f) => f.vars.length > 0), [true, true]);
  assert.match(ok(['crashes']).out, /ローカル変数: code=7/);
  const dump = JSON.parse(fs.readFileSync(e.state.file, 'utf8'));
  assert.deepEqual(dump.stack.map((f) => f.func), ['boom', '_process']);
  assert.ok(JSON.stringify(dump.tree).includes('/root/Main/Foe'));
  assert.ok(dump.log.some((l) => /SCRIPT ERROR/.test(l)));
  assert.equal(fs.statSync(e.state.file).mode & 0o777, 0o600);

  // godra 自身（exec で渡したコード）のエラーでは止まらない
  ok(['break', '--no-on-error']);
  ok(['continue']);
  assert.equal(statusOf(), 'ready');
  ok(['break', '--on-error']);
  run(`${M}m.fail = false`);
  fails(['exec', 'nope('], 'COMPILE_ERROR', 1);
  assert.equal(godra(['exec', '-f', '-'], { input: 'var n = null\nreturn n.x' }).code, 1);
  assert.equal(statusOf(), 'ready');

  // 止めたあとも読めて、次に起動したものには混ざらない
  ok(['stop']);
  assert.ok(json(['crashes']).entries.some((x) => x.state));
  ok(['start']);
  assert.ok(!json(['crashes']).entries.some((x) => x.state));
});

test('既定（--break-on-error なし）では、エラーで止まらず、ログには残る', () => {
  ok(['debug', 'start', '--frozen']);
  run(`${M}m.fail = true`);
  assert.equal(json(['step', '2']).frames, 2);
  assert.equal(json(['crashes']).entries.find((x) => /queue_free/.test(x.message)).count, 2);
});

test('restore でも、デバッガとブレークポイントが付いたまま起動し直す', () => {
  ok(['debug', 'start', '--frozen']);
  ok(['step', '3']);
  ok(['save', 'p1']);
  ok(['break', at('return "base1"', 'base.gd')]);
  ok(['restore', 'p1']);
  assert.equal(json(['break', '--list']).breakpoints.length, 1);
  fails(['exec', 'get_tree().current_scene.get_node("Foe").who()'], 'PAUSED_AT_BREAKPOINT', 1);
  assert.equal(json(['locals']).stop.func, 'who');
});

// ---------------------------------------------------------------- ホットリロード

const info = () => run(`${M}return m.get_node("Foe").info()`);

test('reload: 変わったスクリプトを、値を残したまま差し替える（継承・追加した変数・await）', () => {
  ok(['start']);
  assert.deepEqual(json(['reload']).reloaded, []);
  run(`${M}m.get_node("Foe").hp = 3`);
  run(`${M}m.loop()`);
  edit('base.gd', (s) => s.replace('base1', 'base2').replace('var hp', 'var shield := 8\nvar typed: int\nvar bag := {"a": 1}\n@onready var par = get_parent()\nvar hp'));
  const r = json(['reload']);
  assert.deepEqual(r.reloaded.map((x) => [x.path, x.nodes, x.because_of_base]), [['res://base.gd', 0, false], ['res://foe.gd', 1, true]]);
  assert.deepEqual(r.reloaded[1].initialized.sort(), ['bag', 'shield', 'typed']);
  assert.deepEqual(r.reloaded[1].uninitialized, ['par']);
  assert.deepEqual(info(), ['base2', 3, 5]);
  assert.deepEqual(run(`${M}var f = m.get_node("Foe")\nreturn [f.shield, f.typed, f.bag]`), [8, 0, { a: 1 }]);
  assert.deepEqual(json(['reload']).reloaded, []);

  edit('main.gd', (s) => s.replace('append("ping")', 'append("pong")'));
  assert.deepEqual(json(['reload', 'res://main.gd']).reloaded[0].cancelled, ['loop']);
  run(`${M}m.log_ = []`);
  assert.equal(run(`${M}m.ping.emit()\nreturn m.log_.has("pong")`), true);
});

test('reload: 文法エラーは断り、動いているものはそのまま。互いに頼る 2 つの変更は一緒に入る', () => {
  ok(['start']);
  edit('foe.gd', (s) => `${s}\nfunc broken(:\n`);
  const e = fails(['reload'], 'RELOAD_FAILED', 1);
  assert.match(e.message, /res:\/\/foe\.gd: \d+ 行目: Parse Error/);
  assert.match(e.hint, /元の内容で動いています/);
  assert.deepEqual(info(), ['base1', 10, 5]);
  // class_name 付きは、先に確かめられないので、適用してから戻す
  edit('foe.gd', (s) => `class_name Foe\n${s}`);
  fails(['reload'], 'RELOAD_FAILED', 1);
  assert.deepEqual(info(), ['base1', 10, 5]);

  fs.cpSync(path.join(FIXTURE, 'foe.gd'), path.join(A, 'foe.gd'));
  edit('foe.gd', (s) => s.replace('[who(), hp, extra]', '[who(), hp, extra, boost()]'));
  edit('base.gd', (s) => `${s}\n\nfunc boost() -> int:\n\treturn 99\n`);
  assert.equal(json(['reload']).reloaded.length, 2);
  assert.deepEqual(info(), ['base1', 10, 5, 99]);

  edit('foe.gd', (s) => `class_name Foe\n${s}`);
  assert.match(json(['reload']).warnings[0], /class_name/);
});

test('reload: シーンは次のインスタンスから。--restart-scene で作り直す。できないものは断る', async () => {
  ok(['start']);
  edit('main.tscn', (s) => s.replace('parent="."]\n', 'parent="."]\nposition = Vector2(50, 60)\n'));
  assert.match(json(['reload']).skipped[0].reason, /--restart-scene/);
  const pos = () => run(`${M}return m.get_node("Foe").position`);
  assert.deepEqual(pos(), [0, 0]);
  assert.equal(json(['reload', '--restart-scene']).scene_restarted, true);
  assert.ok(await until(() => JSON.stringify(pos()) === '[50,60]'));

  fs.writeFileSync(path.join(A, 'item.tscn'), '[gd_scene format=3]\n\n[node name="Item" type="Node2D"]\n');
  run(`${M}m.set_meta("s", load("res://item.tscn"))\nm.add_child(m.get_meta("s").instantiate())`);
  fs.writeFileSync(path.join(A, 'item.tscn'), '[gd_scene format=3]\n\n[node name="Item" type="Node2D"]\nposition = Vector2(7, 8)\n');
  assert.equal(json(['reload', 'item.tscn']).reloaded[0].kind, 'scene');
  assert.deepEqual(run(`${M}return [m.get_node("Item").position, m.get_meta("s").instantiate().position]`), [[0, 0], [7, 8]]);
  fs.rmSync(path.join(A, 'item.tscn'));

  fails(['reload', 'project.godot'], 'UNSUPPORTED', 2);
});

test('reload: --rng-seed / --clock の差し替えを保ち、デバッガつきでは文法エラーで止まらない', () => {
  ok(['debug', 'start', '--break-on-error', '--rng-seed', '5', '--clock', '2001-02-03T00:00:00Z']);
  assert.deepEqual(json(['reload']).reloaded, []);
  edit('foe.gd', (s) => `${s}\n\nfunc year() -> int:\n\tvar d := Time.get_date_dict_from_system()\n\treturn d.year\n`);
  assert.equal(json(['reload']).reloaded.length, 1);
  assert.equal(run(`${M}return m.get_node("Foe").year()`), 2001);
  assert.deepEqual(json(['reload']).reloaded, []);
  edit('foe.gd', (s) => `${s}\nfunc broken(:\n`);
  fails(['reload'], 'RELOAD_FAILED', 1);
  assert.equal(statusOf(), 'ready');
});

test('reload は --no-exec のセッションで拒否し、許したときは exec.log に残る', () => {
  ok(['start', '--no-exec']);
  edit('foe.gd', (s) => s.replace('5', '6'));
  fails(['reload'], 'EXEC_DISABLED', 4);
  ok(['start', '--restart']);
  ok(['reload', 'foe.gd']);
  assert.match(fs.readFileSync(path.join(sdir(), 'exec.log'), 'utf8'), / reload \{/);
});

// ---------------------------------------------------------------- MCP

test('MCP: デバッグの tool が使える。godra_reload は exec の権限があるときだけ', () => {
  const call = (n, name, args = {}) => ({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: { cwd: A, ...args } } });
  const mcp = (reqs, extra) => {
    const r = godra(['mcp'], { input: `${[{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ...reqs].map((x) => JSON.stringify(x)).join('\n')}\n`, env: extra });
    return new Map(r.out.split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m.result]));
  };
  const names = (r) => r.get(1).tools.map((t) => t.name);
  ok(['stop', '--all']);
  const started = mcp([call(2, 'godra_debug_start', { breakpoints: [at('if fail:')] })]);
  assert.ok(!started.get(2).isError, started.get(2).content[0].text);
  assert.ok(!names(started).includes('godra_reload'));
  const r = mcp([call(2, 'godra_break', { wait: '5s' })]);
  assert.match(r.get(2).content[0].text, /main\.gd/);
  const s = mcp([call(2, 'godra_locals')], { GODRA_MCP_PERMISSION: 'read' });
  assert.match(s.get(2).content[0].text, /doubled/);
  assert.ok(!names(s).includes('godra_continue'));
  assert.ok(names(mcp([], { GODRA_MCP_ALLOW_EXEC: '1' })).includes('godra_reload'));
  fails(['reload'], 'EXEC_DISABLED', 4); // MCP から起動したものは --no-exec
});
