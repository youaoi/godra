// M26: 抜け穴と不具合の修正 — run --no-exec の抜け穴、start --godot、shot --node の stretch、exec の戻り値なし呼び出しと代入、--jobs の clone
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/hardening');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m26-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT', 'GODRA_SKIP_GUI'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, extraEnv = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const scenario = (name, body) => {
  const f = path.join(A, `${name}.scenario.json`);
  fs.writeFileSync(f, JSON.stringify({ godra: 1, ...body }));
  return f;
};

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
afterEach(() => {
  godra(['stop', '--all', '--force']);
  for (const f of fs.readdirSync(A)) if (f.endsWith('.scenario.json')) fs.rmSync(path.join(A, f));
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// 式が動いたら成功してしまう step。--no-exec が効いていれば EXEC_DISABLED で失敗する
const EVAL = ['expect', '1 == 1'];
const blocked = (r) => {
  assert.notEqual(r.code, 0, `式が実行されました:\n${r.out}`);
  assert.match(r.out + r.err, /--no-exec/);
};

const BYPASSES = {
  restart: [['start', '--restart'], EVAL],
  'restart-game-args': [['start', '--restart', '--', 'x'], EVAL],
  'stop-and-start': [['stop'], ['start'], EVAL],
};

for (const [name, steps] of Object.entries(BYPASSES)) {
  test(`run --no-exec: シナリオ内の start でも効く（${name}）`, () => {
    const f = scenario(name, { start: [], steps });
    blocked(godra(['run', f, '--no-exec']));
    blocked(godra(['run', f], { GODRA_NO_EXEC: '1' }));
  });
}

test('run --no-exec: start の引数の -- の後ろに --no-exec を足さない', () => {
  blocked(godra(['run', scenario('sep', { start: ['--', 'x'], steps: [EVAL] }), '--no-exec']));
});

test('run --no-exec: start が起動しない形（--help）でも、別に動いている exec 可のセッションでは実行しない', () => {
  assert.equal(godra(['start']).code, 0);
  blocked(godra(['run', scenario('help', { start: ['--help'], steps: [EVAL] }), '--no-exec']));
});

test('run --no-exec: -s で別の exec 可のセッションを指しても実行しない', () => {
  const B = path.join(root, 'b');
  fs.cpSync(FIXTURE, B, { recursive: true });
  const r = spawnSync(process.execPath, [BIN, 'start', '--name', 'other'], { cwd: B, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  blocked(godra(['run', scenario('other', { start: [], steps: [[...EVAL, '-s', 'other']] }), '--no-exec']));
});

test('run --no-exec: unit（プロジェクトの GDScript を直接動かす）の step は、始める前に拒否する', () => {
  const r = godra(['run', scenario('unit', { start: [], steps: [['unit']] }), '--no-exec']);
  assert.equal(r.code, 1);
  assert.match(r.out, /steps\[0\].*--no-exec/);
});

test('test --no-exec / GODRA_NO_EXEC: exec の step と、途中の start を通さない。シナリオから test を呼んでも同じ', () => {
  const f = scenario('t', { start: [], steps: [['start', '--restart'], EVAL] });
  blocked(godra(['test', f, '--no-exec']));
  blocked(godra(['test', f], { GODRA_NO_EXEC: '1' }));
  blocked(godra(['test', f, '--no-exec', '--jobs', '2']));
  const outer = scenario('outer', { start: [], steps: [['stop'], ['test', f]] });
  blocked(godra(['run', outer, '--no-exec']));
});

test('--no-exec のときは、シナリオ内の start --godot を拒否する。通常の実行は変わらない', () => {
  const fake = path.join(root, 'fake-godot.sh');
  const marker = path.join(root, 'fake-ran');
  fs.writeFileSync(fake, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  for (const [name, body] of [
    ['top', { start: ['--godot', fake], steps: [] }],
    ['eq', { start: [`--godot=${fake}`], steps: [] }],
    ['step', { start: [], steps: [['start', '--restart', '--godot', fake]] }],
  ]) {
    const r = godra(['run', scenario(name, body), '--no-exec']);
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.match(r.out, /--godot/, name);
    assert.equal(fs.existsSync(marker), false, `${name}: 別の実行ファイルが起動されました`);
  }
  // demo も、撮り始める（窓を開く）前に拒否する
  const d = godra(['demo', scenario('demo', { start: ['--godot', fake], steps: [] }), '-o', path.join(root, 'demo.gif'), '--no-exec']);
  assert.equal(d.code, 4, d.out + d.err);
  assert.match(d.err, /--godot/);
  assert.equal(fs.existsSync(marker), false);
  godra(['run', scenario('normal', { start: ['--godot', fake], steps: [] })]);
  assert.equal(fs.existsSync(marker), true, '通常の実行では --godot が使えるはず');
});

test('--no-exec でない実行は、これまでどおり（途中の start のあとの expect が動く）', () => {
  const r = godra(['run', scenario('ok', { start: [], steps: [['start', '--restart'], EVAL] })]);
  assert.equal(r.code, 0, r.out + r.err);
});

test('exec: 戻り値の無いメソッド呼び出しが成功し、値を返すメソッドは値が残る', () => {
  assert.equal(godra(['start']).code, 0);
  const x = 'get_tree().current_scene.get_node("X")';
  const r = godra(['exec', `${x}.grab_focus()`]);
  assert.equal(r.code, 0, r.err);
  assert.equal(godra(['exec', `${x}.has_focus()`]).out, 'true');
  assert.equal(godra(['exec', `return ${x}.release_focus()`]).code, 0);
  assert.equal(godra(['exec', 'tree.root.grab_focus()']).code, 0);
  assert.equal(godra(['exec', 'get_tree().current_scene.get_node("Player").play()']).out, '5');
  assert.equal(godra(['exec', 'get_tree().current_scene.get_node("X").get_text()']).out, 'X');
  // 戻り値の無い呼び出しの結果を使う式は、これまでどおり失敗する
  assert.notEqual(godra(['exec', `[${x}.grab_focus()]`]).code, 0);
  assert.notEqual(godra(['exec', 'get_tree().current_scene.no_such()']).code, 0);
});

test('exec: () を含む左辺への代入で、godot.log に Parse Error が出ない', () => {
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['exec', 'get_tree().current_scene.x = true']).code, 0);
  assert.equal(godra(['exec', 'get_tree().current_scene.x']).out, 'true');
  assert.equal(godra(['exec', 'get_tree().current_scene.n += 2']).code, 0);
  assert.equal(godra(['exec', 'get_tree().current_scene.n <<= 1']).code, 0);
  assert.equal(godra(['exec', 'get_tree().current_scene.n']).out, '4');
  assert.equal(godra(['exec', 'get_tree().current_scene.get_node("X").text = "a = b"']).code, 0);
  assert.equal(godra(['exec', 'get_tree().current_scene.get_node("X").text == "a = b"']).out, 'true');
  assert.equal(godra(['exec', 'get_tree().current_scene.n >= 4']).out, 'true');
  assert.equal(godra(['exec', 'get_tree().current_scene.n != 4']).out, 'false');
  assert.equal(godra(['exec', '"a=b"']).out, 'a=b');
  const noise = godra(['logs', '--errors']).out;
  assert.doesNotMatch(noise, /Parse Error|SCRIPT ERROR/);
});

test('--jobs のコピー: 除くもの（.git、.godra_bridge、godra の override.cfg、成果物）を除き、ほかは残す', async () => {
  const { copyProject } = await import('../src/core/testrunner.js');
  const src = path.join(root, 'copy-src');
  const put = (rel, text = rel) => { const f = path.join(src, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  for (const f of ['project.godot', 'a.gd', '.godot/imported/x.bin', 'sub/b.gd', 'sub/deep/c.gd', '-dash.gd', '.git/HEAD', 'sub/.git/HEAD', '.godra_bridge/bridge.gd', 'godra-artifacts/x.txt', 'sub/override.cfg']) put(f);
  put('override.cfg', '; godra-managed\n');
  fs.symlinkSync('a.gd', path.join(src, 'link.gd'));
  const dst = path.join(root, 'copy-dst');
  await copyProject(src, dst, [path.join(src, 'godra-artifacts')]);
  const list = fs.readdirSync(dst, { recursive: true }).filter((f) => !fs.lstatSync(path.join(dst, f)).isDirectory()).sort();
  assert.deepEqual(list, ['-dash.gd', '.godot/imported/x.bin', 'a.gd', 'link.gd', 'project.godot', 'sub/b.gd', 'sub/deep/c.gd', 'sub/override.cfg']);
  assert.equal(fs.readlinkSync(path.join(dst, 'link.gd')), 'a.gd');
  // コピー先を書き換えても、元は変わらない
  fs.writeFileSync(path.join(dst, 'a.gd'), 'changed');
  assert.equal(fs.readFileSync(path.join(src, 'a.gd'), 'utf8'), 'a.gd');
});

test('shot --node は、stretch で拡大された画面でも、ノードの場所と大きさで切り抜く', { skip: process.env.GODRA_SKIP_GUI === '1' }, async () => {
  const { decodePng } = await import('../src/core/png.js');
  assert.equal(godra(['start', '--gui', '--resolution', '960x720', '--frozen']).code, 0);
  godra(['step', '3']);
  const out = path.join(root, 'box.png');
  const r = godra(['shot', '--node', '/root/Main/Box', '-o', out]);
  assert.equal(r.code, 0, r.err);
  const img = decodePng(fs.readFileSync(out));
  assert.deepEqual([img.width, img.height], [150, 75]);
  // 4 隅がノードの色（赤）
  for (const [x, y] of [[1, 1], [148, 1], [1, 73], [148, 73]]) {
    const i = (y * img.width + x) * 4;
    assert.deepEqual([...img.data.subarray(i, i + 3)], [255, 0, 0], `(${x},${y})`);
  }
});
