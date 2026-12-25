// M5: 監査（neon）の指摘に対する回帰テスト
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { inject, escapeGlob } from '../src/core/inject.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const skipGui = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;
const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m5-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1', GODRA_GUI_MIN_EXPECT: '1s' };
const A = path.join(root, 'a');
const B = path.join(root, 'b');
const godra = (args, cwd = A, input, e = env) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: e, encoding: 'utf8', timeout: 400_000, input });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const git = (cwd, args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const idOf = (dir) => crypto.createHash('sha1').update(fs.realpathSync(dir)).digest('hex').slice(0, 8);
const sdir = (dir) => path.join(state, 'sessions', idOf(dir));
const sessionOf = (cwd) => JSON.parse(godra(['ps', '--json'], cwd).out).result.find((s) => s.project === fs.realpathSync(cwd));

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  git(A, ['init', '-q', '-b', 'main']);
  git(A, ['add', '-A']);
  git(A, ['commit', '-qm', 'init']);
  git(A, ['worktree', 'add', '-q', '-b', 'b', B]);
  assert.equal(godra(['start']).code, 0); // import
  godra(['stop']);
});
after(() => {
  godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('--no-exec では step の --report / --until も拒否される。許可時は exec.log に残る', () => {
  assert.equal(godra(['start', '--frozen', '--no-exec']).code, 0);
  assert.equal(godra(['step', '1']).code, 0);
  const r = godra(['step', '1', '--report', '1 + 2']);
  assert.equal(r.code, 4);
  assert.match(r.err, /EXEC_DISABLED/);
  assert.equal(godra(['step', '1', '--until', 'true']).code, 4);
  assert.equal(godra(['stop']).code, 0);

  assert.equal(godra(['start', '--frozen']).code, 0);
  assert.equal(godra(['step', '1', '--report', '40 + 2']).code, 0);
  assert.match(fs.readFileSync(path.join(sdir(A), 'exec.log'), 'utf8'), /step .*40 \+ 2/);
  assert.equal(godra(['stop']).code, 0);
});

test('override.cfg が symlink のときは、プロジェクトの外に触らず exit 7', () => {
  const outside = path.join(root, 'outside.cfg');
  const ov = path.join(A, 'override.cfg');
  // 既存の外部ファイルへの symlink（--merge-override でも拒否）
  fs.writeFileSync(outside, '[display]\n');
  fs.symlinkSync(outside, ov);
  for (const extra of [[], ['--merge-override']]) {
    const r = godra(['start', ...extra]);
    assert.equal(r.code, 7, r.err);
    assert.equal(fs.readFileSync(outside, 'utf8'), '[display]\n');
  }
  fs.rmSync(ov);
  // 壊れた symlink（リンク先が無い）
  const target = path.join(root, 'created-by-godra.cfg');
  fs.symlinkSync(target, ov);
  assert.equal(godra(['start']).code, 7);
  assert.equal(fs.existsSync(target), false);
  fs.rmSync(ov);
});

test('.godra_bridge が通常のファイルなら消さずに exit 7', () => {
  const f = path.join(A, '.godra_bridge');
  fs.writeFileSync(f, 'mine');
  assert.equal(godra(['start']).code, 7);
  assert.equal(fs.readFileSync(f, 'utf8'), 'mine');
  assert.equal(godra(['clean']).code, 0);
  assert.equal(fs.readFileSync(f, 'utf8'), 'mine'); // clean も他人のものは触らない
  fs.rmSync(f);
});

test('注入のあと session.json の前に死んでも、ps が元の override.cfg を戻す', () => {
  const ov = path.join(A, 'override.cfg');
  const original = '[display]\n\nwindow/size/viewport_width=500\n';
  fs.writeFileSync(ov, original);
  fs.mkdirSync(sdir(A), { recursive: true });
  inject({ projectDir: A, bridgeDir: path.resolve('bridge'), sessionId: idOf(A), journalFile: path.join(sdir(A), 'journal.json'), mergeOverride: true });
  assert.notEqual(fs.readFileSync(ov, 'utf8'), original);
  // 注入した本人が生きている間は触らない（起動の途中かもしれない）
  godra(['ps']);
  assert.notEqual(fs.readFileSync(ov, 'utf8'), original);
  // 本人が死んだ（journal と印の pid を、存在しない pid に書き換える）
  const jf = path.join(sdir(A), 'journal.json');
  const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
  fs.writeFileSync(jf, JSON.stringify({ ...j, pid: 999999 }));
  fs.writeFileSync(ov, fs.readFileSync(ov, 'utf8').replace(`pid=${j.pid}`, 'pid=999999'));
  godra(['ps']);
  assert.equal(fs.readFileSync(ov, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(A, '.godra_bridge')), false);
  fs.rmSync(ov);
});

test('残骸の journal があっても、次の start --merge-override で元の override.cfg を失わない', () => {
  const ov = path.join(A, 'override.cfg');
  const original = '[display]\n\nwindow/size/viewport_width=640\n';
  fs.writeFileSync(ov, original);
  fs.mkdirSync(sdir(A), { recursive: true });
  inject({ projectDir: A, bridgeDir: path.resolve('bridge'), sessionId: idOf(A), journalFile: path.join(sdir(A), 'journal.json'), mergeOverride: true });
  assert.equal(godra(['start', '--merge-override']).code, 0);
  assert.equal(godra(['exec', 'ProjectSettings.get_setting("display/window/size/viewport_width")']).out, '640');
  assert.equal(godra(['stop']).code, 0);
  assert.equal(fs.readFileSync(ov, 'utf8'), original);
  fs.rmSync(ov);
});

test('git の exclude に書くパスは、glob の文字をエスケープする', () => {
  assert.equal(escapeGlob('a[1]/b*c?/'), 'a\\[1\\]/b\\*c\\?/');
  assert.equal(escapeGlob('#x/'), '\\#x/');
});

test('--hang-after 0 のとき、コマンドのタイムアウトは exit 5（HUNG と誤判定して殺さない）', () => {
  assert.equal(godra(['start', '--hang-after', '0']).code, 0);
  const r = godra(['exec', '--timeout', '2s', 'OS.delay_msec(4500)']);
  assert.equal(r.code, 5, r.err);
  assert.match(r.err, /TIMEOUT/);
  assert.equal(godra(['state']).code, 0, 'セッションは生きている');
  assert.equal(godra(['stop']).code, 0);
});

test('実行中に supervisor が死ぬと、タイムアウトを待たず exit 6 で返る', async () => {
  assert.equal(godra(['start', '--hang-after', '0']).code, 0);
  const s = sessionOf(A);
  const t0 = Date.now();
  const child = spawn(process.execPath, [BIN, 'exec', '--timeout', '25s', 'OS.delay_msec(20000)'], { cwd: A, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = new Promise((r) => child.on('close', (code) => r(code)));
  await sleep(1000);
  process.kill(s.pid, 'SIGKILL');
  const code = await done;
  assert.equal(code, 6);
  assert.ok(Date.now() - t0 < 8000, `待たされた: ${Date.now() - t0}ms`);
  godra(['ps']);
});

test('logs -f は新しい行を流し、セッションが終わると自分で終わる', async () => {
  assert.equal(godra(['start']).code, 0);
  const child = spawn(process.execPath, [BIN, 'logs', '-f', '-n', '0'], { cwd: A, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const done = new Promise((r) => child.on('close', r));
  await sleep(800);
  godra(['exec', 'print("follow-me-42")']);
  for (let i = 0; i < 30 && !out.includes('follow-me-42'); i++) await sleep(200);
  assert.match(out, /follow-me-42/);
  assert.equal(godra(['stop']).code, 0);
  await Promise.race([done, sleep(10_000).then(() => { child.kill(); throw new Error('logs -f が終わらない'); })]);
});

test('-s <id> でも、止まったセッションの理由（CRASHED）を 1 回だけ知らせる', async () => {
  assert.equal(godra(['start']).code, 0);
  const s = sessionOf(A);
  process.kill(s.godotPid, 'SIGKILL');
  await sleep(1500);
  const r = godra(['state', '-s', s.id], B);
  assert.equal(r.code, 6, r.err);
  assert.match(r.err, /CRASHED/);
  assert.equal(godra(['state', '-s', s.id], B).code, 3);
});

test('状態ディレクトリは 0700', () => {
  assert.equal(fs.statSync(state).mode & 0o777, 0o700);
});

test('ソケットのパスが長いときは /tmp に逃がして動く', () => {
  const longHome = path.join(root, 'x'.repeat(60), 'y'.repeat(60));
  const e = { ...env, GODRA_HOME: longHome };
  assert.equal(godra(['start'], A, undefined, e).code, 0);
  assert.equal(godra(['exec', '1 + 1'], A, undefined, e).out, '2');
  assert.equal(godra(['stop'], A, undefined, e).code, 0);
});

test('MCP: 位置引数のフラグ注入・不正な型・seq・相対 cwd を拒否し、-始まりの文字列は通る', async () => {
  assert.equal(godra(['start']).code, 0);
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(m.id)?.(m);
    }
  });
  let n = 0;
  const call = (name, args) => new Promise((resolve) => {
    const id = ++n;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { cwd: A, ...args } } })}\n`);
  });
  try {
    let r = (await call('godra_find', { pattern: '--session=nope' })).result;
    assert.ok(!r.isError, JSON.stringify(r)); // フラグではなく、ただの検索パターン
    assert.doesNotMatch(r.content[0].text, /nope.*NO_SESSION/);
    r = (await call('godra_input', { kind: 'seq', value: '/etc/hosts' })).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /key \| action \| click \| click_node \| text/);
    r = (await call('godra_input', { kind: 'text', value: '-hello' })).result;
    assert.ok(!r.isError, JSON.stringify(r));
    r = (await call('godra_state', { depth: 'deep' })).result;
    assert.equal(r.isError, true);
    r = (await call('godra_state', { bogus: 1 })).result;
    assert.match(r.content[0].text, /未知の引数/);
    r = (await call('godra_state', { cwd: 'relative/dir' })).result;
    assert.match(r.content[0].text, /絶対パス/);
  } finally {
    child.stdin.end();
    godra(['stop']);
  }
});

test('GUI: 持ち主の死んだロックと、CLI が死んだ起動途中の貸出は、すぐ空く', { skip: skipGui }, () => {
  fs.mkdirSync(path.join(state, 'gui'), { recursive: true });
  fs.writeFileSync(path.join(state, 'gui', 'lock'), '999999'); // 存在しない PID
  fs.writeFileSync(path.join(state, 'gui', 'lease.json'), JSON.stringify({
    holder: 'deadbeef', cliPid: 999998, name: 'ghost', project: '/nowhere', scenario: null, startedAt: Date.now(),
    pending: true, expectedMs: 3_600_000, grace: 1.2, stealableAt: Date.now() + 4_000_000,
  }));
  const r = godra(['start', '--gui', '--wait', '0s']);
  assert.equal(r.code, 0, r.err);
  assert.equal(godra(['stop']).code, 0);
});

test('GUI: --wait の値を省くと 10 秒待つ。省略しなければ待たない', { skip: skipGui }, () => {
  assert.equal(godra(['start', '--gui', '--expect', '25s', '--grace', '1.0'], A).code, 0);
  let t0 = Date.now();
  const none = godra(['start', '--gui'], B);
  assert.equal(none.code, 7);
  assert.ok(Date.now() - t0 < 6000, '待ってしまった');
  t0 = Date.now();
  const bare = godra(['start', '--gui', '--wait'], B); // 値なし = 10 秒待って、取れなければ exit 7
  const waited = Date.now() - t0;
  assert.equal(bare.code, 7, bare.err);
  assert.ok(waited >= 9000 && waited < 20_000, `待った時間: ${waited}ms`);
  assert.equal(godra(['stop'], A).code, 0);
});
