// M18: action.yml の事前検証。各 step のシェルを取り出し、ダミーの入力で手元の bash で動かす。
// setup-node / setup-godot / upload-artifact そのものは動かせない（実ランナーでは .github/workflows/action-check.yml で確かめる）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const ACTION = fs.readFileSync(path.resolve('action.yml'), 'utf8');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m18-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// ---- action.yml を読む（このファイルで使っている書き方だけを読む。読めない形が出たら、ここで落ちる） ----

const unquote = (s) => s.trim().replace(/^'(.*)'$/s, '$1').replace(/^"(.*)"$/s, '$1');

// 「名前:」の下の、2 段下げのかたまり（inputs / outputs）。{ 名前: { default, value, … } }
function section(name) {
  const body = new RegExp(`^${name}:\\n((?:(?: .*)?\\n)+)`, 'm').exec(ACTION)[1];
  const out = {};
  let cur;
  for (const line of body.split('\n')) {
    let m;
    if ((m = /^ {2}([\w-]+):$/.exec(line))) cur = out[m[1]] = {};
    else if ((m = /^ {4}([\w-]+): (.*)$/.exec(line))) cur[m[1]] = unquote(m[2]);
  }
  return out;
}

function steps() {
  return ACTION.split(/^ {2}steps:$/m)[1].split(/^ {4}- name: /m).slice(1).map((chunk) => {
    const lines = chunk.split('\n');
    const step = { name: lines[0], env: {}, with: {} };
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const m = /^ {6}([\w-]+):(?: (.*))?$/.exec(lines[i]);
      assert.ok(m, `読めない行: ${lines[i]}`);
      const [, key, value] = m;
      if (key === 'run' && value === '|') {
        const run = [];
        while (i + 1 < lines.length && (lines[i + 1].startsWith('        ') || !lines[i + 1].trim())) run.push(lines[++i].slice(8));
        step.run = run.join('\n');
      } else if (key === 'env' || key === 'with') {
        let n;
        while ((n = /^ {8}([\w-]+): (.*)$/.exec(lines[i + 1] ?? ''))) { step[key][n[1]] = unquote(n[2]); i++; }
      } else {
        step[key] = unquote(value);
      }
    }
    return step;
  });
}

const INPUTS = section('inputs');
const STEPS = steps();
const stepOf = (re) => {
  const s = STEPS.find((x) => re.test(x.name));
  assert.ok(s, `step が無い: ${re}`);
  return s;
};

// ---- ${{ }} の式（このファイルで使う範囲: 参照・文字列・== && || ! ・format・cancelled） ----

function evaluate(expr, ctx) {
  const js = expr
    .replace(/\b(inputs|runner|github|steps)((?:\.[\w-]+)+)/g, (_, head, rest) => head + rest.split('.').slice(1).map((k) => `?.[${JSON.stringify(k)}]`).join(''))
    .replace(/==/g, '===');
  const format = (f, ...a) => f.replace(/\{(\d+)\}/g, (_, i) => String(a[i]));
  return new Function('inputs', 'runner', 'github', 'steps', 'format', 'cancelled', `return (${js});`)(ctx.inputs, ctx.runner, ctx.github, ctx.steps, format, () => ctx.cancelled);
}
const interpolate = (s, ctx) => s.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, e) => String(evaluate(e, ctx) ?? ''));

function context(inputs = {}, extra = {}) {
  for (const k of Object.keys(inputs)) assert.ok(k in INPUTS, `action.yml に無い入力: ${k}`);
  const defaults = Object.fromEntries(Object.entries(INPUTS).map(([k, v]) => [k, v.default ?? '']));
  return { inputs: { ...defaults, ...inputs }, runner: { temp: path.join(root, 'runner-temp'), os: 'Linux' }, github: { job: 'scenarios' }, steps: {}, cancelled: false, ...extra };
}

// ---- step を動かす ----

// 引数を 1 行の JSON で記録して、指定の終了コードで終わる代役
function fakeBin(dir, name) {
  fs.writeFileSync(path.join(dir, name), `#!${process.execPath}
require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + '\\n');
process.exit(Number(process.env.FAKE_EXIT ?? 0));
`, { mode: 0o755 });
}

