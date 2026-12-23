// M27: CI（混んだ共有ランナー）で出た不具合の修正。すべて headless
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';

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

const copy = (from, to) => fs.cpSync(from, to, { recursive: true, filter: (p) => path.basename(p) !== '.godot' });

before(() => {
  fs.mkdirSync(tmpdir, { recursive: true });
  copy(path.join(FIX, 'determinism'), DET);
  copy(path.join(FIX, 'test-action', 'project'), SUITE);
  copy(path.join(FIX, 'test-action', 'scenarios', 'slow'), path.join(SUITE, 'scenarios'));
  fs.copyFileSync(path.join(SUITE, 'scenarios', 'slow.scenario.json'), path.join(SUITE, 'scenarios', 'slow2.scenario.json'));
  for (const d of [DET, SUITE]) {
    fs.writeFileSync(path.join(d, '.gitignore'), '.godot/\n*.uid\n');
    execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
  }
  for (const cwd of [DET, SUITE]) { ok(['start'], { cwd }); ok(['stop'], { cwd }); } // 最初の import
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
