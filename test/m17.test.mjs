// M17: GUI を使うシナリオ（ui と shot --compare）を godra run で通す。GUI の要るものは GODRA_SKIP_GUI=1 で飛ばす
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const skipGui = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;
const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/verify');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m17-')));
const env = { ...process.env, GODRA_HOME: path.join(root, 'state'), NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env, encoding: 'utf8', timeout: 600_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const run = (name, extra = []) => {
  const r = godra(['run', `scenarios/${name}.scenario.json`, '--json', ...extra]);
  const line = r.out.split('\n').pop();
  assert.ok(line, `結果が無い（exit ${r.code}）: ${r.err}`);
  return { ...r, data: JSON.parse(line).result };
};
const sessions = () => JSON.parse(godra(['ps', '--json']).out).result;

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
after(() => {
  godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('ui のシナリオ（headless）: 操作できる Control の一覧を読み、押して状態が変わる', () => {
  const r = run('ui');
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.equal(r.data.ok, true);
  const ui = JSON.parse(r.data.steps[1].out).result;
  assert.deepEqual(ui.viewport, [640, 360]);
  const byPath = Object.fromEntries(ui.controls.map((c) => [c.path, c]));
  assert.deepEqual(byPath['/root/Main/Paint']?.center, [120, 305]);
  assert.equal(byPath['/root/Main/Paint'].text, 'Paint');
  assert.equal(byPath['/root/Main/Locked']?.disabled, true);
  assert.equal(r.data.stop.ok, true);
});

test('shot --compare のシナリオ（GUI）: 同じ画面は一致し、変えた画面は SHOT_MISMATCH と差分画像になる', { skip: skipGui }, () => {
  const art = path.join(root, 'art');
  const r = run('shot', ['--artifacts', art]);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  const steps = r.data.steps;
  assert.equal(steps.length, 6, JSON.stringify(r.data));
  assert.deepEqual(steps.map((s) => s.ok), [true, true, true, true, true, false], JSON.stringify(steps, null, 2));
  assert.match(steps[1].out, /基準画像を作成しました/);
  assert.match(steps[2].out, /基準画像と一致しました/);
  assert.match(steps[3].out, /\/root\/Main\/Paint/);
  assert.equal(steps[5].code, 1);
  assert.match(steps[5].err, /SHOT_MISMATCH/);
  for (const f of [path.join(A, 'shots', 'base.png'), path.join(A, 'shots', 'diff.png'), path.join(art, 'screen.png')]) {
    assert.deepEqual([...fs.readFileSync(f).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], f);
  }
  // 失敗しても、自分で起動したセッションは止まり、GUI の貸出も返る
  assert.equal(r.data.stop.ok, true);
  assert.deepEqual(sessions(), []);
  assert.equal(JSON.parse(godra(['gui', 'ls', '--json']).out).result.lease, null);
});