let seq = 0;
// GitHub の composite action の「shell: bash」は bash --noprofile --norc -eo pipefail {0}
function runStep(step, { inputs, cwd, binDir, env: extraEnv = {} } = {}) {
  assert.equal(step.shell, 'bash', step.name);
  const dir = path.join(root, `step-${++seq}`);
  const work = cwd ?? path.join(dir, 'work');
  const bin = binDir ?? path.join(dir, 'bin');
  fs.mkdirSync(work, { recursive: true });
  if (!binDir) {
    fs.mkdirSync(bin, { recursive: true });
    for (const n of ['npm', 'godra']) fakeBin(bin, n);
  }
  fs.mkdirSync(dir, { recursive: true });
  const ctx = context(inputs);
  const script = path.join(dir, 'step.sh');
  const output = path.join(dir, 'output');
  const log = path.join(dir, 'log');
  fs.writeFileSync(script, interpolate(step.run, ctx));
  fs.writeFileSync(output, '');
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: process.env.HOME, TMPDIR: os.tmpdir(), GITHUB_OUTPUT: output, FAKE_LOG: log, ...extraEnv };
  for (const [k, v] of Object.entries(step.env)) env[k] = interpolate(v, ctx);
  const workdir = step['working-directory'] ? path.resolve(work, interpolate(step['working-directory'], ctx)) : work;
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], { cwd: workdir, env, encoding: 'utf8', timeout: 600_000 });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { code: r.status, out: r.stdout, err: r.stderr, calls, outputs, work, ctx };
}

const testStep = stepOf(/godra test を実行/);
const installStep = stepOf(/godra を入れる/);
const OUT_BASE = path.join(root, 'runner-temp');
// 出力フォルダは呼び出しごとに mktemp -d で作る（runner-temp/godra.XXXXXX）
const outDirOf = (r) => path.dirname(r.outputs['junit-path'] ?? r.outputs['artifacts-path']);

// ---- 構文 ----

