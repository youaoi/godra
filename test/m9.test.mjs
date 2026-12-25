// M9: 0.1.1 — --seed / data export、state /、コマンドごとの --help、exec の雑音
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m9-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, cwd = A) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('state / はルート（/root）として読める', () => {
  assert.equal(godra(['start']).code, 0);
  const r = godra(['state', '/', '--depth', '0']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /nodes=/);
});

test('コマンドごとの --help は、そのコマンドの行だけを出す', () => {
  const r = godra(['step', '--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /step \[N\]/);
  assert.doesNotMatch(r.out, /find <pattern>/);
  const s = godra(['start', '-h']);
  assert.match(s.out, /--seed/);
  assert.match(s.out, /--ttl/);
  assert.match(godra(['input', '--help']).out, /click x,y/);
});

test('exec: 文として書いても godot.log に Parse Error の雑音が出ない。式・複数行・文法エラーは従来どおり', () => {
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['exec', '1 + 1']).out, '2');
  assert.equal(godra(['exec', 'var a = 40\nreturn a + 2']).out, '42');
  assert.equal(godra(['exec', 'var b = 1']).code, 0);
  assert.equal(godra(['exec', 'for i in 3:\n\tpass']).code, 0);
  const noise = godra(['logs', '--errors']).out;
  assert.doesNotMatch(noise, /Parse Error/);
  const bad = godra(['exec', 'var = = 1']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /COMPILE_ERROR/);
});

test('--seed: シードのユーザーデータで起動し、毎回きれいなコピーから始まる。シード自体は書き換えない', () => {
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['exec', 'var f = FileAccess.open("user://seed.txt", FileAccess.WRITE)\nf.store_string("hello")\nf.close()\nreturn 1']).code, 0);
  assert.equal(godra(['stop']).code, 0);
  const seed = path.join(root, 'seed');
  const ex = godra(['data', 'export', seed]);
  assert.equal(ex.code, 0, ex.err);
  // 空でない出力先は、--force なしでは上書きしない
  assert.equal(godra(['data', 'export', seed]).code, 7);
  assert.equal(godra(['data', 'export', seed, '--force']).code, 0);

  assert.equal(godra(['start', '--seed', seed, '--fresh']).code, 0);
  const read = 'var f = FileAccess.open("user://seed.txt", FileAccess.READ)\nreturn f.get_as_text() if f else "none"';
  assert.equal(godra(['exec', read]).out, 'hello');
  // 実行中の変更はシードに戻らない
  godra(['exec', 'var f = FileAccess.open("user://seed.txt", FileAccess.WRITE)\nf.store_string("changed")\nf.close()\nreturn 1']);
  const before = fs.readdirSync(seed, { recursive: true }).length;
  assert.equal(godra(['stop']).code, 0);
  assert.equal(fs.readdirSync(seed, { recursive: true }).length, before);
  // もう一度 --seed で起動すると、変更前に戻っている
  assert.equal(godra(['start', '--seed', seed]).code, 0);
  assert.equal(godra(['exec', read]).out, 'hello');
});

test('--seed の誤用は exit 2（--data shared との併用、存在しない場所、ファイル）', () => {
  const file = path.join(root, 'file.txt');
  fs.writeFileSync(file, 'x');
  assert.equal(godra(['start', '--seed', path.join(root, 'nope')]).code, 2);
  assert.equal(godra(['start', '--seed', file]).code, 2);
  assert.equal(godra(['start', '--seed', root, '--data', 'shared']).code, 2);
  assert.equal(godra(['start', '--seed', root, '--data', root]).code, 2);
});

test('data export: 隔離データがまだ無いなら NO_DATA。data path はパスを返す', () => {
  const B = path.join(root, 'b');
  fs.cpSync(FIXTURE, B, { recursive: true });
  assert.equal(godra(['data', 'export', path.join(root, 'o')], B).code, 3);
  assert.match(godra(['data', 'path'], B).out, /data/);
});

test('data export は既定で軽量版（shader_cache / vulkan / logs を除く）。--full で全部', () => {
  assert.equal(godra(['start']).code, 0);
  const mk = 'for d in ["shader_cache", "vulkan", "logs", "saves"]:\n\tDirAccess.make_dir_recursive_absolute("user://" + d)\n\tvar f = FileAccess.open("user://" + d + "/x.txt", FileAccess.WRITE)\n\tf.store_string("x")\n\tf.close()\nreturn 1';
  assert.equal(godra(['exec', mk]).code, 0);
  assert.equal(godra(['stop']).code, 0);
  const has = (dir, name) => fs.readdirSync(dir, { recursive: true }).some((p) => p.split(path.sep).includes(name));
  const slim = path.join(root, 'slim');
  const full = path.join(root, 'full');
  const r = godra(['data', 'export', slim]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /軽量|キャッシュとログは除外/);
  assert.ok(has(slim, 'saves'), 'セーブは残る');
  for (const d of ['shader_cache', 'vulkan', 'logs']) assert.ok(!has(slim, d), `${d} は除く`);
  assert.equal(godra(['data', 'export', full, '--full']).code, 0);
  for (const d of ['shader_cache', 'vulkan', 'logs', 'saves']) assert.ok(has(full, d), `--full には ${d} が入る`);
});
