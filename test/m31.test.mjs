// M31: 実プロジェクト（アソビBOXX）で見つかった不具合と使いにくさ
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/field');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m31-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const OUTSIDE = path.join(root, 'outside'); // プロジェクトの外

const godra = (args, { cwd = A, input } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, opts) => {
  const r = godra(args, opts);
  assert.equal(r.code, 0, `godra ${args.join(' ')}\n${r.out}\n${r.err}`);
  return r.out;
};
const J = (args, opts) => JSON.parse(ok([...args, '--json'], opts)).result;
const exec = (code) => J(['exec', code]).value;
const presses = () => exec('get_tree().current_scene.presses');
const write = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); return file; };

// 標準出力を、読まずにすぐ閉じて実行する（`… | head` で先に閉じられたのと同じ）
const closedStdout = (args, cwd = A) => new Promise((resolve) => {
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.destroy();
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, err }); });
});

// MCP は 1 回の呼び出しごとに立てる（同じサーバの中の呼び出しは並行に走るので、順番が要るテストには向かない）
const mcp = (name, args = {}) => {
  const lines = [{ id: 1, method: 'initialize', params: {} }, { id: 2, method: 'tools/call', params: { name, arguments: { cwd: A, ...args } } }];
  const r = spawnSync(process.execPath, [BIN, 'mcp'], { env: { ...env, GODRA_MCP_PERMISSION: 'exec' }, encoding: 'utf8', input: `${lines.map((l) => JSON.stringify({ jsonrpc: '2.0', ...l })).join('\n')}\n`, timeout: 120_000 });
  const res = r.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2).result;
  return { isError: !!res.isError, text: res.content[0].text };
};

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  fs.writeFileSync(path.join(A, 'item.tres'), '[gd_resource type="Resource" format=3]\n\n[resource]\n');
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
  fs.mkdirSync(OUTSIDE, { recursive: true });
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ---- 1. EPIPE --------------------------------------------------------------

test('EPIPE: 標準出力を途中で閉じられても、本来の終了コードで静かに終わる', async () => {
  for (const args of [['--help'], ['config'], ['coverage', 'run', 'smoke.scenario.json']]) {
    const r = await closedStdout(args);
    assert.equal(r.code, 0, `${args.join(' ')}: code=${r.code} ${r.signal}\n${r.err}`);
    assert.doesNotMatch(r.err, /EPIPE/, args.join(' '));
  }
  // 失敗の終了コードは、そのまま
  assert.equal((await closedStdout(['no-such-command'])).code, 2);
});

test('EPIPE: logs -f は、読み手がいなくなったら終わる（回り続けない）', async () => {
  ok(['start']);
  const r = await closedStdout(['logs', '-f']);
  assert.equal(r.signal, null, '自分で終わる');
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /EPIPE/);
});

// ---- 2. headless の画面サイズ ----------------------------------------------

const vp = () => exec('[get_tree().root.size, get_tree().root.get_node("Boot").viewport_at_ready, get_tree().current_scene.viewport_at_ready]');

test('headless: ルートウィンドウがプロジェクトの基準サイズになり、座標・ui・textcheck が実機と同じになる', () => {
  ok(['start', '--frozen']);
  assert.deepEqual(vp(), [[1920, 1080], [1920, 1080], [1920, 1080]], 'ルート・autoload の _ready・メインシーンの _ready');
  assert.deepEqual(J(['ui']).viewport, [1920, 1080]);
  assert.deepEqual(J(['state', '/root', '--depth', '0', '--fields', 'size']).node.props.size, [1920, 1080]);
  assert.deepEqual(J(['textcheck']).runs[0].window, [1920, 1080]);
  ok(['input', 'click_node', '/root/Main/Corner', '--then-step', '3']);
  ok(['input', 'click', '1830,1020', '--then-step', '3']);
  assert.equal(presses().Corner, 2);
});

