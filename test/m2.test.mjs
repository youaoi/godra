// M2: freeze / thaw / step / until / report / input（時間を数えて、決定的に動くことを確かめる）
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
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m2-')));
const env = { ...process.env, GODRA_HOME: path.join(root, 'state'), NO_COLOR: '1' };
const proj = path.join(root, 'proj');
const godra = (args, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: proj, env, encoding: 'utf8', timeout: 400_000, input });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const main = (field) => JSON.parse(godra(['exec', `root.get_node("Main").${field}`, '--json']).out).result.value;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(() => {
  fs.cpSync(FIXTURE, proj, { recursive: true });
  const git = (a) => execFileSync('git', ['-C', proj, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  git(['init', '-q', '-b', 'main']); git(['add', '-A']); git(['commit', '-qm', 'init']);
  const r = godra(['start', '--frozen']);
  assert.equal(r.code, 0, r.err);
});
after(() => { godra(['stop', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('--frozen で始めると、時間が進まない', async () => {
  assert.match(godra(['state']).out, /frozen/);
  const t0 = main('ticks');
  await sleep(400);
  assert.equal(main('ticks'), t0);
  assert.equal(t0, 0);
});

test('step N は _process と _physics_process をちょうど N 回ずつ進める', () => {
  const r = godra(['step', '10']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\+10f /);
  assert.equal(main('ticks'), 10);
  assert.equal(main('phys'), 10);
  godra(['step', '7']);
  assert.equal(main('ticks'), 17);
  assert.equal(main('phys'), 17);
});

test('step --ms は 60fps でフレームに換算される', () => {
  const before = main('ticks');
  assert.match(godra(['step', '--ms', '500']).out, /^\+30f /);
  assert.equal(main('ticks'), before + 30);
});

test('step --until は、条件が満たされた時点で止まる。満たされなければ exit 5', () => {
  const before = main('ticks');
  const r = godra(['step', '--until', `root.get_node("Main").ticks >= ${before + 25}`, '--max-ms', '5s']);
  assert.match(r.out, /met=true/);
  assert.equal(main('ticks'), before + 25);
  const never = godra(['step', '--until', 'false', '--max-ms', '200ms']);
  assert.equal(never.code, 5);
  assert.match(never.err, /満たされませんでした/);
});

test('step --report は前後の値を出す', () => {
  const b = main('ticks');
  const r = godra(['step', '3', '--report', 'root.get_node("Main").ticks']);
  assert.match(r.out, new RegExp(`report: root\\.get_node\\("Main"\\)\\.ticks: ${b}→${b + 3}`));
  assert.equal(JSON.parse(godra(['step', '1', '--report', 'root.get_node("Main").hp', '--json']).out).result.reports[0].after, 3);
});

test('凍結していないときの step は exit 1（NOT_FROZEN）。thaw で時間が進み、freeze で止まる', async () => {
  assert.equal(godra(['thaw']).code, 0);
  const s = godra(['step']);
  assert.equal(s.code, 1);
  assert.match(s.err, /NOT_FROZEN/);
  const a = main('ticks');
  await sleep(500);
  assert.ok(main('ticks') > a, 'thaw しても時間が進まない');
  assert.equal(godra(['freeze']).code, 0);
  const b = main('ticks');
  await sleep(300);
  assert.equal(main('ticks'), b);
});

test('凍結中の CPU 使用率が低い', async () => {
  const info = JSON.parse(fs.readFileSync(path.join(env.GODRA_HOME, 'sessions', fs.readdirSync(path.join(env.GODRA_HOME, 'sessions'))[0], 'session.json'), 'utf8'));
  // ps の %cpu は「起動からの平均」なので、起動直後は import などの負荷を含み、混んだ CI では 30% を超えうる。
  // 凍結しているなら、平均は時間とともに下がる。しきい値は変えずに、下がるまで（最長 12 秒）見直す。凍結していても busy loop なら、下がらずに落ちる
  const sample = () => Number(execFileSync('ps', ['-o', '%cpu=', '-p', String(info.godotPid)]).toString().trim());
  let cpu;
  for (let i = 0; i < 8; i++) {
    await sleep(1500);
    cpu = sample();
    if (cpu < 30) break;
  }
  assert.ok(cpu < 30, `CPU が高すぎる: ${cpu}%`);
});

test('input: 凍結中はキューに積まれ、step の指定フレームで届く', () => {
  const q = godra(['input', 'action', 'jump']);
  assert.equal(q.code, 0, q.err);
  assert.match(q.out, /queued 2 ev \(use step\)/);
  assert.equal(main('jumps'), 0);
  godra(['step', '2']);
  assert.equal(main('jumps'), 1);
  godra(['input', 'action', 'jump', '--at', '3f']);
  godra(['step', '3']);
  assert.equal(main('jumps'), 1, '3 フレーム目より前には届かない');
  godra(['step', '1']);
  assert.equal(main('jumps'), 2, '3 フレーム目に届く');
});

test('input: hold の長さだけ押され続ける。キーは _input にも届く', () => {
  const h0 = main('held');
  godra(['input', 'key', 'Space', '--hold', '4f', '--then-step', '10']);
  assert.equal(main('held') - h0, 4);
  assert.ok(main('keys_seen').includes('Space'));
  godra(['input', 'key', 'Ctrl+S', '--then-step', '2']);
  assert.ok(main('keys_seen').includes('Ctrl+S'));
});

test('input: click と seq と、エラー', () => {
  godra(['input', 'click', '120,80', '--then-step', '3']);
  assert.deepEqual(main('clicks').at(-1), [120, 80]);
  const seq = JSON.stringify([{ kind: 'action', action: 'jump', at: '0f' }, { kind: 'action', action: 'jump', at: '5f' }]);
  const j0 = main('jumps');
  assert.equal(godra(['input', 'seq', '-'], seq).code, 0);
  godra(['step', '10']);
  assert.equal(main('jumps') - j0, 2);
  const bad = godra(['input', 'key', 'NoSuchKey']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /KEY_UNKNOWN/);
  assert.match(godra(['input', 'action', 'nope']).err, /ACTION_UNKNOWN/);
  assert.equal(godra(['input', 'wat']).code, 2);
});
