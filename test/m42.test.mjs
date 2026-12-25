// M42: `godra ios …` を `godra egg …` に改名した。
// ・旧 ios-token の egg-token への自動引き継ぎ（中身・権限 0600・画面の 1 行・両方あるとき）
// ・`godra ios …` は、改名を案内する USAGE（exit 2）。補完・ヘルプには出ない
// ・egg serve の起動、セッションの ID / 名前 / mode、GODRA_EGG_MAX_PRE_AUTH_PER_IP（旧名 GODRA_IOS_* は読まない）
// Godot は要らない（egg serve は Godot を起動しない）。GODRA_HOME は一時ディレクトリ（本物の状態フォルダは使わない）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { LEGACY_TOKEN_FILE, TOKEN_FILE, loadOrCreateToken } from '../src/core/egg-token.js';
import { preAuthPerIpFrom } from '../src/core/egg-serve.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m42-')));
const state = path.join(root, 'state');
process.env.GODRA_HOME = state; // 単体のテスト（loadOrCreateToken の既定の保存先）が、本物の状態フォルダに書かないように
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 100, what = '条件' } = {}) {
  const end = Date.now() + scaled(ms); // 負荷が高いときは、期限を延ばす（test/helpers/gate.mjs）
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした（${last instanceof Error ? last.message : JSON.stringify(last)}）`);
    await sleep(step);
  }
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
function godra(args, { cwd = root, env = {}, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}
const json = (r) => JSON.parse(r.out).result;

const running = new Set();
after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

const HEX = (c) => c.repeat(64);
const posix = process.platform !== 'win32';
const mode = (f) => fs.statSync(f).mode & 0o777;
const legacyFile = () => path.join(state, LEGACY_TOKEN_FILE);
const eggFile = () => path.join(state, TOKEN_FILE);
const resetState = () => { fs.rmSync(state, { recursive: true, force: true }); fs.mkdirSync(state, { recursive: true, mode: 0o700 }); };
const writeLegacy = (token, m = 0o600) => { fs.writeFileSync(legacyFile(), `${token}\n`, { mode: m }); fs.chmodSync(legacyFile(), m); };

// egg serve を前面で起動して、画面（--json の 1 行、または text の「停止:」の行まで）を読む
async function serve({ args = [], env = {}, json: asJson = true, port = 0 } = {}) {
  const argv = ['egg', 'serve', '--port', String(port), '--host', '127.0.0.1', ...(asJson ? ['--json'] : []), ...args];
  const child = spawn(process.execPath, [BIN, ...argv], { cwd: root, env: { ...baseEnv, ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || (asJson ? s.out.includes('\n') : s.out.includes('停止:')), { what: 'egg serve の起動' });
  if (s.exited !== null) throw new Error(`egg serve が終わりました: ${s.out}${s.err}`);
  if (asJson) { s.info = JSON.parse(s.out.split('\n')[0]).result; s.id = s.info.id; s.port = Number(new URL(s.info.url).port); }
  else s.id = /セッション: ([0-9a-f]{8}) /.exec(s.out)?.[1];
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}

// ---- ios-token → egg-token の引き継ぎ（単体） ----

test('旧 ios-token だけがあるとき: egg-token に引き継ぐ（中身・権限 0600・同じ inode）。ios-token は残らず、画面用の 1 行が出る', () => {
  resetState();
  writeLegacy(HEX('a'));
  const inode = fs.statSync(legacyFile()).ino;
  const r = loadOrCreateToken();
  assert.equal(r.token, HEX('a'));
  assert.equal(r.source, 'saved');
  assert.equal(r.saved, true);
  assert.equal(r.file, eggFile());
  assert.ok(r.migrated && r.migrated.from === legacyFile() && r.migrated.to === eggFile());
  assert.equal(fs.readFileSync(eggFile(), 'utf8'), `${HEX('a')}\n`);
  if (posix) assert.equal(mode(eggFile()), 0o600);
  assert.equal(fs.statSync(eggFile()).ino, inode, '同じファイルの名前が変わるだけ');
  assert.ok(!fs.existsSync(legacyFile()), 'ios-token は残らない');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /ios-token/);
  assert.match(r.warnings[0], /egg-token/);
  assert.match(r.warnings[0], /引き継ぎ/);
  assert.ok(!r.warnings[0].includes(HEX('a')), 'トークンの文字は画面に出さない');
  assert.deepEqual(fs.readdirSync(state).sort(), [TOKEN_FILE], '一時ファイルが残らない');
  // 2 回目: もう引き継ぎは起きない（保存済みとして読むだけ）
  const again = loadOrCreateToken();
  assert.equal(again.token, HEX('a'));
  assert.equal(again.migrated, null);
  assert.deepEqual(again.warnings, []);
});

test('ios-token と egg-token の両方があるとき: egg-token を使い、ios-token には触らない（中身・権限・存在）', () => {
  resetState();
  writeLegacy(HEX('b'), 0o600);
  fs.writeFileSync(eggFile(), `${HEX('c')}\n`, { mode: 0o600 });
  const before = fs.statSync(legacyFile());
  const r = loadOrCreateToken();
  assert.equal(r.token, HEX('c'));
  assert.equal(r.source, 'saved');
  assert.equal(r.migrated, null);
  assert.deepEqual(r.warnings, []);
  assert.equal(fs.readFileSync(legacyFile(), 'utf8'), `${HEX('b')}\n`);
  assert.equal(fs.statSync(legacyFile()).ino, before.ino);
  assert.equal(fs.statSync(legacyFile()).mtimeMs, before.mtimeMs);
  assert.equal(fs.readFileSync(eggFile(), 'utf8'), `${HEX('c')}\n`);
});

test('どちらも無いとき: 生成して egg-token に保存する（引き継ぎの 1 行は出ない）。ios-token は作られない', () => {
  resetState();
  const r = loadOrCreateToken();
  assert.equal(r.source, 'generated');
  assert.equal(r.migrated, null);
  assert.deepEqual(r.warnings, []);
  assert.ok(fs.existsSync(eggFile()));
  assert.ok(!fs.existsSync(legacyFile()));
});

test('ios-token が通常のファイルでない（シンボリックリンク）なら、引き継がない。権限が緩い ios-token は、引き継いだうえで、いつもの警告のとおり作り直す', { skip: !posix && 'POSIX の権限' }, () => {
  resetState();
  const target = path.join(root, 'target-token');
  fs.writeFileSync(target, `${HEX('d')}\n`, { mode: 0o600 });
  fs.symlinkSync(target, legacyFile());
  const a = loadOrCreateToken();
  assert.equal(a.migrated, null);
  assert.notEqual(a.token, HEX('d'));
  assert.ok(fs.lstatSync(legacyFile()).isSymbolicLink(), 'リンクには触らない');

  resetState();
  writeLegacy(HEX('e'), 0o644);
  const b = loadOrCreateToken();
  assert.ok(b.migrated);
  assert.notEqual(b.token, HEX('e'), '権限が緩いトークンは、使わずに作り直す');
  assert.equal(mode(eggFile()), 0o600);
  assert.ok(b.warnings.some((w) => /権限が緩すぎます/.test(w)));
});

test('--rotate-token のときも、旧 ios-token は egg-token の側に寄せる（古いファイルを残さない）。新しいトークンは commit で egg-token に入る', () => {
  resetState();
  writeLegacy(HEX('f'));
  const r = loadOrCreateToken({ rotate: true });
  assert.ok(r.migrated);
  assert.ok(!fs.existsSync(legacyFile()));
  assert.notEqual(r.token, HEX('f'));
  r.commit();
  assert.equal(fs.readFileSync(eggFile(), 'utf8').trim(), r.token);
  if (posix) assert.equal(mode(eggFile()), 0o600);
});

test('保存先を指定したとき（ファイル名が egg-token でない）は、引き継ぎをしない', () => {
  resetState();
  writeLegacy(HEX('a'));
  const r = loadOrCreateToken({ file: path.join(state, 'other-token') });
  assert.equal(r.migrated, null);
  assert.ok(fs.existsSync(legacyFile()));
});

// ---- 起動（CLI） ----

test('egg serve の起動で、旧 ios-token を引き継ぐ: 同じトークンを使い（QR の URI にも入る）、起動時の画面に 1 行出る。--json では warnings に入る', async () => {
  resetState();
  writeLegacy(HEX('1'));
  const s = await serve({ args: ['--show-uri'], json: false });
  try {
    assert.match(s.out, /注意: 以前のトークンのファイル（ios-token）を egg-token に引き継ぎました/);
    assert.equal(s.out.split('\n').filter((l) => /引き継ぎ/.test(l)).length, 1, '1 行だけ');
    assert.ok(!s.out.includes(HEX('1')) || /pair\?/.test(s.out), 'トークンの文字は、画面の文字としては出さない（URI の中だけ）');
    assert.match(s.out, /保存済みのトークンを使います/);
  } finally { await s.stop(); }
  assert.ok(!fs.existsSync(legacyFile()));
  assert.equal(fs.readFileSync(eggFile(), 'utf8').trim(), HEX('1'));
  if (posix) assert.equal(mode(eggFile()), 0o600);

  // --json: 同じトークンで、warnings に入る。tokenSource は saved、pairUri のトークンは引き継いだもの
  resetState();
  writeLegacy(HEX('2'));
  const j = await serve();
  try {
    assert.equal(j.info.tokenSource, 'saved');
    assert.equal(j.info.token, undefined, '保存済みのトークンは、文字として出さない');
    assert.ok(j.info.warnings.some((w) => /ios-token/.test(w) && /egg-token/.test(w) && /引き継ぎ/.test(w)), JSON.stringify(j.info.warnings));
    assert.ok(new URL(j.info.pairUri).searchParams.get('token') === HEX('2'), 'ペアリング URI のトークンは、引き継いだもの');
    assert.match(j.info.pairUri, /^godra-egg:\/\/pair\?/);
  } finally { await j.stop(); }
});

test('egg serve の起動: 両方あるとき、egg-token を使い、ios-token は残る。引き継ぎの 1 行は出ない', async () => {
  resetState();
  writeLegacy(HEX('3'));
  fs.writeFileSync(eggFile(), `${HEX('4')}\n`, { mode: 0o600 });
  const s = await serve();
  try {
    assert.equal(s.info.tokenSource, 'saved');
    assert.ok(!s.info.warnings.some((w) => /引き継ぎ/.test(w)));
    assert.equal(new URL(s.info.pairUri).searchParams.get('token'), HEX('4'));
  } finally { await s.stop(); }
  assert.equal(fs.readFileSync(legacyFile(), 'utf8').trim(), HEX('3'));
  assert.equal(fs.readFileSync(eggFile(), 'utf8').trim(), HEX('4'));
});

test('セッションの種類と ID: mode は egg。名前は egg-<ポート>（プロジェクトの外）。ps にも mode: egg が出る', async () => {
  resetState();
  const port = await freePort();
  const s = await serve({ port });
  try {
    assert.equal(s.info.mode, 'egg');
    assert.equal(s.info.name, `egg-${port}`);
    assert.match(s.info.id, /^[0-9a-f]{8}$/);
    const session = JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8'));
    assert.equal(session.mode, 'egg');
    assert.equal(session.name, `egg-${port}`);
    const ps = json(await godra(['ps', '--json']));
    assert.equal(ps.length, 1);
    assert.equal(ps[0].mode, 'egg');
    assert.equal(ps[0].name, `egg-${port}`);
    // 名前でも指定できる
    const byName = await godra(['ps', '-s', `egg-${port}`, '--json']);
    assert.equal(byName.code, 0, byName.err);
  } finally { await s.stop(); }
  // ID は、ポートから決まる（以前の ios: のハッシュとは別）
  const again = await serve({ port });
  try { assert.equal(again.info.id, s.info.id, '同じポートなら同じ ID'); } finally { await again.stop(); }
});

test('使い方の誤り: egg だけ・egg start は、egg の名前で案内する（USAGE、exit 2）', async () => {
  resetState();
  for (const argv of [['egg'], ['egg', 'start']]) {
    const r = await godra(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /egg のコマンドは serve \/ push/);
    assert.match(r.err, /godra egg serve/);
    assert.doesNotMatch(r.err, /ios/);
  }
  const h = await godra(['egg', '--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /egg serve .*--token/);
  assert.match(h.out, /<GODRA_HOME>\/egg-token/);
  assert.match(h.out, /GODRA_EGG_MAX_PRE_AUTH_PER_IP/);
  assert.match(h.out, /docs\/features\/egg\.md/);
  assert.doesNotMatch(h.out, /ios/);
});

// ---- godra ios … の案内 ----

test('`godra ios …` は、改名の案内（USAGE、exit 2、hint に新しいコマンド）。何も起動せず、トークンのファイルにも触らない', async () => {
  resetState();
  writeLegacy(HEX('5'));
  for (const argv of [['ios'], ['ios', 'serve'], ['ios', 'serve', '--port', '0', '--host', '127.0.0.1', '--json'], ['ios', '--help']]) {
    const r = await godra(argv);
    if (argv.at(-1) === '--help') { assert.equal(r.code, 0); continue; } // --help は、ふつうのヘルプ（コマンドの行は無い）
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /`godra ios` は `godra egg` に改名しました/);
    assert.match(r.err, /godra egg serve/);
  }
  const j = await godra(['ios', 'serve', '--json']);
  assert.equal(j.code, 2);
  const e = JSON.parse(j.err).error;
  assert.equal(e.code, 'USAGE');
  assert.match(e.message, /godra egg/);
  assert.match(e.hint, /godra egg serve/);
  assert.ok(!fs.existsSync(path.join(state, 'sessions')), '何も起動していない（セッションのフォルダも作らない）');
  assert.ok(fs.existsSync(legacyFile()), 'ios-token には触らない（引き継ぎは egg serve の起動時）');
  assert.ok(!fs.existsSync(eggFile()));
});

test('ヘルプと補完: egg はあり、ios は出ない（改名の案内は隠しコマンド）', async () => {
  resetState();
  const help = await godra(['--help']);
  assert.match(help.out, /^ {2}egg serve /m);
  assert.doesNotMatch(help.out, /^ {2}ios\b/m);
  assert.doesNotMatch(help.out, /godra ios/);
  const cands = async (words) => (await godra(['__complete', '--', ...words])).out.split('\n').filter(Boolean);
  const top = await cands(['']);
  assert.ok(top.includes('egg'));
  assert.ok(!top.includes('ios'));
  assert.deepEqual(await cands(['i']), top.filter((c) => c.startsWith('i')), '"i" の候補にも ios は出ない');
  assert.ok(!(await cands(['i'])).includes('ios'));
  assert.deepEqual((await cands(['egg', ''])).sort(), ['ls', 'pair', 'play', 'push', 'scenario', 'serve', 'stop']);
});

// ---- 環境変数 ----

test('GODRA_EGG_MAX_PRE_AUTH_PER_IP: 単体の検査（既定 4、1〜64、範囲外は USAGE）。旧名 GODRA_IOS_MAX_PRE_AUTH_PER_IP は読まない', () => {
  assert.equal(preAuthPerIpFrom({}), 4);
  assert.equal(preAuthPerIpFrom({ GODRA_EGG_MAX_PRE_AUTH_PER_IP: '7' }), 7);
  assert.equal(preAuthPerIpFrom({ GODRA_IOS_MAX_PRE_AUTH_PER_IP: '7' }), 4, '旧名は無視される（既定のまま）');
  assert.equal(preAuthPerIpFrom({ GODRA_IOS_MAX_PRE_AUTH_PER_IP: 'abc' }), 4, '旧名は、不正な値でも、エラーにならない');
  for (const bad of ['0', '65', 'abc', '1.5']) {
    assert.throws(() => preAuthPerIpFrom({ GODRA_EGG_MAX_PRE_AUTH_PER_IP: bad }), (e) => e.code === 'USAGE' && /GODRA_EGG_MAX_PRE_AUTH_PER_IP/.test(e.message), bad);
  }
});

// 認証前の接続（hello を送らない TCP 接続）を n 本つないで、少し待ち、まだ開いている本数を返す
async function openCount(port, n) {
  const socks = [];
  for (let i = 0; i < n; i++) {
    const k = net.connect({ host: '127.0.0.1', port });
    const rec = { k, closed: false };
    k.on('error', () => {}); k.on('close', () => { rec.closed = true; });
    socks.push(rec);
  }
  await sleep(800);
  const alive = socks.filter((r) => !r.closed).length;
  socks.forEach((r) => r.k.destroy());
  return alive;
}

test('GODRA_EGG_MAX_PRE_AUTH_PER_IP が効く: 2 にすると 3 本目から断る。旧名 GODRA_IOS_* では変わらない（既定 4）。不正な値は、起動前に USAGE', async () => {
  resetState();
  const bad = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1'], { env: { GODRA_EGG_MAX_PRE_AUTH_PER_IP: '0' } });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /GODRA_EGG_MAX_PRE_AUTH_PER_IP/);
  assert.ok(!fs.existsSync(path.join(state, 'sessions')) || fs.readdirSync(path.join(state, 'sessions')).every((id) => !fs.existsSync(path.join(state, 'sessions', id, 'session.json'))), '何も起動していない');

  const two = await serve({ env: { GODRA_EGG_MAX_PRE_AUTH_PER_IP: '2' } });
  try { assert.equal(await openCount(two.port, 6), 2); } finally { await two.stop(); }

  const legacy = await serve({ env: { GODRA_IOS_MAX_PRE_AUTH_PER_IP: '2' } });
  try { assert.equal(await openCount(legacy.port, 6), 4, '旧名は読まれないので、既定の 4'); } finally { await legacy.stop(); }

  // 旧名が不正な値でも、起動できる（読まないので）
  const ignored = await serve({ env: { GODRA_IOS_MAX_PRE_AUTH_PER_IP: '0' } });
  try { assert.equal(ignored.info.mode, 'egg'); } finally { await ignored.stop(); }
});