test('headless: --resolution が効く。画面座標と --space window の変換も合う', () => {
  ok(['start', '--frozen', '--resolution', '1280x720']);
  assert.deepEqual(vp(), [[1280, 720], [1920, 1080], [1920, 1080]]);
  assert.deepEqual(J(['textcheck']).runs[0].window, [1280, 720]);
  ok(['input', 'click', '1830,1020', '--then-step', '3']);
  ok(['input', 'click', '1220,680', '--space', 'window', '--then-step', '3']);
  ok(['input', 'click_node', '/root/Main/Corner', '--then-step', '3']);
  assert.equal(presses().Corner, 3);
});

// ---- 3. thaw のヒント ------------------------------------------------------

test('thaw: headless で実時間でないときは、速く進むことを知らせる。--help にも --realtime がある', () => {
  assert.match(ok(['--help']), /--realtime/);
  assert.match(ok(['start', '--help']), /--realtime/);
  ok(['start', '--frozen']);
  assert.match(ok(['thaw']), /^running\n.*start --realtime/);
  ok(['freeze']);
  assert.match(J(['thaw']).hint, /start --realtime/);
  ok(['start', '--frozen', '--realtime', '--restart']);
  assert.equal(ok(['thaw']), 'running');
  assert.equal(J(['thaw']).hint, undefined);
});

// ---- 4. steps の中の start -------------------------------------------------

test('steps の start: 警告を出し、run の終了時にそのセッションを止める', () => {
  const f = write(path.join(A, 'sc', 'in-steps.scenario.json'), { godra: 1, steps: [['start', '--frozen'], ['step', '2']] });
  const out = ok(['run', f]);
  assert.match(out, /warning: .*"start"/);
  assert.equal(J(['ps']).length, 0, '止めている');
  const r = J(['run', f]);
  assert.match(r.warnings[0], /最上位の "start"/);
  ok(['test', f]);
  ok(['test', f]);
  assert.equal(J(['ps']).length, 0);
  // --keep と "stop": false は、残す
  ok(['run', f, '--keep']);
  assert.equal(J(['ps']).length, 1);
  ok(['stop']);
  ok(['run', write(path.join(A, 'sc', 'keep.scenario.json'), { godra: 1, stop: false, steps: [['start', '--frozen']] })]);
  assert.equal(J(['ps']).length, 1);
});

test('steps の start: 自分で起動していないセッションは止めない', () => {
  ok(['start', '--frozen']);
  const f = write(path.join(A, 'sc', 'busy.scenario.json'), { godra: 1, steps: [['start', '--frozen']] });
  assert.equal(godra(['run', f]).code, 1, 'ALREADY_RUNNING で失敗する');
  assert.equal(J(['ps']).length, 1);
});

// ---- 5. determinism にプロジェクト外のシナリオ -----------------------------

test('determinism: プロジェクトの外にあるシナリオは、cwd（または -s）のプロジェクトで流す', () => {
  const plain = write(path.join(OUTSIDE, 'plain.scenario.json'), { godra: 1, steps: [['step', '5']] });
  const r = godra(['determinism', '--steps', plain]);
  assert.equal(r.code, 0, r.err);
  const withStart = write(path.join(OUTSIDE, 'start.scenario.json'), { godra: 1, start: ['--frozen'], stop: false, steps: [['step', '5']] });
  const s = godra(['determinism', '--steps', withStart]);
  assert.equal(s.code, 0, s.err);
  ok(['start', '--frozen', '--name', 'field-a']);
  const t = godra(['determinism', '-s', 'field-a', '--steps', plain], { cwd: OUTSIDE });
  assert.equal(t.code, 0, t.err);
});

// ---- 6. Label を重ねたボタン -----------------------------------------------

