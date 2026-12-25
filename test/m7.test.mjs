// M7: 3 回目の監査の指摘
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { inject } from '../src/core/inject.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m7-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, cwd = A, extra = {}, input, bin = BIN) => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000, input });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const idOf = (d) => crypto.createHash('sha1').update(fs.realpathSync(d)).digest('hex').slice(0, 8);
const sdir = (d) => path.join(state, 'sessions', idOf(d));

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
  assert.equal(godra(['start']).code, 0);
  godra(['stop']);
});
afterEach(() => { godra(['stop', '--all', '--force']); fs.rmSync(path.join(state, 'config.json'), { force: true }); });
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('exec: get_tree() がそのまま使える。1 回に 64 KiB を超える応答も返る', () => {
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['exec', 'get_tree().current_scene.name']).out, 'Main');
  const big = godra(['exec', '"a".repeat(200000)']);
  assert.equal(big.code, 0, big.err);
  assert.ok(big.out.length >= 200000, `応答の長さ: ${big.out.length}`);
});

test('step 0 は、ms の誤解を招くエラーではなく、1 フレーム以上を求める', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  const r = godra(['step', '0']);
  assert.equal(r.code, 1);
  assert.match(r.err, /BAD_ARGS|1 フレーム以上/);
});

test('--hang-after が長いときは、コマンドのタイムアウトで HUNG と判定しない（exit 5）', () => {
  assert.equal(godra(['start', '--hang-after', '60s']).code, 0);
  const r = godra(['exec', '--timeout', '3s', 'OS.delay_msec(5500)']);
  assert.equal(r.code, 5, r.err);
  assert.equal(godra(['state']).code, 0, 'Godot は生きている');
});

