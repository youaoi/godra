// M27: CI（混んだ共有ランナー）で出た不具合と、0.3.0 のレビュー指摘の修正。すべて headless
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { Store, fit, page, render } from '../src/mcp/budget.js';
import { Journal } from '../src/mcp/journal.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIX = path.resolve('test/fixtures');
const preload = (name) => `--require=${JSON.stringify(path.join(FIX, 'ci-review', name))}`; // 遅い CI の瞬間を作る（子プロセスにも効く）
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m27-')));
const state = path.join(root, 'state');
const tmpdir = path.join(root, 'tmp'); // godra test の作業場所（godra-test-*）が作られるところ
const baseEnv = { ...process.env, GODRA_HOME: state, TMPDIR: tmpdir, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];

const DET = path.join(root, 'det');       // 決定性と net（determinism のフィクスチャ）
const SUITE = path.join(root, 'suite');   // godra test の中断（test-action のフィクスチャ）
const GAME = path.join(root, 'game');     // minimize（testkit のフィクスチャ）
const GUT = path.join(root, 'gut');       // unit（タイムスタンプつきの結果を書く GUT の代役）
const MCP = path.join(root, 'mcp');       // MCP（mcp-plus のフィクスチャ）

const godra = (args, { cwd = DET, env = {} } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 300_000, input: '' });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, opts) => {
  const r = godra(args, opts);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}${r.out}`);
  return r;
};
const json = (args, opts) => JSON.parse(ok([...args, '--json'], opts).out.split('\n').at(-1)).result;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// このテストの作業場所（root 以下）を引数に持つプロセス
const procs = () => spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(root));

// MCP サーバに、呼び出しを順番に 1 つずつ送る
function mcp(extraEnv = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: MCP, env: { ...baseEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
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
  return {
    call: (name, args = {}) => new Promise((resolve) => {
      const id = ++n;
      pending.set(id, (m) => resolve(m.result));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    }),
    close: () => child.stdin.end(),
  };
}

const copy = (from, to) => fs.cpSync(from, to, { recursive: true, filter: (p) => path.basename(p) !== '.godot' });

before(() => {
  fs.mkdirSync(tmpdir, { recursive: true });
  copy(path.join(FIX, 'determinism'), DET);
  copy(path.join(FIX, 'test-action', 'project'), SUITE);
  copy(path.join(FIX, 'test-action', 'scenarios', 'slow'), path.join(SUITE, 'scenarios'));
  fs.copyFileSync(path.join(SUITE, 'scenarios', 'slow.scenario.json'), path.join(SUITE, 'scenarios', 'slow2.scenario.json'));
  copy(path.join(FIX, 'testkit', 'game'), GAME);
  copy(path.join(FIX, 'ci-review', 'gut-timestamp'), GUT);
  copy(path.join(FIX, 'mcp-plus'), MCP);
  for (const d of [DET, SUITE, GAME, GUT, MCP]) {
    fs.writeFileSync(path.join(d, '.gitignore'), '.godot/\n*.uid\n');
    execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
  }
  for (const cwd of [DET, SUITE, GAME, MCP]) { ok(['start'], { cwd }); ok(['stop'], { cwd }); } // 最初の import
});
afterEach(() => { godra(['stop', '--all', '--force']); });
after(() => {
  godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- CI: 接続の遅れと決定性 ---------------------------------------------------

test('determinism: Godot の接続を受け付けるのが遅れても、凍結中の余分なフレームで結果がずれない', () => {
  const seq = path.join(root, 'seq.json');
  fs.writeFileSync(seq, JSON.stringify([{ kind: 'key', key: 'Space', at: '5f' }, { kind: 'click_node', path: '/root/Main/Btn', at: '20f' }]));
  const r = godra(['determinism', '--steps', seq, '--runs', '3', '--rng-seed', '42', '--clock', '2026-12-31T23:59:58', '--json'], { env: { NODE_OPTIONS: preload('slow-accept.cjs') } });
  assert.equal(r.code, 0, `${r.err}${r.out.slice(0, 2000)}`);
  assert.equal(JSON.parse(r.out).result.same, true);
});

// ---- CI: 中断したときの後始末 -------------------------------------------------

for (const role of ['start', '__supervise']) {
  test(`test --jobs 2: ${role} がセッションのフォルダを作る直前に中断（SIGINT）しても、作業場所もプロセスも残さない`, { skip: process.platform === 'win32' }, async () => {
    const mark = path.join(root, `mark-${role}`);
    fs.writeFileSync(mark, '');
    const env = { ...baseEnv, NODE_OPTIONS: preload('slow-mkdir.cjs'), SLOW_MKDIR_ROLE: role, SLOW_MKDIR_MARK: mark };
    const child = spawn(process.execPath, [BIN, 'test', 'scenarios', '--jobs', '2', '--artifacts', path.join(root, 'art-i')], { cwd: SUITE, env, stdio: 'ignore' });
    const closed = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    const stopped = () => fs.readFileSync(mark, 'utf8').split('\n').filter(Boolean).length;
    const deadline = Date.now() + 120_000;
    while (stopped() < 2 && Date.now() < deadline) await sleep(50);
    assert.equal(stopped(), 2, '2 つのジョブが、起動の途中で止まっている');
    child.kill('SIGINT');
    assert.equal(await closed, 130);
    await sleep(5000); // 止めていた時間（3 秒）より長く待つ（生き残りがいれば、ここで作業場所を作り直す）
    assert.deepEqual(fs.readdirSync(tmpdir).filter((x) => x.startsWith('godra-test-')), []);
    assert.deepEqual(procs(), []);
  });
}

// ---- CI: 起動の結果の読み書き ---------------------------------------------------

test('start: supervisor が結果を書いている途中を読まない（多数を同時に起動する）', async () => {
  const dirs = Array.from({ length: 8 }, (_, i) => path.join(root, `many${i}`));
  for (const d of dirs) {
    copy(path.join(FIX, 'counter'), d);
    execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
  }
  const env = { ...baseEnv, NODE_OPTIONS: preload('slow-write.cjs') };
  const results = await Promise.all(dirs.map((cwd) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'start', '--frozen'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, err: err.trim() }));
  })));
  assert.deepEqual(results, dirs.map(() => ({ code: 0, err: '' })));
  assert.equal(json(['ps']).length, dirs.length);
});

test('書きかけや壊れた last-exit.json があっても、NO_SESSION を返す', () => {
  ok(['start']);
  const id = json(['ps'])[0].id;
  ok(['stop']);
  fs.writeFileSync(path.join(state, 'sessions', id, 'last-exit.json'), '');
  const r = godra(['state']);
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /NO_SESSION/);
});

// ---- net: 遮断の解除 ----------------------------------------------------------

const N = 'var n = get_tree().current_scene;';
const C = ['--path', '/root/Net/C'];
const exec = (code) => json(['exec', code]).value;
const got = () => exec(`${N} return n.get_node("S").got`).map((x) => x[1]);
const send = (n) => exec(`${N} n.get_node("S").got.clear(); return n.send("rel", ${n})`);

test('net: 期間なしの cut で止めたものも、その後のものも、off や cut --for で届くようになる（順番も保つ）', () => {
  ok(['start', '--restart', '--frozen', '--scene', 'res://net.tscn']);
  ok(['net', 'set', '--latency', '50ms', ...C]);
  exec(`${N} return n.open()`);
  ok(['step', '30']);
  assert.equal(json(['net', ...C]).status, 'connected');

  assert.equal(json(['net', 'cut', ...C]).cut, true);
  send(3);
  ok(['step', '30']);
  assert.deepEqual(got(), [], '遮断中は届かない');
  assert.equal(json(['net', 'off', ...C]).cut, false);
  ok(['step', '10']);
  assert.deepEqual(got(), [0, 1, 2], '止めていたものが届く');
  send(2);
  ok(['step', '10']);
  assert.deepEqual(got(), [0, 1], '解除したあとのものも届く');

  // 期間なしの cut を、期間つきで上書きする
  ok(['net', 'cut', ...C]);
  send(2);
  ok(['step', '10']);
  assert.deepEqual(got(), []);
  ok(['net', 'cut', '--for', '200ms', ...C]);
  ok(['step', '6']);
  assert.deepEqual(got(), [], '新しい期間のあいだは届かない');
  ok(['step', '30']);
  assert.deepEqual(got(), [0, 1]);
});

// ---- minimize ----------------------------------------------------------------

test('minimize: 起動中のセッションがあるときは、そのログを消さずに断る', () => {
  const cwd = GAME;
  ok(['start', '--frozen'], { cwd });
  const id = json(['ps'], { cwd })[0].id;
  const log = path.join(state, 'sessions', id, 'godot.log');
  const before = fs.readFileSync(log, 'utf8');
  assert.ok(before.length > 0);
  const r = godra(['minimize', 'scenarios/fail.scenario.json', '-o', path.join(GAME, 'scenarios', 'x.scenario.json')], { cwd });
  assert.equal(r.code, 1);
  assert.match(r.err, /START_FAILED/);
  assert.ok(fs.existsSync(log), 'ログが残っている');
  assert.ok(fs.readFileSync(log, 'utf8').startsWith(before));
});

test('minimize: 別のフォルダに書くと相対パスの基準が変わるものは、実行する前に断る。相対パスが無ければ書ける', () => {
  const cwd = GAME;
  const dir = path.join(GAME, 'scenarios');
  const out = path.join(GAME, 'min', 'out.scenario.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify([{ kind: 'key', key: 'A' }]));
  const rel = path.join(dir, 'rel.scenario.json');
  for (const body of [
    { start: ['--frozen'], steps: [['input', 'seq', 'events.json'], ['expect', 'false']] },
    { start: ['--frozen'], steps: [['input', 'seq', './events.json'], ['expect', 'false']] },
    { start: ['--frozen', '--seed=../scenarios'], steps: [['expect', 'false']] },
  ]) {
    fs.writeFileSync(rel, JSON.stringify({ godra: 1, name: 'rel', ...body }));
    const r = godra(['minimize', rel, '-o', out], { cwd });
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /相対パス/);
    assert.ok(!fs.existsSync(out));
  }
  const r = godra(['minimize', 'scenarios/fail.scenario.json', '-o', out], { cwd });
  assert.equal(r.code, 0, r.err);
  assert.equal(godra(['run', out], { cwd }).code, 1, '書いた場所でも、同じように落ちる');
});

// ---- unit --------------------------------------------------------------------

test('unit: GUT の junit_xml_timestamp で、結果のファイル名に時刻が付いても読む', () => {
  const r = godra(['unit', '--dir', 'res://test', '--artifacts', path.join(root, 'art-u'), '--json'], { cwd: GUT });
  assert.equal(r.code, 1, r.err); // フィクスチャには、わざと落ちるテストが 1 つある
  const d = JSON.parse(r.out.split('\n').at(-1)).result;
  assert.deepEqual([d.total, d.passed, d.failed], [2, 1, 1]);
  assert.ok(fs.readdirSync(path.join(root, 'art-u', 'report')).every((f) => /^results_[\d.]+\.xml$/.test(f)), '代役は時刻つきの名前で書いている');
});

// ---- MCP: 出力の予算 -----------------------------------------------------------

// 切った結果を、godra_more と同じ読み方で、最後まで取り出す
function readAll(store, more) {
  const out = {};
  let next = { id: more.id, at: more.at, offset: 0 };
  while (next) {
    const r = page(store.get(next.id).value, { ...next, limit: 2000 });
    assert.equal(r.error, undefined);
    Object.assign(out, r.value);
    next = r.next;
  }
  return out;
}

test('budget: 配列も長い文字列も無い大きなオブジェクトも、上限内の有効な JSON にして、続きを godra_more で取れる', () => {
  const props = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`p${i}`, i]));
  for (const [value, at] of [[props, ''], [{ node: { path: '/root/Main', type: 'Node2D', props } }, '/node/props']]) {
    const store = new Store();
    const out = render(value, 2000, store);
    assert.ok(out.text.length <= 2000, `${out.text.length}`);
    const shown = JSON.parse(out.text);
    assert.ok(out.notice.truncated);
    const omitted = out.notice.omitted.find((o) => o.at === at);
    assert.equal(omitted.total, 3000);
    assert.equal(omitted.unit, 'キー');
    if (!at) assert.equal(Object.keys(shown).length, omitted.more.arguments.offset);
    else assert.deepEqual([shown.node.path, shown.node.type], ['/root/Main', 'Node2D']);
    assert.deepEqual(readAll(store, omitted.more.arguments), props, '全部読める');
  }
  // キーを減らしても収まらない形でも、壊れた JSON は返さない
  let deep = 'x'.repeat(190);
  for (let i = 0; i < 40; i++) deep = { [`k${'y'.repeat(30)}${i}`]: deep };
  assert.equal(fit(deep, 500), null);
  const store = new Store();
  const out = render(deep, 500, store);
  assert.ok(out.text.length <= 500);
  assert.doesNotThrow(() => JSON.parse(out.text));
  const all = page(store.get(out.notice.omitted[0].more.arguments.id).value, { ...out.notice.omitted[0].more.arguments, limit: 1e6 });
  assert.deepEqual(JSON.parse(all.text), deep, '全体は、JSON の文字列として読める');
});

// ---- MCP: シナリオの保存 --------------------------------------------------------

test('save_scenario: start の shareCache の相対パスは、保存先からの相対に直す', () => {
  const j = new Journal();
  j.add(j.ticket(), ['start', '--frozen', '--share-cache=../det'], { cwd: MCP, result: {} });
  j.add(j.ticket(), ['step', { pos: '1' }], { cwd: MCP, result: {} });
  const r = j.save({ cwd: MCP, name: 'cache', out: path.join('tests', 'deep', 'cache.scenario.json') });
  assert.deepEqual(r.scenario.start, ['--frozen', '--share-cache=../../../det']);
});

// ---- MCP: annotate の wireframe と speed の小数 ---------------------------------

test('MCP godra_annotate の wireframe: SVG の path を返し、画像としては添えない', async () => {
  const c = mcp();
  try {
    assert.notEqual((await c.call('godra_start', { frozen: true })).isError, true);
    const svg = path.join(MCP, 'wire.svg'); // プロジェクトの中（MCP のファイルを書く場所の検査: docs/features/mcp-plus.md §1.4）
    const r = await c.call('godra_annotate', { wireframe: svg });
    assert.notEqual(r.isError, true, r.content[0].text);
    assert.deepEqual(r.content.filter((x) => x.type === 'image'), []);
    assert.equal(JSON.parse(r.content[0].text).path, svg);
    assert.match(fs.readFileSync(svg, 'utf8'), /^<svg|^<\?xml/);
  } finally { c.close(); }
});

test('MCP godra_speed: scale は小数を受ける。整数の引数は、これまでどおり整数だけ', async () => {
  const c = mcp();
  try {
    assert.notEqual((await c.call('godra_start', { frozen: true })).isError, true);
    const r = await c.call('godra_speed', { scale: 0.5 });
    assert.notEqual(r.isError, true, r.content[0].text);
    assert.equal(JSON.parse(r.content[0].text).scale, 0.5);
    for (const [args, re] of [[{ scale: -0.5 }, /scale は 0 以上の数/], [{ scale: 0 }, /倍率が読めません/], [{ physicsTicks: 30.5 }, /physicsTicks は 0 以上の整数/]]) {
      const bad = await c.call('godra_speed', args);
      assert.equal(bad.isError, true, JSON.stringify(args));
      assert.match(bad.content[0].text, re);
    }
  } finally { c.close(); }
});