test('press: ボタンに重ねた Label の文字と、tooltip で押せる', () => {
  ok(['start', '--frozen']);
  for (const [text, key] of [['トランプ', 'CardBtn'], ['オセロ', 'ChildBtn'], ['せってい', 'GearBtn'], ['どうぶつ', 'Tile'], ['あそぶ', 'Named']]) {
    const r = godra(['press', text, '--then-step', '3']);
    assert.equal(r.code, 0, `${text}: ${r.err}`);
    assert.equal(presses()[key], 1, text);
  }
  assert.equal(J(['press', 'トランプ', '--type', 'Button', '--then-step', '3']).path, '/root/Main/CardBtn');
  assert.equal(presses().CardBtn, 2);
  // 押せるものが重なっていない見出しは、従来どおり見つからない
  const miss = godra(['press', 'タイトル']);
  assert.equal(miss.code, 1);
  assert.match(miss.err, /NOT_FOUND/);
  assert.match(miss.err, /トランプ/, '押せる Label の文字も、見えているテキストに出す');
});

test('press: Label の一致が複数あれば、候補を返す', () => {
  ok(['start', '--frozen']);
  exec('var l = Label.new()\nl.text = "トランプ"\nl.position = Vector2(150, 270)\nl.size = Vector2(200, 40)\nget_tree().current_scene.add_child(l)\nreturn 1');
  const r = godra(['press', 'トランプ']);
  assert.equal(r.code, 2);
  assert.match(r.err, /AMBIGUOUS[\s\S]*CardBtn[\s\S]*ChildBtn/);
  ok(['press', 'トランプ', '--index', '1', '--then-step', '3']);
  assert.equal(presses().ChildBtn, 1);
});

test('ui と MCP の godra_act: 重ねた Label の文字で、ボタンを指せる', () => {
  ok(['start', '--frozen']);
  const card = J(['ui']).controls.find((c) => c.path === '/root/Main/CardBtn');
  assert.deepEqual(card.labels, ['トランプ']);
  assert.match(ok(['ui']), /CardBtn Button label="トランプ"/);
  const r = mcp('godra_act', { do: 'トランプを押す', thenStep: 3 });
  assert.equal(r.isError, false, r.text);
  assert.equal(presses().CardBtn, 1);
  assert.equal(mcp('godra_act', { target: 'オセロ' }).isError, false);
  assert.equal(presses().ChildBtn, 1);
});

// ---- 7. 秘密の伏せ字 -------------------------------------------------------

const writeSettings = 'var c = ConfigFile.new()\nc.set_value("ai", "api_key", "sk-SECRET123")\nc.set_value("ai", "volume", 5)\nc.set_value("auth", "user", "SECRETUSER")\nc.save("user://settings.cfg")\nvar f = FileAccess.open("user://save.json", FileAccess.WRITE)\nf.store_string(JSON.stringify({"name": "ok", "tokens": {"refresh": "SECRETREFRESH"}, "password": "SECRETPASS"}))\nf.close()\nreturn 1';

test('userdir --diff: キー名が秘密らしい値は伏せる。--show-secrets で出す', () => {
  ok(['start']);
  ok(['userdir', '--snapshot']);
  exec(writeSettings);
  for (const args of [['userdir', '--diff'], ['userdir', '--diff', '--json']]) {
    const out = ok(args);
    assert.doesNotMatch(out, /SECRET/, out);
    assert.match(out, /api_key/);
    assert.match(out, /<redacted>/);
    assert.match(out, /volume/);
  }
  assert.match(ok(['userdir', '--diff']), /--show-secrets/);
  const shown = ok(['userdir', '--diff', '--show-secrets']);
  for (const v of ['sk-SECRET123', 'SECRETUSER', 'SECRETREFRESH', 'SECRETPASS']) assert.match(shown, new RegExp(v));
  // 秘密だけが変わっても、変更の行は出る
  ok(['userdir', '--snapshot']);
  exec(writeSettings.replace('sk-SECRET123', 'sk-SECRET999'));
  const d = J(['userdir', '--diff']).changed.find((e) => e.path === 'user://settings.cfg');
  assert.equal(d.content.added, 1);
  assert.match(d.content.lines.join('\n'), /api_key=<redacted>/);
});

