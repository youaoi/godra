// M51: 再監査（agy Neon）の MCP の指摘 — パスの検査と権限
//   S8 先が無い相対 symlink を、親の実体から数える / S9 godra_unit は exec・snapshot save は input
//   S10 出力先を省いたときの既定の場所の検査・godra_init の force・保存先の .git と状態フォルダ
// Godot は使わない（検査だけ）。状態は一時フォルダの GODRA_HOME。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m51-')));
const state = path.join(root, 'state');
const P = path.join(root, 'proj'); // 最小のプロジェクト

for (const k of Object.keys(process.env)) if (k.startsWith('GODRA_') && k !== 'GODRA_GODOT') delete process.env[k];
process.env.GODRA_HOME = state;
process.env.NO_COLOR = '1';
const baseEnv = { ...process.env };

fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(path.join(P, '.git', 'hooks'), { recursive: true });
fs.writeFileSync(path.join(P, 'project.godot'), 'config_version=5\n');
fs.mkdirSync(path.join(P, 'scenarios'), { recursive: true });
fs.writeFileSync(path.join(P, 'scenarios', 'a.scenario.json'), JSON.stringify({ godra: 1, steps: [['state']] }));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const guard = await import('../src/mcp/pathguard.js');
const { TOOLS } = await import('../src/mcp/server.js');
const { denied, visible } = await import('../src/core/mcpperm.js');
const { Journal } = await import('../src/mcp/journal.js');
const sg = await import('../src/mcp/scenario-guard.js');

