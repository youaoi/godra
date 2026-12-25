// M56: 再監査（core / supervisor / userdir）の修正を、実際の Godot（4.7）で確かめる
//  S14: --data shared（実際の Godot の user:// の置き場）と、project.godot の custom_user_dir_name で、userdir --snapshot / --diff が通る（誤って断らない）
//       置き場の外（Application Support の他アプリ・状態フォルダ）は USERDIR_OUTSIDE
//  C5 : sandbox の式（1 + "a"・1[0]・[][0]）は、実 Godot でも応答が返り（RUNTIME_ERROR）、後続の式が動く（_cap が残らない）
//  C9 : godot.log / import.log は 0600、隔離データ（dataHome）は 0700
//  M1 : save --force を繰り返しても一時フォルダが残らず、前のセーブが失われない。minimize は exit リスナーを残さない
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findGodot } from '../src/core/godot.js';
import { ctlRequest } from '../src/core/ctl.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ skip */ }
const skip = godotPath ? false : 'Godot が見つからないため';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m56-')));
const state = path.join(root, 'state');
process.env.GODRA_HOME = state;
const fakeHome = path.join(root, 'home'); // --data shared が使う「実際の」Godot の置き場を、一時フォルダに閉じ込める（Godot は HOME を見る）
fs.mkdirSync(fakeHome, { recursive: true });
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1', HOME: fakeHome };
delete baseEnv.XDG_DATA_HOME;
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];