test('bundle: ログと user:// の秘密らしい値は伏せる。--show-secrets で入れる', () => {
  ok(['start']);
  exec(writeSettings);
  exec('print("login token=SECRETLOG ok")\nreturn 1');
  const unzip = (args) => {
    const out = path.join(root, `bundle-${args.length}.zip`);
    fs.rmSync(out, { force: true });
    ok(['bundle', '-o', out, '--include-userdata', ...args]);
    return execFileSync('unzip', ['-p', out, 'logs/godot.log', 'userdata/*settings.cfg', 'userdata/*save.json'], { encoding: 'utf8' });
  };
  const hidden = unzip([]);
  assert.doesNotMatch(hidden, /SECRET(LOG|REFRESH|PASS|USER|123)|sk-SECRET/, hidden);
  assert.match(hidden, /token=<redacted>/);
  assert.match(unzip(['--show-secrets']), /token=SECRETLOG/);
});

test('redact: 秘密らしいキーの値だけを伏せる', async () => {
  const { redactLines, redactText } = await import('../src/core/redact.js');
  const cfg = ['[s]', 'api_key="abc"', 'Password = 1234', 'empty_token=""', 'credentials={', '"user": "u",', '"n": 1', '}', 'volume=3', 'note="x}"'];
  assert.deepEqual(redactLines(cfg), ['[s]', 'api_key=<redacted>', 'Password = <redacted>', 'empty_token=""', 'credentials=<redacted>', '<redacted>', '<redacted>', '<redacted>', 'volume=3', 'note="x}"']);
  assert.equal(redactText('a token=xyz b'), 'a token=<redacted> b');
  assert.equal(redactText('Invalid access to property or key \'hp\' on a base object'), 'Invalid access to property or key \'hp\' on a base object');
});

test('crashes: 止まった時点の変数の秘密は伏せる', async () => {
  const { redactEntries } = await import('../src/core/redact.js');
  const entries = [{ message: 'x', state: { frames: [{ vars: [{ name: 'api_key', value: 'sk-1', scope: 'local' }, { name: 'hp', value: 3, scope: 'local' }] }] } }];
  const vars = redactEntries(entries)[0].state.frames[0].vars;
  assert.deepEqual(vars.map((v) => v.value), ['<redacted>', 3]);
});

// ---- 8. 終了時の定型メッセージ ---------------------------------------------

test('crashes: 終了時の定型の警告は、エラーにせず別に出す（--fail の対象外）', () => {
  ok(['start']);
  exec('var t = RenderingServer.texture_2d_create(Image.create_empty(4, 4, false, Image.FORMAT_RGBA8))\nvar n := Node.new()\nreturn 1');
  ok(['stop']);
  const r = J(['crashes']);
  assert.deepEqual(r.entries, []);
  assert.equal(r.ok, true);
  assert.ok(r.exitWarnings.some((e) => /DummyTexture/.test(e.message)), JSON.stringify(r.exitWarnings));
  assert.ok(r.exitWarnings.some((e) => /ObjectDB/.test(e.message)));
  assert.match(ok(['crashes', '--fail']), /終了時の警告/);
});

test('crashes: ほかの終了時の定型と、ゲームのエラーの区別', async () => {
  const { collect, splitExitWarnings } = await import('../src/core/testkit-crashes.js');
  const log = [
    'ERROR: 2 resources still in use at exit (run with --verbose for details).',
    '   at: clear (core/io/resource.cpp:810)',
    'ERROR: Pages in use exist at exit in PagedAllocator: N16RendererSceneCull8InstanceE',
    'ERROR: leaked at exit',
    '   at: push_error (core/variant/variant_utility.cpp:1023)',
    '   GDScript backtrace (most recent call first):',
    '       [0] _ready (res://main.gd:3)',
  ].join('\n');
  const { entries, exitWarnings } = splitExitWarnings(collect({ source: 'x', log }));
  assert.deepEqual(entries.map((e) => e.message), ['leaked at exit']);
  assert.equal(exitWarnings.length, 2);
});

// ---- 9. textcheck ----------------------------------------------------------

const overlaps = (args) => J(['textcheck', ...args]).runs[0].issues.filter((i) => i.kind === 'overlap').map((i) => i.path);

