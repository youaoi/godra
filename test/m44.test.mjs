// M44: src/cli/main.js の分割（args / session-target / help / registry / builtin/*）が、CLI の外から見える形を変えていないこと。
//
// 方針: 出力のスナップショットは置かない。コマンドを足すたびに期待値の更新が要り、保守の負担になるため。
// 代わりに、「分割で壊れやすい接続」を、コマンド一覧から導く形で確かめる。
//  1. 拡張の入口: cmd/*.js が `from '../main.js'` で読む名前が、すべて main.js から出ている（cmd を足しても、改名しても追従する）
//  2. ヘルプ・補完・エラーの骨格: 補完が列挙するコマンドそれぞれの `--help` が通り、godra --help の各行のコマンドが実在する
//  3. 依存の向き: main.js 以外の cli/*.js と builtin/*.js は main.js にも cmd/*.js にも静的に依存しない（循環と評価順の事故を防ぐ）
// 分割前（2926714）との出力の完全一致は、分割時に 664 件（全コマンドの --help・-h、completion、エラー、終了コードなど）を取って確かめた。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const root = path.resolve('.');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m44-'));
const env = { ...process.env, GODRA_HOME: home, NO_COLOR: '1' };
delete env.GODRA_FORMAT;
delete env.GODRA_PROFILE;
const godra = (...args) => spawnSync(process.execPath, [path.join(root, 'bin/godra.js'), ...args], { encoding: 'utf8', env, cwd: os.tmpdir(), input: '' });

const cliDir = path.join(root, 'src/cli');
const listJs = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f));
const staticImports = (file) => [...fs.readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b[^'"\n]*?from\s+'([^']+)'/gm)].map((m) => m[1]);

// 補完が使う、コマンド名の一覧（main() が組み立てる catalog.commands と同じもの）
const commandList = () => {
  const r = godra('__complete', '--', '');
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter((c) => c && !c.startsWith('-'));
};

test('拡張の入口: cmd/*.js が main.js から読む名前は、すべて main.js が export している', async () => {
  const main = await import(pathToFileURL(path.join(cliDir, 'main.js')).href);
  const contract = ['parse', 'target', 'liveSession', 'parseDuration', 'parseWhen', 'short', 'clip', 'stepText', 'fillWait', 'catalog', 'main'];
  for (const name of contract) assert.equal(typeof main[name], 'function', `main.js が ${name} を export していない`);
  const files = listJs(path.join(cliDir, 'cmd'));
  assert.ok(files.length >= 10, 'cmd/*.js が見つからない');
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/^import\s*\{([^}]*)\}\s*from\s*'\.\.\/main\.js'/gm)) {
      for (const n of m[1].split(',').map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        assert.ok(n in main, `${path.relative(root, f)} が main.js から読む ${n} が、main.js に無い`);
      }
    }
  }
});

test('cmd/*.js を、main.js より先に import しても読める（循環 import の評価順）', () => {
  for (const f of listJs(path.join(cliDir, 'cmd'))) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(f).href)}); if (!m.commands) process.exit(3);`], { encoding: 'utf8', env });
    assert.equal(r.status, 0, `${path.relative(root, f)}: ${r.stderr}`);
  }
});

test('--help: 補完が列挙するコマンドが、どれも `<cmd> --help` で（exit 0、共通の行つきで）出る。godra --help の各行のコマンドは実在する', () => {
  const commands = commandList();
  for (const c of ['start', 'stop', 'state', 'ps', 'config', 'completion', 'doctor', 'clean', 'mcp']) assert.ok(commands.includes(c), `補完にコマンド ${c} が無い`);
  for (const c of commands) {
    const r = godra(c, '--help');
    assert.equal(r.status, 0, `${c} --help: ${r.stderr}`);
    assert.match(r.stdout, /\n共通: --json/, `${c} --help に共通の行が無い`);
  }
  assert.equal(godra('state', '-h').stdout, godra('state', '--help').stdout);
  const all = godra('--help');
  assert.equal(all.status, 0);
  assert.equal(godra('help').stdout, all.stdout);
  assert.equal(godra().stdout, all.stdout);
  const named = [...all.stdout.matchAll(/^ {2}([a-z][\w-]*)(?: |$)/gm)].map((m) => m[1]);
  assert.ok(named.length >= 20);
  for (const n of named) assert.ok(commands.includes(n), `godra --help の ${n} が、コマンドとして実在しない`);
});

test('completion: bash / zsh / fish が出て、__complete でコマンド名とフラグを返す。不明なシェルは exit 2', () => {
  for (const sh of ['bash', 'zsh', 'fish']) {
    const r = godra('completion', sh);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /godra/);
    assert.match(r.stdout, /__complete/);
  }
  assert.equal(godra('completion', 'powershell').status, 2);
  const flags = godra('__complete', '--', 'start', '--').stdout.split('\n');
  assert.ok(flags.includes('--gui') && flags.includes('--resolution'), 'start の --フラグが、help の行から補完される');
});

test('--version は package.json の版。不明なコマンドは exit 2 で、--json のときは標準エラーに JSON', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const f of ['--version', '-v']) assert.equal(godra(f).stdout, `${pkg.version}\n`);
  const r = godra('nosuchcmd');
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /USAGE: 不明なコマンド: nosuchcmd\n {2}hint: godra --help\n$/);
  const j = godra('nosuchcmd', '--json');
  assert.equal(j.status, 2);
  assert.deepEqual(JSON.parse(j.stderr), { ok: false, error: { code: 'USAGE', message: '不明なコマンド: nosuchcmd', hint: 'godra --help' } });
  const p = godra('start', '--profile');
  assert.equal(p.status, 2);
  assert.match(p.stderr, /--profile には名前が必要です/);
});

test('組み込みコマンドの骨格: セッションが無いときの終了コード（state / stop / step / logs = 3）、config / ps / gui ls は成功する', () => {
  for (const c of [['state', '-s', 'nosuchname'], ['stop', '-s', 'nosuchname'], ['step', '-s', 'nosuchname'], ['logs', '-s', 'nosuchname']]) {
    const r = godra(...c);
    assert.equal(r.status, 3, `${c.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /NO_SESSION/);
  }
  assert.equal(godra('state', '--nosuch').status, 2);
  const cfg = godra('config', '--json');
  assert.equal(cfg.status, 0);
  assert.ok(JSON.parse(cfg.stdout).result.length > 10);
  assert.equal(godra('ps').stdout, '(no sessions)\n');
  assert.equal(godra('gui', 'ls').status, 0);
  assert.equal(godra('gui').status, 2);
});

test('依存の向き: main.js 以外の cli/*.js と builtin/*.js は、main.js にも cmd/*.js にも静的に依存しない。main.js も cmd/*.js を静的に import しない', () => {
  const leaves = [...listJs(cliDir).filter((f) => path.basename(f) !== 'main.js'), ...listJs(path.join(cliDir, 'builtin'))];
  assert.ok(leaves.length >= 12);
  for (const f of leaves) {
    for (const spec of staticImports(f)) {
      assert.ok(!/^\.\.?\/main\.js$/.test(spec), `${path.relative(root, f)} が ${spec} を静的に import している`);
      assert.ok(!/(^|\/)cmd\//.test(spec), `${path.relative(root, f)} が ${spec}（cmd/*.js）を静的に import している`);
    }
  }
  for (const spec of staticImports(path.join(cliDir, 'main.js'))) assert.ok(!/(^|\/)cmd\//.test(spec), `main.js が ${spec} を静的に import している`);
});

test('後始末', () => {
  fs.rmSync(home, { recursive: true, force: true });
});
