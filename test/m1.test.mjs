// M1: find / state（パス・グループ）/ exec / logs / フリーズ検知
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m1-')));
const env = { ...process.env, GODRA_HOME: path.join(root, 'state'), NO_COLOR: '1' };
const proj = path.join(root, 'proj');
const godra = (args, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: proj, env, encoding: 'utf8', timeout: 400_000, input });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const json = (args) => JSON.parse(godra([...args, '--json']).out).result;
const sessionDir = () => path.join(env.GODRA_HOME, 'sessions', fs.readdirSync(path.join(env.GODRA_HOME, 'sessions'))[0]);

before(() => {
  fs.cpSync(FIXTURE, proj, { recursive: true });
  const git = (a) => execFileSync('git', ['-C', proj, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  git(['init', '-q', '-b', 'main']); git(['add', '-A']); git(['commit', '-qm', 'init']);
  const r = godra(['start', '--hang-after', '2s']);
  assert.equal(r.code, 0, r.err);
});
after(() => { godra(['stop', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('find: パターン・型・件数の上限', () => {
  assert.equal(godra(['find', 'Main']).out.split('\n')[0].split(' ')[0], '/root/Main');
  assert.match(godra(['find', '*', '--type', 'Node2D']).out, /^\/root\/Main\/Player Node2D$/);
  const r = godra(['find', '*', '--max', '1']);
  assert.match(r.out, /more \(--max\)/);
  assert.equal(godra(['find', 'NoSuchNode']).out, '(no match)');
  assert.equal(json(['find', 'Player']).matches[0].path, '/root/Main/Player');
});

test('state: ノードのパス・fields・watch グループ', () => {
  const n = json(['state', '/root/Main/Player']).node;
  assert.deepEqual(n.props.position, [10, 20]);
  const only = json(['state', '/root/Main', '--fields', 'hp']).node;
  assert.deepEqual(only.props, { hp: 3 });
  const tree = json(['state', '/root/Main', '--depth', '1']).node;
  assert.deepEqual(tree.children.map((c) => c.path).sort(), ['/root/Main/Bg', '/root/Main/Hud', '/root/Main/Player']);
  const w = json(['state']).watched;
  assert.equal(w[0].path, '/root/Main');
  assert.equal(w[0].state.hp, 3);
  const missing = godra(['state', '/root/Nope']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /NODE_NOT_FOUND/);
  assert.match(godra(['state', '/root/Main']).out, /hp=3/);
});

test('exec: 式・文・複数行・stdin', () => {
  assert.equal(godra(['exec', '1 + 2']).out, '3');
  assert.equal(godra(['exec', 'root.get_node("Main").hp']).out, '3');
  assert.equal(godra(['exec', 'var a = 5\nreturn a * 2']).out, '10');
  assert.equal(godra(['exec', '-'], 'Vector2(1, 2)').out, '[1,2]');
  assert.equal(godra(['exec', 'root.get_node("Main").hp = 7']).out, 'null');
  assert.equal(godra(['exec', 'root.get_node("Main").hp']).out, '7');
  assert.equal(godra(['exec', 'root.get_node("Main").hp = 3']).code, 0);
});

test('exec: コンパイルエラーは行番号つきで exit 1。実行時エラーも exit 1', () => {
  const c = godra(['exec', 'var x = 1\nfoo bar baz']);
  assert.equal(c.code, 1, c.err);
  assert.match(c.err, /COMPILE_ERROR/);
  assert.match(c.err, /2 行目/);
  const r = godra(['exec', 'var n = null\nn.explode()']);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /RUNTIME_ERROR|COMPILE_ERROR/);
});

test('logs: print がログに出て、--since で続きだけ読める', async () => {
  godra(['exec', 'print("HELLO_GODRA_1")']);
  await new Promise((r) => setTimeout(r, 300));
  const a = json(['logs']);
  assert.ok(a.lines.some((l) => l.includes('HELLO_GODRA_1')), a.lines.join('|'));
  godra(['exec', 'print("HELLO_GODRA_2")']);
  await new Promise((r) => setTimeout(r, 300));
  const b = json(['logs', '--since', String(a.mark)]);
  assert.ok(b.lines.some((l) => l.includes('HELLO_GODRA_2')));
  assert.ok(!b.lines.some((l) => l.includes('HELLO_GODRA_1')));
  godra(['exec', 'push_error("BOOM_GODRA")']);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(json(['logs', '--errors']).lines.some((l) => l.includes('BOOM_GODRA')));
});

test('--no-exec のセッションでは exec が exit 4', () => {
  godra(['stop']);
  assert.equal(godra(['start', '--no-exec']).code, 0);
  const r = godra(['exec', '1']);
  assert.equal(r.code, 4);
  assert.match(r.err, /EXEC_DISABLED/);
  assert.equal(godra(['stop']).code, 0);
  assert.ok(fs.readdirSync(sessionDir()).includes('godot.log'));
});

test('無限ループは HUNG と判定され exit 6。行番号つきのレポートが残り、次のコマンドでも分かる', async () => {
  assert.equal(godra(['start', '--hang-after', '2s']).code, 0);
  const t0 = Date.now();
  const r = godra(['exec', '--timeout', '30s', 'var i = 0\nwhile true:\n\ti += 1']);
  assert.equal(r.code, 6, r.err);
  assert.match(r.err, /HUNG/);
  assert.ok(Date.now() - t0 < 15_000, '固まりの検知が遅い');
  const report = fs.readFileSync(path.join(sessionDir(), 'hang-report.txt'), 'utf8');
  assert.match(report, /HUNG: メインスレッドが/);
  assert.match(report, /GDScript backtrace/);
  assert.match(r.err, /exec の 3 行目/); // `i += 1`（1 行目は var、2 行目は while）
  assert.ok(!fs.existsSync(path.join(proj, 'override.cfg')));
  for (let i = 0; i < 30 && godra(['ps']).out !== '(no sessions)'; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(godra(['ps']).out, '(no sessions)');
  const next = godra(['state']);
  assert.equal(next.code, 6);
  assert.match(next.err, /HUNG/);
  assert.equal(godra(['state']).code, 3);
});

test('--hang-after 0 なら検知せず、コマンドの --timeout で exit 5 になる', () => {
  assert.equal(godra(['start', '--hang-after', '0']).code, 0);
  const r = godra(['exec', '--timeout', '3s', 'OS.delay_msec(1500)\nreturn 1']);
  assert.equal(r.code, 0, r.err);
  godra(['stop', '--force']);
});
