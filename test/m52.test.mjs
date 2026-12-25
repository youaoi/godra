// M52: 再監査（agy Neon）の指摘 — シナリオの許可リスト（S7）、hook / plugin の --timeout（S11）、abort 済みの signal（C10）
//   S7  coverage / profile / debug は許可リスト。__ 始まりの内部サブコマンドは断る。start に転送するものにも、start と同じ --data の制限
//   S7  debug-hub / debug-launch は、セッション id の形式を検証する（.. で sessions/ の外に書かない）
// Godot は使わない。状態は一時フォルダの GODRA_HOME。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m52-')));
const state = path.join(root, 'state');
const P = path.join(root, 'proj');

for (const k of Object.keys(process.env)) if (k.startsWith('GODRA_') && k !== 'GODRA_GODOT') delete process.env[k];
process.env.GODRA_HOME = state;
process.env.NO_COLOR = '1';
const baseEnv = { ...process.env };

fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(P, { recursive: true });
fs.writeFileSync(path.join(P, 'project.godot'), 'config_version=5\n');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const sg = await import('../src/mcp/scenario-guard.js');
const { noExecProblem, execStep } = await import('../src/core/scenario.js');
const { checkSessionId, debugDir } = await import('../src/core/debug-hub.js');
const { runGodra } = await import('../src/core/subproc.js');

const problem = (argv) => sg.restrictedStepProblem(argv, { dir: P });
const MCP_MSG = /MCP の input 以下|exec の権限/;

// ---------------------------------------------------------------- S7

test('S7: __ 始まりの内部サブコマンド（coverage / profile __collect、debug __serve / __launch）は、どこにあっても断る', () => {
  for (const argv of [
    ['coverage', '__collect', path.join(root, 'evil')], ['profile', '__collect', path.join(root, 'evil')], ['debug', '__serve', '../x'], ['debug', '__launch', '..'],
    ['debug', '--json', '__serve', '..'], ['profile', '--top', '5', '__collect', '/x'], ['coverage', '--all', '__collect', '/x'],
  ]) assert.match(problem(argv) ?? '', /内部用のサブコマンド/, argv.join(' '));
  // '--' の後ろ（ゲームへの引数）は、サブコマンドではない
  assert.equal(problem(['debug', 'start', '--', '__serve']), null);
});

test('S7: debug / profile / coverage は、サブコマンドの許可リスト（debug start | profile launch・start・stop・run・report | coverage start・report・stop）', () => {
  for (const argv of [
    ['debug', 'start'], ['debug', 'start', '--break', 'res://main.gd:3', '--break-on-error'], ['debug', 'start', '--data', 'isolated'], ['debug', '--json', 'start'],
    ['profile', 'launch'], ['profile', 'start'], ['profile', 'stop'], ['profile', 'run', '3s'], ['profile', 'report'], ['profile', '--top', '5', '--sort', 'total', 'report'], ['profile', 'launch', '--frozen'],
    ['coverage', 'start', '--scene', 'res://main.tscn'], ['coverage', 'report'], ['coverage', 'stop'], ['coverage', 'report', '--all'],
  ]) assert.equal(problem(argv), null, argv.join(' '));
  for (const argv of [['debug'], ['debug', 'x'], ['profile'], ['profile', 'x'], ['coverage'], ['coverage', 'x'], ['coverage', 'run', 'a.json']]) {
    assert.match(problem(argv) ?? '', MCP_MSG, argv.join(' '));
  }
});

test('S7: debug start / profile launch / coverage start も、start と同じ --data の制限（isolated だけ）と --godot の禁止', () => {
  for (const argv of [
    ['debug', 'start', '--data', 'shared'], ['debug', 'start', '--data=/Users/someone/Library'], ['profile', 'launch', '--data', '/tmp/x'], ['profile', 'launch', '--data=shared'],
    ['coverage', 'start', '--data', '/tmp/x'], ['coverage', 'start', '--data=../x'], ['start', '--data', 'shared'],
  ]) assert.match(problem(argv) ?? '', /--data は isolated のときだけ/, argv.join(' '));
  for (const argv of [['start', '--godot', '/bin/sh'], ['debug', 'start', '--godot=/bin/sh'], ['profile', 'launch', '--godot', '/bin/sh'], ['coverage', 'start', '--godot', '/bin/sh']]) {
    assert.match(problem(argv) ?? '', /--godot は/, argv.join(' '));
  }
  // '--' の後ろは、ゲームへの引数
  assert.equal(problem(['debug', 'start', '--', '--data', '/x']), null);
  assert.equal(problem(['coverage', 'start', '--data', 'isolated']), null);
});