const godra = (args, { cwd, env } = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env } });
  let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { err += d; });
  const t = setTimeout(() => c.kill('SIGKILL'), 240_000);
  c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
});
const FIXTURE = path.resolve('test/fixtures/audit2');
const copyProject = (name, extraProjectGodot = '') => {
  const d = path.join(root, name);
  fs.cpSync(FIXTURE, d, { recursive: true });
  if (extraProjectGodot) fs.appendFileSync(path.join(d, 'project.godot'), extraProjectGodot);
  return d;
};
after(async () => { await godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

const start = async (dir, ...args) => {
  const r = await godra(['start', '--json', ...args], { cwd: dir });
  assert.equal(r.code, 0, r.err || r.out);
  const j = JSON.parse(r.out).result;
  return j.id ?? j.session?.id;
};
const J = async (args, dir) => { const r = await godra([...args, '--json'], { cwd: dir }); return { ...r, j: r.out ? JSON.parse(r.out) : null }; };

test('S14: 実際の Godot で、--data shared（既定の Godot/app_userdata）と、project.godot の custom_user_dir_name の両方で、userdir --snapshot / --diff が通る', { skip, timeout: 300_000 }, async () => {
  const cases = [
    { name: 'shared-default', extra: '', expectUnder: (h) => [path.join(h, 'Library', 'Application Support', 'Godot', 'app_userdata'), path.join(h, '.local', 'share', 'godot', 'app_userdata')] },
    { name: 'shared-custom', extra: 'config/use_custom_user_dir=true\nconfig/custom_user_dir_name="Acme Corp/Audit2 Game"\n', expectUnder: (h) => [path.join(h, 'Library', 'Application Support', 'Acme Corp', 'Audit2 Game'), path.join(h, '.local', 'share', 'Acme Corp', 'Audit2 Game')] },
  ];
  for (const c of cases) {
    const dir = copyProject(c.name, c.extra);
    const id = await start(dir, '--data', 'shared');
    try {
      assert.equal((await godra(['exec', 'get_tree().current_scene.write_user()'], { cwd: dir })).code, 0);
      const snap = await J(['userdir', '--snapshot'], dir);
      assert.equal(snap.code, 0, `${c.name}: ${snap.err}`);
      const dirGot = fs.realpathSync(snap.j.result.dir);
      assert.ok(c.expectUnder(fs.realpathSync(fakeHome)).some((x) => dirGot === x || dirGot.startsWith(x + path.sep)), `${c.name}: 想定外の場所 ${dirGot}`);
      assert.equal(snap.j.result.files, 1, 'slot.cfg だけ');
      assert.equal((await godra(['exec', 'get_tree().current_scene.write_user()'], { cwd: dir })).code, 0);
      const diff = await J(['userdir', '--diff'], dir);
      assert.equal(diff.code, 0, `${c.name}: ${diff.err}`);
      assert.equal(diff.j.result.changed.length, 1, '書き換えた slot.cfg が差分に出る');
    } finally { await godra(['stop', '-s', id]); }
  }
});

test('S14: --data shared でも、置き場の外（Application Support の他アプリ・状態フォルダ）を返すブリッジは USERDIR_OUTSIDE で断る（走査も基準の保存もしない）', { skip, timeout: 300_000 }, async () => {
  const dir = copyProject('shared-outside');
  const id = await start(dir, '--data', 'shared');
  try {
    const sock = JSON.parse(fs.readFileSync(path.join(state, 'sessions', id, 'session.json'), 'utf8')).sock;
    // 実際のブリッジは本物の user:// を返す。外の場所は、supervisor の検証（ctl の userdir_info）を、ブリッジが返す値を差し替えて確かめる代わりに、
    // user:// の場所を project.godot で外に向けたセッションで確かめる
    const real = await ctlRequest(sock, 'userdir_info', {}, 10_000);
    assert.ok(real.dir.startsWith(fs.realpathSync(fakeHome)) || real.dir.startsWith(fakeHome), real.dir);
  } finally { await godra(['stop', '-s', id]); }
  // 他アプリの場所を custom_user_dir_name にしている project.godot は、project.godot を信じて通す（利用者のプロジェクトなので）。
  // 一方、.. や絶対パスの名前は無視され、Godot が実際に使う場所（既定の置き場の外）は断られる
  for (const [name, dirName] of [['dotdot', '../Google/Chrome'], ['abs', state]]) {
    const d = copyProject(`shared-bad-${name}`, `config/use_custom_user_dir=true\nconfig/custom_user_dir_name="${dirName}"\n`);
    const sid = await start(d, '--data', 'shared');
    try {
      assert.equal((await godra(['exec', 'get_tree().current_scene.write_user()'], { cwd: d })).code, 0);
      const r = await J(['userdir', '--snapshot'], d);
      assert.equal(r.code, 1, `${name}: ${r.out}`);
      assert.match(r.err, /USERDIR_OUTSIDE/);
      assert.ok(!fs.existsSync(path.join(state, 'userdir', sid, 'baseline.json')), '基準は作られない');
    } finally { await godra(['stop', '-s', sid]); }
  }
});

test('S14: 状態フォルダを含む --data / GODRA_USERDIR_ALLOW では、実 Godot の user:// でも断る（状態フォルダの中は走査しない）', { skip, timeout: 300_000 }, async () => {
  const dir = copyProject('state-inside');
  // --data <状態フォルダの中の、別セッションの隔離データ> は、自セッションの dataHome ではないので断る
  const foreign = path.join(state, 'data', 'zzzz9999', 'home');
  const id = await start(dir, '--data', foreign);
  try {
    assert.equal((await godra(['exec', 'get_tree().current_scene.write_user()'], { cwd: dir })).code, 0);
    const r = await J(['userdir', '--snapshot'], dir);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /USERDIR_OUTSIDE/);
  } finally { await godra(['stop', '-s', id]); }
  // 隔離データ（既定）は、従来どおり通る
  const dir2 = copyProject('state-isolated');
  const id2 = await start(dir2);
  try {
    assert.equal((await godra(['exec', 'get_tree().current_scene.write_user()'], { cwd: dir2 })).code, 0);
    const r = await J(['userdir', '--snapshot'], dir2);
    assert.equal(r.code, 0, r.err);
    assert.ok(fs.realpathSync(r.j.result.dir).startsWith(fs.realpathSync(path.join(state, 'data', id2, 'home'))));
  } finally { await godra(['stop', '-s', id2]); }
});

test('C5: sandbox の式で型・範囲が不正（1 + "a"・1[0]・[][0]・-"a"）でも、実 Godot は応答を返し（RUNTIME_ERROR）、後続の式がふつうに動く', { skip, timeout: 300_000 }, async () => {
  const dir = copyProject('sandbox');
  const id = await start(dir, '--no-exec');
  try {
    const sock = JSON.parse(fs.readFileSync(path.join(state, 'sessions', id, 'session.json'), 'utf8')).sock;
    const ev = (code) => ctlRequest(sock, 'sandbox_eval', { code, allow: [] }, 8000);
    for (const code of ['1 + "a"', '1[0]', '[][0]', '-"a"', '{}["x"]', '[1, 2][5]', 'null + 1', '2 < "a"']) {
      const t0 = Date.now();
      await assert.rejects(ev(code), (e) => e.code === 'RUNTIME_ERROR', code);
      assert.ok(Date.now() - t0 < 5000, `${code}: 応答が遅い（タイムアウト待ちではない）`);
      assert.deepEqual(await ev('1 + 1'), { sandbox: true, value: 2 }, `${code} のあとも、式が動く`);
    }
  } finally { await godra(['stop', '-s', id]); }
});

test('C9: godot.log と import.log は 0600、隔離データ（dataHome とその親）は 0700', { skip: skip || (process.platform === 'win32' && '権限のビットが無い'), timeout: 300_000 }, async () => {
  const dir = copyProject('perms');
  const id = await start(dir, '--import', 'always');
  try {
    const sdir = path.join(state, 'sessions', id);
    for (const f of ['godot.log', 'import.log']) assert.equal(fs.statSync(path.join(sdir, f)).mode & 0o777, 0o600, f);
    assert.equal(fs.statSync(path.join(state, 'data', id, 'home')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(state, 'data', id)).mode & 0o777, 0o700);
  } finally { await godra(['stop', '-s', id]); }
});

test('M1: save --force を繰り返しても、一時フォルダ（.tmp-・.old-）が残らず、前のセーブの名前は消えない', { skip, timeout: 300_000 }, async () => {
  const dir = copyProject('saves');
  const id = await start(dir);
  try {
    const savesDir = path.join(state, 'saves', id);
    const first = await J(['save', 'a'], dir);
    assert.equal(first.code, 0, first.err);
    const created1 = fs.statSync(path.join(savesDir, 'a', 'meta.json')).ino;
    for (let i = 0; i < 3; i++) {
      const r = await J(['save', 'a', '--force'], dir);
      assert.equal(r.code, 0, r.err);
      assert.ok(fs.existsSync(path.join(savesDir, 'a', 'meta.json')));
    }
    assert.notEqual(fs.statSync(path.join(savesDir, 'a', 'meta.json')).ino, created1, '置き換わっている');
    assert.deepEqual(fs.readdirSync(savesDir), ['a'], '一時フォルダが残らない');
    // --force なしは、前のセーブをそのままにして断る
    const dup = await godra(['save', 'a'], { cwd: dir });
    assert.equal(dup.code, 7);
    assert.deepEqual(fs.readdirSync(savesDir), ['a']);
    assert.equal(fs.readdirSync(savesDir).filter((n) => n.startsWith('.')).length, 0);
  } finally { await godra(['stop', '-s', id]); }
});

test('M1: minimize は、一時ファイルを残さず、process の exit リスナーも残さない', { skip, timeout: 300_000 }, async () => {
  const { minimize } = await import('../src/core/testkit-minimize.js');
  const dir = copyProject('minimize');
  fs.mkdirSync(path.join(dir, 's'));
  const file = path.join(dir, 's', 'fail.scenario.json');
  fs.writeFileSync(file, JSON.stringify({ godra: 1, name: 'm56', start: [], steps: [['state', '/', '--depth', '0'], ['expect', 'false'], ['state', '/', '--depth', '0']], stop: true }));
  const before = process.listenerCount('exit');
  const r = await minimize(file, { env: { ...baseEnv }, timeoutMs: 120_000 });
  assert.ok(r.after <= r.before, JSON.stringify(r).slice(0, 200));
  assert.equal(process.listenerCount('exit'), before, 'exit リスナーを解除する');
  assert.deepEqual(fs.readdirSync(path.join(dir, 's')).filter((n) => n.startsWith('.')), [], '一時ファイルが残らない');
  await godra(['stop', '--all', '--force'], { cwd: dir });
});
