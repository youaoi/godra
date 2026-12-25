// M40: MCP と権限の監査の指摘 — ファイルを書くパスの検査（S5）、シナリオの --no-exec の事前拒否と許可リスト（S7）、
// サンドボックスの起動系の統一（S8）、権限の分類（D3）、bundle の引数（C10）、resources の継承キー（C3）
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m40-')));
const state = path.join(root, 'state');
const A = path.join(root, 'a'); // mcp-plus のフィクスチャ（読むだけ）の複製
const DX = path.join(root, 'dx'); // プラグインのあるフィクスチャの複製
// tmp の外（一時フォルダでも、プロジェクトでも、成果物のフォルダでもない）。書かれていないことを確かめるだけで、作らない
const OUTSIDE = path.join(os.homedir(), '.godra-m40-must-not-exist');

for (const k of Object.keys(process.env)) if (k.startsWith('GODRA_') && k !== 'GODRA_GODOT') delete process.env[k];
process.env.GODRA_HOME = state;
process.env.NO_COLOR = '1';
const baseEnv = { ...process.env };

const godra = (args, { cwd = A, env = {} } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 300_000, input: '' });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};

const clients = new Set();
function mcp(extraEnv = {}, cwd = A) {
  const env = { ...baseEnv, ...extraEnv };
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  child.on('close', (code) => { for (const p of pending.values()) p.reject(new Error(`MCP サーバが終了しました（exit ${code}）`)); });
  child.stdin.on('error', () => {});
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(m.id)?.resolve(m);
      pending.delete(m.id);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++n;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const raw = (name, args = {}) => rpc('tools/call', { name, arguments: { cwd, ...args } }).then((m) => m.result);
  const c = {
    rpc, raw,
    ok: async (name, args) => { const r = await raw(name, args); assert.ok(!r.isError, `${name}: ${r.content[0].text}`); return JSON.parse(r.content[0].text); },
    err: async (name, args) => { const r = await raw(name, args); assert.equal(r.isError, true, `${name}: ${r.content[0].text}`); return r.content[0].text; },
    tools: async () => Object.fromEntries((await rpc('tools/list', {})).result.tools.map((t) => [t.name, t])),
    close: () => { clients.delete(c); child.stdin.end(); },
  };
  clients.add(c);
  return c;
}