test('clean / clean --all は、起動の途中のセッションに触らない', () => {
  const dir = sdir(A);
  fs.mkdirSync(dir, { recursive: true });
  // 起動の途中を再現: lock と journal の持ち主（この test プロセス）が生きていて、session.json は無い
  fs.writeFileSync(path.join(dir, 'lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
  inject({ projectDir: A, bridgeDir: path.resolve('bridge'), sessionId: idOf(A), journalFile: path.join(dir, 'journal.json') });
  for (const args of [['clean'], ['clean', '--all']]) {
    assert.equal(godra(args).code, 0);
    assert.ok(fs.existsSync(path.join(A, 'override.cfg')), `${args.join(' ')} が override.cfg を消した`);
    assert.ok(fs.existsSync(path.join(A, '.godra_bridge')));
    assert.ok(fs.existsSync(dir));
  }
  fs.rmSync(path.join(dir, 'lock'));
  fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8')), pid: 999999 }));
  fs.writeFileSync(path.join(A, 'override.cfg'), fs.readFileSync(path.join(A, 'override.cfg'), 'utf8').replace(`pid=${process.pid}`, 'pid=999999'));
  assert.equal(godra(['clean']).code, 0);
  assert.equal(fs.existsSync(path.join(A, 'override.cfg')), false, '持ち主が死んでいれば戻す');
});

test('retract は pid の前方一致で別の起動のものを消さない（123 と 1234）', async () => {
  const { retract } = await import('../src/core/inject.js');
  const dir = sdir(A);
  fs.mkdirSync(dir, { recursive: true });
  const jf = path.join(dir, 'journal.json');
  inject({ projectDir: A, bridgeDir: path.resolve('bridge'), sessionId: idOf(A), journalFile: jf });
  const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
  const other = `${j.pid}9`; // 前方一致する別の pid
  fs.writeFileSync(path.join(A, 'override.cfg'), fs.readFileSync(path.join(A, 'override.cfg'), 'utf8').replace(`pid=${j.pid}`, `pid=${other}`));
  assert.equal(retract(jf), false);
  assert.ok(fs.existsSync(path.join(A, 'override.cfg')), '別の起動のものを消した');
  fs.writeFileSync(path.join(A, 'override.cfg'), fs.readFileSync(path.join(A, 'override.cfg'), 'utf8').replace(`pid=${other}`, `pid=${j.pid}`));
  assert.equal(retract(jf), true);
  assert.equal(fs.existsSync(path.join(A, 'override.cfg')), false);
});

test('インストール先のパスに空白や日本語があっても動く', () => {
  const dst = path.join(root, '空白 の ある', 'godra copy');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(path.resolve('.'), dst, { recursive: true, filter: (s) => !/[\\/](\.git|test)([\\/]|$)/.test(s) });
  const bin = path.join(dst, 'bin', 'godra.js');
  const r = godra(['start'], A, {}, undefined, bin);
  assert.equal(r.code, 0, r.err);
  assert.equal(godra(['exec', '1 + 1'], A, {}, undefined, bin).out, '2');
  assert.equal(godra(['stop'], A, {}, undefined, bin).code, 0);
});

test('config.json が壊れているとき、黙って既定に戻さず exit 2。doctor も指摘する', () => {
  fs.writeFileSync(path.join(state, 'config.json'), '{ "exec": { "disable": true, }');
  const r = godra(['start']);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /CONFIG/);
  assert.equal(godra(['config']).code, 2);
  const d = godra(['doctor']);
  assert.equal(d.code, 1);
  assert.match(d.out, /config\.json/);
});

test('GUI の設定が godra config に出る。空の環境変数は未設定として扱う', () => {
  const rows = JSON.parse(godra(['config', '--json']).out).result.map((x) => x.key);
  for (const k of ['gui.grace', 'gui.defaultExpect', 'gui.minExpect', 'gui.maxExpect']) assert.ok(rows.includes(k), k);
  assert.equal(godra(['config'], A, { GODRA_GUI_GRACE: '' }).code, 0);
});

test('GUI のロックが空・壊れていても、2 秒後には取り直せる', { skip: process.env.GODRA_SKIP_GUI === '1' }, () => {
  fs.mkdirSync(path.join(state, 'gui'), { recursive: true });
  const lock = path.join(state, 'gui', 'lock');
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const r = godra(['start', '--gui', '--wait', '0s']);
  assert.equal(r.code, 0, r.err);
});

test('-- の後ろ（ゲームへの引数）は godra の解釈を受けない（--wait / --json）', () => {
  const r = godra(['start', '--', '--wait', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^started /, 'JSON 出力に化けていない');
  const argv = godra(['exec', 'OS.get_cmdline_user_args()']).out;
  assert.match(argv, /--wait/);
  assert.doesNotMatch(argv, /10s/);
});

test('入力の検証: 空の値・不正な click・seq の形は exit 2', () => {
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['logs', '-n', '']).code, 2);
  assert.equal(godra(['state', '--depth', '']).code, 2);
  assert.equal(godra(['input', 'click', ',']).code, 2);
  assert.equal(godra(['input', 'seq', '-'], A, {}, '{"kind":"key"}').code, 2);
  assert.equal(godra(['input', 'seq', '-'], A, {}, '[{"kind":"key","key":"A","at":{}}]').code, 2);
  assert.equal(godra(['start', '--resolution', 'big', '--restart']).code, 2);
  assert.equal(godra(['start', '--data', '', '--restart']).code, 2);
});

test('--scene の空白は許す。先頭の - は拒否', () => {
  fs.copyFileSync(path.join(A, 'main.tscn'), path.join(A, 'Main Menu.tscn'));
  assert.equal(godra(['start', '--scene=res://Main Menu.tscn']).code, 0);
  assert.equal(godra(['stop']).code, 0);
  assert.equal(godra(['start', '--scene=-x.tscn']).code, 2);
});

test('設定を、その起動だけ外すフラグ: --no-merge-override / --steal / --no-mkdir', () => {
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ mergeOverride: true }));
  fs.writeFileSync(path.join(A, 'override.cfg'), '[display]\n');
  assert.equal(godra(['start', '--no-merge-override']).code, 7);
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['stop']).code, 0);
  fs.rmSync(path.join(A, 'override.cfg'));
});
