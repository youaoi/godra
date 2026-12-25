// M30: 開発体験 — init / godra.toml とプロファイル / 補完 / プラグイン / ゲーム側の SDK
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { parseToml } from '../src/core/dx-toml.js';
import { findGodot } from '../src/core/godot.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/dx');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m30-')));
const state = path.join(root, 'state');
const base = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(base)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete base[k];
// 補完のスクリプトは `godra` を PATH から呼ぶ
const bindir = path.join(root, 'bin');
fs.mkdirSync(bindir);
fs.writeFileSync(path.join(bindir, 'godra'), `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 });
base.PATH = `${bindir}:${base.PATH}`;

const run = (args, cwd, env = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...base, ...env }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, cwd, env) => {
  const r = run(args, cwd, env);
  assert.equal(r.code, 0, `godra ${args.join(' ')}\n${r.out}\n${r.err}`);
  return r.out;
};
const json = (args, cwd, env) => JSON.parse(ok([...args, '--json'], cwd, env)).result;

let seq = 0;
// フィクスチャのコピー（git リポジトリ）。sdk: godra init --sdk で SDK を置く
function project({ sdk = false, toml } = {}) {
  const dir = path.join(root, `p${++seq}`);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  if (sdk) ok(['init', '--sdk'], dir);
  if (toml !== undefined) fs.writeFileSync(path.join(dir, 'godra.toml'), toml);
  return dir;
}
const config = (dir, env, args = []) => Object.fromEntries(json(['config', ...args], dir, env).map((r) => [r.key, r]));

afterEach(() => run(['stop', '--all', '--force'], root));
after(() => { run(['stop', '--all', '--force'], root); fs.rmSync(root, { recursive: true, force: true }); });

test('TOML のサブセット: 読めるものと、分かるエラーにするもの', () => {
  const m = parseToml('# c\nttl = "5m" # c\n[start]\nrngSeed = 1_000\nfrozen=true\n[plugins]\npaths = [\n  "res://a.gd", # c\n  \'res://b.gd\',\n]\n[profile.ci]\nexec.disable = false\n"x" = "a\\tb\\u00e9"\n');
  assert.equal(m.get('ttl').value, '5m');
  assert.equal(m.get('start.rngSeed').value, 1000);
  assert.equal(m.get('start.frozen').value, true);
  assert.deepEqual(m.get('plugins.paths').value, ['res://a.gd', 'res://b.gd']);
  assert.equal(m.get('profile.ci.exec.disable').value, false);
  assert.equal(m.get('profile.ci.x').value, 'a\tbé');
  for (const [text, re] of [
    ['a = """x"""', /複数行/], ['a = { b = 1 }', /インラインテーブル/], ['[[a]]', /配列テーブル/], ['a = 2026-01-01', /日時/],
    ['a = 0x10', /値が読めません/], ['a = 1\na = 2', /2 回/], ['a = "x', /閉じていません/], ['a = 1 b = 2', /余分な/], ['a', /キー = 値/],
  ]) assert.throws(() => parseToml(text, 'f.toml'), (e) => re.test(e.message) && /f\.toml:\d+/.test(e.message) && e.code === 'CONFIG', text);
});

test('設定の優先順位: フラグ > 環境変数 > プロファイル > godra.toml > config.json > 既定。出どころが分かる', () => {
  const dir = project({ toml: 'ttl = "7m"\nhangAfter = "20s"\n[start]\nrngSeed = 5\n[profile.ci]\nttl = "3m"\n[profile.mine]\nshot.mkdir = true\n' });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ ttl: '9m', logs: { window: 1234 } }));
  try {
    let c = config(dir);
    assert.deepEqual([c.ttl.value, c.ttl.source], ['7m', 'godra.toml']);
    assert.deepEqual([c['logs.window'].value, c['logs.window'].source], [1234, 'config.json']);
    assert.deepEqual([c['start.rngSeed'].value, c['start.rngSeed'].source], ['5', 'godra.toml']);
    assert.equal(c['gui.grace'].source, 'default');
    c = config(dir, { GODRA_TTL: '1m' }, ['--profile', 'ci']);
    assert.deepEqual([c.ttl.value, c.ttl.source], ['1m', 'env']);
    c = config(dir, {}, ['--profile', 'ci']);
    assert.deepEqual([c.ttl.value, c.ttl.source], ['3m', 'godra.toml']); // [profile.ci] が組み込みより優先
    assert.deepEqual([c.hangAfter.value, c.hangAfter.source], ['30s', 'profile']); // 組み込みは godra.toml の本体より優先
    assert.equal(config(dir, { GODRA_PROFILE: 'mine' })['shot.mkdir'].value, true);
    assert.match(ok(['config'], dir), /godra\.toml 1 行目/);
  } finally { fs.rmSync(path.join(state, 'config.json')); }
  const bad = run(['config', '--profile', 'nope'], dir);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /nope[\s\S]*strict/);
});

test('godra.toml は安全側を緩められない（信頼を明示したときだけ効く）', () => {
  const dir = project({ toml: 'data = "shared"\nmergeOverride = true\n[exec]\ndisable = false\n' });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ exec: { disable: true } }));
  try {
    const r = run(['config', '--json'], dir);
    const c = Object.fromEntries(JSON.parse(r.out).result.map((x) => [x.key, x]));
    assert.equal(c.data.value, 'isolated');
    assert.equal(c.mergeOverride.value, false);
    assert.equal(c['exec.disable'].value, true);
    assert.match(r.err, /warning: godra\.toml の data/);
    const t = config(dir, { GODRA_TRUST_PROJECT: '1' });
    assert.deepEqual([t.data.value, t.mergeOverride.value, t['exec.disable'].value], ['shared', true, false]);
  } finally { fs.rmSync(path.join(state, 'config.json')); }
  // 締める指定は、信頼なしで効く
  fs.writeFileSync(path.join(dir, 'godra.toml'), '[exec]\ndisable = true\n');
  assert.equal(config(dir)['exec.disable'].value, true);
});

test('godra.toml の誤りは、黙って無視せず exit 2（未知のキー・マシン全体の設定・外を指す seed・型）', () => {
  for (const [toml, re] of [
    ['ttll = "1m"', /未知のキー: ttll/], ['[mcp]\nallowExec = true', /マシン全体/], ['[limits]\nmaxSessions = 9', /マシン全体/], ['[project]\ntrust = true', /マシン全体/],
    ['[start]\nseed = "../x"', /プロジェクトの中/], ['[start]\nfrozen = "yes"', /true か false/], ['[plugins]\npaths = ["/tmp/x.gd"]', /res:\/\//], ['ttl =', /値がありません/],
  ]) {
    const r = run(['config'], project({ toml }));
    assert.equal(r.code, 2, toml);
    assert.match(r.err, re, toml);
  }
});

test('godra init: --dry-run は何も書かない。既にあるファイルは上書きせず、--force は .bak を残す', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, '.gitignore'), '.godot/\nmine');
  const dry = json(['init', '--dry-run', '--sdk'], dir);
  assert.ok(dry.files.every((f) => f.action !== 'skip'));
  assert.ok(!fs.existsSync(path.join(dir, 'godra.toml')) && !fs.existsSync(path.join(dir, '.github')) && !fs.existsSync(path.join(dir, 'addons')));
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), '.godot/\nmine');

  ok(['init'], dir);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), '.godot/\nmine\n\n# godra\ngodra-artifacts/\n');
  const yml = fs.readFileSync(path.join(dir, '.github/workflows/godra.yml'), 'utf8');
  assert.match(yml, /uses: youaoi\/godra@v\d/);
  assert.match(yml, /godot-version: '4\.7\.0'/);
  assert.equal(config(dir).ttl.source, 'default'); // 雛形はすべてコメントで、動作を変えない
  assert.ok(!fs.existsSync(path.join(dir, 'addons')));

  fs.writeFileSync(path.join(dir, 'godra.toml'), 'ttl = "1m"\n');
  const again = json(['init'], dir);
  assert.ok(again.files.every((f) => f.action === 'skip'), JSON.stringify(again));
  assert.equal(fs.readFileSync(path.join(dir, 'godra.toml'), 'utf8'), 'ttl = "1m"\n');
  ok(['init', '--force'], dir);
  assert.equal(fs.readFileSync(path.join(dir, 'godra.toml.bak'), 'utf8'), 'ttl = "1m"\n');
  fs.writeFileSync(path.join(dir, 'godra.toml'), 'ttl = "2m"\n');
  ok(['init', '--force'], dir);
  assert.equal(fs.readFileSync(path.join(dir, 'godra.toml.bak'), 'utf8'), 'ttl = "1m"\n'); // 前の .bak も残る
  assert.equal(fs.readFileSync(path.join(dir, 'godra.toml.bak1'), 'utf8'), 'ttl = "2m"\n');
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').match(/godra-artifacts/g).length, 1);
});

test('godra init: サブフォルダのプロジェクト（workflow はリポジトリの根）。外を指す symlink には書かない', () => {
  const top = path.join(root, 'mono');
  const dir = path.join(top, 'game');
  fs.cpSync(FIXTURE, dir, { recursive: true });
  execFileSync('git', ['-C', top, 'init', '-q', '-b', 'main']);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'x'), 'keep');
  fs.symlinkSync(outside, path.join(dir, 'tests'));
  fs.symlinkSync(path.join(outside, 'x'), path.join(dir, 'godra.toml'));
  ok(['init', '--force'], dir);
  assert.match(fs.readFileSync(path.join(top, '.github/workflows/godra.yml'), 'utf8'), /project-path: "game"/);
  assert.deepEqual(fs.readdirSync(outside), ['x']);
  assert.equal(fs.readFileSync(path.join(outside, 'x'), 'utf8'), 'keep');
});

test('init のサンプルのシナリオが通る', () => {
  const dir = project({ sdk: true });
  const out = ok(['run', 'tests/smoke.scenario.json'], dir);
  assert.match(out, /OK: 3 step/);
});

test('import 済みのプロジェクトに後から SDK を置いても、次の start で Godra が使える', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'main.gd'), 'extends Node2D\n');
  ok(['start'], dir);
  ok(['stop'], dir);
  fs.cpSync(path.join(FIXTURE, 'main.gd'), path.join(dir, 'main.gd'));
  ok(['init', '--sdk'], dir);
  ok(['start'], dir);
  ok(['expect', 'Godra.marked("ready")'], dir);
});

test('SDK: godra が動かしていないときは何もしない（Godot を直接起動して確かめる）', () => {
  const dir = project({ sdk: true });
  const godot = findGodot();
  const home = path.join(root, 'plain-home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...base, HOME: home };
  delete env.GODRA_URL;
  execFileSync(godot, ['--headless', '--path', dir, '--import'], { env, stdio: 'ignore', timeout: 120_000 });
  const r = spawnSync(godot, ['--headless', '--path', dir, '--quit-after', '30'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.match(r.stdout, /PROBE meta=false node=false count=0/);
  assert.doesNotMatch(r.stdout + r.stderr, /SCRIPT ERROR|leaked/);
});

test('godra.toml の start.*、SDK の mark / hook、_godra_state とプラグインの state', () => {
  const dir = project({ sdk: true, toml: '[start]\nfrozen = true\nrngSeed = 42\n[plugins]\npaths = ["res://tools/extra.gd"]\n' });
  ok(['start'], dir);
  const s = json(['state'], dir);
  assert.equal(s.paused, true);
  assert.deepEqual(s.watched.find((w) => w.path === '/root/Main/Hidden').state, { hp: 7 });
  assert.deepEqual(s.plugins, { debug: { calls: 0, ready: true } });
  assert.match(ok(['state'], dir), /\/root\/Main\/Hidden Node hp=7[\s\S]*plugin debug/);
  const rolled = ok(['exec', 'get_tree().current_scene.rolled'], dir);

  // mark: 凍結中の --wait は、進めながら待つ
  assert.equal(run(['marks', '--expect', 'checkpoint'], dir).code, 1);
  const waited = json(['marks', '--wait', 'checkpoint'], dir);
  assert.ok(waited.waitedFrames > 0);
  const marks = json(['marks'], dir).marks;
  assert.deepEqual(marks.map((m) => m.name), ['ready', 'checkpoint']);
  assert.deepEqual(marks[0].data, { version: 1 });
  assert.ok(marks[1].frame > marks[0].frame && marks[1].clock > marks[0].clock, JSON.stringify(marks));
  assert.match(ok(['marks', 'checkpoint'], dir), /^checkpoint f=\d+ clock=\d+/);
  ok(['marks', '--expect', 'checkpoint'], dir);
  assert.equal(run(['marks', '--expect', 'checkpoint', '--count', '2'], dir).code, 1);
  // 既存の expect / wait_for からも使える（式と、式を評価しないノード）
  ok(['expect', 'Godra.marked("checkpoint")'], dir);
  ok(['expect', 'node', '/root/Godra/marks/checkpoint', '--prop', 'count', '--eq', '1'], dir);
  ok(['record', 'start', '--name', 'hooks'], dir);
  ok(['input', 'action', 'jump', '--then-step', '2'], dir);
  ok(['wait_for', '--node', '/root/Godra/marks/jumped'], dir);

  // hook
  assert.equal(ok(['hook'], dir), 'give_coins');
  assert.equal(ok(['hook', 'give_coins', '--arg', '10'], dir), '10');
  assert.equal(ok(['call', '/root/Godra', 'run', '--arg', '"give_coins"', '--arg', '[5]'], dir), '15');
  assert.match(run(['hook', 'nope'], dir).err, /NOT_FOUND[\s\S]*give_coins/);
  ok(['record', 'stop', path.join(dir, 'rec.scenario.json')], dir);
  assert.match(fs.readFileSync(path.join(dir, 'rec.scenario.json'), 'utf8'), /"hook"/);

  // plugin
  assert.match(ok(['plugin'], dir), /debug\s+res:\/\/godra_plugins\/debug\.gd\s+commands=echo,add\s+state[\s\S]*extra/);
  assert.equal(ok(['plugin', 'call', 'debug', 'add', '--arg', '2', '--arg', '3'], dir), '5');
  assert.equal(ok(['plugin', 'call', 'debug', 'echo', '--arg', '"hi"'], dir), 'hi');
  assert.equal(ok(['plugin', 'call', 'extra', 'where'], dir), '/root/GodraPlugins/extra');
  assert.match(run(['plugin', 'call', 'debug', 'nope'], dir).err, /NOT_FOUND/);
  assert.equal(json(['state'], dir).plugins.debug.calls, 1);
});

test('--no-exec（strict）では、プラグインを読み込まず、hook と plugin call を拒否する。mark と _godra_state は読める', () => {
  const dir = project({ sdk: true, toml: '[plugins]\npaths = ["res://tools/extra.gd"]\n' });
  // 利用者の環境変数に GODRA_PLUGINS があっても、引き継がない
  ok(['--profile', 'strict', 'start'], dir, { GODRA_PLUGINS: '{"dir":true,"paths":[]}' });
  const s = json(['state'], dir);
  assert.equal(s.plugins, undefined);
  assert.ok(s.watched.some((w) => w.path === '/root/Main/Hidden'));
  assert.equal(run(['state', '/root/GodraPlugins'], dir).code, 1);
  assert.match(ok(['plugin'], dir), /読み込まれたプラグインはありません/);
  for (const args of [['plugin', 'call', 'debug', 'echo', '--arg', '1'], ['hook', 'give_coins', '--arg', '1'], ['exec', '1']]) {
    const r = run(args, dir);
    assert.equal(r.code, 4, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, /EXEC_DISABLED/);
  }
  ok(['marks', '--wait', 'checkpoint'], dir);
});

test('プラグインも SDK も無いプロジェクトでは、従来どおり（ノードは増えず、state に項目も増えない）', () => {
  const dir = path.join(root, 'counter');
  fs.cpSync(path.resolve('test/fixtures/counter'), dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  ok(['start'], dir);
  assert.equal(run(['state', '/root/GodraPlugins'], dir).code, 1);
  assert.equal(run(['state', '/root/Godra'], dir).code, 1);
  assert.equal(json(['state'], dir).plugins, undefined);
  assert.match(ok(['marks'], dir), /まだ呼んでいません/);
  assert.equal(run(['hook', 'x'], dir).code, 1);
});

test('補完: コマンド・オプション・セッション名・ノード・アクション・シーン・フック・プラグイン', () => {
  const dir = project({ sdk: true });
  const c = (words, cwd = dir) => ok(['__complete', '--', ...words], cwd).split('\n').filter(Boolean);
  // 他の担当のコマンド（stepin など）が増えても壊れないよう、必須の候補が含まれることを確かめる
  const st = c(['st']).filter((x) => x.startsWith('st'));
  for (const name of ['start', 'state', 'step', 'stop', 'store']) assert.ok(st.includes(name), `${name} が候補にある: ${st}`);
  assert.deepEqual(st, [...st].sort(), '候補は並んでいる');
  assert.ok(c(['start', '--']).includes('--rng-seed'));
  assert.ok(c(['step', '--']).includes('--until') && !c(['step', '--']).includes('--rng-seed'));
  assert.deepEqual(c(['--profile', 's']), ['strict']);
  assert.deepEqual(c(['start', '--scene', 'res://o']), ['res://other.tscn']);
  assert.deepEqual(c(['input', 'action', '']), ['jump']); // セッションが無いときは project.godot から
  assert.deepEqual(c(['state', '/root/']), []);
  ok(['start', '--name', 'comp'], dir);
  assert.ok(c(['state', '-s', 'com']).includes('comp'));
  assert.deepEqual(c(['state', '/root/Main/H']), ['/root/Main/Hidden']);
  assert.ok(c(['input', 'click_node', '/root/Ma']).includes('/root/Main'));
  assert.ok(c(['input', 'action', 'ui_acc']).includes('ui_accept'));
  assert.deepEqual(c(['hook', '']), ['give_coins']);
  assert.ok(c(['marks', '']).includes('ready'));
  assert.deepEqual(c(['plugin', 'call', 'debug', 'e']), ['echo']);
  assert.ok(c(['-s', 'comp', 'state', '/root/Main/H'], root).includes('/root/Main/Hidden'));
});

test('補完のスクリプト: bash と zsh が候補を受け取る。名前に含まれるシェルの記法は実行されない', () => {
  const dir = project({ sdk: true });
  const marker = path.join(dir, 'PWNED');
  fs.writeFileSync(path.join(dir, '$(touch PWNED).tscn'), '[gd_scene format=3]\n\n[node name="X" type="Node"]\n');
  const env = { ...base };
  const bash = spawnSync('bash', ['-c', `eval "$(godra completion bash)"; COMP_LINE='godra start --scene res://'; COMP_POINT=\${#COMP_LINE}; _godra; printf '%s\\n' "\${COMPREPLY[@]}"`], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(bash.status, 0, bash.stderr);
  assert.match(bash.stdout, /main\.tscn/);
  assert.match(bash.stdout, /\\\$\\\(touch/); // 引用して渡す
  assert.ok(!fs.existsSync(marker));
  const zsh = spawnSync('zsh', ['-f', '-c', `compadd() { shift; print -rl -- "$@" }; _files() { }; compdef() { }; source <(godra completion zsh); words=(godra start --scene res://); CURRENT=4; _godra`], { cwd: dir, env, encoding: 'utf8' });
  if (zsh.error?.code !== 'ENOENT') {
    assert.equal(zsh.status, 0, zsh.stderr);
    assert.match(zsh.stdout, /res:\/\/main\.tscn/);
    assert.ok(!fs.existsSync(marker));
  }
  assert.match(ok(['completion', 'fish'], dir), /complete -c godra/);
  assert.equal(run(['completion', 'tcsh'], dir).code, 2);
});

test('MCP: dx の tool。hook と plugin call は exec の権限が必要', () => {
  const dir = project({ sdk: true });
  const mcp = (msgs, env = {}) => {
    const r = spawnSync(process.execPath, [BIN, 'mcp'], { cwd: dir, env: { ...base, ...env }, encoding: 'utf8', timeout: 120_000, input: msgs.map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n' });
    return Object.fromEntries(r.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m.result]));
  };
  const names = (res) => res.tools.map((t) => t.name);
  const plain = names(mcp([{ id: 1, method: 'tools/list' }])[1]);
  for (const n of ['godra_init', 'godra_config', 'godra_marks', 'godra_wait_mark', 'godra_plugin_list']) assert.ok(plain.includes(n), n);
  assert.ok(!plain.includes('godra_hook') && !plain.includes('godra_plugin_call'));
  const full = { GODRA_MCP_ALLOW_EXEC: '1' };
  const call = (id, name, args = {}) => ({ id, method: 'tools/call', params: { name, arguments: args } });
  assert.ok(names(mcp([{ id: 1, method: 'tools/list' }], full)[1]).includes('godra_hook'));
  // 1 件ずつ順に呼ぶ（同じ接続のリクエストは並行に動く）
  const one = (name, args) => { const r = mcp([call(1, name, args)], full)[1]; assert.ok(!r.isError, JSON.stringify(r)); return r.content[0].text; };
  one('godra_start', {});
  one('godra_wait_mark', { name: 'checkpoint' });
  assert.match(one('godra_marks', { expect: 'ready' }), /checkpoint|ready/);
  assert.equal(JSON.parse(one('godra_hook', { name: 'give_coins', args: ['3'] })).value, 3);
  assert.equal(JSON.parse(one('godra_plugin_call', { plugin: 'debug', command: 'add', args: ['1', '2'] })).value, 3);
  assert.match(one('godra_config', {}), /start\.scene/);
  assert.match(one('godra_init', { dryRun: true }), /godra\.toml/);
});