test('textcheck: ボタンに重ねた Label は overlap に数えない（--strict で数える）', () => {
  ok(['start', '--frozen']);
  assert.deepEqual(overlaps([]), []);
  assert.deepEqual(overlaps(['--strict']), ['/root/Main/Named']);
});

test('textcheck: 翻訳が読み込まれていないときは、--locales が効かないことを知らせる', () => {
  ok(['start', '--frozen']);
  assert.match(ok(['textcheck', '--locales', 'ja,en']), /note: .*--locales.*TranslationServer/);
  assert.match(J(['textcheck', '--locales', 'ja']).notes[0], /TranslationServer/);
  assert.doesNotMatch(ok(['textcheck']), /note:/);
});

// ---- 10. MCP ---------------------------------------------------------------

test('MCP: godra_ui の format: compact は、1 行ずつの要約。既定は変わらない', () => {
  ok(['start', '--frozen']);
  const full = mcp('godra_ui');
  assert.ok(JSON.parse(full.text).controls.length > 0);
  const c = mcp('godra_ui', { format: 'compact' });
  assert.equal(c.isError, false, c.text);
  assert.match(c.text, /^画面 1920x1080/);
  assert.match(c.text, /\/root\/Main\/Named Button "あそぶ"/);
  assert.ok(c.text.length < full.text.length / 2);
  assert.equal(mcp('godra_ui', { format: 'compact', output: 'summary' }).isError, true);
});

test('MCP: godra_state の depth は、path が無ければ黙って捨てずにエラー。max は watch の件数に効く', () => {
  ok(['start', '--frozen']);
  const r = mcp('godra_state', { depth: 2 });
  assert.equal(r.isError, true);
  assert.match(r.text, /path/);
  assert.equal(mcp('godra_state', { group: 'godra_watch', depth: 2 }).isError, true);
  assert.equal(mcp('godra_state', { path: '/root/Main', depth: 1 }).isError, false);
  assert.equal(JSON.parse(mcp('godra_state', { max: 1 }).text).watched.length, 1);
});

test('MCP: thenStep は数値（フレーム数）でもよい', () => {
  ok(['start', '--frozen']);
  for (const [name, args] of [
    ['godra_input', { kind: 'click_node', value: '/root/Main/Corner', thenStep: 3 }],
    ['godra_input_seq', { events: [{ kind: 'click_node', path: '/root/Main/Corner' }], thenStep: 3 }],
    ['godra_press', { text: 'はし', thenStep: 3 }],
    ['godra_act', { target: 'はし', thenStep: 3 }],
  ]) {
    const r = mcp(name, args);
    assert.equal(r.isError, false, `${name}: ${r.text}`);
  }
  assert.equal(presses().Corner, 4);
  assert.equal(mcp('godra_input', { kind: 'click_node', value: '/root/Main/Corner', thenStep: -1 }).isError, true);
  assert.equal(mcp('godra_input', { kind: 'click_node', value: '/root/Main/Corner', thenStep: true }).isError, true);
});

// ---- 11. 細かい点 ----------------------------------------------------------

test('coverage run: coverage start 中の ALREADY_RUNNING は、coverage stop を案内する', () => {
  ok(['coverage', 'start', '--frozen']);
  const r = godra(['coverage', 'run', 'smoke.scenario.json']);
  assert.equal(r.code, 7);
  assert.match(r.err, /coverage stop/);
  ok(['coverage', 'stop']);
});

test('loads --log: 同じ時刻・同じリソースの行は、まとめる', () => {
  ok(['start', '--frozen']);
  ok(['loads', '--start']);
  exec('for i in 3:\n\tload("res://item.tres")\nreturn 1');
  ok(['step', '2']);
  const rows = J(['loads', '--log']).loads.filter((l) => l.path === 'res://item.tres');
  const text = ok(['loads', '--log']).split('\n').filter((l) => l.includes('res://item.tres'));
  assert.equal(rows.length, 3, '--json の行は、そのまま');
  assert.equal(text.length, 1, text.join('\n'));
  assert.match(text[0], /×3/);
});
