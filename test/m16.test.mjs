// M16: godra test（シナリオの一括実行・JUnit / TAP / JSON・再試行・bail・並列）と GitHub Action（action.yml）
// シナリオの実行は、src/core/scenario.js が無いあいだは、同じ約束の代役（test/helpers/scenario-stub.mjs）を使う。
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIX = path.resolve('test/fixtures/test-action');
const STUB = path.resolve('test/helpers/scenario-stub.mjs');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m16-')));
const state = path.join(root, 'state');
const tmpdir = path.join(root, 'tmp'); // godra test の作業場所（godra-test-*）が作られるところ
const marker = path.join(root, 'flaky-marker');
const A = path.join(root, 'proj');
const env = { ...process.env, GODRA_HOME: state, TMPDIR: tmpdir, GODRA_SCENARIO_MODULE: STUB, GODRA_T_MARKER: marker, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT', 'GODRA_SCENARIO_MODULE', 'GODRA_T_MARKER'].includes(k)) delete env[k];

const godra = (args, { cwd = A, extra = {} } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const json = (args, opts) => {
  const r = godra([...args, '--json'], opts);
  return { ...r, data: r.out ? JSON.parse(r.out.split('\n').pop()).result : undefined };
};
const git = (...a) => execFileSync('git', ['-C', A, ...a], { encoding: 'utf8' });
const leftovers = () => fs.readdirSync(tmpdir).filter((x) => x.startsWith('godra-test-'));
// このテストの作業場所（root 以下）で動いている Godot / godra
const procs = () => spawnSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(root) && !/\bps -axo\b/.test(l));

before(() => {
  fs.mkdirSync(tmpdir, { recursive: true });
  fs.mkdirSync(A, { recursive: true });
  fs.cpSync(path.join(FIX, 'project'), A, { recursive: true });
  fs.cpSync(path.join(FIX, 'scenarios'), path.join(A, 'scenarios'), { recursive: true });
  fs.writeFileSync(path.join(A, '.gitignore'), '.godot/\n');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  execFileSync('git', ['-C', A, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init']);
});
afterEach(() => { godra(['stop', '--all', '--force']); fs.rmSync(marker, { force: true }); });
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ---- 単体（Godot なし） ------------------------------------------------------

const { escapeXml, escapeAttr, toJunit } = await import('../src/core/junit.js');
const { toTap, summarize, failureDetail, clip } = await import('../src/core/testreport.js');
const { discover, applyFilter, globToRegExp } = await import('../src/core/testfiles.js');

const step = (over = {}) => ({ position: 2, name: null, argv: ['expect', 'a < b && "c"'], ok: false, allowFail: false, code: 1, out: 'out <1>', err: 'err & "2"', durationMs: 5, ...over });
const res = (over = {}) => ({ name: 'ok', file: 'a/ok.scenario.json', ok: true, skipped: false, flaky: false, attempts: 1, durationMs: 1234, steps: [], artifacts: [], retriedFailures: [], failedStep: null, ...over });
const results = [
  res({ name: 'passes' }),
  res({ name: 'a<b&"c"\'d', file: 'x/y.scenario.json', ok: false, failedStep: step(), error: undefined }),
  res({ name: 'flaky', attempts: 2, flaky: true, retriedFailures: [{ message: '1 回目', type: 'StepFailed', detail: 'detail <x>' }] }),
  res({ name: 'skipped', ok: false, skipped: true, skipReason: '--bail のため' }),
];

// 属性の中に生の < や不正な & が無く、タグが入れ子になっていることを確かめる（簡易の整合性検査）
function assertWellFormed(xml) {
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, '');
  const stack = [];
  let rest = body;
  while (rest.length) {
    const text = /^[^<]+/.exec(rest);
    if (text) {
      assert.doesNotMatch(text[0], /&(?!(amp|lt|gt|quot|apos|#\d+);)/, '本文に不正な &');
      rest = rest.slice(text[0].length);
      continue;
    }
    const tag = /^<(\/?)([\w:-]+)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/.exec(rest);
    assert.ok(tag, `タグを読めません: ${rest.slice(0, 80)}`);
    assert.doesNotMatch(tag[3], /&(?!(amp|lt|gt|quot|apos|#\d+);)/, '属性に不正な &');
    if (tag[1]) assert.equal(stack.pop(), tag[2]);
    else if (!tag[4]) stack.push(tag[2]);
    rest = rest.slice(tag[0].length);
  }
  assert.deepEqual(stack, []);
}

test('JUnit: escapeXml / escapeAttr は、特殊文字と XML に使えない文字を正しく扱う', () => {
  assert.equal(escapeXml(`<a href="x">&'</a>`), '&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;');
  assert.equal(escapeXml('a\u0000b\u001fc\ud800d'), 'a\uFFFDb\uFFFDc\uFFFDd'); // 制御文字と単独のサロゲート
  assert.equal(escapeXml('日本語\t\n😀'), '日本語\t\n😀'); // 使える文字はそのまま
  assert.equal(escapeXml(undefined), '');
  assert.equal(escapeAttr('a\nb\tc\r'), 'a&#10;b&#9;c&#13;');
});

test('JUnit: 成功・失敗・フレーキー・スキップを、整った XML で書く', () => {
  const xml = toJunit({ results, durationMs: 4321, timestamp: '2026-01-02T03:04:05.000Z', hostname: 'h<1>' });
  assertWellFormed(xml);
  assert.match(xml, /<testsuites name="godra" tests="4" failures="1" errors="0" skipped="1" time="4\.321">/);
  assert.match(xml, /timestamp="2026-01-02T03:04:05\.000Z" hostname="h&lt;1&gt;"/);
  assert.match(xml, /<testcase classname="a" name="passes" file="a\/ok\.scenario\.json" time="1\.234"\/>/);
  // 失敗: 名前のエスケープ、failure の message と、step の argv・終了コード・出力
  assert.match(xml, /name="a&lt;b&amp;&quot;c&quot;&apos;d"/);
  assert.match(xml, /<failure message="step 2 が失敗しました: \[&quot;expect&quot;,&quot;a &lt; b &amp;&amp; \\&quot;c\\&quot;&quot;\]（exit 1）" type="StepFailed">/);
  assert.match(xml, /exit code: 1/);
  assert.match(xml, /out &lt;1&gt;/);
  assert.match(xml, /err &amp; &quot;2&quot;/);
  // フレーキー: 成功の testcase に、前の試行の失敗が flakyFailure で付く
  assert.match(xml, /<flakyFailure message="1 回目" type="StepFailed">detail &lt;x&gt;<\/flakyFailure>/);
  assert.match(xml, /<system-out>flaky: 2 回目で成功しました<\/system-out>/);
  assert.match(xml, /<skipped message="--bail のため"\/>/);
  // classname は、フォルダをドットでつなぐ。ファイルが根にあるときは godra
  assert.match(xml, /classname="x" name="a&lt;b/);
  assert.match(toJunit({ results: [res({ file: 'z.scenario.json' })] }), /classname="godra"/);
});

test('JUnit: 結果が 0 件でも、読める XML になる。時計に触らない（同じ入力は同じ出力）', () => {
  const a = toJunit({ results: [] });
  assertWellFormed(a);
  assert.match(a, /tests="0" failures="0"/);
  assert.equal(toJunit({ results, durationMs: 1 }), toJunit({ results, durationMs: 1 }));
});

test('TAP 13: ok / not ok / SKIP と、失敗の YAML ブロック', () => {
  const tap = toTap(results);
  const lines = tap.split('\n');
  assert.equal(lines[0], 'TAP version 13');
  assert.equal(lines[1], '1..4');
  assert.ok(lines.includes('ok 1 - passes'));
  assert.ok(lines.some((l) => l.startsWith('not ok 2 - a<b&"c"\'d')));
  assert.ok(lines.includes('ok 3 - flaky (flaky: 2 回目で成功)'));
  assert.ok(lines.includes('ok 4 - skipped # SKIP --bail のため'));
  assert.match(tap, /  exit_code: 1/);
  assert.match(tap, /  step: 2/);
  assert.match(tap, /  output: \|\n    step 2: \["expect"/);
  // 名前の # は、ディレクティブと間違えないよう escape する
  assert.match(toTap([res({ name: 'a # b' })]), /ok 1 - a \\# b/);
  assert.deepEqual(summarize(results, 9), { ok: false, total: 4, passed: 2, failed: 1, flaky: 1, skipped: 1, durationMs: 9 });
  assert.match(failureDetail(results[1]), /--- out\nout <1>\n--- err\nerr & "2"/);
  assert.match(clip('x'.repeat(100), 10), /…（90 文字を省略）…/);
});

test('シナリオの集め方: フォルダの再帰・"godra": 1 の *.json・グロブ・--filter・無視するフォルダ', () => {
  const d = fs.mkdtempSync(path.join(root, 'disc-'));
  const w = (rel, body) => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), typeof body === 'string' ? body : JSON.stringify(body)); };
  w('t/a.scenario.json', { godra: 1, name: 'alpha', steps: [] });
  w('t/sub/b.json', { godra: 1, steps: [] });
  w('t/sub/c.json', { not: 'a scenario' });
  w('t/sub/broken.scenario.json', '{ これは JSON ではない');
  w('.godot/x.scenario.json', { godra: 1, steps: [] });
  w('node_modules/y.scenario.json', { godra: 1, steps: [] });
  w('out/z.scenario.json', { godra: 1, steps: [] });
  const names = (l) => l.map((s) => s.rel);
  assert.deepEqual(names(discover(['t'], { cwd: d })), ['t/a.scenario.json', 't/sub/b.json', 't/sub/broken.scenario.json']);
  assert.deepEqual(names(discover([], { cwd: d, skip: [path.join(d, 'out')] })), ['t/a.scenario.json', 't/sub/b.json', 't/sub/broken.scenario.json']);
  assert.deepEqual(names(discover(['t/**/*.json'], { cwd: d })), ['t/a.scenario.json', 't/sub/b.json', 't/sub/broken.scenario.json']);
  assert.deepEqual(names(discover(['t/*.scenario.json'], { cwd: d })), ['t/a.scenario.json']);
  // 明示したファイルは、シナリオでなくても含める（実行して失敗として見せる）
  assert.deepEqual(names(discover(['t/sub/c.json'], { cwd: d })), ['t/sub/c.json']);
  assert.throws(() => discover(['nothing-here'], { cwd: d }), /見つかりません/);
  // 名前: name があればそれ、無ければファイル名
  const all = discover(['t'], { cwd: d });
  assert.deepEqual(all.map((s) => s.name), ['alpha', 'b', 'broken']);
  assert.deepEqual(applyFilter(all, ['alp*']).map((s) => s.name), ['alpha']); // 名前
  assert.deepEqual(applyFilter(all, ['t/sub/*']).map((s) => s.name), ['b', 'broken']); // 相対パス
  assert.deepEqual(applyFilter(all, ['b.json', 'alpha']).map((s) => s.name), ['alpha', 'b']); // ファイル名・複数は OR
  assert.deepEqual(applyFilter(all, ['nope']), []);
  assert.ok(globToRegExp('**/x?.json').test('a/b/xy.json') && !globToRegExp('*.json').test('a/b.json'));
});

// ---- Godot で動かす ------------------------------------------------------------

test('godra test: 成功と失敗を 1 行ずつと失敗の詳細で出し、終了コード 1、JUnit と成果物を残す', () => {
  const j = path.join(root, 'out', 'result.xml');
  const art = path.join(root, 'art-all');
  const r = godra(['test', 'scenarios/ok', 'scenarios/plain', 'scenarios/fail', '--junit', j, '--artifacts', art]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.out, /^✗ boom {2}[\d.]+s$/m);
  assert.match(r.out, /^✓ ok-a {2}[\d.]+s$/m);
  assert.match(r.out, /^✓ ok-b {2}[\d.]+s$/m);
  assert.match(r.out, /^✓ plain {2}[\d.]+s$/m);
  // 失敗の詳細: 失敗した step の argv・終了コード・出力
  assert.match(r.out, /失敗の詳細/);
  assert.match(r.out, /step 2「満たされない条件」: \["step","--until","false","--max-ms","200ms"\]/);
  assert.match(r.out, /exit code: 5/);
  assert.match(r.out, /TIMEOUT: --until が 200ms 以内に満たされませんでした/);
  assert.doesNotMatch(r.out, /ここには来ない/); // 失敗した step の後ろは実行しない
  assert.match(r.out, /4 件: 3 成功、1 失敗/);
  // 成果物: 失敗したシナリオのフォルダだけ
  assert.deepEqual(fs.readdirSync(art), ['scenarios__fail__boom']);
  const files = fs.readdirSync(path.join(art, 'scenarios__fail__boom')).sort();
  assert.deepEqual(files, ['failure.txt', 'logs-errors.txt', 'logs-tail.txt', 'ps.txt', 'result.json', 'state.txt']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(art, 'scenarios__fail__boom', 'result.json'), 'utf8')).failedStep.code, 5);
  // JUnit（親フォルダは作る）
  const xml = fs.readFileSync(j, 'utf8');
  assertWellFormed(xml);
  assert.equal((xml.match(/<testcase /g) ?? []).length, 4);
  assert.equal((xml.match(/<failure /g) ?? []).length, 1);
  assert.match(xml, /tests="4" failures="1"/);
  assert.match(xml, /<testcase classname="scenarios\.fail" name="boom"/);
  assert.match(xml, /exit code: 5/);
  assert.equal(godra(['stop']).code, 3); // 後始末: セッションは残っていない
});

test('godra test --json / --tap / --exit-zero: 結果の形', () => {
  const a = json(['test', 'scenarios/plain', '--artifacts', path.join(root, 'art-j')]);
  assert.equal(a.code, 0, a.err);
  const d = a.data;
  assert.deepEqual({ ...d, results: undefined, durationMs: undefined }, { ok: true, total: 1, passed: 1, failed: 0, flaky: 0, skipped: 0, durationMs: undefined, results: undefined });
  assert.ok(d.durationMs > 0);
  assert.equal(d.results.length, 1);
  assert.equal(d.results[0].name, 'plain');
  assert.equal(d.results[0].file, 'scenarios/plain/plain.json');
  assert.equal(d.results[0].ok, true);
  assert.ok(d.results[0].steps.some((s) => s.out === '42'));
  // --json の標準出力は 1 行の JSON だけ（進捗の行を混ぜない）
  assert.equal(a.out.split('\n').length, 1);

  const t = godra(['test', 'scenarios/plain', '--tap', '--artifacts', path.join(root, 'art-j')]);
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /^TAP version 13\n1\.\.1\nok 1 - plain\n/);
  assert.doesNotMatch(t.out, /✓/);

  // 失敗しても --exit-zero なら 0（結果は ok で見る）
  const f = json(['test', 'scenarios/fail', '--exit-zero', '--artifacts', path.join(root, 'art-j')]);
  assert.equal(f.code, 0);
  assert.equal(f.data.ok, false);
  assert.equal(f.data.failed, 1);
  assert.equal(f.data.results[0].failedStep.code, 5);
  assert.deepEqual(f.data.results[0].failedStep.argv, ['step', '--until', 'false', '--max-ms', '200ms']);
});

test('--filter: 名前・パスのグロブで絞る。合うものが無ければ exit 2', () => {
  const art = path.join(root, 'art-f');
  const r = json(['test', 'scenarios', '--filter', 'ok-*', '--artifacts', art]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.data.results.map((x) => x.name), ['ok-a', 'ok-b']);
  const p = json(['test', 'scenarios', '--filter', 'scenarios/plain/*', '--artifacts', art]);
  assert.deepEqual(p.data.results.map((x) => x.name), ['plain']);
  const none = godra(['test', 'scenarios', '--filter', 'zzz*', '--artifacts', art]);
  assert.equal(none.code, 2);
  assert.match(none.err, /NO_SCENARIOS/);
  assert.match(none.err, /--filter/);
});

test('--retries: 失敗したシナリオだけやり直し、成功したらフレーキーの印を付ける（終了コードは 0）', () => {
  const art = path.join(root, 'art-r');
  const j = path.join(root, 'flaky.xml');
  // 再試行なし: 1 回目の失敗でそのまま失敗
  const no = json(['test', 'scenarios/flaky', '--artifacts', art]);
  assert.equal(no.code, 1);
  assert.equal(no.data.results[0].attempts, 1);
  assert.equal(no.data.results[0].flaky, false);
  assert.match(no.data.results[0].failedStep.err, /RUNTIME_ERROR/);
  fs.rmSync(marker, { force: true });
  fs.rmSync(art, { recursive: true, force: true });

  const r = godra(['test', 'scenarios/flaky', '--retries', '1', '--junit', j, '--artifacts', art]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^~ flaky {2}[\d.]+s {2}フレーキー（2 回目で成功）$/m);
  assert.match(r.out, /フレーキー（再実行で成功）/);
  assert.match(r.out, /1 件: 1 成功、0 失敗、1 フレーキー/);
  const xml = fs.readFileSync(j, 'utf8');
  assertWellFormed(xml);
  assert.match(xml, /<flakyFailure /);
  assert.equal((xml.match(/<failure /g) ?? []).length, 0);
  // 失敗した試行の成果物は残り、成功した試行の分は残らない
  assert.deepEqual(fs.readdirSync(path.join(art, 'scenarios__flaky__flaky')), ['attempt-1']);

  // 常に失敗するシナリオは、再試行を使い切って失敗。attempts は回数、フレーキーではない
  const b = json(['test', 'scenarios/fail', '--retries', '2', '--artifacts', art]);
  assert.equal(b.code, 1);
  assert.equal(b.data.results[0].attempts, 3);
  assert.equal(b.data.results[0].flaky, false);
  assert.equal(b.data.results[0].retriedFailures.length, 2);
  assert.equal(b.data.flaky, 0);
});

test('--bail: 最初の失敗で止め、実行しなかったものは skipped として残す', () => {
  const art = path.join(root, 'art-b');
  const j = path.join(root, 'bail.xml');
  const b = json(['test', 'scenarios/fail', 'scenarios/ok', '--bail', '--junit', j, '--artifacts', art]);
  assert.equal(b.code, 1);
  assert.deepEqual(b.data.results.map((r) => [r.name, r.ok, r.skipped]), [['boom', false, false], ['ok-a', false, true], ['ok-b', false, true]]);
  assert.equal(b.data.failed, 1);
  assert.equal(b.data.skipped, 2);
  assert.equal(b.data.total, 3);
  const xml = fs.readFileSync(j, 'utf8');
  assert.equal((xml.match(/<skipped /g) ?? []).length, 2);
  assert.match(xml, /skipped="2"/);
  // --bail なしなら、全部実行する
  const all = json(['test', 'scenarios/fail', 'scenarios/ok', '--artifacts', art]);
  assert.deepEqual(all.data.results.map((r) => [r.name, r.ok]), [['boom', false], ['ok-a', true], ['ok-b', true]]);
});

test('--jobs 2: シナリオごとに別のコピー・別の GODRA_HOME で動き、後始末され、元のプロジェクトは変わらない', () => {
  const before = git('status', '--porcelain');
  const r = json(['test', 'scenarios/ok', 'scenarios/plain', '--jobs', '2', '--artifacts', path.join(root, 'art-p')]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.data.results.map((x) => x.name), ['ok-a', 'ok-b', 'plain']);
  const where = r.data.results.slice(0, 2).map((x) => x.steps.find((s) => s.name === 'プロジェクトとデータの場所').out);
  const [pa, pb] = where.map((w) => w.split('|')[0]);
  const [da, db] = where.map((w) => w.split('|')[1]);
  assert.notEqual(pa, pb, '別のコピーで動く');
  assert.notEqual(da, db, '別の GODRA_HOME（ユーザーデータ）で動く');
  for (const p of [pa, pb]) {
    assert.ok(p.startsWith(path.join(tmpdir, 'godra-test-')), `作業用コピーは TMPDIR の下: ${p}`);
    assert.ok(!p.startsWith(A), '元のプロジェクトではない');
  }
  for (const d of [da, db]) assert.ok(d.includes(`${path.sep}home${path.sep}data${path.sep}`) && d.startsWith(tmpdir));
  // 後始末: 作業場所が残らず、Godot も残らず、元のプロジェクトに何も増えない
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(procs(), []);
  assert.equal(git('status', '--porcelain'), before);
  assert.ok(!fs.existsSync(path.join(A, 'override.cfg')) && !fs.existsSync(path.join(A, '.godra_bridge')));
  // 並列でも、失敗は失敗として数え、成果物は作業用コピーの外（--artifacts）に残る
  const art = path.join(root, 'art-p2');
  const f = json(['test', 'scenarios/fail', 'scenarios/ok', '--jobs', '2', '--artifacts', art]);
  assert.equal(f.code, 1);
  assert.deepEqual(f.data.results.map((x) => [x.name, x.ok]), [['boom', false], ['ok-a', true], ['ok-b', true]]);
  assert.ok(fs.existsSync(path.join(art, 'scenarios__fail__boom', 'logs-errors.txt')));
  assert.deepEqual(leftovers(), []);
  assert.equal(git('status', '--porcelain'), before);
});

test('--jobs 2: 中断（SIGINT）しても、作業用コピーとセッションを残さない', async () => {
  const child = spawn(process.execPath, [BIN, 'test', 'scenarios/slow', 'scenarios/ok', '--jobs', '2', '--artifacts', path.join(root, 'art-i')], { cwd: A, env, stdio: 'ignore' });
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  // slow が始まって（セッションが作られて）から止める
  const deadline = Date.now() + 120_000;
  const started = () => leftovers().some((d) => {
    try { return fs.readdirSync(path.join(tmpdir, d)).some((w) => fs.existsSync(path.join(tmpdir, d, w, 'home', 'sessions'))); } catch { return false; }
  });
  while (!started() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(started(), '作業場所とセッションが作られた');
  child.kill('SIGINT');
  const { code } = await closed;
  assert.equal(code, 130);
  assert.deepEqual(leftovers(), []);
  await new Promise((r) => setTimeout(r, 1500)); // 止めた Godot が消えるのを待つ
  assert.deepEqual(procs().filter((l) => /Godot|godot/.test(l)), []);
});

test('実行できるシナリオが 0 件なら exit 2（NO_SCENARIOS）。存在しないパスも exit 2', () => {
  const a = godra(['test', 'scenarios/other', '--artifacts', path.join(root, 'art-n')]);
  assert.equal(a.code, 2);
  assert.match(a.err, /NO_SCENARIOS/);
  const j = godra(['test', 'scenarios/other', '--json']);
  assert.equal(j.code, 2);
  assert.equal(JSON.parse(j.err.split('\n').pop()).error.code, 'NO_SCENARIOS');
  const m = godra(['test', 'no/such/dir']);
  assert.equal(m.code, 2);
  assert.match(m.err, /見つかりません/);
  // 数値の指定ミスも exit 2
  assert.equal(godra(['test', 'scenarios/plain', '--jobs', '0']).code, 2);
  assert.equal(godra(['test', 'scenarios/plain', '--retries', 'x']).code, 2);
  assert.equal(godra(['test', 'scenarios/plain', '--timeout', 'soon']).code, 2);
  // --help は、test の行だけ
  const h = godra(['test', '--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /test \[files\|dirs\|globs…\]/);
  assert.doesNotMatch(h.out, /find <pattern>/);
});

test('不正なシナリオは、実行せずに失敗として報告する（再試行しない）', () => {
  const bad = path.join(A, 'scenarios', 'bad.scenario.json');
  fs.writeFileSync(bad, '{ "name": "bad" }');
  try {
    const r = json(['test', 'scenarios/bad.scenario.json', '--retries', '2', '--artifacts', path.join(root, 'art-x')]);
    assert.equal(r.code, 1);
    assert.equal(r.data.results[0].attempts, 1);
    assert.match(r.data.results[0].error, /"godra": 1/);
    assert.deepEqual(r.data.results[0].steps, []);
  } finally {
    fs.rmSync(bad, { force: true });
  }
});

// ---- action.yml（YAML の簡易検査。GitHub 上では動かしていない） ----------------------

test('action.yml: composite action として必要な形（入力・手順・参照）が揃っている', () => {
  const y = fs.readFileSync(path.resolve('action.yml'), 'utf8');
  assert.doesNotMatch(y, /\t/, 'タブは使えない');
  for (const line of y.split('\n')) assert.equal((/^ */.exec(line)[0].length) % 2, 0, `インデントが奇数: ${line}`);
  assert.match(y, /^name: .+/m);
  assert.match(y, /^description: .+/m);
  assert.match(y, /^runs:\n {2}using: composite$/m);
  // 入力
  const inputsBlock = /^inputs:\n([\s\S]*?)(?=^\S)/m.exec(y)[1];
  const declared = [...inputsBlock.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]);
  for (const name of ['scenarios', 'godot-version', 'jobs', 'junit', 'artifacts', 'godra-version', 'project-path', 'args']) assert.ok(declared.includes(name), `入力 ${name}`);
  const def = (n) => new RegExp(`^ {2}${n}:\\n(?: {4}.*\\n)*? {4}default: '([^']*)'`, 'm').exec(y)?.[1];
  assert.equal(def('godot-version'), '4.5.1');
  assert.equal(def('junit'), 'true');
  assert.equal(def('artifacts'), 'true');
  assert.equal(def('godra-version'), 'latest');
  assert.equal(def('project-path'), '.');
  assert.equal(def('jobs'), '1');
  for (const n of declared) assert.match(inputsBlock, new RegExp(`^ {2}${n}:\\n {4}description: .+`, 'm'), `${n} に description`);
  // 参照している入力は、すべて宣言されている
  for (const m of y.matchAll(/inputs\.([\w-]+)/g)) assert.ok(declared.includes(m[1]), `未宣言の入力: ${m[1]}`);
  assert.equal((y.match(/\$\{\{/g) ?? []).length, (y.match(/\}\}/g) ?? []).length, '${{ }} が対になっている');
  // 手順: Node・Godot（GUI なし）・godra・godra test・アップロード
  assert.match(y, /uses: actions\/setup-node@v4/);
  assert.match(y, /uses: chickensoft-games\/setup-godot@v2/);
  assert.match(y, /use-dotnet: false/);
  assert.match(y, /npm install --global "@youaoi\/godra@\$\{GODRA_VERSION\}"/);
  assert.match(y, /godra "\$\{args\[@\]\}"/);
  assert.equal((y.match(/uses: actions\/upload-artifact@v4/g) ?? []).length, 2);
  // 手順の数と、各手順が uses か run を 1 つだけ持つこと
  const steps = y.split(/^ {4}- name: /m).slice(1);
  assert.equal(steps.length, 6);
  for (const s of steps) assert.equal((s.match(/^ {6}(uses|run):/gm) ?? []).length, 1, s.split('\n')[0]);
  // 入力の値を、シェルに直接埋めない（run の中に ${{ inputs.* }} が無い）
  for (const s of steps) {
    const run = /^ {6}run: ([\s\S]*)$/m.exec(s);
    if (run) assert.doesNotMatch(run[1], /\$\{\{\s*inputs\./, 'run に入力を直接埋めている');
  }
});

// ---- MCP --------------------------------------------------------------------

function mcp(requests, extra = {}) {
  const r = spawnSync(process.execPath, [BIN, 'mcp'], { cwd: A, env: { ...env, ...extra }, input: `${requests.map((q) => JSON.stringify({ jsonrpc: '2.0', ...q })).join('\n')}\n`, encoding: 'utf8', timeout: 300_000 });
  return Object.fromEntries(r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((m) => [m.id, m]));
}

test('MCP godra_test: exec を許したときだけ公開され、結果の JSON を返す（失敗は tool のエラーにしない）', () => {
  const closed = mcp([{ id: 1, method: 'tools/list' }]);
  assert.ok(!closed[1].result.tools.some((t) => t.name === 'godra_test'), '既定では公開しない');
  const refused = mcp([{ id: 1, method: 'tools/call', params: { name: 'godra_test', arguments: { paths: ['scenarios/plain'] } } }]);
  assert.equal(refused[1].result.isError, true);
  assert.match(refused[1].result.content[0].text, /GODRA_MCP_ALLOW_EXEC/);

  const art = path.join(root, 'art-m');
  const open = mcp([
    { id: 1, method: 'tools/list' },
    { id: 2, method: 'tools/call', params: { name: 'godra_test', arguments: { paths: ['scenarios/plain', 'scenarios/fail'], jobs: 2, artifacts: art, cwd: A } } },
    { id: 3, method: 'tools/call', params: { name: 'godra_test', arguments: { paths: ['scenarios/other'], cwd: A } } },
  ], { GODRA_MCP_ALLOW_EXEC: '1' });
  const tool = open[1].result.tools.find((t) => t.name === 'godra_test');
  assert.ok(tool);
  assert.equal(tool.inputSchema.properties.paths.type, 'array');
  assert.equal(tool.inputSchema.properties.jobs.type, 'number');
  assert.notEqual(open[2].result.isError, true);
  const d = JSON.parse(open[2].result.content[0].text);
  assert.equal(d.ok, false);
  assert.equal(d.total, 2);
  assert.deepEqual(d.results.map((x) => [x.name, x.ok]), [['boom', false], ['plain', true]]);
  assert.equal(d.results[0].failedStep.code, 5);
  // シナリオが無いときは、tool のエラー
  assert.equal(open[3].result.isError, true);
  assert.match(open[3].result.content[0].text, /NO_SCENARIOS/);
  assert.deepEqual(leftovers(), []);
});
