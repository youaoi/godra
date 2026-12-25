// M23: テスト支援（unit / flaky / coverage / crashes / minimize）。すべて headless
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { junitToResults } from '../src/core/testkit-junit.js';
import { ddmin, observe, targetOf } from '../src/core/testkit-minimize.js';
import { parseFunctions, buildReport } from '../src/core/testkit-coverage.js';
import { collect, parseLog } from '../src/core/testkit-crashes.js';
import { analyze } from '../src/core/testkit-flaky.js';
import { decodeVariant, encodeVariant } from '../src/core/testkit-debugger.js';
import { bridgeBreakpoints } from '../src/core/testkit-covrun.js';
import { detectFrameworks, resDir } from '../src/core/testkit-unit.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIX = path.resolve('test/fixtures/testkit');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m23-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const GAME = path.join(root, 'game');
const GUT = path.join(root, 'gut');
const GDU = path.join(root, 'gdunit');
const BARE = path.join(root, 'bare');
const godra = (args, cwd = GAME, extra = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 600_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const json = (args, cwd, extra) => {
  const r = godra([...args, '--json'], cwd, extra);
  return { ...r, j: r.out ? JSON.parse(r.out.split('\n').at(-1)).result : undefined };
};

before(() => {
  for (const [name, dir] of [['game', GAME], ['gut', GUT], ['gdunit', GDU]]) fs.cpSync(path.join(FIX, name), dir, { recursive: true });
  fs.mkdirSync(BARE);
  fs.writeFileSync(path.join(BARE, 'project.godot'), 'config_version=5\n');
  for (const d of [GAME, GUT, GDU, BARE]) execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ------------------------------------------------------------ 純粋関数

test('junit: 失敗・スキップ・CDATA・実体参照を読む', () => {
  const r = junitToResults(`<?xml version="1.0"?><testsuites><testsuite name="s">
    <testcase name="a" classname="c" time="0.5"/>
    <testcase name="b" classname="c"><failure message="m &amp; n"><![CDATA[x < y]]></failure></testcase>
    <testcase name="d" classname="c"><skipped message="pending">later</skipped></testcase>
  </testsuite></testsuites>`);
  assert.deepEqual(r.map((x) => [x.name, x.ok, x.skipped]), [['c.a', true, false], ['c.b', false, false], ['c.d', true, true]]);
  assert.equal(r[0].durationMs, 500);
  assert.equal(r[1].error, 'm & n\nx < y');
  assert.throws(() => junitToResults('<html></html>'), /JUnit XML/);
});

test('ddmin: 必要な要素だけが残る。空でも落ちるなら空。上限で打ち切る', async () => {
  const all = Array.from({ length: 12 }, (_, i) => i);
  const r = await ddmin(all, async (s) => s.includes(3) && s.includes(9));
  assert.deepEqual(r, { items: [3, 9], complete: true });
  assert.deepEqual((await ddmin(all, async () => true)).items, []);
  let n = 0;
  const cut = await ddmin(all, async (s) => (++n > 3 ? null : s.includes(3)));
  assert.equal(cut.complete, false);
  assert.ok(cut.items.includes(3));
});

test('minimize の条件: step の失敗は argv とコードが同じものだけ', () => {
  const step = (argv, err) => ({ ok: false, code: 1, argv, err, out: '' });
  const obs = (s) => observe({ ok: false, start: null, steps: [s], stop: null }, '');
  const t = targetOf(obs(step(['expect', 'a'], 'godra: ASSERT_FAILED: x')));
  assert.equal(t.kind, 'step');
  assert.ok(t.test(obs(step(['expect', 'a'], 'godra: ASSERT_FAILED: y'))));
  assert.ok(!t.test(obs(step(['expect', 'b'], 'godra: ASSERT_FAILED: x'))));
  assert.ok(!t.test(obs(step(['expect', 'a'], 'godra: NOT_FROZEN: x'))));
  assert.equal(targetOf(obs(step(['step'], 'godra: DEAD: x'))).kind, 'crash');
  assert.equal(targetOf(observe({ ok: true, steps: [] }, '')), null);
});

test('関数の拾い出し: static・注釈・内部クラスは数え、複数行の文字列とコメントの中は数えない', () => {
  const src = ['func a():', '\tvar s := """', 'func no():', '"""', '# func no2():', 'static func b() -> void:', '@rpc("any_peer") func c(x):', 'class I:', "\tfunc d(): print('\"\"\"')", 'func e(): pass'].join('\n');
  assert.deepEqual(parseFunctions(src).map((f) => `${f.name}:${f.line}`), ['a:1', 'b:6', 'c:7', 'd:9', 'e:10']);
});

test('coverage の集計: 0 回の _init は「判定できない」で、率の分母に入れない', () => {
  const dir = path.join(root, 'cov');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'x.gd'), 'func _init():\n\tpass\nfunc f():\n\tpass\nfunc g():\n\tpass\n');
  const r = buildReport(dir, { functions: [['res://x.gd::4::X.f', 3], ['res://x.gd::0::@implicit_new', 1], ['res://x.gd::2::<anonymous lambda>(lambda)', 1]], scenes: [], scripts: [] });
  assert.deepEqual(r.functions, { total: 3, called: 1, notCalled: 1, unknown: 1, percent: 50 });
  assert.equal(r.scripts.items[0].functions[1].calls, 3);
  assert.equal(r.lines.supported, false);
});

test('ログと出来事の解析: 重複は 1 件、場所は GDScript の行、直前の入力がつく', () => {
  const log = ['SCRIPT ERROR: Boom', '          at: f (res://a.gd:3)', '          GDScript backtrace (most recent call first):', '              [0] f (res://a.gd:3)', '              [1] _dispatch (res://.godra_bridge/bridge.gd:1)', 'USER ERROR: pushed', '   at: push_error (core/variant/variant_utility.cpp:1)', '   GDScript backtrace (most recent call first):', '       [0] g (res://b.gd:7)'].join('\n');
  const p = parseLog(log);
  assert.deepEqual(p.map((e) => [e.kind, e.file, e.line, e.backtrace.length]), [['script_error', 'res://a.gd', 3, 1], ['error', 'res://b.gd', 7, 1]]);
  const events = [{ f: 1, in: 'key A down' }, { f: 2, err: { message: 'Boom', file: 'res://a.gd', line: 3, script: true, backtrace: [] } }, { f: 3, in: 'key B down' }];
  const got = collect({ source: 's', log, events });
  assert.equal(got.length, 2);
  assert.deepEqual(got[0].inputs, [{ frame: 1, input: 'key A down' }]);
  assert.equal(got[0].count, 1);
});

test('flaky の集計: 安定・フレーキー・毎回失敗と、失敗した step', () => {
  const run = (ok, ms) => ({ ok, durationMs: ms, steps: [{ position: 1, argv: ['expect', 'x'], ok, code: ok ? 0 : 1, durationMs: ms, err: ok ? '' : 'godra: ASSERT_FAILED: t=1.5' }], failedStep: ok ? null : { position: 1, argv: ['expect', 'x'], code: 1, err: 'godra: ASSERT_FAILED: t=1.5' } });
  const a = analyze('n', 'f', [run(true, 10), run(false, 30), run(true, 20), run(false, 40)]);
  assert.equal(a.verdict, 'flaky');
  assert.equal(a.failureRate, 0.5);
  assert.equal(a.failures[0].count, 2);
  assert.deepEqual([a.durationMs.min, a.durationMs.median, a.durationMs.max], [10, 25, 40]);
  assert.equal(analyze('n', 'f', [run(true, 1)]).verdict, 'stable');
  assert.equal(analyze('n', 'f', [run(false, 1)]).verdict, 'failing');
});

test('デバッガの Variant と、bridge.gd の止める行', () => {
  const v = ['profiler:servers', 1, [true, [16384, false]], 'あ', 0.5];
  assert.deepEqual(decodeVariant(encodeVariant(v)).value, v);
  const src = fs.readFileSync('bridge/bridge.gd', 'utf8').split('\n');
  const lines = bridgeBreakpoints().map((b) => src[Number(b.split(':').at(-1)) - 1].trim());
  assert.match(lines[0], /GODRA_URL/);
  assert.equal(lines[1], 'get_tree().quit()');
  assert.ok(lines[2]);
});

// ------------------------------------------------------------ unit

test('unit: アドオンが無ければ、入れ方の手がかりつきで失敗。--dir はプロジェクトの外を指せない', () => {
  const r = godra(['unit'], BARE);
  assert.equal(r.code, 2, r.out);
  assert.match(r.err, /NO_TEST_FRAMEWORK/);
  assert.match(r.err, /addons\/gut/);
  assert.equal(godra(['unit', '--framework', 'gdunit4'], GUT).code, 2);
  assert.deepEqual(detectFrameworks(GDU), ['gdunit4']);
  assert.throws(() => resDir('res://../x'), /res:\/\//);
  assert.throws(() => resDir('/tmp'), /res:\/\//);
});

for (const [name, dir, framework] of [['GUT', () => GUT, 'gut'], ['gdUnit4', () => GDU, 'gdunit4']]) {
  test(`unit: ${name}（代役のランナー）の結果を godra の形と JUnit にそろえる`, () => {
    const junit = path.join(root, `${framework}.xml`);
    const r = json(['unit', '--junit', junit], dir());
    assert.equal(r.code, 1, r.err);
    assert.equal(r.j.framework, framework);
    assert.deepEqual([r.j.total, r.j.passed, r.j.failed], [2, 1, 1]);
    assert.match(r.j.results.find((x) => !x.ok).error, /2 \* 2 は 5 ではありません <&>/);
    assert.match(fs.readFileSync(junit, 'utf8'), /<testsuite name="godra-unit-\w+" tests="2" failures="1"/);
  });
}

test('unit: 読めないテストファイルがあれば、残りが成功でも失敗', () => {
  const bad = path.join(GUT, 'test', 'test_syntax.gd');
  fs.writeFileSync(bad, 'extends RefCounted\nfunc test_x(:\n');
  try {
    const r = json(['unit'], GUT);
    assert.equal(r.code, 1, r.err);
    assert.ok(r.j.parseErrors.length >= 1);
    assert.ok(r.j.results.some((x) => x.name === '読み込みエラー'));
  } finally {
    fs.rmSync(bad);
  }
});

// 本物のアドオンがあるときだけ（入れない・ダウンロードしない）。GODRA_TEST_GUT_DIR / GODRA_TEST_GDUNIT4_DIR に addons/<名前> のフォルダを指定する
for (const [name, from, sub, dir, source] of [
  ['GUT', process.env.GODRA_TEST_GUT_DIR, 'gut', 'real-gut', 'extends GutTest\nfunc test_ok():\n\tassert_eq(1, 1)\nfunc test_ng():\n\tassert_eq(1, 2)\n'],
  ['gdUnit4', process.env.GODRA_TEST_GDUNIT4_DIR, 'gdUnit4', 'real-gdunit', 'extends GdUnitTestSuite\nfunc test_ok() -> void:\n\tassert_int(1).is_equal(1)\nfunc test_ng() -> void:\n\tassert_int(1).is_equal(2)\n'],
]) {
  test(`unit: 本物の ${name}`, { skip: from ? false : '本物のアドオンの指定がありません' }, () => {
    const p = path.join(root, dir);
    fs.mkdirSync(path.join(p, 'test'), { recursive: true });
    fs.writeFileSync(path.join(p, 'project.godot'), 'config_version=5\n');
    fs.cpSync(from, path.join(p, 'addons', sub), { recursive: true });
    fs.writeFileSync(path.join(p, 'test', 'test_real.gd'), source);
    const r = json(['unit'], p);
    assert.equal(r.code, 1, r.err);
    assert.deepEqual([r.j.passed, r.j.failed], [1, 1]);
  });
}

// ------------------------------------------------------------ flaky

test('flaky: 3 回に 1 回落ちるシナリオの失敗率と step。安定したものは stable', () => {
  const r = json(['flaky', 'scenarios/flaky.scenario.json', 'scenarios/ok.scenario.json', '--runs', '3']);
  assert.equal(r.code, 1, r.err);
  const [f, ok] = ['flaky', 'ok'].map((n) => r.j.scenarios.find((s) => s.name === n));
  assert.deepEqual([f.verdict, f.runs, f.failed], ['flaky', 3, 1]);
  assert.equal(f.failures[0].step, 2);
  assert.match(f.failures[0].message, /ASSERT_FAILED/);
  assert.equal(ok.verdict, 'stable');
  assert.ok(ok.durationMs.median > 0);
  // --no-exec では exec の step は実行しない
  const n = json(['flaky', 'scenarios/flaky.scenario.json', '--runs', '2', '--no-exec']);
  assert.equal(n.j.scenarios[0].verdict, 'failing');
});

// ------------------------------------------------------------ coverage

const fnOf = (j, script, name) => j.scripts.items.find((s) => s.path === script).functions.find((f) => f.name === name);

test('coverage run: シーン・スクリプト・関数の呼び出し回数', () => {
  const r = json(['coverage', 'run', 'scenarios/ok.scenario.json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.j.scenarios[0].ok, true);
  assert.equal(fnOf(r.j, 'res://main.gd', '_input').calls, 4); // A と S の押す・離す
  assert.equal(fnOf(r.j, 'res://main.gd', '_gain').calls, 1);
  assert.equal(fnOf(r.j, 'res://store.gd', 'add').calls, 1);
  assert.equal(fnOf(r.j, 'res://main.gd', 'never_called').status, 'not_called');
  assert.equal(fnOf(r.j, 'res://store.gd', '_enter_tree').status, 'unknown'); // ブリッジより前に呼ばれる autoload
  assert.equal(r.j.scripts.items.find((s) => s.path === 'res://unused.gd').loaded, false);
  assert.deepEqual(r.j.scenes.items.map((s) => [s.path, s.instantiated]), [['res://enemy.tscn', true], ['res://main.tscn', true], ['res://unused.tscn', false]]);
  assert.equal(r.j.lines.supported, false);
  assert.equal(godra(['ps']).out, '(no sessions)');
});

test('coverage start → report → stop: 途中の回数と、止めたあとの確定', () => {
  assert.equal(godra(['coverage', 'report'], BARE).code, 3);
  const s = godra(['coverage', 'start', '--frozen']);
  assert.equal(s.code, 0, s.err);
  assert.equal(godra(['coverage', 'start']).code, 7);
  assert.equal(godra(['coverage', 'start', '--restart', '--frozen']).code, 0); // 受け側ごと入れ替える
  assert.equal(godra(['input', 'key', 'A', '--then-step', '3']).code, 0);
  const a = json(['coverage', 'report']);
  assert.equal(fnOf(a.j, 'res://main.gd', '_gain').calls, 1);
  assert.equal(fnOf(a.j, 'res://main.gd', '_spawn').calls, 0);
  assert.equal(godra(['input', 'key', 'S', '--then-step', '3']).code, 0);
  const b = json(['coverage', 'stop']);
  assert.equal(b.code, 0, b.err);
  assert.equal(fnOf(b.j, 'res://main.gd', '_spawn').calls, 1);
  assert.equal(fnOf(b.j, 'res://enemy.gd', '_think').calls, 1);
  assert.deepEqual(b.j.warnings, []);
  assert.equal(godra(['ps']).out, '(no sessions)');
});

// ------------------------------------------------------------ crashes

test('crashes: スクリプトエラーとクラッシュを、直前の入力つきで', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  godra(['input', 'key', 'A', '--then-step', '3']);
  godra(['input', 'key', 'E', '--then-step', '3']);
  const e = json(['crashes']);
  assert.equal(e.code, 0, e.err);
  assert.equal(e.j.inputsRecorded, true);
  const se = e.j.entries.find((x) => x.kind === 'script_error');
  assert.match(se.message, /Out of bounds/);
  assert.match(se.location, /^res:\/\/main\.gd:\d+$/);
  assert.deepEqual(se.inputs.map((i) => i.input), ['key A down', 'key A up', 'key E down']);
  assert.equal(godra(['crashes', '--fail']).code, 1);
  godra(['input', 'key', 'M', '--then-step', '3']);
  assert.notEqual(godra(['input', 'key', 'C', '--then-step', '3']).code, 0);
  const c = json(['crashes']);
  const crash = c.j.entries.find((x) => x.kind === 'crash');
  assert.match(crash.location, /^res:\/\/main\.gd:\d+$/);
  assert.equal(crash.inputs.at(-1).input, 'key C down');
  assert.equal(c.j.entries.filter((x) => x.message === 'testkit crash').length, 1);
  // ログのファイルを直接読むこともできる
  assert.ok(json(['crashes', crash.source]).j.byKind.crash >= 1);
});

test('crashes: ハングは場所と直前の入力つき', () => {
  assert.equal(godra(['start', '--frozen', '--hang-after', '3s']).code, 0);
  godra(['input', 'key', 'A', '--then-step', '2']);
  assert.notEqual(godra(['input', 'key', 'H', '--then-step', '2']).code, 0);
  const r = json(['crashes']);
  const hang = r.j.entries.find((x) => x.kind === 'hang');
  assert.match(hang.location, /^res:\/\/main\.gd:\d+$/);
  assert.equal(hang.inputs.at(-1).input, 'key H down');
  assert.equal(r.j.byKind.crash, undefined);
});

test('crashes: --data <dir> のときは、そのフォルダにも出来事を書かない', () => {
  const data = path.join(root, 'userdata');
  assert.equal(godra(['start', '--data', data, '--fresh']).code, 0);
  assert.equal(json(['crashes']).j.inputsRecorded, false);
});

// ------------------------------------------------------------ minimize

const argvs = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).steps.map((s) => s.join(' '));

test('minimize: 表明の失敗を、最小の 2 step に縮める', () => {
  const r = json(['minimize', 'scenarios/fail.scenario.json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.j.target.kind, 'step');
  assert.deepEqual([r.j.before, r.j.after, r.j.complete], [7, 2, true]);
  assert.deepEqual(argvs(r.j.out), ['input key A --then-step 3', 'expect get_tree().current_scene.score == 0']);
  assert.equal(godra(['run', r.j.out]).code, 1);
  assert.equal(godra(['minimize', 'scenarios/fail.scenario.json']).code, 7); // 出力先があれば、上書きしない
  assert.deepEqual(fs.readdirSync(path.join(GAME, 'scenarios')).filter((f) => f.startsWith('.')), []);
});

test('minimize: クラッシュと、スクリプトエラー', () => {
  const c = json(['minimize', 'scenarios/crash.scenario.json']);
  assert.equal(c.code, 0, c.err);
  assert.equal(c.j.target.kind, 'crash');
  assert.deepEqual(argvs(c.j.out), ['input key M --then-step 3', 'input key C --then-step 3']);
  const s = json(['minimize', 'scenarios/scripterror.scenario.json', '--script-error']);
  assert.equal(s.code, 0, s.err);
  assert.deepEqual(argvs(s.j.out), ['input key E --then-step 3']);
  const ok = godra(['minimize', 'scenarios/ok.scenario.json']);
  assert.equal(ok.code, 1);
  assert.match(ok.err, /NOT_FAILING/);
});

// ------------------------------------------------------------ MCP

test('MCP: シナリオを流す tool は、許可したときだけ公開する', () => {
  const list = (extra) => {
    const r = spawnSync(process.execPath, [BIN, 'mcp'], { cwd: GAME, env: { ...env, ...extra }, encoding: 'utf8', input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`, timeout: 30_000 });
    return JSON.parse(r.stdout.trim()).result.tools.map((t) => t.name);
  };
  const off = list({});
  for (const n of ['godra_crashes', 'godra_coverage_start', 'godra_coverage_report']) assert.ok(off.includes(n), n);
  for (const n of ['godra_unit', 'godra_flaky', 'godra_minimize', 'godra_coverage_run']) assert.ok(!off.includes(n), n); // godra_unit は、プロジェクトの GDScript を動かすので exec（m51 S9）
  const on = list({ GODRA_MCP_ALLOW_EXEC: '1' });
  for (const n of ['godra_unit', 'godra_minimize']) assert.ok(on.includes(n), n);
});