test('S7: MCP の godra_run は、__collect を含むシナリオを、起動する前に断り、指定のフォルダを作らない', async () => {
  const evil = path.join(root, 'evil-collect');
  const scenarios = {
    cov: [['coverage', '__collect', evil]], prof: [['profile', '__collect', evil]],
    dbg: [['debug', '__serve', '..']], dbg2: [['debug', '__launch', '../../x']], data: [['debug', 'start', '--data', evil]],
  };
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env: baseEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  const waits = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waits.get(m.id)?.(m); }
  });
  let n = 0;
  const call = (args) => new Promise((resolve) => { const id = ++n; waits.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'godra_run', arguments: { cwd: P, ...args } } })}\n`); });
  try {
    for (const [name, steps] of Object.entries(scenarios)) {
      fs.writeFileSync(path.join(P, `${name}.scenario.json`), JSON.stringify({ godra: 1, steps }));
      const m = await call({ file: `${name}.scenario.json` });
      assert.equal(m.result.isError, true, name);
      assert.match(m.result.content[0].text, /MCP の input 以下の権限で走らせるシナリオ/, `${name}: ${m.result.content[0].text}`);
    }
  } finally { child.stdin.end(); }
  assert.equal(fs.existsSync(evil), false, '何も作られていない');
  assert.equal(fs.existsSync(path.join(state, 'sessions')), false, 'セッションの置き場所にも、何も作られていない');
  assert.equal(fs.existsSync(path.join(state, 'debug')), false);
});

test('S7: debug __serve / __launch は、セッション id が 16 進 8 桁でなければ、何も書かずに断る（多層防御）', () => {
  for (const id of ['..', '../../x', 'abcd123', 'ABCD1234', 'abcd12345', 'abcd/123', '', 'abcd1234\0']) {
    assert.throws(() => checkSessionId(id), /セッションの id が不正/, JSON.stringify(id));
    assert.throws(() => debugDir(id), /セッションの id が不正/, JSON.stringify(id));
  }
  assert.equal(checkSessionId('abcd1234'), 'abcd1234');
  assert.equal(debugDir('0123abcd'), path.join(state, 'sessions', '0123abcd', 'debug'));
  for (const sub of ['__serve', '__launch']) {
    const r = spawnSync(process.execPath, [BIN, 'debug', sub, '..'], { cwd: P, env: baseEnv, encoding: 'utf8', timeout: 30_000, input: '' });
    assert.equal(r.status, 2, `${sub}: ${r.stderr}`);
    assert.match(r.stderr, /セッションの id が不正/);
  }
  // 状態フォルダの直下にも、その親にも、debug フォルダはできていない
  assert.equal(fs.existsSync(path.join(state, 'debug')), false);
  assert.equal(fs.existsSync(path.join(root, 'debug')), false);
  assert.equal(fs.existsSync(path.join(state, 'sessions')), false);
});

// ---------------------------------------------------------------- S11

test('S11: hook / plugin の --timeout は値を取る。位置引数がずれず、--no-exec の事前検査が exec の step を見つける', () => {
  assert.deepEqual(sg.positionalsOf(['plugin', '--timeout', '10s', 'call', 'p', 'c']), ['call', 'p', 'c']);
  assert.deepEqual(sg.positionalsOf(['hook', '--timeout', '5s', 'h']), ['h']);
  assert.deepEqual(sg.positionalsOf(['plugin', '--timeout=10s', 'ls']), ['ls']);
  assert.equal(execStep(['plugin', '--timeout', '10s', 'call', 'p', 'c']), true);
  assert.equal(execStep(['hook', '--timeout', '5s', 'h']), true);
  assert.equal(execStep(['hook', '--timeout', '5s']), false, '名前なしは一覧（実行しない）');
  assert.equal(execStep(['plugin', '--timeout', '10s', 'ls']), false);
  const sc = (argv) => ({ steps: [{ argv }], start: [] });
  assert.match(noExecProblem(sc(['plugin', '--timeout', '10s', 'call', 'p', 'c'])) ?? '', /任意のコードを実行する step/);
  assert.match(noExecProblem(sc(['hook', '--timeout', '5s', 'h'])) ?? '', /任意のコードを実行する step/);
  assert.equal(noExecProblem(sc(['plugin', '--timeout', '10s', 'ls'])), null);
});

// ---------------------------------------------------------------- C10

test('C10: runGodra は、すでに abort 済みの signal なら、子プロセスを起動せずに返す', async () => {
  const marker = path.join(root, 'marker');
  const bin = path.join(root, 'touch.js');
  fs.writeFileSync(bin, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  const ac = new AbortController();
  ac.abort();
  const r = await runGodra([], { bin, signal: ac.signal });
  assert.equal(r.code, 1);
  assert.match(r.error?.message ?? '', /中断済み/);
  assert.equal(r.out, '');
  assert.equal(fs.existsSync(marker), false, '起動していない');
  // 対照: abort していなければ、動く
  const ok = await runGodra([], { bin, signal: new AbortController().signal });
  assert.equal(ok.code, 0);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
});

test('C10: 実行の途中の abort は、従来どおり子プロセスを止める', async () => {
  const bin = path.join(root, 'sleep.js');
  fs.writeFileSync(bin, 'setTimeout(() => {}, 60000);\n');
  const ac = new AbortController();
  const p = runGodra([], { bin, signal: ac.signal });
  setTimeout(() => ac.abort(), 300);
  const r = await p;
  assert.equal(r.signal, 'SIGKILL');
  assert.equal(r.code, null);
});
