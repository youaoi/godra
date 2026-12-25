// M22: 時間と決定性（--rng-seed / rng、--clock / clock、speed、determinism、save / restore / rewind、net）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { sleepSync } from '../src/core/time.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/determinism');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m22-')));
const tmp = path.join(root, 'tmp');
const baseEnv = { ...process.env, GODRA_HOME: path.join(root, 'state'), TMPDIR: tmp, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const A = path.join(root, 'a');   // フィクスチャのまま
const B = path.join(root, 'b');   // autoload が自分で種を決める。同名の randomize() を持つ自作クラスもある
const SV = path.join(root, 'sv'); // SubViewport のあるフィクスチャ（input-kinds）

const godra = (args, { cwd = A, env = {} } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 180_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, opts) => {
  const r = godra(args, opts);
  assert.equal(r.code, 0, `${args.join(' ')}: exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out.slice(0, 4000)}`);
  return r;
};
const json = (args, opts) => JSON.parse(ok([...args, '--json'], opts).out).result;
const fail = (args, code, exit, opts) => {
  const r = godra([...args, '--json'], opts);
  assert.equal(r.code, exit, `${args.join(' ')}: exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out.slice(0, 4000)}`);
  const e = JSON.parse(r.err.split('\n').at(-1)).error;
  assert.equal(e.code, code);
  return e;
};
const exec = (code, opts) => json(['exec', code], opts).value;
const M = 'var m = get_tree().current_scene; var G = get_tree().root.get_node("Glob");';
const main = (...names) => exec(`${M} return [${names.map((n) => `m.${n}`).join(', ')}]`);
const start = (args, opts) => ok(['start', '--restart', ...args], opts);
const FIXED = ['--rng-seed', '42', '--clock', '2026-12-31T23:59:58'];

before(() => {
  fs.mkdirSync(tmp, { recursive: true });
  for (const [src, d] of [[FIXTURE, A], [FIXTURE, B], [path.resolve('test/fixtures/input-kinds'), SV]]) {
    fs.cpSync(src, d, { recursive: true, filter: (p) => path.basename(p) !== '.godot' });
    fs.writeFileSync(path.join(d, '.gitignore'), '.godot/\n*.uid\n');
  }
  const glob = path.join(B, 'glob.gd');
  fs.writeFileSync(glob, `${fs.readFileSync(glob, 'utf8')}\n\nfunc _init() -> void:\n\tseed(5)\n`);
  fs.writeFileSync(path.join(B, 'dice.gd'), 'extends RefCounted\nvar n := 0\n\n\nfunc randomize() -> int:\n\tn += 1\n\treturn n\n');
  fs.writeFileSync(path.join(B, 'main.gd'), 'extends Node2D\nvar roll := 0\nvar own := 0\nvar dice := preload("res://dice.gd").new()\nvar rng := RandomNumberGenerator.new()\n\n\nfunc _ready() -> void:\n\tvar n := dice.randomize()\n\troll = randi()\n\town = rng.randi() + n * 0\n');
  for (const d of [A, B, SV]) {
    execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', d, 'add', '-A']);
    execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init']);
  }
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ---- 単体（Godot なし） ------------------------------------------------------

const { applyStartFlags, parseClock, parseSpan, parseSeed } = await import('../src/core/timectl.js');

test('日時・時間・種の読み取りと検証', () => {
  assert.equal(parseClock('2026-12-31T23:59:00Z').unix, Date.UTC(2026, 11, 31, 23, 59) / 1000);
  assert.equal(parseClock('2026-12-31T23:59+09:00').unix, Date.UTC(2026, 11, 31, 14, 59) / 1000);
  assert.equal(parseClock('2027-01-01').unix, new Date(2027, 0, 1).getTime() / 1000, '日付だけはローカルの 0 時');
  assert.ok(Math.abs(parseClock('now').unix - Date.now() / 1000) < 5);
  for (const bad of ['', '2026', '2026-13-01', '2026-02-30', '2026-01-01T25:00', 'tomorrow', '2026-01-01x']) assert.throws(() => parseClock(bad), { code: 'USAGE' }, bad);
  assert.equal(parseSpan('1d12h'), 129_600);
  assert.equal(parseSpan('-2h'), -7200);
  assert.equal(parseSpan('500ms'), 0.5);
  for (const bad of ['1', 'd', '1y', '1d ago']) assert.throws(() => parseSpan(bad), { code: 'USAGE' }, bad);
  assert.equal(parseSeed('007'), '7');
  for (const bad of ['-1', '1.5', 'x', '', '99999999999999999999']) assert.throws(() => parseSeed(bad), { code: 'USAGE' }, bad);
});

test('起動へ渡す環境変数: 前の指定を残さず、環境変数でも指定でき、フラグが勝つ', () => {
  const env = { GODRA_CLOCK_AT: 'old', GODRA_RNG_SRC: 'auto' };
  applyStartFlags({}, env);
  assert.deepEqual(env, {});
  const e2 = { GODRA_RNG_SEED: '1', GODRA_CLOCK: '2020-01-01' };
  applyStartFlags({ 'rng-seed': '9' }, e2);
  assert.equal(e2.GODRA_RNG_SEED, '9');
  assert.equal(JSON.parse(e2.GODRA_CLOCK_AT).unix, new Date(2020, 0, 1).getTime() / 1000);
  assert.throws(() => applyStartFlags({}, { GODRA_RNG_SEED: 'abc' }), /GODRA_RNG_SEED/);
});

test('MCP: tool が登録され、値がフラグに化けず、ALLOW_EXEC が無ければ再生と検査は --no-exec', async () => {
  const { TOOLS } = await import('../src/mcp/server.js');
  for (const n of ['godra_rng', 'godra_clock', 'godra_speed', 'godra_determinism', 'godra_save', 'godra_restore', 'godra_rewind', 'godra_net']) assert.ok(TOOLS[n], n);
  assert.deepEqual(TOOLS.godra_start.argv({ rngSeed: 3, clock: '2026-01-01', net: true }).filter((x) => /rng|clock|net/.test(x)), ['--rng-seed=3', '--clock=2026-01-01', '--net']);
  assert.ok(TOOLS.godra_restore.argv({ name: 'x' }).includes('--no-exec'));
  assert.ok(TOOLS.godra_rewind.argv({ frames: 3 }).includes('--no-exec'));
  assert.ok(TOOLS.godra_determinism.argv({ steps: 'a.json' }).includes('--no-exec'));
  assert.deepEqual(TOOLS.godra_clock.argv({ advance: '-2h' }), ['clock', { pos: 'advance' }, { pos: '-2h' }]);
});

// ---- 乱数の種 ----------------------------------------------------------------

test('--rng-seed: 同じ種なら、randi も、randomize() のあとも、RandomNumberGenerator も同じ。別の種なら違う', () => {
  const rolls = (seed) => {
    start(['--frozen', '--rng-seed', String(seed)]);
    return exec(`${M} return [m.roll, m.own_roll, m.rng.randi(), G.rng.randi(), randi()]`);
  };
  const a = rolls(42);
  assert.deepEqual(rolls(42), a);
  const b = rolls(43);
  a.forEach((v, i) => assert.notEqual(v, b[i], `${i} 番目`));
  const r = json(['rng']);
  assert.equal(r.seed, '43');
  assert.equal(r.source, 'flag');
  assert.equal(r.patched, true);
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.generators.map((g) => `${g.path}:${g.prop}`), ['/root/Glob:rng', '/root/Main:rng']);
  assert.equal(execFileSync('git', ['-C', A, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'ディスク上のスクリプトは変えない');
});

test('種を付けなくても、起動時の種が分かる。自分で種を決める所があれば知らせる。rng set で入れ直せる', () => {
  start(['--frozen']);
  const r = json(['rng']);
  assert.equal(r.source, 'auto');
  assert.match(r.seed, /^\d+$/);
  assert.equal(r.patched, false);
  assert.equal(r.unfixed[0].code, 'RNG_OWN');
  assert.ok(r.unfixed[0].at.some((x) => x.startsWith('main.gd:')));
  ok(['rng', 'set', '7', '--all']);
  const x = exec(`${M} return [randi(), m.rng.randi(), G.rng.randi()]`);
  assert.equal(json(['rng', 'set', '7', '--all']).source, 'set');
  assert.deepEqual(exec(`${M} return [randi(), m.rng.randi(), G.rng.randi()]`), x);
  fail(['rng', 'set', '-1'], 'USAGE', 2);
  fail(['start', '--restart', '--rng-seed', 'x'], 'USAGE', 2);
  assert.match(fail(['start', '--restart', '--seed', '42'], 'USAGE', 2).hint, /--rng-seed/);
});

test('autoload が seed() を呼ぶゲームの種は、上書きしない。同名の randomize() を持つ自作クラスも壊さない', () => {
  const o = { cwd: B };
  const roll = () => { start(['--frozen'], o); return exec('get_tree().current_scene.roll', o); };
  assert.equal(roll(), roll(), 'ゲームが決めた種のまま');
  const r = json(['rng'], o);
  assert.equal(r.source, 'game');
  assert.equal(r.seed, null);
  const own = () => { start(['--frozen', '--rng-seed', '1'], o); return exec('var m = get_tree().current_scene; return [m.own, m.dice.n]', o); };
  const a = own();
  assert.equal(a[1], 1, '自作の randomize() が、そのまま呼ばれる');
  assert.deepEqual(own(), a, '同じファイルの RandomNumberGenerator.new() は固定される');
  assert.deepEqual(json(['rng'], o).failed, []);
  ok(['stop'], o);
});

// ---- 時計 --------------------------------------------------------------------

test('--clock / clock set / advance: メンバーの初期化・基底クラス・あとから読むスクリプトにも効き、フレームで進む', () => {
  start(['--frozen', ...FIXED]);
  const t0 = parseClock('2026-12-31T23:59:58').unix;
  assert.deepEqual(exec(`${M} return [m.made_at, m.later_now(), G.at_ready, m.base_day, m.today()]`), [t0, t0, t0, '2026-12-31', '2026-12-31']);
  assert.equal(main('literal')[0], 'Time.get_unix_time_from_system() randomize()', '文字列の中は差し替えない');
  ok(['step', '60']);
  assert.ok(Math.abs(exec(`${M} return m.later_now()`) - t0 - 1) < 1e-3, '60 フレームで 1 秒');
  ok(['step', '61']);
  assert.equal(exec(`${M} return m.today()`), '2027-01-01', '日付をまたぐ');
  assert.match(json(['clock', 'advance', '1d']).iso, /^2027-01-02T00:00:00/);
  assert.equal(exec(`${M} return m.today()`), '2027-01-02');
  assert.match(json(['clock', 'advance', '-3h']).iso, /^2027-01-01T21:/);
  ok(['clock', 'set', '2030-05-06T07:08:09']);
  assert.equal(exec(`${M} return m.today()`), '2030-05-06');
  const c = json(['clock']);
  assert.equal(c.armed, true);
  assert.deepEqual(c.files.map((f) => path.basename(f)).sort(), ['base.gd', 'glob.gd', 'later.gd', 'main.gd']);
  fail(['clock', 'set', '2030-13-01'], 'USAGE', 2);
  fail(['clock', 'back', '1d'], 'USAGE', 2);
});

test('--clock なしで起動したセッションは、本物の時計のまま。clock set は、起動のし直しを案内して断る', () => {
  start(['--frozen']);
  assert.ok(Math.abs(main('made_at')[0] - Date.now() / 1000) < 120);
  assert.equal(json(['clock']).armed, false);
  assert.match(fail(['clock', 'set', '2020-01-01'], 'CLOCK_NOT_ARMED', 1).hint, /--clock/);
});

// ---- 速度 --------------------------------------------------------------------

test('speed: 倍率で delta が、--physics-ticks で物理の回数が変わる。--fine は物理の 1 歩を保つ。--reset で戻る', () => {
  start(['--frozen']);
  const run = (args) => {
    const r = json(['speed', ...args]);
    exec(`${M} m.ticks = 0; m.physics = 0; m.dsum = 0.0`);
    ok(['step', '60']);
    const [ticks, physics, dsum] = main('ticks', 'physics', 'dsum');
    return { r, ticks, physics, dsum };
  };
  let x = run(['4x']);
  assert.deepEqual([x.ticks, x.physics], [60, 60]);
  assert.ok(Math.abs(x.dsum - 4) < 1e-6);
  x = run(['4x', '--fine']);
  assert.deepEqual([x.ticks, x.physics, x.r.physicsTicks], [60, 240, 240]);
  assert.ok(Math.abs(x.r.physicsStep - 1 / 60) < 1e-9);
  x = run(['--reset', '--physics-ticks', '120']);
  assert.deepEqual([x.physics, x.r.scale], [120, 1]);
  x = run(['--reset']);
  assert.deepEqual([x.physics, x.r.physicsTicks, x.r.maxPhysicsSteps], [60, 60, 8]);
  for (const bad of [['0x'], ['101'], ['fast'], ['--physics-ticks', '0'], ['--fine', '--physics-ticks', '30']]) fail(['speed', ...bad], 'USAGE', 2);
});

// ---- 決定性の検査 ------------------------------------------------------------

const write = (name, body) => { const f = path.join(root, name); fs.writeFileSync(f, JSON.stringify(body)); return f; };
const SEQ = [{ kind: 'key', key: 'Space', at: '5f' }, { kind: 'click_node', path: '/root/Main/Btn', at: '20f' }, { kind: 'key', key: 'Space', at: '40f' }];

test('determinism（入力の列）: 固定しなければ差分と原因の候補を出し、固定すれば一致する。起動中のセッションに触らない', () => {
  start(['--frozen']);
  const pid = json(['ps'])[0].godotPid;
  const f = write('seq.json', SEQ);
  let r = godra(['determinism', '--steps', f, '--json']);
  assert.equal(r.code, 1);
  let d = JSON.parse(r.out).result;
  assert.equal(d.same, false);
  assert.equal(d.code, 'NONDETERMINISTIC');
  assert.deepEqual(d.hints.map((h) => h.code), ['RNG_SEED', 'RNG_OWN', 'WALL_CLOCK', 'TICKS', 'NETWORK']);
  assert.ok(d.compared[0].diff.changed.some((c) => c.path === '/root/Main' && c.props.some((p) => p.name === 'roll')));

  d = json(['determinism', '--steps', f, '--runs', '3', ...FIXED]);
  assert.equal(d.same, true);
  assert.deepEqual([d.frames, d.every, d.compared.length], [100, 10, 2]);
  assert.equal(json(['ps'])[0].godotPid, pid, '起動中のセッションは、そのまま');
  assert.deepEqual(fs.readdirSync(tmp).filter((x) => x.startsWith('godra-det-')), [], '作業場所を残さない');
});

test('determinism: 実時間に依存するシーンは、種と時計を固定しても違い、分かれたフレームと理由が出る。誤りは exit 2 / 1', () => {
  const f = write('key.json', [{ kind: 'key', key: 'Space' }]);
  const r = godra(['determinism', '--steps', f, '--scene', 'res://ticks.tscn', '--frames', '6', '--every', '1', ...FIXED, '--json']);
  assert.equal(r.code, 1);
  const d = JSON.parse(r.out).result;
  assert.deepEqual(d.compared[0].firstDiff, { after: 0, at: 1 });
  assert.deepEqual(d.hints.map((h) => h.code), ['TICKS', 'NETWORK']);
  assert.equal(json(['determinism', '--steps', f, '--scene', 'res://ticks.tscn', '--frames', '6', ...FIXED, '--ignore', '/root/Ticks:t']).same, true);
  fail(['determinism'], 'USAGE', 2);
  fail(['determinism', '--steps', path.join(root, 'none.json')], 'USAGE', 2);
  fail(['determinism', '--steps', write('bad.json', [{ kind: 'nope' }])], 'USAGE', 2);
  fail(['determinism', '--steps', write('nonode.json', [{ kind: 'click_node', path: '/root/None' }])], 'NODE_NOT_FOUND', 1);
});

test('determinism（シナリオ）: 2 回目からは記録を再生するので、コマンドの間の実時間の揺れが混ざらない', () => {
  const file = path.join(A, 'd.scenario.json');
  fs.writeFileSync(file, JSON.stringify({ godra: 1, name: 'd', start: ['--frozen'], steps: [['input', 'key', 'Space', '--then-step', '5'], ['exec', 'get_tree().current_scene.set("note", "x")'], ['step', '20']] }));
  try {
    assert.equal(json(['determinism', '--steps', file, ...FIXED]).same, true);
    const r = godra(['determinism', '--steps', file, '--json']);
    assert.equal(r.code, 1, '種を固定していなければ、再生でも種を変えて、揺れを見つける');
    assert.ok(JSON.parse(r.out).result.hints.some((h) => h.code === 'RNG_SEED'));
    assert.notEqual(godra(['determinism', '--steps', file, '--no-exec', ...FIXED]).code, 0, '--no-exec なら、exec を含むシナリオは動かさない');
  } finally { fs.rmSync(file); }
});

// ---- セーブステートと巻き戻し --------------------------------------------------

// timer_hits と awaited は、凍結して待っている間も進む（読む時刻で変わる）ので、ここでは比べない。同じ回での一致は、restore の exact が見る
const STATE = ['ticks', 'physics', 'jumps', 'clicks', 'walk', 'note', 'saves', 'roll', 'own_roll'];
const full = () => exec(`${M} return [${STATE.map((n) => `m.${n}`).join(', ')}, m.count(), m.get_node("Mover").position.x, m.get_node("Ball").position.y, m.rng.state, G.frames]`);

test('save / restore: コルーチン・Tween・物理・static 変数・乱数・user:// まで同じ状態に戻り、続きも同じになる', () => {
  start(['--frozen', '--fresh', ...FIXED]);
  ok(['input', 'key', 'Space', '--then-step', '30']);
  ok(['exec', 'get_tree().current_scene.set("note", "from exec")']);
  ok(['input', 'click_node', '/root/Main/Btn', '--then-step', '10']);
  ok(['clock', 'advance', '1d']);
  ok(['speed', '2x']);
  ok(['step', '37']);
  ok(['speed', '1x']);
  ok(['input', 'key', 'Space']); // 積んだだけで、まだ送っていない入力
  const s = json(['save', 'a']);
  assert.equal(s.clock, 77);
  const at = full();
  assert.equal(at[2], 1); assert.equal(at[3], 1); assert.equal(at[5], 'from exec');
  assert.ok(main('timer_hits', 'awaited').every((v) => v > 0));
  ok(['step', '50']);
  const later = full();
  assert.equal(later[2], 2);

  const r = json(['restore', 'a', '--strict']);
  assert.equal(r.exact, true);
  assert.equal(r.frame, 77);
  assert.equal(r.userData, 'restored');
  assert.deepEqual(full(), at);
  assert.equal(json(['state']).paused, true);
  ok(['step', '50']);
  assert.deepEqual(full(), later, '積んであった入力も含めて、続きが同じ');
  assert.equal(exec('FileAccess.get_file_as_string("user://save.txt")'), '2', 'user:// は、起動時の状態から作り直される（二重に数えない）');
  assert.match(exec(`${M} return m.today()`), /^2027-01-0[12]$/);

  assert.equal(json(['save', '--ls'])[0].name, 'a');
  fail(['save', 'a'], 'EXISTS', 7);
  ok(['save', 'a', '--force']); // 戻したあとの続きも、保存できる
  assert.equal(json(['restore', 'a']).exact, true);
  assert.deepEqual(full(), later);
  fail(['restore', 'none'], 'SAVE_NOT_FOUND', 2);
  fail(['save', '../x'], 'USAGE', 2);
  fail(['restore', 'a', '--no-exec'], 'EXEC_DISABLED', 4);
  assert.deepEqual(full(), later, '断ったときは、いまの実行を止めない');
});

test('restore: 凍結せずに起動して走らせた実行も戻せる。止まっていても、プロジェクトが変わっていれば知らせる', () => {
  start([...FIXED]);
  ok(['input', 'key', 'Space']);
  ok(['input', 'click_node', '/root/Main/Btn']);
  const s = json(['save', 'run']);
  assert.ok(s.clock > 0 && s.paused === false);
  ok(['stop']);
  const r = json(['restore', 'run']);
  assert.equal(r.exact, true);
  assert.equal(r.frame, s.clock);
  assert.equal(r.projectChanged, false);
  const f = path.join(A, 'later.gd');
  const orig = fs.readFileSync(f);
  fs.appendFileSync(f, '\n# 変更\n');
  try { assert.equal(json(['restore', 'run']).projectChanged, true); } finally { fs.writeFileSync(f, orig); }
  ok(['save', '--rm', 'run']);
  fail(['restore', 'run'], 'SAVE_NOT_FOUND', 2);
});

test('restore: 種や時計を固定していなければ、違いを隠さず、理由の候補と一緒に出す（--strict で exit 1）', () => {
  start(['--frozen']);
  ok(['step', '20']);
  ok(['save', 'loose', '--force']);
  const r = json(['restore', 'loose']);
  assert.equal(r.exact, false);
  const names = r.diff.changed.flatMap((c) => c.props.map((p) => p.name));
  assert.ok(names.includes('own_roll') && names.includes('made_at'));
  assert.ok(!names.includes('ticks') && !names.includes('timer_hits'), 'フレームの数え方は同じ');
  assert.deepEqual(r.hints.map((h) => h.code), ['RNG_OWN', 'WALL_CLOCK', 'TICKS', 'NETWORK']);
  assert.equal(godra(['restore', 'loose', '--strict']).code, 1);
});

test('rewind: N フレーム前に戻り、そこからの続きが同じになる。戻しすぎは断って、いまの実行を残す', () => {
  start(['--frozen', '--fresh', ...FIXED]);
  ok(['input', 'key', 'Space', '--then-step', '20']);
  ok(['exec', 'get_tree().current_scene.set("note", "at20")']);
  const at20 = full();
  ok(['step', '30']);
  const at50 = full();
  const r = json(['rewind', '30', '--verify']);
  assert.deepEqual([r.from, r.frame, r.exact], [50, 20, true]);
  assert.deepEqual(full(), at20);
  ok(['step', '30']);
  assert.deepEqual(full(), at50);
  assert.equal(json(['rewind', '500ms']).frame, 20);
  fail(['rewind', '21'], 'USAGE', 2);
  assert.equal(main('ticks')[0], 20);
  fail(['rewind', '0'], 'USAGE', 2);
});

test('保存・再生を断る場合: --realtime は再生できない。--data <dir> は実データに書くので既定で断る。--no-exec は引き継ぐ', () => {
  start(['--frozen', '--realtime']);
  fail(['save', 'rt'], 'NO_FIXED_FPS', 1);
  const dir = path.join(root, 'mydata');
  start(['--frozen', '--data', dir]);
  ok(['step', '5']);
  assert.match(json(['save', 'sh']).notes[0], /実データ/);
  fail(['restore', 'sh'], 'SHARED_DATA', 7);
  fail(['rewind', '2'], 'SHARED_DATA', 7);
  assert.equal(json(['restore', 'sh', '--allow-shared-data']).userData, 'untouched');
  start(['--frozen', '--no-exec', ...FIXED]);
  ok(['input', 'key', 'Space', '--then-step', '5']);
  ok(['save', 'ne']);
  assert.equal(json(['restore', 'ne']).exact, true);
  fail(['exec', '1'], 'EXEC_DISABLED', 4);
});

test('restore: 直接送る SubViewport への入力も、パスで引き直して再生する', () => {
  const o = { cwd: SV };
  start(['--frozen', '--rng-seed', '1'], o);
  ok(['input', 'click_node', '/root/Main/Orphan/Inner', '--then-step', '5'], o);
  ok(['input', 'drag', '100,100', '200,160', '--then-step', '10'], o);
  const inner = exec('get_tree().current_scene.inner', o);
  assert.equal(inner.orphan, 1);
  ok(['save', 's'], o);
  const r = json(['restore', 's'], o);
  assert.deepEqual([r.exact, r.skipped], [true, 0]);
  assert.deepEqual(exec('get_tree().current_scene.inner', o), inner);
  ok(['stop'], o);
});

// ---- ネットワーク ------------------------------------------------------------

const N = 'var n = get_tree().current_scene;';
// ENet のつなぎ合わせは実時間で進む（step のフレーム数だけでは決まらない）。固定のフレーム数で待たず、つながるまで step を足す（期限は負荷で延びる）
const stepUntilConnected = (frames, args = []) => {
  ok(['step', String(frames)]);
  const end = Date.now() + scaled(20_000);
  for (;;) {
    const r = json(['net', ...args]);
    if (r.status === 'connected' || Date.now() > end) return r;
    sleepSync(100);
    ok(['step', '10']);
  }
};
const C = ['--path', '/root/Net/C'];
const got = () => exec(`${N} return n.get_node("S").got`);
const send = (kind, n) => exec(`${N} n.get_node("S").got.clear(); return n.send("${kind}", ${n})`);

test('net: 接続の前に入れた遅延・欠落・遮断・切断が、ENet の接続に効く。接続のあとからは断る', () => {
  start(['--frozen', '--scene', 'res://net.tscn']);
  assert.equal(json(['net', 'set', '--latency', '200ms', ...C]).state, 'waiting');
  exec(`${N} return n.open()`);
  let r = stepUntilConnected(30, C);
  assert.deepEqual([r.state, r.status, r.peer, r.peers], ['wrapped', 'connected', 'ENetMultiplayerPeer', [1]]);
  let f = send('rel', 3);
  ok(['step', '40']);
  let g = got();
  assert.deepEqual(g.map((x) => x[1]), [0, 1, 2]);
  assert.ok(g[0][0] - f >= 12 && g[0][0] - f <= 20, `200ms = 12 フレーム以上遅れる: ${g[0][0] - f}`);
  json(['net', 'off', ...C]);
  f = send('rel', 1);
  ok(['step', '20']);
  assert.ok(got()[0][0] - f < 8, '遅延なし');

  json(['net', 'set', '--loss', '50%', ...C]);
  send('unrel', 40);
  ok(['step', '20']);
  const n1 = got().length;
  assert.ok(n1 > 5 && n1 < 35, `およそ半分が欠落: ${n1}`);
  send('rel', 10);
  ok(['step', '60']);
  assert.deepEqual(got().map((x) => x[1]), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], '届く保証のある送り方は、欠けず、順番も保つ');

  json(['net', 'off', ...C]);
  assert.equal(json(['net', 'cut', '--for', '500ms', ...C]).cut, true);
  f = send('rel', 2);
  ok(['step', '60']);
  g = got();
  assert.equal(g.length, 2);
  assert.ok(g[0][0] - f >= 30, `遮断が終わってから届く: ${g[0][0] - f}`);
  fail(['net', 'set', '--latency', '10ms', '--path', '/root/Net/S'], 'NET_TOO_LATE', 1);
  fail(['net', 'set', '--latency', '10ms', '--path', '/root/None'], 'NODE_NOT_FOUND', 1);
  fail(['net', 'set'], 'USAGE', 2);
  fail(['net', 'set', '--loss', '120%'], 'USAGE', 2);
  fail(['net', 'cut', '--latency', '1ms'], 'USAGE', 2);

  ok(['net', 'disconnect', ...C]);
  ok(['step', '20']);
  assert.deepEqual(exec(`${N} return [n.get_node("S").events, n.get_node("C").events]`), [['peer_connected', 'peer_disconnected'], ['peer_connected', 'server_disconnected']]);
  fail(['net', 'disconnect', ...C], 'NET_NOT_CONNECTED', 1);
});

test('start --net: 接続が成立したあとからでも、既定のマルチプレイヤーに遅延を入れられる', () => {
  start(['--frozen', '--net', '--scene', 'res://net.tscn']);
  // 既定のマルチプレイヤーをクライアントにして、サーバーは S の枝で動かす
  exec(`${N} var s := ENetMultiplayerPeer.new(); var port := 0
for i in 50:
	port = 40000 + randi() % 20000
	if s.create_server(port) == OK:
		break
n.get_node("S").multiplayer.multiplayer_peer = s
var c := ENetMultiplayerPeer.new()
c.create_client("127.0.0.1", port)
get_tree().get_multiplayer().multiplayer_peer = c`);
  assert.equal(stepUntilConnected(30).status, 'connected');
  const r = json(['net', 'set', '--latency', '100ms']);
  assert.deepEqual([r.state, r.latencyMs], ['wrapped', 100]);
});
