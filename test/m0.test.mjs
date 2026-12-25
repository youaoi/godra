// M0: start → state → stop / ps（実際に Godot を起動する統合テスト）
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
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m0-')));
const env = { ...process.env, GODRA_HOME: path.join(root, 'state'), NO_COLOR: '1' };
const proj = path.join(root, 'proj');

const godra = (args, cwd = proj) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 400_000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const git = (args, cwd = proj) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]).toString().trim();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = (cwd = proj) => JSON.parse(godra(['ps', '--json'], cwd).out).result.find((s) => s.project === fs.realpathSync(cwd));

before(() => {
  fs.cpSync(FIXTURE, proj, { recursive: true });
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);
});

after(() => {
  godra(['stop', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('start → state → ps → stop。実行中も後も git status が汚れない', () => {
  // 初回は .godot が無いので import が走る。import が作る .uid は、プロジェクト側の成果物として baseline に入れる
  let r = godra(['start']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^started [0-9a-f]{8} proj headless pid=\d+ res:\/\/main\.tscn$/);
  git(['add', '-A']);
  git(['commit', '-qm', 'import']);

  assert.equal(git(['status', '--porcelain']), '', '起動中に追跡外のファイルが出ている');
  assert.ok(!fs.existsSync(path.join(proj, 'override.cfg')), 'override.cfg が残っている');
  assert.ok(!fs.existsSync(path.join(proj, '.godra_bridge')), '.godra_bridge が残っている');

  r = godra(['state']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out.split('\n')[0], /^main\.tscn f=\d+ t=[\d.]+s running nodes=\d+$/);
  const j = JSON.parse(godra(['state', '--json']).out);
  assert.equal(j.ok, true);
  assert.equal(j.result.scene, 'res://main.tscn');
  assert.equal(j.result.headless, true);
  assert.ok(j.result.frames >= 1);

  r = godra(['ps']);
  assert.match(r.out, /proj\s+headless ready/);

  r = godra(['stop']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^stopped /);
  assert.equal(godra(['ps']).out, '(no sessions)');
  assert.equal(git(['status', '--porcelain']), '');
});

test('二重起動は exit 7。--restart なら再起動できる', () => {
  assert.equal(godra(['start']).code, 0);
  const first = session();
  const dup = godra(['start']);
  assert.equal(dup.code, 7);
  assert.match(dup.err, /ALREADY_RUNNING/);
  const again = godra(['start', '--restart']);
  assert.equal(again.code, 0, again.err);
  assert.notEqual(session().pid, first.pid);
  assert.equal(godra(['stop']).code, 0);
});

test('セッションが無いときは exit 3。プロジェクト外は exit 2', () => {
  assert.equal(godra(['state']).code, 3);
  assert.equal(godra(['stop']).code, 3);
  const outside = godra(['state'], root);
  assert.equal(outside.code, 2);
  assert.match(outside.err, /NO_PROJECT/);
  assert.equal(godra(['nope']).code, 2);
});

test('2 つのワークツリーを同時に起動できる（id が別）', () => {
  const wt = path.join(root, 'wt2');
  git(['worktree', 'add', '-q', '-b', 'wt2', wt]);
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['start'], wt).code, 0);
  const rows = JSON.parse(godra(['ps', '--json']).out).result;
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].id, rows[1].id);
  assert.equal(godra(['state', '-s', 'wt2']).code, 0);
  assert.equal(godra(['stop']).code, 0);
  assert.equal(godra(['stop'], wt).code, 0);
  assert.equal(git(['status', '--porcelain']), '');
  assert.equal(git(['status', '--porcelain'], wt), '');
});

test('supervisor を kill -9 しても、ゲームは 3 秒以内に終わる。次の ps で後片付けされる', async () => {
  assert.equal(godra(['start']).code, 0);
  const s = JSON.parse(fs.readFileSync(path.join(env.GODRA_HOME, 'sessions', session().id, 'session.json'), 'utf8'));
  process.kill(s.pid, 'SIGKILL');
  const t0 = Date.now();
  while (alive(s.godotPid) && Date.now() - t0 < 3000) await sleep(100);
  assert.ok(!alive(s.godotPid), 'Godot が孤児として残っている');
  assert.equal(godra(['ps']).out, '(no sessions)');
  assert.equal(godra(['start']).code, 0, '後片付けのあと再起動できる');
  assert.equal(godra(['stop']).code, 0);
});

test('stop --force は、応答しないセッションも終わらせる', async () => {
  assert.equal(godra(['start']).code, 0);
  const s = session();
  const info = JSON.parse(fs.readFileSync(path.join(env.GODRA_HOME, 'sessions', s.id, 'session.json'), 'utf8'));
  assert.equal(godra(['stop', '--force']).code, 0);
  assert.ok(!alive(info.pid) && !alive(info.godotPid));
  assert.equal(godra(['ps']).out, '(no sessions)');
});

test('既存の override.cfg があるときは触らずに exit 7', () => {
  const file = path.join(proj, 'override.cfg');
  fs.writeFileSync(file, '[display]\nwindow/size/viewport_width=640\n');
  const r = godra(['start']);
  assert.equal(r.code, 7);
  assert.match(r.err, /OVERRIDE_EXISTS/);
  assert.equal(fs.readFileSync(file, 'utf8'), '[display]\nwindow/size/viewport_width=640\n');
  assert.equal(godra(['ps']).out, '(no sessions)');
  fs.rmSync(file);
});

test('--timeout を超えたら exit 5 で後片付けされる', () => {
  const file = path.join(proj, 'slow.gd');
  fs.writeFileSync(file, 'extends Node\nfunc _init() -> void:\n\tOS.delay_msec(4000)\n');
  const scene = path.join(proj, 'slow.tscn');
  fs.writeFileSync(scene, '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://slow.gd" id="1"]\n[node name="Slow" type="Node"]\nscript = ExtResource("1")\n');
  const r = godra(['start', '--scene', 'res://slow.tscn', '--timeout', '1s']);
  assert.equal(r.code, 5, r.err);
  assert.ok(!fs.existsSync(path.join(proj, 'override.cfg')));
  assert.ok(!fs.existsSync(path.join(proj, '.godra_bridge')));
  assert.equal(godra(['ps']).out, '(no sessions)');
  fs.rmSync(file); fs.rmSync(scene);
  fs.rmSync(file + '.uid', { force: true });
});