// 環境変数を一時的に変えて、同じプロセスの中で権限の判定などを確かめる
function withEnv(env, fn) {
  const old = {};
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

before(() => {
  fs.cpSync(path.resolve('test/fixtures/mcp-plus'), A, { recursive: true });
  fs.cpSync(path.resolve('test/fixtures/dx'), DX, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  for (const d of [A, DX]) { assert.equal(godra(['start'], { cwd: d }).code, 0); godra(['stop'], { cwd: d }); } // 最初の import
});
afterEach(() => {
  for (const c of [...clients]) c.close();
  godra(['stop', '--all', '--force']);
});
after(() => {
  godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(fs.existsSync(OUTSIDE), false, '制限の外には、何も作られていない');
});

const { TOOLS } = await import('../src/mcp/server.js');
const guard = await import('../src/mcp/pathguard.js');
const sg = await import('../src/mcp/scenario-guard.js');
const { noExecProblem, loadScenario } = await import('../src/core/scenario.js');
const { denied, visible } = await import('../src/core/mcpperm.js');

// ---------------------------------------------------------------- S5: ファイルを書くパス

test('S5: 書いてよい場所は、プロジェクトの中・一時フォルダ・成果物のフォルダ。外・状態フォルダ・.git などは断る', () => {
  const wp = (file, o = {}) => guard.writeProblem(file, { dir: A, ...o });
  assert.equal(wp('out/x.png'), null, 'プロジェクトの中（相対）');
  assert.equal(wp(path.join(A, 'x.zip')), null);
  assert.equal(wp(path.join(os.tmpdir(), 'x.zip')), null, '一時フォルダ');
  assert.equal(wp('/tmp/x.zip'), null);
  assert.equal(wp(path.join(state, 'sessions', 'abcd1234', 'shots', 'a.png')), null, '成果物のフォルダ');
  // 外
  for (const file of [path.join(OUTSIDE, 'x.zip'), '/etc/passwd', path.join(os.homedir(), '.zshrc'), '../../../../../../etc/x']) {
    const m = wp(file);
    assert.match(m, /書き出してよい場所の外/, file);
    assert.match(m, /GODRA_MCP_ALLOW_PATHS/); // 緩め方
    assert.match(m, /GODRA_MCP_UNRESTRICTED_PATHS/);
  }
  // 状態フォルダの設定・トークン・exec.log（一時フォルダの中にあっても守る）
  for (const f of ['config.json', 'egg-token', 'sessions/abcd1234/exec.log', 'snapshots/x.json']) assert.match(wp(path.join(state, f)), /状態フォルダの中/, f);
  // プロジェクトの中でも、壊してはいけないもの
  for (const f of ['.git/hooks/pre-commit', 'project.godot', 'godra.toml', 'override.cfg']) assert.match(wp(path.join(A, f)), /\.git \/ project\.godot/, f);
});

test('S5: symlink は解決した実体で比べる（既存・まだ無いファイル・先が無い symlink・親の symlink）', () => {
  const link = (name, target) => { const p = path.join(A, name); fs.rmSync(p, { recursive: true, force: true }); fs.symlinkSync(target, p); return p; };
  const wp = (file) => guard.writeProblem(file, { dir: A });
  const outside = fs.mkdtempSync(path.join(os.homedir(), '.godra-m40-link-'));
  try {
    // ここは、tmp の外の実体を指す symlink（プロジェクトの中に置いても、外に出る）
    const dir = link('m40-dirlink', outside);
    assert.match(wp(path.join(dir, 'new.png')), /書き出してよい場所の外/, '親が symlink');
    const file = link('m40-filelink', path.join(outside, 'target.png'));
    assert.match(wp(file), /書き出してよい場所の外/, '先がまだ無い symlink');
    fs.writeFileSync(path.join(outside, 'real.png'), 'x');
    const real = link('m40-reallink', path.join(outside, 'real.png'));
    assert.match(wp(real), /書き出してよい場所の外/, '先がある symlink');
    // 内側を指す symlink は通す
    fs.mkdirSync(path.join(A, 'inner'), { recursive: true });
    const ok = link('m40-inlink', path.join(A, 'inner'));
    assert.equal(wp(path.join(ok, 'a.png')), null);
    // プロジェクトの中の symlink で、状態フォルダの config.json を指すものも断る
    const cfg = link('m40-cfglink', path.join(state, 'config.json'));
    assert.match(wp(cfg), /状態フォルダの中/);
  } finally {
    for (const n of ['m40-dirlink', 'm40-filelink', 'm40-reallink', 'm40-inlink', 'm40-cfglink']) fs.rmSync(path.join(A, n), { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('S5: 緩め方 — ALLOW_PATHS で場所を足す、UNRESTRICTED_PATHS ですべて外す。exec の権限は、状態フォルダだけ守る', () => {
  const f = path.join(OUTSIDE, 'x.zip');
  assert.match(guard.writeProblem(f, { dir: A }), /書き出してよい場所の外/);
  withEnv({ GODRA_MCP_ALLOW_PATHS: `/nonexistent-a:${OUTSIDE}` }, () => assert.equal(guard.writeProblem(f, { dir: A }), null));
  withEnv({ GODRA_MCP_ALLOW_PATHS: `${OUTSIDE}` }, () => assert.match(guard.writeProblem('/etc/x', { dir: A }), /書き出してよい場所の外/, '足した場所だけ'));
  withEnv({ GODRA_MCP_UNRESTRICTED_PATHS: '1' }, () => {
    assert.equal(guard.writeProblem(f, { dir: A }), null);
    assert.equal(guard.writeProblem(path.join(state, 'config.json'), { dir: A }), null, '全面的に外す');
  });
  // exec の権限（サンドボックスなし）は、任意の GDScript でどこにでも書けるので、場所の検査はしない。状態フォルダだけは、どの権限でも守る
  withEnv({ GODRA_MCP_PERMISSION: 'exec' }, () => {
    assert.equal(guard.writeProblem(f, { dir: A }), null);
    assert.match(guard.writeProblem(path.join(state, 'config.json'), { dir: A }), /状態フォルダの中/);
  });
  // サンドボックスの exec は、input と同じ（任意の GDScript は無いので）
  withEnv({ GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' }, () => assert.match(guard.writeProblem(f, { dir: A }), /書き出してよい場所の外/));
  // godra.toml では緩められない（mcp.* はプロジェクトの設定ではない）
  fs.writeFileSync(path.join(A, 'godra.toml'), `[mcp]\nunrestrictedPaths = true\n`);
  try { assert.match(guard.writeProblem(f, { dir: A }), /書き出してよい場所の外/); } finally { fs.rmSync(path.join(A, 'godra.toml'), { force: true }); }
});

test('S5: ブリッジが返したパスは、成果物のフォルダの中のものだけ読む', () => {
  const shots = path.join(state, 'sessions', 'abcd1234', 'shots');
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(shots, 'a.png'), 'x');
  assert.equal(guard.isArtifactFile(path.join(shots, 'a.png')), true);
  assert.equal(guard.isArtifactFile(path.join(shots, 'nope.png')), true, 'まだ無くても、場所が成果物のフォルダなら（読む側が、無ければ失敗する）');
  for (const f of [path.join(state, 'config.json'), '/etc/passwd', path.join(A, 'project.godot'), path.join(shots, '..', '..', '..', 'config.json')]) assert.equal(guard.isArtifactFile(f), false, f);
  fs.symlinkSync('/etc/hosts', path.join(shots, 'evil.png'));
  assert.equal(guard.isArtifactFile(path.join(shots, 'evil.png')), false, '外を指す symlink');
});

test('S5: ファイルを書く引数は、すべて検査の表にある（足し忘れを、引数の名前から見つける）', () => {
  const pathLike = /^(out|o|file|files|dir|path|paths|artifacts|wireframe|diffOut|compare|seed|shareCache|cwds?|sdk|target)$/i;
  const missing = [];
  for (const [name, t] of Object.entries(TOOLS)) {
    for (const k of Object.keys(t.props)) {
      if (!pathLike.test(k)) continue;
      const known = Object.hasOwn(guard.WRITE_PROPS[name] ?? {}, k) || Object.hasOwn(guard.NOT_WRITE_PROPS[name] ?? {}, k);
      if (!known) missing.push(`${name}.${k}`);
    }
  }
  assert.deepEqual(missing, [], '引数が、WRITE_PROPS（書く）か NOT_WRITE_PROPS（書かない。理由つき）に載っていません');
  // 表にあるのに、tool に無い引数（名前の変更に追いつけていない）
  for (const [table, label] of [[guard.WRITE_PROPS, 'WRITE_PROPS'], [guard.NOT_WRITE_PROPS, 'NOT_WRITE_PROPS']]) {
    for (const [name, props] of Object.entries(table)) {
      assert.ok(TOOLS[name], `${label}: ${name} という tool がありません`);
      for (const k of Object.keys(props)) assert.ok(Object.hasOwn(TOOLS[name].props, k), `${label}: ${name}.${k} という引数がありません`);
    }
  }
});

test('S5: MCP の入口で断る（どの tool も、Godot を動かす前に。外の場所には何も作られない）', async () => {
  const c = mcp();
  await c.ok('godra_start', { frozen: true }); // annotate の wireframe は、セッションが要る
  const out = (n) => path.join(OUTSIDE, n);
  const cases = [
    ['godra_bundle', { out: out('b.zip') }], ['godra_monkey', { out: out('m.json') }], ['godra_film', { out: out('f.gif') }], ['godra_matrix', { out: out('mx') }],
    ['godra_annotate', { wireframe: out('w.svg') }], ['godra_record', { action: 'stop', out: out('r.scenario.json'), force: true }],
    ['godra_demo', { file: 'x.scenario.json', out: out('d.gif') }], ['godra_store', { file: 'x.scenario.json', out: out('s') }],
    ['godra_shot', { compare: out('base.png'), update: true }], ['godra_shot', { compare: 'base.png', diffOut: out('diff.png') }],
    ['godra_run', { file: 'x.scenario.json', artifacts: out('art') }],
    ['godra_bundle', { out: '/etc/godra-m40.zip' }], ['godra_bundle', { out: path.join(state, 'config.json') }],
  ];
  for (const [name, args] of cases) {
    const text = await c.err(name, args);
    assert.match(text, /書き出してよい場所の外|状態フォルダの中|プロジェクトの中のパス/, `${name} ${JSON.stringify(args)}: ${text}`);
  }
  // 通常の使い方は、阻害しない: プロジェクトの中・一時フォルダ。同じ out で何度も書き直せる（上書き）
  const tmpOut = path.join(root, 'wire.svg');
  for (const o of [path.join(A, 'wire.svg'), 'wire.svg', tmpOut]) {
    await c.ok('godra_annotate', { wireframe: o });
    await c.ok('godra_annotate', { wireframe: o });
  }
  assert.ok(fs.existsSync(path.join(A, 'wire.svg')) && fs.existsSync(tmpOut));
  // 緩めると通る
  const loose = mcp({ GODRA_MCP_ALLOW_PATHS: root });
  await loose.ok('godra_annotate', { wireframe: path.join(root, 'sub-wire.svg') });
  assert.ok(fs.existsSync(path.join(root, 'sub-wire.svg')));
});

test('S5: tools/list は、read の権限では、ファイルを書く引数を出さない（shot の update / diffOut、annotate の wireframe）', async () => {
  const t = await mcp({ GODRA_MCP_PERMISSION: 'read' }).tools();
  assert.ok(t.godra_shot && !('update' in t.godra_shot.inputSchema.properties) && !('diffOut' in t.godra_shot.inputSchema.properties));
  assert.ok(t.godra_annotate && !('wireframe' in t.godra_annotate.inputSchema.properties));
});

// ---------------------------------------------------------------- C10 bundle

test('C10: godra_bundle は out を --o=… で渡す（- で始まる名前でも、パースに失敗しない）', async () => {
  assert.deepEqual(TOOLS.godra_bundle.argv({ out: '-bug.zip' }), ['bundle', '--o=-bug.zip']);
  const c = mcp();
  const r = await c.ok('godra_bundle', { out: '-bug.zip' });
  assert.ok(fs.existsSync(path.join(A, '-bug.zip')), JSON.stringify(r));
});

// ---------------------------------------------------------------- C3 resources

test('C3: resources は、toString / constructor / __proto__ を種類として扱わない（NOT_FOUND）', async () => {
  const { readResource } = await import('../src/mcp/resources.js');
  for (const kind of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    await assert.rejects(readResource(`godra://session/abcdef01/${kind}`), (e) => e.rpc === -32002 && /リソースがありません/.test(e.message), kind);
  }
  await assert.rejects(readResource('godra://session/abcdef01/shots/..%2Fconfig.json'), /リソースがありません|URI|未知/);
});

// ---------------------------------------------------------------- S7

test('S7-1: --no-exec の事前拒否は、call / emit / reload / hook / plugin call / expect <式> / wait_for --expr も含む', () => {
  const sc = (...steps) => ({ start: [], steps: steps.map((argv) => ({ argv })) });
  for (const argv of [
    ['exec', 'x'], ['unit'], ['call', '/root/A', 'm'], ['emit', '/root/A', 's'], ['reload'], ['reload', 'res://a.gd'], ['hook', 'mine'], ['plugin', 'call', 'p', 'c'],
    ['expect', '1 == 1'], ['expect', '--timeout', '2s', '1 == 1'], ['expect', 'node'], ['plugin', '--arg=1', '--', 'call', 'p', 'c'], ['wait_for', '--expr', 'true'], ['wait_for', '--expr=true', '--timeout', '1s'], ['step', '--until', 'true'], ['step', '--report=1'],
  ]) assert.match(noExecProblem(sc(argv)) ?? '', /任意のコードを実行する step/, argv.join(' '));
  for (const argv of [
    ['expect', 'node', '/root/A', '--exists'], ['plugin', 'ls'], ['plugin'], ['hook'], ['wait_for', '--node', '/root/A', '--exists'], ['input', 'key', 'a'], ['state'],
    ['step', '5'],
    ['expect', '--prop=presses', '--eq=1', '--', 'node', '/root/Main'], // MCP が記録する形（フラグが先、位置引数が -- の後ろ）
    ['expect', '--timeout', '2s', 'node', '/root/Main', '--exists'], ['plugin', '--', 'ls'],
  ]) assert.equal(noExecProblem(sc(argv)), null, argv.join(' '));
});

test('S7-1: run --no-exec は、exec 系の step があれば、起動する前に断る（セッションを作らない）', async () => {
  const file = path.join(A, 'pre.scenario.json');
  for (const step of [['call', '/root/Main', 'x'], ['emit', '/root/Main', 'pressed'], ['reload'], ['hook', 'h'], ['plugin', 'call', 'a', 'b'], ['expect', 'true'], ['wait_for', '--expr', 'true']]) {
    fs.writeFileSync(file, JSON.stringify({ godra: 1, start: ['--frozen'], steps: [['state'], step] }));
    const r = godra(['run', '--no-exec', '--json', file]);
    assert.notEqual(r.code, 0, step.join(' '));
    assert.match(r.out + r.err, /任意のコードを実行する step/, step.join(' '));
    assert.doesNotMatch(r.out + r.err, /"index":0/, '最初の step（state）も動いていない');
    assert.equal(godra(['ps', '--json']).out.includes('"id"'), false, 'セッションが作られていない');
  }
  fs.rmSync(file, { force: true });
});

test('S7-2: MCP の input 以下で走らせるシナリオは、step のコマンドが許可リスト。exec の権限なら通る', async () => {
  const ok = (argv, dir = A) => sg.restrictedStepProblem(argv, { dir });
  // 普通のシナリオで使うもの
  for (const argv of [
    ['start', '--seed', 'seed', '--frozen'], ['expect', '--prop=presses', '--eq=1', '--', 'node', '/root/Main'], ['start', '--data', 'isolated'], ['start', '--data=isolated'], ['stop'], ['input', 'click_node', '/root/Main/Btn', '--then-step', '3'], ['input', 'key', 'jump'],
    ['expect', 'node', '/root/Main', '--exists'], ['wait_for', '--node', '/root/Main/Btn', '--visible', '--timeout', '3s'], ['press', '遊ぶ'], ['type_into', '/root/Main/Name', 'たろう'],
    ['step', '5'], ['step', '--ms', '500'], ['freeze'], ['thaw'], ['state', '/root/Main', '--depth', '1'], ['ui'], ['find', '*Btn*'], ['logs', '-n', '10'], ['marks', '--expect', 'ready'],
    ['shot', '-o', 'out.png'], ['shot', '--o=out.png'], ['shot', '--compare', 'base.png', '--tolerance', '0.01'], ['shot', '--compare', 'base.png', '--update'], ['shot', '--diff-out', 'diff.png', '--compare', 'b.png'],
    ['snapshot', 'save', 'a'], ['diff', 'a', 'current'], ['rng', 'set', '3'], ['clock', 'advance', '1d'], ['watch', '/root/Main:presses'],
    ['userdir', '--snapshot'], ['bundle', '-o', 'bug.zip'], ['crashes'], ['monkey', '--out', 'seq.json'], ['film', '-o', 'f.gif'], ['expect', 'node', '/root/X', '--text', 'a'],
  ]) assert.equal(ok(argv), null, argv.join(' '));
  // MCP では exec 限定・非公開のもの、任意コードにあたるもの
  for (const argv of [
    ['worktree', 'rm', '--force', 'x'], ['worktree', 'new', 'b'], ['node', 'rm', '/root/Main'], ['node', 'set', '/root/Main', 'x=1'], ['data', 'export', 'out'], ['egg', 'serve', '--host', '0.0.0.0'], ['exec', '1'], ['call', '/root/A', 'm'], ['emit', '/root/A', 's'],
    ['reload'], ['hook', 'h'], ['plugin', 'call', 'a', 'b'], ['unit'], ['test'], ['flaky', 'a.json'], ['minimize', 'a.json'], ['coverage', 'run', 'a.json'], ['clean'], ['prune'], ['init'], ['mcp'], ['completion', 'zsh'], ['determinism', '--steps', 'x'],
    ['expect', 'true'], ['wait_for', '--expr', 'true'], ['step', '--until', 'true'], ['stop', '--all'],
    ['bundle', '-o', 'b.zip', '--include-userdata'], ['bundle', '-o', 'b.zip', '--show-secrets'], ['crashes', '--show-secrets'], ['userdir', '--diff', '--show-secrets'],
    ['start', '--data', '/Users/someone/Library'], ['start', '--data=shared'],
  ]) assert.match(ok(argv) ?? '', /MCP の input 以下|exec の権限/, argv.join(' '));
  // 出力先は、ツールと同じ検査（プロジェクトの外・状態フォルダは断る）
  for (const argv of [['shot', '-o', path.join(OUTSIDE, 'a.png')], ['shot', `--o=${OUTSIDE}/a.png`], ['shot', '--diff-out', '/etc/x.png'], ['film', '-o', '/etc/f.gif'], ['bundle', '-o', path.join(state, 'config.json')], ['monkey', '--out', '/etc/m.json'], ['annotate', '--wireframe', '/etc/w.svg'], ['shot', '--compare', '/etc/base.png', '--update']]) {
    assert.match(ok(argv) ?? '', /書き出してよい場所の外|状態フォルダの中/, argv.join(' '));
  }
  // '--' の後ろ（ゲームへの引数）は見ない
  assert.equal(ok(['start', '--frozen', '--', '--data', '/x']), null);
});

test('S7-2: godra_run / godra_demo / godra_store は、許可外の step を含むシナリオを、起動する前に断る（exec の権限なら実行できる）', async () => {
  const bad = (name, steps, extra = {}) => { fs.writeFileSync(path.join(A, `${name}.scenario.json`), JSON.stringify({ godra: 1, ...extra, steps })); return `${name}.scenario.json`; };
  const files = {
    worktree: bad('wt', [['worktree', 'rm', '--force', 'x']]), bundle: bad('bn', [['bundle', '--include-userdata', '--show-secrets', '-o', 'b.zip']]),
    data: bad('dt', [['data', 'export', 'out']]), egg: bad('io', [['egg', 'serve', '--host', '0.0.0.0']]), crashes: bad('cr', [['crashes', '--show-secrets']]), userdir: bad('ud', [['userdir', '--diff', '--show-secrets']]),
    start: bad('st', [['input', 'key', 'a']], { start: ['--data', '/tmp/x'] }),
  };
  const c = mcp();
  for (const [what, file] of Object.entries(files)) {
    const text = await c.err('godra_run', { file });
    assert.match(text, /MCP の input 以下の権限で走らせるシナリオ/, `${what}: ${text}`);
    assert.match(text, /exec の権限/, '緩め方');
  }
  for (const tool of ['godra_demo', 'godra_store']) assert.match(await c.err(tool, { file: files.data, out: path.join(root, 'o'), ...(tool === 'godra_store' ? { sizes: '390x844' } : {}) }), /MCP の input 以下の権限で走らせるシナリオ/, tool);
  assert.match(await c.err('godra_determinism', { steps: files.worktree }), /MCP の input 以下の権限で走らせるシナリオ/, '同じ読み込み口を使う determinism も');
  assert.equal(godra(['ps', '--json']).out.includes('"id"'), false, 'Godot は起動していない');
  // exec の権限なら、検査しない（利用者が明示した）。data path は安全な step で、成功する
  fs.writeFileSync(path.join(A, 'dp.scenario.json'), JSON.stringify({ godra: 1, steps: [['data', 'path']] }));
  assert.equal((await mcp({ GODRA_MCP_PERMISSION: 'exec' }).ok('godra_run', { file: 'dp.scenario.json' })).ok, true);
  // CLI から直接 godra run するときは、制限しない
  assert.equal(godra(['run', 'dp.scenario.json']).code, 0);
  // 読み込みの時点で、断る（検査と実行が同じ読み込み）
  withEnv({ GODRA_SCENARIO_RESTRICT: '1' }, () => assert.throws(() => loadScenario(path.join(A, files.worktree)), /MCP の input 以下/));
  assert.ok(loadScenario(path.join(A, files.worktree)).steps.length, '環境変数が無ければ読める');
});

test('S7-2: 普通のシナリオは、MCP の input で最後まで動く（start・input・expect node・shot の step・stop）', async () => {
  fs.writeFileSync(path.join(A, 'normal.scenario.json'), JSON.stringify({
    godra: 1, start: ['--frozen'],
    steps: [['state'], ['input', 'click_node', '/root/Main/Title/Play', '--then-step', '2'], ['expect', 'node', '/root/Main', '--exists'], ['step', '2'], ['freeze'], ['ui'], ['snapshot', 'save', 'm40', '--force'], ['snapshot', 'rm', 'm40']],
  }));
  const r = await mcp().ok('godra_run', { file: 'normal.scenario.json' });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('S7-3: nodeedit.json は exec: false のまま（node add / rm / set は状態を変えるが、任意コードではない）。MCP では exec 限定のまま', () => {
  assert.equal(TOOLS.godra_node.gated, true);
  const j = JSON.parse(fs.readFileSync(path.resolve('bridge/ext/nodeedit.json'), 'utf8'));
  assert.ok(Object.values(j.commands).every((c) => c.exec === false));
  // script・リソースは変えられない（ブリッジ側の拒否）。docs/features/ops2.md の「node は --no-exec でも使える」と一致している
  const gd = fs.readFileSync(path.resolve('bridge/ext/nodeedit.gd'), 'utf8');
  assert.match(gd, /script/);
});

// ---------------------------------------------------------------- S8

test('S8: 起動系の tool は、同じ判定で --no-exec を付ける（input・サンドボックスは付く。素の exec だけ付かない）', () => {
  const launches = {
    godra_start: {}, godra_debug_start: {}, godra_coverage_start: {}, godra_worktree_new: { branch: 'b' }, godra_profile: { action: 'launch' },
  };
  const has = (name, a) => TOOLS[name].argv(a).includes('--no-exec');
  for (const [env, want] of [
    [{}, true], [{ GODRA_MCP_PERMISSION: 'input' }, true], [{ GODRA_MCP_ALLOW_EXEC: '1' }, false], [{ GODRA_MCP_PERMISSION: 'exec' }, false],
    [{ GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' }, true], [{ GODRA_MCP_ALLOW_EXEC: '1', GODRA_MCP_SANDBOX: '1' }, true],
  ]) {
    withEnv({ GODRA_MCP_PERMISSION: undefined, GODRA_MCP_ALLOW_EXEC: undefined, GODRA_MCP_SANDBOX: undefined, ...env }, () => {
      for (const [name, a] of Object.entries(launches)) assert.equal(has(name, a), want, `${name} ${JSON.stringify(env)}`);
    });
  }
  // シナリオを使う tool も、同じ判定（run / demo / store は --no-exec、determinism も）
  withEnv({ GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' }, () => {
    for (const [name, a] of [['godra_run', { file: 'a.json' }], ['godra_demo', { file: 'a.json', out: 'o.gif' }], ['godra_store', { file: 'a.json', out: 'o' }], ['godra_determinism', { steps: 'a.json' }]]) assert.ok(TOOLS[name].argv(a).includes('--no-exec'), name);
  });
});

test('S8: サンドボックスで起動したセッションは、プラグインを読み込まず、sandbox_eval が使える（debug start のあとでも）', async () => {
  const env = { GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' };
  const c = mcp(env, DX);
  // godra_start で起動 → プラグインは読み込まれない。サンドボックスの式は使える
  await c.ok('godra_start', { frozen: true });
  const plugins = await c.ok('godra_plugin_list');
  assert.ok(!JSON.stringify(plugins).includes('debug'), `プラグインが読み込まれています: ${JSON.stringify(plugins)}`);
  const info = JSON.parse(godra(['ps', '--json'], { cwd: DX }).out).result[0];
  assert.equal((await c.ok('godra_exec', { code: '1 + 2 * 3' })).value, 7);
  assert.match(await c.err('godra_call', { path: '/root/Main', method: 'x' }), /サンドボックス/);
  assert.match(godra(['exec', '1'], { cwd: DX }).err, /EXEC_DISABLED|--no-exec/, 'シェルから godra exec しても、素の exec は断られる');
  // 記録は、exec.log に残る
  const id = info.id;
  assert.match(fs.readFileSync(path.join(state, 'sessions', id, 'exec.log'), 'utf8'), /sandbox_eval .*"code":"1 \+ 2 \* 3"/);
  await c.ok('godra_stop', {});
  // godra_debug_start で起動しても、サンドボックスの式は EXEC_DISABLED にならない
  await c.ok('godra_debug_start', {});
  assert.equal((await c.ok('godra_exec', { code: '"a" if 1 < 2 else "b"' })).value, 'a');
  await c.ok('godra_stop', {});
});

// ---------------------------------------------------------------- D3

test('D3: 見るだけの tool は read で使える。フックや状態のファイルを変えるアクションは input から', () => {
  const lv = (perm, fn) => withEnv({ GODRA_MCP_PERMISSION: perm, GODRA_MCP_ALLOW_EXEC: undefined, GODRA_MCP_SANDBOX: undefined }, fn);
  lv('read', () => {
    for (const n of ['godra_sessions', 'godra_limits', 'godra_crashes', 'godra_crop', 'godra_color', 'godra_annotate', 'godra_watch', 'godra_signals', 'godra_loads', 'godra_userdir']) assert.ok(visible(n, TOOLS[n]), n);
    // 見るだけのアクションは通る
    assert.equal(denied('godra_watch', TOOLS.godra_watch, { action: 'list' }), null);
    assert.equal(denied('godra_watch', TOOLS.godra_watch, { action: 'log' }), null);
    assert.equal(denied('godra_signals', TOOLS.godra_signals, { action: 'log' }), null);
    assert.equal(denied('godra_loads', TOOLS.godra_loads, { action: 'log' }), null);
    assert.equal(denied('godra_userdir', TOOLS.godra_userdir, { action: 'diff' }), null);
    // 変えるアクションは read では使えず、一覧にも出ない
    for (const [n, action] of [['godra_watch', 'add'], ['godra_watch', 'stop'], ['godra_watch', 'clear'], ['godra_signals', 'on'], ['godra_signals', 'stop'], ['godra_signals', 'clear'], ['godra_loads', 'start'], ['godra_loads', 'stop'], ['godra_userdir', 'snapshot']]) {
      assert.match(denied(n, TOOLS[n], { action }) ?? '', /input の権限が必要/, `${n} ${action}`);
      assert.ok(!visible(n, TOOLS[n]).props.action.enum.includes(action), `${n} ${action} が一覧に出ている`);
    }
    assert.match(denied('godra_annotate', TOOLS.godra_annotate, { wireframe: 'a.svg' }) ?? '', /input の権限が必要/);
    // ゲームを動かすものは、これまでどおり read では使えない
    for (const n of ['godra_start', 'godra_input', 'godra_label', 'godra_net']) assert.equal(visible(n, TOOLS[n]), null, n);
  });
  lv('input', () => {
    for (const [n, action] of [['godra_watch', 'add'], ['godra_watch', 'clear'], ['godra_signals', 'on'], ['godra_loads', 'start'], ['godra_userdir', 'snapshot']]) assert.equal(denied(n, TOOLS[n], { action }), null, `${n} ${action}`);
    assert.equal(denied('godra_annotate', TOOLS.godra_annotate, { wireframe: 'a.svg' }), null);
  });
});

test('D3: read の権限の MCP で、見るだけの tool が実際に動く（sessions / limits）', async () => {
  const c = mcp({ GODRA_MCP_PERMISSION: 'read' });
  await c.ok('godra_sessions');
  await c.ok('godra_limits');
  assert.match(await c.err('godra_watch', { action: 'add', targets: ['/root/Main.presses'] }), /input の権限が必要/);
  assert.match(await c.err('godra_loads', { action: 'start' }), /input の権限が必要/);
});
