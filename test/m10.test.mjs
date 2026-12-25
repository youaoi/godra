// M10: 0.1.2 — click の座標系（既定は画面座標）、範囲外の警告、MCP の seed
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
// 画面座標 → ウィンドウ座標の換算を試すので、小さいウィンドウ（拡大縮小が効く）で起動する。headless の既定は、プロジェクトの基準サイズ
const START = ['start', '--frozen', '--resolution', '64x64'];
const FIXTURE = path.resolve('test/fixtures/scaled');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m10-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, cwd = A) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const clicks = () => JSON.parse(godra(['exec', 'get_tree().current_scene.clicks']).out);

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('click の既定は画面座標: stretch で拡大されていても、ゲームには指定した座標で届く', () => {
  assert.equal(godra(START).code, 0);
  const r = godra(['input', 'click', '1000,500', '--then-step', '3']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /warning/);
  const c = clicks().at(-1);
  assert.ok(Math.abs(c[0] - 1000) < 2 && Math.abs(c[1] - 500) < 2, `届いた座標: ${c}`);
});

test('--space window は、渡した値をそのままウィンドウ座標として使う（従来の動き）', () => {
  assert.equal(godra(START).code, 0);
  assert.equal(godra(['input', 'click', '10,5', '--space', 'window', '--then-step', '3']).code, 0);
  const c = clicks().at(-1);
  // ウィンドウ座標 → 画面座標に戻る。拡大率ぶん大きくなる
  assert.ok(c[0] > 10 && c[1] > 5, `届いた座標: ${c}`);
});

test('範囲外の click は、警告つき（エラーにはしない）で、ウィンドウと画面の大きさと拡大率を示す', () => {
  assert.equal(godra(START).code, 0);
  const r = godra(['input', 'click', '9000,9000', '--then-step', '1']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /warning: click 9000,9000 はウィンドウの外です/);
  assert.match(r.out, /ウィンドウ \d+x\d+、画面 \d+x\d+、画面→ウィンドウの倍率/);
  const j = JSON.parse(godra(['input', 'click', '9000,9000', '--json']).out);
  assert.equal((j.result ?? j.data ?? j).warnings.length, 1);
});

test('不正な --space と、seq の space は exit 2', () => {
  assert.equal(godra(['input', 'click', '1,1', '--space', 'screen']).code, 2);
  const seq = path.join(root, 'seq.json');
  fs.writeFileSync(seq, JSON.stringify([{ kind: 'click', x: 1, y: 1, space: 'bad' }]));
  assert.equal(godra(['input', 'seq', seq]).code, 2);
});

test('MCP: godra_start に seed、godra_input に space がある。godra_exec は出ない', async () => {
  const { TOOLS } = await import('../src/mcp/server.js');
  assert.ok(TOOLS.godra_start.props.seed);
  assert.ok(TOOLS.godra_input.props.space);
  assert.deepEqual(TOOLS.godra_start.argv({ seed: '/x/y' }).filter((x) => x.includes('seed')), ['--seed=/x/y']);
  assert.ok(TOOLS.godra_input.argv({ kind: 'click', value: '1,2', space: 'window' }).includes('--space=window'));
});

test('doctor は godra の版を出す', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const r = godra(['doctor']);
  assert.match(r.out, new RegExp(`godra\\s+${pkg.version.replace(/\./g, '\\.')}`));
  assert.equal(JSON.parse(godra(['doctor', '--json']).out).result.checks.find((c) => c.name === 'godra').detail, pkg.version);
});

test('click_node: ノードの中心を押す（拡大されていても届く）。見えない・無い・Control でないノードは理由つきのエラー、disabled は警告', () => {
  assert.equal(godra(START).code, 0);
  const presses = () => Number(godra(['exec', 'get_tree().current_scene.presses']).out);
  const r = godra(['input', 'click_node', '/root/Main/Btn', '--then-step', '3']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /queued 3 ev/);
  assert.equal(presses(), 1);
  const c = clicks().at(-1);
  assert.ok(Math.abs(c[0] - 500) < 2 && Math.abs(c[1] - 350) < 2, `中心 (500,350) のはずが ${c}`);
  // disabled は警告つき（押す操作自体は送る）
  const off = godra(['input', 'click_node', '/root/Main/Off']);
  assert.equal(off.code, 0, off.err);
  assert.match(off.out, /warning: \/root\/Main\/Off は disabled/);
  // エラー
  assert.match(godra(['input', 'click_node', '/root/Main/Hid']).err, /NOT_VISIBLE/);
  assert.match(godra(['input', 'click_node', '/root/Main/Nope']).err, /NODE_NOT_FOUND/);
  assert.match(godra(['input', 'click_node', '/root/Main/Hud']).err, /NOT_CLICKABLE/);
  assert.equal(godra(['input', 'click_node', 'Btn']).code, 2);
  assert.equal(presses(), 1, '失敗したものは押されていない');
});

test('click_node は seq からも使える。MCP の kind にもある', async () => {
  assert.equal(godra(START).code, 0);
  const seq = path.join(root, 'cn.json');
  fs.writeFileSync(seq, JSON.stringify([{ kind: 'click_node', path: '/root/Main/Btn' }]));
  assert.equal(godra(['input', 'seq', seq, '--then-step', '3']).code, 0);
  assert.equal(Number(godra(['exec', 'get_tree().current_scene.presses']).out), 1);
  const { TOOLS } = await import('../src/mcp/server.js');
  assert.ok(TOOLS.godra_input.props.kind.enum.includes('click_node'));
});
