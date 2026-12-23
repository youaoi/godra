// M32: PR #2 の CI の失敗（4.5 系に "out" が無い）と、レビューの指摘の再現。GUI は開かない
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { redactSteps } from '../src/core/ops2-bundle.js';
import { redactEntries } from '../src/core/redact.js';
import { collectSession } from '../src/core/testkit-crashes.js';
import { stallSampler } from '../src/core/ops2-hang.js';

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/pr2');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m32-')));
const state = path.join(root, 'state');
const A = path.join(root, 'a');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT', 'GODRA_SKIP_GUI'].includes(k)) delete env[k];

const godra = (args, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env, input, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, input) => { const r = godra(args, input); assert.equal(r.code, 0, `godra ${args.join(' ')}\n${r.out}\n${r.err}`); return r; };
const json = (args) => JSON.parse(ok([...args, '--json']).out).result;
const fails = (args, code) => {
  const r = godra([...args, '--json']);
  assert.notEqual(r.code, 0, `godra ${args.join(' ')}\n${r.out}`);
  const e = JSON.parse(r.err.split('\n').pop()).error;
  assert.equal(e.code, code, r.err);
  return e;
};
const M = 'var m = get_tree().current_scene\n';
const run = (code) => JSON.parse(ok(['exec', '-f', '-', '--json'], M + code).out).result.value;
const lineOf = (text) => fs.readFileSync(path.join(FIXTURE, 'main.gd'), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
const at = (text) => `res://main.gd:${lineOf(text)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10_000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(100)) { if (fn()) return true; } return false; };
const sdir = () => path.join(state, 'sessions', fs.readdirSync(path.join(state, 'sessions'))[0]);
const statusOf = () => json(['ps'])[0]?.status;

before(() => { fs.cpSync(FIXTURE, A, { recursive: true }); ok(['start']); ok(['stop']); });
afterEach(() => { godra(['stop', '--all', '--force']); });
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// zip の中身を読む（中央ディレクトリから）。テスト用の最小の実装
function unzip(file) {
  const b = fs.readFileSync(file);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const out = {};
  let p = b.readUInt32LE(end + 16);
  for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
    const method = b.readUInt16LE(p + 10);
    const size = b.readUInt32LE(p + 20);
    const n = b.readUInt16LE(p + 28);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + n);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const body = b.subarray(start, start + size);
    out[name] = (method === 8 ? zlib.inflateRawSync(body) : body).toString('utf8');
    p += 46 + n + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}

// ---------------------------------------------------------------- 伏せ字・集計（Godot なし）

test('bundle: オプションが先の input でも、打った内容を伏せる', () => {
  const rec = (argv) => JSON.stringify({ argv, at: 't' });
  const out = redactSteps([
    ['input', '--then-step', '3', 'text', 'PRIVATE_A'],
    ['input', '--then-step=3', 'key', 'PRIVATE_B'],
    ['input', '--', 'text', 'PRIVATE_C'],
    ['input', '--hold', '2f', '--then-step', '1', 'seq', 'PRIVATE_D.json'],
    ['input', '--unknown-option', 'PRIVATE_E'],
    ['input', '--then-step', '3', 'click', '10,20'],
    ['input', 'click_node', '/root/Main/Btn'],
    ['input', 'joy_axis', '0', '-1.0'],
  ].map(rec).join('\n'));
  assert.doesNotMatch(out, /PRIVATE_/);
  const argv = out.split('\n').map((l) => JSON.parse(l).argv);
  assert.deepEqual(argv[0], ['input', 'text', '<redacted>']);
  assert.deepEqual(argv[4], ['input', '<redacted>']);
  assert.deepEqual(argv[5], ['input', '--then-step', '3', 'click', '10,20']);
  assert.deepEqual(argv[6], ['input', 'click_node', '/root/Main/Btn']);
  assert.deepEqual(argv[7], ['input', 'joy_axis', '0', '-1.0']);
});

test('crashes: 辞書・配列の変数と、ノードツリーの中の秘密も伏せる', () => {
  const vars = [
    { name: 'settings', value: { api_key: 'SECRET1', list: [{ token: 'SECRET2' }], note: 'password=SECRET3', name: 'ok' } },
    { name: 'rows', value: [{ password: 'SECRET4' }, 5] },
    { name: 'n', value: 3 },
  ];
  const [e] = redactEntries([{ message: 'x', state: { frames: [{ vars }], nodes: [{ path: '/root/Main', props: { auth_token: 'SECRET5', hp: 3 } }] } }]);
  assert.doesNotMatch(JSON.stringify(e), /SECRET/);
  assert.equal(e.state.frames[0].vars[0].value.name, 'ok');
  assert.equal(e.state.frames[0].vars[2].value, 3);
  assert.equal(e.state.nodes[0].props.hp, 3);
  assert.equal(e.state.nodes[0].path, '/root/Main');
});

test('crashes: ローテーションで godot.log.1 に移った停止時の状態と、起動初期のエラーも読む', () => {
  const dir = path.join(root, 'rotated');
  fs.mkdirSync(path.join(dir, 'breaks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'breaks', 'b1.json'), JSON.stringify({ message: 'boom', location: 'res://main.gd:3', func: 'f', stack: [{ file: 'res://main.gd', line: 3, func: 'f' }], frames: [{ vars: [] }], inputs: [] }));
  // 行の途中で切り替わっても、つなげて読めること
  fs.writeFileSync(path.join(dir, 'godot.log.1'), 'ERROR: early error\n   at: _ready (res://main.gd:1)\ngodra-break: b1.json\nSCRIPT ERROR: split');
  fs.writeFileSync(path.join(dir, 'godot.log'), ' line\n   at: f (res://main.gd:9)\n');
  const { entries } = collectSession(dir);
  assert.deepEqual(entries.map((e) => e.message).sort(), ['boom', 'early error', 'split line']);
  assert.ok(entries.find((e) => e.message === 'boom').state);
});

test('固まりのスタック: 今回の固まりで採取し終えたものだけを添付する', async () => {
  const file = path.join(root, 'stack.txt');
  const jobs = [];
  const s = stallSampler(file, () => new Promise((resolve, reject) => jobs.push({ resolve, reject })));
  const settle = () => sleep(20);
  s.start(100);
  s.start(100); // 同じ固まりでは、1 回だけ
  await settle();
  assert.equal(jobs.length, 1);
  assert.equal(s.read(100), null); // まだ終わっていない
  jobs[0].resolve({ text: 'first stall' });
  await settle();
  assert.equal(s.read(100), 'first stall');
  // 復帰して、また固まった。新しい採取が遅れる・失敗する間は、前の結果を付けない
  assert.equal(s.read(200), null);
  s.start(200);
  await settle();
  assert.equal(s.read(200), null);
  jobs[1].resolve({ error: 'sample failed' });
  await settle();
  assert.equal(s.read(200), null);
  // 古い固まりの採取が、あとから終わっても、混ざらない
  s.start(300);
  s.start(400);
  await settle();
  jobs[3].resolve({ text: 'fourth' });
  jobs[2].resolve({ text: 'third (late)' });
  await settle();
  assert.equal(s.read(400), 'fourth');
});

// ---------------------------------------------------------------- 実機

test('bundle --include-userdata: 入力の記録に入る実行した式も、秘密らしい値を伏せる', () => {
  ok(['start', '--frozen']);
  ok(['exec', '-f', '-'], 'var token="SECRETEXEC"\nreturn 1');
  ok(['input', 'key', 'A', '--then-step', '2']);
  const zip = (args) => { const out = path.join(root, 'b.zip'); ok(['bundle', '--include-userdata', '--no-shot', '--force', '-o', out, ...args]); return unzip(out); };
  const hidden = zip([])['input/input.json'];
  assert.match(hidden, /var token=/, '実行した式は、記録に残っている');
  assert.doesNotMatch(hidden, /SECRETEXEC/);
  const events = JSON.parse(hidden).entries.filter((e) => e.event);
  assert.ok(events.some((e) => e.event.key === 'A'), '--include-userdata の入力の中身（キー名）は、伏せない');
  assert.match(zip(['--show-secrets'])['input/input.json'], /SECRETEXEC/);
});

test('node set: 成分名の誤りは、何も書き換える前に断る', () => {
  ok(['start']);
  const get = () => run('return [m.rotation, m.position, m.typed]');
  assert.match(fails(['node', 'set', '/root/Main', 'rotation=3', 'position:typo=9'], 'NO_PROPERTY').message, /position:typo/);
  assert.deepEqual(get(), [0, [0, 0], []]);
  // メソッド名（length）や、数値でない成分（transform:x は Vector2）も、数値は入れられない
  fails(['node', 'set', '/root/Main', 'rotation=3', 'position:length=9'], 'PROP_FORBIDDEN');
  fails(['node', 'set', '/root/Main', 'rotation=3', 'transform:x=9'], 'PROP_FORBIDDEN');
  // 型付き配列のように、書いてみないと分からない失敗は、書き換えた分を戻す
  fails(['node', 'set', '/root/Main', 'rotation=3', 'typed=["a"]'], 'BAD_VALUE');
  assert.deepEqual(get(), [0, [0, 0], []]);
  ok(['node', 'set', '/root/Main', 'position:x=4', 'modulate:a=0.5']);
  assert.deepEqual(run('return [m.position, m.modulate.a]'), [[4, 0], 0.5]);
});

test('debug: 停止中に受け側が死んで再開し、固まったら、ハングとして検知する', async () => {
  ok(['debug', 'start', '--frozen', '--hang-after', '1s', '--break', at('var started')]);
  fails(['exec', 'get_tree().current_scene.spin()'], 'PAUSED_AT_BREAKPOINT');
  await sleep(4500); // 停止中は、--hang-after を超えても固まりにしない
  assert.equal(statusOf(), 'paused-at-breakpoint');
  const last = path.join(sdir(), 'last-exit.json');
  process.kill(JSON.parse(fs.readFileSync(path.join(sdir(), 'debug', 'hub.json'), 'utf8')).pid, 'SIGKILL');
  assert.ok(await until(() => fs.existsSync(last), 30_000), 'HUNG として止める');
  assert.equal(JSON.parse(fs.readFileSync(last, 'utf8')).reason, 'HUNG');
});

test('debug: stepout は、どの版でも呼び出し元の行で止まる（4.5 系は next の繰り返し）', () => {
  ok(['debug', 'start', '--frozen', '--break', at('var total := 0')]);
  fails(['step', '1'], 'PAUSED_AT_BREAKPOINT');
  const out = json(['stepout']);
  assert.equal(out.paused, true);
  assert.deepEqual([out.stop.func, out.stop.location, out.stop.reason], ['outer', at('return a + 1'), 'step']);
  assert.equal(statusOf(), 'paused-at-breakpoint');
  // 途中のブレークポイントには、止まる
  ok(['continue']);
  ok(['break', '--clear']);
  ok(['break', at('total += i')]);
  fails(['step', '1'], 'PAUSED_AT_BREAKPOINT');
  assert.equal(json(['stepout']).stop.location, at('total += i'));
  ok(['break', '--clear']);
  assert.equal(json(['stepout']).stop.location, at('return a + 1'));
  ok(['continue']);
  assert.equal(statusOf(), 'ready');
  assert.equal(json(['step', '2']).frames, 2);
});

test('debug: stepout が時間内に抜けられなければ、そのまま走らせる（止まったまま残らない・固まり扱いにしない）', async () => {
  ok(['debug', 'start', '--frozen', '--break', at('var n := 0')]);
  fails(['exec', 'get_tree().current_scene.call_slow()'], 'PAUSED_AT_BREAKPOINT');
  const r = json(['stepout', '--timeout', '500ms']);
  assert.equal(r.paused, false);
  await sleep(4000);
  assert.equal(statusOf(), 'ready');
  assert.equal(run('return 1'), 1);
});

test('debug: 停止中の処理の最中に届いた命令がエンジンに捨てられても、送り直す（止まったまま固まり扱いにしない）', async () => {
  ok(['debug', 'start', '--frozen', '--hang-after', '2s', '--break', at('var total := 0')]);
  fails(['step', '1'], 'PAUSED_AT_BREAKPOINT');
  assert.equal(json(['break', '--wait', '5s']).paused, true);
  // getter を読んでいる間に届いた命令は、Engine の line_poll に取り出されて捨てられる（4.5・4.6）
  const during = async (args) => {
    const reader = spawn(process.execPath, [BIN, 'state', '/root/Main', '--fields', 'heavy', '--json'], { cwd: A, env, stdio: 'ignore' });
    const done = new Promise((r) => reader.on('close', r));
    await sleep(700);
    const out = json(args);
    await done;
    return out;
  };
  assert.ok((await during(['locals'])).vars.some((v) => v.name === 'n'));
  assert.equal((await during(['continue'])).paused, false);
  await sleep(4000); // --hang-after を超えても、固まりにならない
  assert.equal(statusOf(), 'ready');
  assert.equal(run('return 1'), 1);
});