test('run を持つ step は、すべて bash の構文として正しい。式は env と working-directory だけに置く', () => {
  const runs = STEPS.filter((s) => s.run);
  assert.equal(runs.length, 2);
  for (const s of runs) {
    assert.equal(s.shell, 'bash', `${s.name}: composite action の run には shell が必要`);
    assert.doesNotMatch(s.run, /\$\{\{/, `${s.name}: run に式を直接埋めている`);
    const r = spawnSync('bash', ['-n'], { input: s.run, encoding: 'utf8' });
    assert.equal(r.status, 0, `${s.name}: ${r.stderr}`);
  }
});

// ---- godra を入れる ----

test('godra を入れる: 版の指定が 1 つの引数になり、シェルとして解釈されない', () => {
  assert.deepEqual(runStep(installStep).calls, [['npm', 'install', '--global', '@youaoi/godra@latest']]);
  assert.deepEqual(runStep(installStep, { inputs: { 'godra-version': '0.2.0' } }).calls, [['npm', 'install', '--global', '@youaoi/godra@0.2.0']]);
  const r = runStep(installStep, { inputs: { 'godra-version': '1; touch pwned $(touch pwned2)' } });
  assert.deepEqual(r.calls, [['npm', 'install', '--global', '@youaoi/godra@1; touch pwned $(touch pwned2)']]);
  assert.deepEqual(fs.readdirSync(r.work), []);
  assert.equal(runStep(installStep, { env: { FAKE_EXIT: '1' } }).code, 1, 'npm の失敗は step の失敗');
});

// ---- godra test ----

test('godra test: 既定の入力では --jobs 1・JUnit・成果物つきで実行し、出力のパスを書く', () => {
  const r = runStep(testStep);
  assert.equal(r.code, 0, r.err);
  const out = outDirOf(r);
  assert.match(out, new RegExp(`^${OUT_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/godra\\.[A-Za-z0-9]{6}$`));
  assert.deepEqual(r.calls, [['godra', 'test', '--jobs', '1', '--junit', `${out}/junit.xml`, '--artifacts', `${out}/artifacts`, '--', '.']]);
  assert.deepEqual(r.outputs, { 'junit-path': `${out}/junit.xml`, 'artifacts-path': `${out}/artifacts` });
  assert.ok(fs.statSync(out).isDirectory());
});

test('godra test: 同じジョブで 2 回呼んでも、出力フォルダは混ざらない', () => {
  const a = runStep(testStep);
  const b = runStep(testStep);
  assert.notEqual(outDirOf(a), outDirOf(b));
  assert.notEqual(a.outputs['junit-path'], b.outputs['junit-path']);
  assert.notEqual(a.outputs['artifacts-path'], b.outputs['artifacts-path']);
});

test('godra test: junit / artifacts を false にすると、引数も出力も付かない', () => {
  const r = runStep(testStep, { inputs: { junit: 'false', artifacts: 'false', jobs: '3', scenarios: 'tests' } });
  assert.deepEqual(r.calls, [['godra', 'test', '--jobs', '3', '--', 'tests']]);
  assert.deepEqual(r.outputs, {});
});

test('godra test: グロブはシェルで展開せず、args と scenarios は空白・改行で分ける', () => {
  const work = path.join(root, 'glob');
  fs.mkdirSync(path.join(work, 'game', 'tests', 'x'), { recursive: true });
  fs.writeFileSync(path.join(work, 'game', 'tests', 'x', 'a.scenario.json'), '{}');
  const r = runStep(testStep, { cwd: work, inputs: { junit: 'false', artifacts: 'false', 'project-path': 'game', args: '--retries 2  --bail', scenarios: 'tests/**/*.scenario.json\nmore/*.json\n' } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.calls, [['godra', 'test', '--jobs', '1', '--retries', '2', '--bail', '--', 'tests/**/*.scenario.json', 'more/*.json']]);
});

test('godra test: 引用符で空白を含む値を 1 つの引数にできる。エスケープも効く', () => {
  const base = { junit: 'false', artifacts: 'false' };
  const run = (inputs) => runStep(testStep, { inputs: { ...base, ...inputs } });
  let r = run({ scenarios: '"my tests/a.scenario.json" \'other dir/b.json\' plain.json' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.calls[0].slice(4), ['--', 'my tests/a.scenario.json', 'other dir/b.json', 'plain.json']);
  r = run({ args: '--filter "a  b" --name=x\\ y --q \'it"s\' --e "say \\"hi\\""', scenarios: 'x' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.calls[0].slice(4), ['--filter', 'a  b', '--name=x y', '--q', 'it"s', '--e', 'say "hi"', '--', 'x']);
  // 空の引用符は、空の引数になる。引用符のない空入力は、何も足さない
  r = run({ args: '', scenarios: '"" tail' });
  assert.deepEqual(r.calls[0].slice(4), ['--', '', 'tail']);
  // 引用符の外のバックスラッシュは、空白・引用符・\\ の直前でだけ効く（それ以外は、そのまま）
  r = run({ scenarios: 'a\\b c\\\\d' });
  assert.deepEqual(r.calls[0].slice(4), ['--', 'a\\b', 'c\\d']);
  // グロブは展開されず、引用符の中でもそのまま
  r = run({ scenarios: '"tests/**/*.scenario.json"' });
  assert.deepEqual(r.calls[0].slice(4), ['--', 'tests/**/*.scenario.json']);
  // 閉じていない引用符は exit 2 で、godra は動かさない
  r = run({ scenarios: '"oops' });
  assert.equal(r.code, 2);
  assert.match(r.err, /引用符が閉じていません/);
  assert.deepEqual(r.calls, []);
});

test('godra test: 入力の値に書いたコマンドは実行されない', () => {
  const evil = '$(touch pwned) `touch pwned2` ; touch pwned3';
  const r = runStep(testStep, { inputs: { junit: 'false', artifacts: 'false', scenarios: evil, args: evil, jobs: '1; touch pwned4' } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(fs.readdirSync(r.work), []);
  assert.equal(r.calls[0][3], '1; touch pwned4', 'jobs は 1 つの引数のまま');
});

test('godra test: 失敗（exit 1 / 2）はそのまま step の失敗になり、出力は先に書かれている', () => {
  for (const code of [1, 2]) {
    const r = runStep(testStep, { env: { FAKE_EXIT: String(code) } });
    assert.equal(r.code, code);
    assert.equal(r.outputs['junit-path'], `${outDirOf(r)}/junit.xml`, '失敗してもアップロードできる');
  }
});

// ---- 出力とアップロード ----

test('outputs は、test の step が実際に書く名前を指している', () => {
  const written = runStep(testStep).outputs;
  const ctx = context({}, { steps: { [testStep.id]: { outputs: written } } });
  const outputs = section('outputs');
  assert.deepEqual(Object.keys(outputs).sort(), ['artifacts-path', 'junit-path']);
  for (const [name, o] of Object.entries(outputs)) assert.equal(interpolate(o.value, ctx), written[name], name);
});

test('アップロード: 条件・名前・パスが、入力と test の出力に合っている', () => {
  const ups = STEPS.filter((s) => s.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(ups.length, 2);
  const written = runStep(testStep).outputs;
  const [junit, artifacts] = ups;
  // 出力のパスは、step の出力を通して渡す（固定の runner.temp/godra を指さない）
  const withOutputs = (inputs = {}, extra = {}) => context(inputs, { steps: { [testStep.id]: { outputs: written } }, ...extra });
  const cond = (s, ctx) => !!evaluate(/^\$\{\{\s*(.*?)\s*\}\}$/.exec(s.if)[1], ctx);
  for (const [s, input, suffix, out] of [[junit, 'junit', 'junit', written['junit-path']], [artifacts, 'artifacts', 'artifacts', written['artifacts-path']]]) {
    assert.equal(cond(s, withOutputs()), true, `${input}=true なら上げる`);
    assert.equal(cond(s, withOutputs({ [input]: 'false' })), false);
    assert.equal(cond(s, withOutputs({}, { cancelled: true })), false, '中断したら上げない');
    assert.equal(cond(s, context()), false, 'test の step が出力を書けていなければ上げない');
    assert.equal(interpolate(s.with.path, withOutputs()), out);
    assert.doesNotMatch(s.with.path, /runner\.temp/);
    assert.equal(interpolate(s.with.name, context()), `godra-scenarios-Linux-4.5.1-${suffix}`);
    assert.equal(interpolate(s.with.name, context({ 'artifact-name': 'mine' })), `mine-${suffix}`);
    assert.equal(s.with['if-no-files-found'], 'ignore');
  }
});

// ---- 実ランナー向けの確認用ワークフロー ----

test('action-check.yml: 手動でだけ走り、この action（./）に、action.yml にある入力だけを渡す', () => {
  const y = fs.readFileSync(path.resolve('.github/workflows/action-check.yml'), 'utf8');
  const on = /^on:\n((?:(?: .*)?\n)+)/m.exec(y)[1];
  assert.deepEqual([...on.matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]), ['workflow_dispatch']);
  const uses = y.split(/^ {6}- /m).filter((s) => /^\s*uses: \.\/\s*$/m.test(s));
  assert.ok(uses.length >= 2, '成功と失敗の両方を確かめる');
  for (const s of uses) {
    const withBlock = /^ {8}with:\n((?: {10}.*\n?)+)/m.exec(s)[1];
    const passed = Object.fromEntries([...withBlock.matchAll(/^ {10}([\w-]+): (.*)$/gm)].map((m) => [m[1], unquote(m[2])]));
    for (const k of Object.keys(passed)) assert.ok(k in INPUTS, `action.yml に無い入力: ${k}`);
    assert.ok(fs.existsSync(path.resolve(passed['project-path'], 'project.godot')), passed['project-path']);
  }
});

// ---- 本物の godra と Godot で、test の step を通す ----

test('godra test の step を、本物の godra（このリポジトリ）で動かす: JUnit ができ、失敗は exit 1 と成果物になる', () => {
  const work = path.join(root, 'real');
  const game = path.join(work, 'game');
  fs.cpSync(path.resolve('test/fixtures/verify'), game, { recursive: true });
  execFileSync('git', ['-C', game, 'init', '-q', '-b', 'main']);
  const bin = path.join(root, 'real-bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'godra'), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  const env = { GODRA_HOME: path.join(root, 'real-state'), NO_COLOR: '1', ...(process.env.GODRA_GODOT ? { GODRA_GODOT: process.env.GODRA_GODOT } : {}) };
  const inputs = { 'project-path': 'game', scenarios: 'scenarios/ui.scenario.json' };
  try {
    const ok = runStep(testStep, { cwd: work, binDir: bin, env, inputs });
    assert.equal(ok.code, 0, `${ok.out}\n${ok.err}`);
    assert.match(fs.readFileSync(ok.outputs['junit-path'], 'utf8'), /<testsuite [^>]*tests="1"[^>]*failures="0"/);
    assert.equal(fs.existsSync(ok.outputs['artifacts-path']), false, '失敗が無ければ成果物は作らない');

    fs.writeFileSync(path.join(game, 'scenarios', 'fail.scenario.json'), JSON.stringify({ godra: 1, start: ['--frozen'], steps: [['expect', 'false']] }));
    const ng = runStep(testStep, { cwd: work, binDir: bin, env, inputs: { ...inputs, scenarios: 'scenarios/fail.scenario.json' } });
    assert.equal(ng.code, 1, `${ng.out}\n${ng.err}`);
    assert.match(fs.readFileSync(ng.outputs['junit-path'], 'utf8'), /failures="1"/);
    assert.ok(fs.existsSync(path.join(ng.outputs['artifacts-path'], 'scenarios__fail', 'logs-tail.txt')));
  } finally {
    spawnSync(process.execPath, [BIN, 'stop', '--all', '--force'], { env: { ...process.env, ...env } });
  }
});