function withEnv(env, fn) {
  const old = {};
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const fresh = (name) => { const d = path.join(P, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); return d; };

// ---------------------------------------------------------------- S8

test('S8: 先が無い相対 symlink は、symlink がある場所の「実体」から数える（親が symlink でも、書かれる先と一致する）', () => {
  // プロジェクトの中の symlink `sub` が、状態フォルダの shots（実在のフォルダ）を指す。その中の evil は、まだ無いファイルへの相対 symlink
  const shots = path.join(state, 'sessions', 'abcd1234', 'shots');
  fs.mkdirSync(shots, { recursive: true });
  const a = fresh('s8a');
  fs.mkdirSync(path.join(a, 'x', 'y'), { recursive: true });
  fs.symlinkSync(shots, path.join(a, 'x', 'y', 'sub'));
  fs.symlinkSync('../../../config.json', path.join(shots, 'evil')); // 実体基準では <state>/config.json（無い）。字面基準では <プロジェクト>/s8a/config.json
  const file = path.join(a, 'x', 'y', 'sub', 'evil');
  assert.equal(guard.resolveReal(file), path.join(state, 'config.json'), 'OS が解決する先と同じ');
  assert.match(guard.writeProblem(file, { dir: P }), /状態フォルダの中/, '設定ファイルには書かせない');
  // 実際に書いたら、どこにできるか（検査の前提が、OS の挙動と合っていること）
  fs.writeFileSync(file, '{}');
  assert.equal(fs.existsSync(path.join(state, 'config.json')), true, '書くと、状態フォルダの config.json になる');
  fs.rmSync(path.join(state, 'config.json'));
  fs.rmSync(path.join(shots, 'evil'));
});

test('S8: .git の中を指す、ダングリング symlink の入れ子も断る（2 段のリンク・絶対パスのリンクも）', () => {
  const b = fresh('s8b');
  fs.mkdirSync(path.join(b, 'a', 'b'), { recursive: true });
  const hooks = path.join(P, '.git', 'hooks');
  fs.symlinkSync(hooks, path.join(b, 'a', 'b', 'sub'));
  fs.symlinkSync('../hooks/pre-commit', path.join(hooks, 'evil')); // 実体基準: .git/hooks/pre-commit。字面基準: s8b/a/b/hooks/pre-commit
  const file = path.join(b, 'a', 'b', 'sub', 'evil');
  assert.equal(guard.resolveReal(file), path.join(hooks, 'pre-commit'));
  assert.match(guard.writeProblem(file, { dir: P }), /\.git/);
  // 2 段: link2 → sub/evil（相対）。link2 自身も、親は実体のフォルダ
  fs.symlinkSync('sub/evil', path.join(b, 'a', 'b', 'link2'));
  assert.match(guard.writeProblem(path.join(b, 'a', 'b', 'link2'), { dir: P }), /\.git/, '2 段のリンク');
  // 絶対パスのリンク先は、親に関係なくそのまま
  fs.symlinkSync(path.join(hooks, 'post-commit'), path.join(b, 'abs'));
  assert.match(guard.writeProblem(path.join(b, 'abs'), { dir: P }), /\.git/, '絶対パスのリンク');
  // 対照: 普通の（内側の）ダングリング symlink は通す
  fs.mkdirSync(path.join(b, 'out'), { recursive: true });
  fs.symlinkSync('out/new.png', path.join(b, 'ok'));
  assert.equal(guard.writeProblem(path.join(b, 'ok'), { dir: P }), null);
  assert.equal(guard.resolveReal(path.join(b, 'ok')), path.join(b, 'out', 'new.png'));
  // 輪になっているリンクは、調べられない（null）
  fs.symlinkSync('loop2', path.join(b, 'loop1'));
  fs.symlinkSync('loop1', path.join(b, 'loop2'));
  assert.equal(guard.resolveReal(path.join(b, 'loop1')), null);
});

// ---------------------------------------------------------------- S9

test('S9: godra_unit は exec の権限（gated）。scenario の unit と同じ扱い', () => {
  assert.equal(TOOLS.godra_unit.gated, true);
  assert.match(denied('godra_unit', TOOLS.godra_unit, {}) ?? '', /任意コード/);
  assert.equal(visible('godra_unit', TOOLS.godra_unit), null, 'input では見せない');
  withEnv({ GODRA_MCP_PERMISSION: 'exec' }, () => {
    assert.equal(denied('godra_unit', TOOLS.godra_unit, {}), null);
    assert.ok(visible('godra_unit', TOOLS.godra_unit));
  });
  withEnv({ GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' }, () => assert.match(denied('godra_unit', TOOLS.godra_unit, {}) ?? '', /サンドボックス/));
  // シナリオの許可リストにも、unit は無い（方針が食い違わない）
  assert.match(sg.restrictedStepProblem(['unit'], { dir: P }) ?? '', /MCP の input 以下/);
});

test('S9: godra_snapshot の action: save は input（状態フォルダに書くので、read では使えない）', () => {
  const t = TOOLS.godra_snapshot;
  withEnv({ GODRA_MCP_PERMISSION: 'read' }, () => {
    assert.match(denied('godra_snapshot', t, { action: 'save', name: 'a' }) ?? '', /input の権限が必要/);
    assert.match(denied('godra_snapshot', t, { action: 'rm', name: 'a' }) ?? '', /input の権限が必要/);
    for (const action of ['ls', 'show']) assert.equal(denied('godra_snapshot', t, { action, name: 'a' }), null, action);
    assert.deepEqual(visible('godra_snapshot', t).props.action.enum, ['ls', 'show'], 'read では save と rm を見せない');
  });
  withEnv({ GODRA_MCP_PERMISSION: 'input' }, () => {
    assert.equal(denied('godra_snapshot', t, { action: 'save', name: 'a' }), null);
    assert.deepEqual(visible('godra_snapshot', t).props.action.enum, ['save', 'ls', 'rm', 'show']);
  });
});

// ---------------------------------------------------------------- S10

test('S10: 出力先を省いたときの既定の場所も、cwd が .git や状態フォルダなら断る', () => {
  const git = path.join(P, '.git');
  const bad = (name, args, dir) => guard.pathProblem(name, args, dir);
  // godra_record stop（既定 ./<名前>.scenario.json）
  assert.match(bad('godra_record', { action: 'stop' }, git) ?? '', /\.git/);
  assert.match(bad('godra_record', { action: 'stop' }, state) ?? '', /状態フォルダの中/);
  assert.equal(bad('godra_record', { action: 'stop' }, P), null, 'プロジェクトの普通の場所は通す');
  assert.equal(bad('godra_record', { action: 'start', name: 'x' }, git), null, 'start は何も書かない');
  assert.equal(bad('godra_record', { action: 'stop', out: 'a.scenario.json' }, P), null, 'out を明示したときは、out の検査');
  assert.match(bad('godra_record', { action: 'stop', out: path.join(git, 'x.scenario.json') }, P) ?? '', /\.git/);
  // godra_test / godra_flaky（既定 ./godra-artifacts）
  assert.match(bad('godra_test', {}, git) ?? '', /\.git/);
  assert.match(bad('godra_flaky', { paths: ['a.json'] }, state) ?? '', /状態フォルダの中/);
  assert.equal(bad('godra_test', {}, P), null);
  assert.equal(bad('godra_flaky', { paths: ['a.json'] }, P), null);
  assert.equal(bad('godra_test', { artifacts: 'art' }, P), null);
  // godra_minimize（既定は入力と同じフォルダ）
  assert.match(bad('godra_minimize', { path: path.join(git, 'a.scenario.json') }, P) ?? '', /\.git/);
  assert.equal(bad('godra_minimize', { path: 'scenarios/a.scenario.json' }, P), null);
  assert.equal(bad('godra_minimize', { path: path.join(git, 'a.scenario.json'), out: 'm.json' }, P), null, 'out を明示したときは、out の検査');
  // cwd 直下に、保護領域を指す symlink の godra-artifacts があっても、実体で比べる
  const c = fresh('s10c');
  fs.symlinkSync(git, path.join(c, 'godra-artifacts'));
  assert.match(bad('godra_test', {}, c) ?? '', /\.git/);
  // 緩め方: すべて外すと通る（ほかの出力先と同じ）
  withEnv({ GODRA_MCP_UNRESTRICTED_PATHS: '1' }, () => assert.equal(bad('godra_record', { action: 'stop' }, git), null));
});

test('S10: MCP の godra_record stop も、cwd が .git のときは、書く前に断る', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env: baseEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const done = new Promise((resolve) => child.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(JSON.parse(buf.split('\n')[0])); }));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'godra_record', arguments: { action: 'stop', cwd: path.join(P, '.git') } } })}\n`);
  const m = await done;
  child.stdin.end();
  assert.equal(m.result.isError, true);
  assert.match(m.result.content[0].text, /\.git/);
  assert.equal(fs.readdirSync(path.join(P, '.git')).some((f) => f.endsWith('.scenario.json')), false);
});

test('S10: godra_init の force は exec の権限（godra.toml や workflow を置き換えられるため）。force なしは input のまま', () => {
  const t = TOOLS.godra_init;
  withEnv({ GODRA_MCP_PERMISSION: 'input' }, () => {
    assert.equal(denied('godra_init', t, { dryRun: true }), null);
    assert.equal(denied('godra_init', t, { sdk: true }), null);
    assert.match(denied('godra_init', t, { force: true }) ?? '', /任意コード|exec/);
    assert.equal('force' in visible('godra_init', t).props, false, 'input では force を見せない');
  });
  withEnv({ GODRA_MCP_PERMISSION: 'exec' }, () => {
    assert.equal(denied('godra_init', t, { force: true }), null);
    assert.ok('force' in visible('godra_init', t).props);
  });
});

test('S10: godra_save_scenario の保存先は、.git の中と、プロジェクトの中に置いた状態フォルダを断る', () => {
  const make = () => {
    const j = new Journal();
    j.add(j.ticket(), ['start', '--frozen'], { cwd: P });
    j.add(j.ticket(), ['input', 'key', 'a'], { cwd: P });
    return j;
  };
  const save = (out) => make().save({ cwd: P, name: 'x', out, force: true });
  assert.throws(() => save('.git/x.scenario.json'), /\.git の中/);
  assert.throws(() => save('.git/hooks/x.scenario.json'), /\.git の中/);
  // 状態フォルダがプロジェクトの中にあるとき
  const inner = path.join(P, 'state-inside');
  fs.mkdirSync(inner, { recursive: true });
  withEnv({ GODRA_HOME: inner }, () => {
    assert.throws(() => save('state-inside/x.scenario.json'), /状態フォルダの中/);
    assert.ok(save('ok.scenario.json').file, '外なら書ける');
  });
  // 対照: 普通の場所
  const r = save('tests/ok.scenario.json');
  assert.equal(r.file, path.join(P, 'tests', 'ok.scenario.json'));
  assert.equal(fs.existsSync(r.file), true);
  // symlink で .git に入っても、実体で断る
  fs.symlinkSync(path.join(P, '.git'), path.join(P, 'gitlink'));
  assert.throws(() => save('gitlink/x.scenario.json'), /\.git の中/);
  fs.rmSync(path.join(P, 'gitlink'));
});
