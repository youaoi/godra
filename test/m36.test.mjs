// M36: godra ios serve のトークンの使い回し（--token > GODRA_TOKEN > 保存済み > 生成して保存、--rotate-token）。
// - 単体: 保存・権限（0600 / 0700）・壊れた / 短い / 形が違う / 権限が緩い / シンボリックリンク・同時に作る・rotate の遅延書き込み
// - CLI: 再起動しても同じトークンで hello が通る、指定したトークンは保存しない、rotate、画面（text / json）、競合、漏えい
// iPhone の Godot は要らない（ios serve は Godot を起動しない。ws の偽ブリッジで hello → ready を送る）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { loadOrCreateToken, SAVED_FORMAT, TOKEN_FILE } from '../src/core/ios-token.js';
import { resolveToken } from '../src/core/ios-serve.js';

const BIN = path.resolve('bin/godra.js');
const TOKEN_MODULE = pathToFileURL(path.resolve('src/core/ios-token.js')).href;
const posix = process.platform !== 'win32';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m36-')));
const state = path.join(root, 'state');
const tokenFile = path.join(state, TOKEN_FILE);
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && k !== 'GODRA_HOME') delete baseEnv[k];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 50, what = '条件' } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした`);
    await sleep(step);
  }
}
const mode = (f) => fs.statSync(f).mode & 0o777;
const saved = () => fs.readFileSync(tokenFile, 'utf8').trim();
const resetToken = () => fs.rmSync(tokenFile, { force: true });

function godra(args, { env = {}, cwd = root, timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}

const running = new Set();
// ios serve を前面で起動する。json は 1 行（--json）、text は「停止:」の行までを読む。起動に失敗したら info は null（exited にコード）
async function serve({ args = [], env = {}, json = true, cwd = root, port = '0' } = {}) {
  const argv = ['ios', 'serve', '--port', String(port), '--host', '127.0.0.1', ...(json ? ['--json'] : []), ...args];
  const child = spawn(process.execPath, [BIN, ...argv], { cwd, env: { ...baseEnv, ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || (json ? s.out.includes('\n') : s.out.includes('停止:')), { what: 'ios serve の起動' });
  if (s.exited === null) {
    s.info = json ? JSON.parse(s.out.split('\n')[0]).result : null;
    s.id = s.info?.id ?? /セッション: ([0-9a-f]{8}) /.exec(s.out)?.[1];
    s.url = s.info?.url ?? /接続先: +(ws:\/\/\S+)/.exec(s.out)?.[1];
  }
  s.session = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8')); } catch { return null; } };
  s.stop = async () => {
    if (s.exited === null && s.id) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}
const pairToken = (uri) => new URL(uri).searchParams.get('token');

// 偽ブリッジ: hello → ready。state には固定の答えを返す
function bridge(url, token) {
  const ws = new WebSocket(url);
  const b = { ws, closed: new Promise((res) => ws.on('close', (c) => res(c))) };
  ws.on('open', () => {
    ws.send(JSON.stringify({ ev: 'hello', token, proto: 1, godot: '4.7-fake', headless: false }));
    ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
  });
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    ws.send(JSON.stringify({ id: m.id, ok: true, result: m.cmd === 'state' ? { scene: 'res://fake.tscn', frames: 1, time: 0, paused: false, nodes: 1 } : m.cmd === 'dx_state' ? { nodes: [], plugins: {} } : m.cmd === 'exec' ? { value: 2 } : {} }));
  });
  ws.on('error', () => {});
  b.close = () => ws.terminate();
  return b;
}
// このトークンで hello が通るか（通れば ready になる。違えば、サーバーがすぐ切る）。前の接続の ready が残っているときは、待ち受けに戻るのを待ってから
const connects = async (s, token) => {
  await until(() => s.session()?.status !== 'ready', { what: '前の接続が切れる' });
  const b = bridge(s.url, token);
  try {
    return await Promise.race([
      b.closed.then(() => false),
      until(() => s.session()?.status === 'ready', { ms: 5000, what: 'ready' }).then(() => true, () => false),
    ]);
  } finally { b.close(); await Promise.race([b.closed, sleep(1000)]); }
};

after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------ 単体

test('保存: 無ければ生成して 0600 / 0700 で保存し、2 回目は同じトークンを返す。一時ファイルは残らない', () => {
  const dir = path.join(root, 'u1', 'home');
  const file = path.join(dir, TOKEN_FILE);
  const a = loadOrCreateToken({ file });
  assert.equal(a.source, 'generated');
  assert.equal(a.saved, true);
  assert.match(a.token, SAVED_FORMAT);
  assert.equal(fs.readFileSync(file, 'utf8'), `${a.token}\n`);
  assert.deepEqual(a.warnings, []);
  if (posix) { assert.equal(mode(file), 0o600); assert.equal(mode(dir), 0o700); }
  const b = loadOrCreateToken({ file });
  assert.equal(b.source, 'saved');
  assert.equal(b.token, a.token);
  assert.deepEqual(b.warnings, []);
  assert.deepEqual(fs.readdirSync(dir), [TOKEN_FILE]);
});

test('壊れた・短い・空・形が違う・権限が緩い・シンボリックリンク・ディレクトリは、警告を出して作り直す（0600 で）', { skip: posix ? false : 'POSIX の権限の前提' }, () => {
  const cases = {
    短い: (f) => fs.writeFileSync(f, 'abc123\n', { mode: 0o600 }),
    空: (f) => fs.writeFileSync(f, '', { mode: 0o600 }),
    形が違う: (f) => fs.writeFileSync(f, `${'z'.repeat(64)}\n`, { mode: 0o600 }), // 64 文字だが hex ではない
    長すぎる: (f) => fs.writeFileSync(f, `${'a'.repeat(80)}\n`, { mode: 0o600 }),
    壊れた: (f) => fs.writeFileSync(f, Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x02]), { mode: 0o600 }),
    権限が緩い: (f) => { fs.writeFileSync(f, `${'a'.repeat(64)}\n`); fs.chmodSync(f, 0o644); },
    グループが読める: (f) => { fs.writeFileSync(f, `${'a'.repeat(64)}\n`); fs.chmodSync(f, 0o640); },
    シンボリックリンク: (f) => { const t = `${f}.target`; fs.writeFileSync(t, `${'a'.repeat(64)}\n`, { mode: 0o600 }); fs.symlinkSync(t, f); },
  };
  for (const [name, make] of Object.entries(cases)) {
    const dir = path.join(root, 'u2', name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, TOKEN_FILE);
    make(file);
    const before = (() => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; } })();
    const r = loadOrCreateToken({ file });
    assert.equal(r.source, 'generated', name);
    assert.match(r.token, SAVED_FORMAT, name);
    assert.notEqual(r.token, before, `${name}: 古いトークンを引き継がない`);
    assert.match(r.warnings.join('\n'), /作り直します/, name);
    assert.ok(r.warnings.join('\n').includes(file), `${name}: 警告にファイルの場所が入る`);
    assert.equal(fs.lstatSync(file).isFile(), true, `${name}: 通常のファイルに戻っている`);
    assert.equal(mode(file), 0o600, name);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), r.token, name);
    // 作り直したあとは、警告なしで、同じトークン
    const again = loadOrCreateToken({ file });
    assert.equal(again.source, 'saved', name);
    assert.equal(again.token, r.token, name);
    assert.deepEqual(again.warnings, [], name);
  }
  // シンボリックリンクの先は、書き換えない
  const link = path.join(root, 'u2', 'シンボリックリンク', `${TOKEN_FILE}.target`);
  assert.equal(fs.readFileSync(link, 'utf8').trim(), 'a'.repeat(64));
});

test('警告の文に、古いトークンも新しいトークンも入らない', { skip: posix ? false : 'POSIX の権限の前提' }, () => {
  const dir = path.join(root, 'u3');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, TOKEN_FILE);
  const old = 'b'.repeat(64);
  fs.writeFileSync(file, `${old}\n`); fs.chmodSync(file, 0o644);
  const r = loadOrCreateToken({ file });
  const text = r.warnings.join('\n');
  assert.ok(!text.includes(old) && !text.includes(r.token));
});

test('rotate: 作り直すトークンを返すが、commit するまでは書かない。commit で保存済みが入れ替わる', () => {
  const file = path.join(root, 'u4', TOKEN_FILE);
  const first = loadOrCreateToken({ file });
  const r = loadOrCreateToken({ file, rotate: true });
  assert.equal(r.source, 'generated');
  assert.notEqual(r.token, first.token);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), first.token, 'commit 前は、保存済みのまま');
  r.commit();
  assert.equal(r.saved, true);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), r.token);
  if (posix) assert.equal(mode(file), 0o600);
  r.commit(); // 2 回目は何もしない
  assert.equal(fs.readFileSync(file, 'utf8').trim(), r.token);
  assert.equal(loadOrCreateToken({ file }).token, r.token);
  // 保存済みが無くても、rotate は新しく作る
  const none = path.join(root, 'u4b', TOKEN_FILE);
  const n = loadOrCreateToken({ file: none, rotate: true });
  assert.equal(fs.existsSync(none), false);
  n.commit();
  assert.equal(fs.readFileSync(none, 'utf8').trim(), n.token);
});

test('保存できない場所でも、生成したトークンで動く（警告つき、saved: false）', { skip: !posix || process.getuid?.() === 0 ? '一般ユーザーの POSIX の前提' : false }, () => {
  const dir = path.join(root, 'u5');
  fs.mkdirSync(dir, { mode: 0o500 });
  try {
    const r = loadOrCreateToken({ file: path.join(dir, TOKEN_FILE) });
    assert.equal(r.saved, false);
    assert.match(r.token, SAVED_FORMAT);
    assert.match(r.warnings.join('\n'), /保存できませんでした/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.chmodSync(dir, 0o700); }
});

test('resolveToken: --token > GODRA_TOKEN > 保存済み / 生成。指定したトークンは store に触れない。--rotate-token は指定と併用できない', () => {
  const calls = [];
  const store = { load: (o) => { calls.push(o); return { token: 'x'.repeat(64), source: 'saved', commit() {}, warnings: [] }; } };
  assert.equal(resolveToken({ flag: 'f'.repeat(20), env: 'e'.repeat(20), store }).source, 'flag');
  assert.equal(resolveToken({ env: 'e'.repeat(20), store }).source, 'env');
  assert.equal(calls.length, 0);
  assert.equal(resolveToken({ store }).source, 'saved');
  assert.equal(resolveToken({ env: '', store, rotate: true }).source, 'saved');
  assert.deepEqual(calls, [{ rotate: false }, { rotate: true }]);
  for (const o of [{ flag: 'f'.repeat(20) }, { env: 'e'.repeat(20) }]) {
    assert.throws(() => resolveToken({ ...o, store, rotate: true }), (e) => e.code === 'USAGE' && e.exit === 2 && /rotate-token/.test(e.message));
  }
  assert.equal(calls.length, 2);
  assert.throws(() => resolveToken({ flag: 'short', store }), (e) => e.code === 'USAGE');
});

test('同時に作っても、全員が同じトークンになる（生成した側は 1 つだけ）', async () => {
  const code = `import { loadOrCreateToken } from ${JSON.stringify(TOKEN_MODULE)};
    const t0 = Number(process.argv[2]); while (Date.now() < t0) { /* そろえる */ }
    const r = loadOrCreateToken({ file: process.argv[1] });
    console.log(JSON.stringify({ token: r.token, source: r.source, warnings: r.warnings }));`;
  for (let round = 0; round < 3; round++) {
    const file = path.join(root, 'u6', `r${round}`, TOKEN_FILE);
    const t0 = Date.now() + 600;
    const outs = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', code, file, String(t0)]);
      let out = ''; c.stdout.on('data', (d) => { out += d; });
      c.on('close', () => resolve(JSON.parse(out)));
    })));
    assert.equal(new Set(outs.map((o) => o.token)).size, 1, `round ${round}: トークンが割れた`);
    assert.equal(outs.filter((o) => o.source === 'generated').length, 1, `round ${round}: 生成したのは 1 つだけ`);
    assert.equal(outs.filter((o) => o.source === 'saved').length, 9);
    assert.ok(outs.every((o) => o.warnings.length === 0));
    assert.equal(fs.readFileSync(file, 'utf8').trim(), outs[0].token);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [TOKEN_FILE], '一時ファイルが残っている');
  }
});

// ------------------------------------------------------------ CLI

test('1 回目は生成して保存し、2 回目（再起動）は同じトークンを使う。再起動のあとも、同じトークンで hello が通り、違うトークンは通らない', async () => {
  resetToken();
  const a = await serve();
  let token;
  try {
    assert.equal(a.info.tokenSource, 'generated');
    assert.match(a.info.token, SAVED_FORMAT);
    token = a.info.token;
    assert.equal(saved(), token, '保存されたものが、表示したものと同じ');
    if (posix) { assert.equal(mode(tokenFile), 0o600); assert.equal(mode(state), 0o700); }
    assert.equal(pairToken(a.info.pairUri), token);
    assert.equal(await connects(a, token), true, '1 回目: 生成したトークンで hello が通る');
  } finally { await a.stop(); }

  const b = await serve(); // 再起動
  try {
    assert.equal(b.info.tokenSource, 'saved');
    assert.equal('token' in b.info, false, '保存済みのトークンは、json の token に出さない');
    assert.equal(pairToken(b.info.pairUri), token, 'QR（pairUri）には、前回と同じトークンが入る');
    assert.deepEqual(b.info.warnings.filter((w) => /トークン/.test(w)), []);
    assert.equal(saved(), token, '書き換わっていない');
    assert.equal(await connects(b, 'f'.repeat(64)), false, '違うトークンは通らない');
    assert.equal(await connects(b, token), true, '再起動のあとも、同じトークンで hello が通る');
    const live = bridge(b.url, token);
    await until(() => b.session()?.status === 'ready', { what: 'ready' });
    assert.equal((await godra(['state', '-s', b.id])).code, 0, '接続中は state が通る');
    live.close();
  } finally { await b.stop(); }

  const c = await serve({ args: ['--no-qr'] }); // --no-qr でも保存済みを使う（pairUri は無い）
  try {
    assert.equal(c.info.tokenSource, 'saved');
    assert.equal('pairUri' in c.info, false);
    assert.equal(await connects(c, token), true);
  } finally { await c.stop(); }
});

test('text の表示: 生成したときはトークンと保存先と --rotate-token を出す。保存済みのときは、トークンの文字を画面に出さない', async () => {
  resetToken();
  const a = await serve({ json: false });
  try {
    const token = saved();
    assert.ok(a.out.includes(`トークン: ${token}`), '生成したトークンを表示する');
    assert.ok(a.out.includes('生成したトークン'));
    assert.ok(a.out.includes(`${tokenFile} に保存しました`) && a.out.includes('--rotate-token'));
    assert.ok(a.out.split('\n').some((l) => l.includes('保存しました') && l.includes('--rotate-token')), '保存したこと・保存先・rotate が 1 行');
  } finally { await a.stop(); }

  const token = saved();
  const b = await serve({ json: false });
  try {
    assert.ok(!b.out.includes(token), 'トークンの文字が画面に出ている');
    assert.ok(!b.out.includes(token.slice(0, 16)), 'トークンの一部が画面に出ている');
    assert.ok(b.out.includes('保存済みのトークンを使います（前回と同じペアリングが使えます）。作り直すときは --rotate-token'));
    assert.ok(!b.out.includes('保存しました'));
    assert.equal(b.err, '');
  } finally { await b.stop(); }
});

test('--token と GODRA_TOKEN は保存されず、保存済みも変わらない（保存済みが無ければ、ファイルを作らない）', async () => {
  resetToken();
  const given = 'Flag-Token_0123456789abcdef!';
  const f = await serve({ args: ['--token', given] });
  try {
    assert.equal(f.info.tokenSource, 'flag');
    assert.equal('token' in f.info, false);
    assert.equal(pairToken(f.info.pairUri), given);
    assert.equal(fs.existsSync(tokenFile), false, '保存済みが無いのに、ファイルができた');
    assert.equal(await connects(f, given), true);
  } finally { await f.stop(); }
  const e = await serve({ env: { GODRA_TOKEN: 'env-token-0123456789abcdef' } });
  try {
    assert.equal(e.info.tokenSource, 'env');
    assert.equal(fs.existsSync(tokenFile), false);
  } finally { await e.stop(); }

  // 保存済みがあるとき: 明示したものが優先され、保存済みは変わらない
  const g = await serve();
  const savedToken = g.info.token;
  await g.stop();
  const m0 = fs.statSync(tokenFile).mtimeMs;
  await sleep(20);
  for (const o of [{ args: ['--token', given] }, { env: { GODRA_TOKEN: given } }]) {
    const x = await serve(o);
    try {
      assert.equal(x.info.tokenSource, o.args ? 'flag' : 'env');
      assert.equal(pairToken(x.info.pairUri), given, '明示したトークンが使われる');
      assert.equal(await connects(x, given), true);
      assert.equal(await connects(x, savedToken), false, '保存済みのトークンは、この起動では通らない');
    } finally { await x.stop(); }
    assert.equal(saved(), savedToken);
    assert.equal(fs.statSync(tokenFile).mtimeMs, m0, '書き換えていない');
  }
  // 明示したトークンの text の表示は、従来どおり（文字は出さず、保存しないと知らせる）
  const t = await serve({ json: false, args: ['--token', given] });
  try {
    assert.ok(!t.out.includes(given));
    assert.ok(t.out.includes('--token で指定されたものを使います'));
  } finally { await t.stop(); }
  assert.equal(saved(), savedToken);
});

test('--rotate-token: 保存済みを捨てて作り直す（古いトークンは通らない）。--token / GODRA_TOKEN との併用はエラー', async () => {
  resetToken();
  const a = await serve();
  const old = a.info.token;
  await a.stop();

  const r = await serve({ args: ['--rotate-token'] });
  let fresh;
  try {
    assert.equal(r.info.tokenSource, 'generated');
    fresh = r.info.token;
    assert.match(fresh, SAVED_FORMAT);
    assert.notEqual(fresh, old);
    assert.equal(saved(), fresh, '新しいトークンが保存された');
    if (posix) assert.equal(mode(tokenFile), 0o600);
    assert.equal(pairToken(r.info.pairUri), fresh);
    assert.equal(await connects(r, old), false, '古いトークンは通らない');
    assert.equal(await connects(r, fresh), true);
  } finally { await r.stop(); }

  const after = await serve(); // rotate のあとの通常の起動は、新しいものを使い回す
  try {
    assert.equal(after.info.tokenSource, 'saved');
    assert.equal(pairToken(after.info.pairUri), fresh);
  } finally { await after.stop(); }

  // text: 作り直したと分かる
  const t = await serve({ json: false, args: ['--rotate-token'] });
  try {
    assert.ok(t.out.includes('作り直して、') && t.out.includes('に保存しました'));
    assert.ok(t.out.includes(`トークン: ${saved()}`));
    assert.notEqual(saved(), fresh);
  } finally { await t.stop(); }

  // 併用はエラー（待ち受けは始まらず、保存済みは変わらない）
  const keep = saved();
  const bad1 = await godra(['ios', 'serve', '--port', '0', '--host', '127.0.0.1', '--rotate-token', '--token', 'x'.repeat(20), '--json']);
  assert.equal(bad1.code, 2, bad1.err);
  assert.equal(JSON.parse(bad1.err).error.code, 'USAGE');
  assert.match(JSON.parse(bad1.err).error.message, /--rotate-token.*--token/);
  const bad2 = await godra(['ios', 'serve', '--port', '0', '--host', '127.0.0.1', '--rotate-token', '--json'], { env: { GODRA_TOKEN: 'y'.repeat(20) } });
  assert.equal(bad2.code, 2, bad2.err);
  assert.match(JSON.parse(bad2.err).error.message, /GODRA_TOKEN/);
  assert.equal(saved(), keep);
  assert.equal((await godra(['ps'])).out, '(no sessions)');
});

test('--rotate-token は、待ち受けが始まってから書く（始まらなかったら、保存済みのペアリングは無効にならない）', async () => {
  resetToken();
  const a = await serve();
  const keep = a.info.token;
  await a.stop();
  // ポートが使用中
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  try {
    const r = await godra(['ios', 'serve', '--port', String(busy.address().port), '--host', '127.0.0.1', '--rotate-token', '--json']);
    assert.equal(r.code, 7, r.err);
    assert.equal(JSON.parse(r.err).error.code, 'PORT_IN_USE');
    assert.equal(saved(), keep, '失敗した起動で、トークンが入れ替わった');
  } finally { busy.close(); }

  // 同じプロジェクトで、既に起動している
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="m36"\n');
  const first = await serve({ cwd: proj });
  try {
    assert.equal(first.info.tokenSource, 'saved');
    const dup = await godra(['ios', 'serve', '--port', '0', '--host', '127.0.0.1', '--rotate-token', '--json'], { cwd: proj });
    assert.equal(dup.code, 7, dup.err);
    assert.equal(JSON.parse(dup.err).error.code, 'ALREADY_RUNNING');
    assert.equal(saved(), keep);
    assert.equal(await connects(first, keep), true, '動いている側のペアリングも、そのまま');
  } finally { await first.stop(); }
});

test('権限が緩い・壊れている・短い保存済みトークンは、警告を出して作り直す（古いトークンは捨てる）', { skip: posix ? false : 'POSIX の権限の前提' }, async () => {
  resetToken();
  const a = await serve();
  const old = a.info.token;
  await a.stop();
  const cases = {
    緩い: () => fs.chmodSync(tokenFile, 0o644),
    壊れた: () => fs.writeFileSync(tokenFile, 'not a token\n'),
    短い: () => fs.writeFileSync(tokenFile, 'ab12\n'),
  };
  for (const [name, damage] of Object.entries(cases)) {
    resetToken();
    fs.writeFileSync(tokenFile, `${old}\n`, { mode: 0o600 });
    damage();
    const s = await serve();
    try {
      assert.equal(s.info.tokenSource, 'generated', name);
      assert.notEqual(s.info.token, old, name);
      assert.match(s.info.token, SAVED_FORMAT, name);
      assert.match(s.info.warnings.join('\n'), /作り直します/, name);
      assert.equal(saved(), s.info.token, name);
      assert.equal(mode(tokenFile), 0o600, name);
      assert.ok(!s.info.warnings.join('\n').includes(s.info.token) && !s.info.warnings.join('\n').includes(old), `${name}: 警告にトークンが入っている`);
      assert.equal(await connects(s, old), false, `${name}: 古いトークンは通らない`);
    } finally { await s.stop(); }
  }
  // text でも「注意:」で出る
  resetToken();
  fs.writeFileSync(tokenFile, `${old}\n`, { mode: 0o644 });
  const t = await serve({ json: false });
  try {
    assert.ok(t.out.split('\n').some((l) => l.startsWith('注意:') && l.includes('権限が緩すぎます')), t.out);
    assert.ok(t.out.includes(`トークン: ${saved()}`), '作り直したので、生成したトークンとして表示する');
  } finally { await t.stop(); }
});

test('2 つの ios serve を同時に起動しても、別々のトークンにならない（生成するのは 1 つ、もう片方は保存済みを使う）', async () => {
  for (let round = 0; round < 2; round++) {
    resetToken();
    const [a, b] = await Promise.all([serve(), serve()]);
    try {
      const sources = [a.info.tokenSource, b.info.tokenSource].sort();
      assert.deepEqual(sources, ['generated', 'saved'], `round ${round}`);
      assert.equal(pairToken(a.info.pairUri), pairToken(b.info.pairUri), '2 つのトークンが違う');
      assert.equal(pairToken(a.info.pairUri), saved());
      assert.equal(await connects(a, saved()), true);
      assert.equal(await connects(b, saved()), true);
    } finally { await Promise.all([a.stop(), b.stop()]); }
  }
});

test('トークンのファイルの中身が、ps・セッションのファイル・supervisor.log・exec.log・bundle・data export に出ない（置き場所は、state の直下の 1 か所だけ）', async () => {
  resetToken();
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="m36"\n');
  const first = await serve({ cwd: proj });
  await first.stop(); // 生成して保存
  const token = saved();
  const s = await serve({ cwd: proj, args: ['--show-uri'] }); // 保存済みを使う（プロジェクトの中。session id = project id）
  try {
    assert.equal(s.info.tokenSource, 'saved');
    assert.equal(await connects(s, token), true);
    // 接続中に、いろいろ動かす（exec.log に記録される）
    await until(() => s.session()?.status !== 'ready', { what: '前の接続が切れる' });
    const b = bridge(s.url, token);
    await until(() => s.session()?.status === 'ready', { what: 'ready' });
    assert.equal((await godra(['exec', '1 + 1', '-s', s.id], { cwd: proj })).code, 0);
    assert.equal((await godra(['state', '-s', s.id], { cwd: proj })).code, 0);

    // state のどのファイルに、トークンが入っているか: ios-token の 1 つだけ
    const hits = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p);
        else if (f.isFile() && fs.readFileSync(p).includes(token)) hits.push(path.relative(state, p));
      }
    };
    walk(state);
    assert.deepEqual(hits, [TOKEN_FILE], 'トークンは、ios-token の中だけにある');
    assert.ok(fs.existsSync(path.join(state, 'sessions', s.id, 'supervisor.log')));
    assert.ok(fs.existsSync(path.join(state, 'sessions', s.id, 'exec.log')), 'exec.log ができている（確認）');
    assert.ok(!fs.readdirSync(path.join(state, 'sessions', s.id)).some((f) => /^start-/.test(f)), '起動のパラメータのファイルは消えている');

    // ps / ps --json / session.json
    for (const args of [['ps'], ['ps', '--json'], ['ps', '--json']]) {
      const r = await godra(args);
      assert.ok(!r.out.includes(token) && !r.err.includes(token), args.join(' '));
    }
    // bundle（--include-userdata / --show-secrets でも）
    for (const extra of [[], ['--include-userdata'], ['--include-userdata', '--show-secrets']]) {
      const zipFile = path.join(root, `bundle-${extra.length}.zip`);
      const bundle = await godra(['bundle', '-o', zipFile, '-s', s.id, '--no-shot', ...extra], { cwd: proj });
      assert.equal(bundle.code, 0, bundle.err);
      const un = spawnSync('unzip', ['-p', zipFile], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
      if (un.status === 0) assert.ok(!un.stdout.includes(token), `bundle ${extra.join(' ')} にトークンが入っている`);
      const list = spawnSync('unzip', ['-Z1', zipFile], { encoding: 'utf8' });
      if (list.status === 0) assert.ok(!list.stdout.split('\n').some((n) => n.includes(TOKEN_FILE)), 'bundle に ios-token のファイルが入っている');
    }
    // data export（ユーザーデータの HOME。state の直下とは別の場所）
    const home = (await godra(['data', 'path'], { cwd: proj })).out;
    assert.ok(home.startsWith(path.join(state, 'data')), home);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'save.txt'), 'hello');
    const out = path.join(root, 'exported');
    const ex = await godra(['data', 'export', out, '--full', '--force'], { cwd: proj });
    assert.equal(ex.code, 0, ex.err);
    const exported = [];
    const walkOut = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walkOut(p); else exported.push(path.relative(out, p)); } };
    walkOut(out);
    assert.deepEqual(exported, ['save.txt']);
    // MCP の godra_ps も、ps と同じ CLI を通る（トークンを知る入口が無い）。stop / clean --all も、保存済みのトークンを消さない
    b.close();
    assert.equal(saved(), token);
    const clean = await godra(['clean', '--all']);
    assert.equal(clean.code, 0, clean.err);
    assert.ok(!clean.out.includes(token));
    assert.equal(saved(), token, 'clean --all で消えない');
    const prune = await godra(['prune', '--days', '0']);
    assert.equal(prune.code, 0, prune.err);
    assert.ok(!prune.out.includes(token) && !prune.err.includes(token));
    assert.equal(saved(), token, 'prune で消えない');
    assert.ok(!s.err.includes(token));
  } finally { await s.stop(); }
});

test('help（ios --help）に、トークンの決め方・保存先・--rotate-token が書かれている', async () => {
  const r = await godra(['ios', '--help']);
  assert.equal(r.code, 0, r.err);
  for (const w of ['--rotate-token', '保存済みのトークン', 'ios-token', '0600', '保存しません']) assert.ok(r.out.includes(w), w);
  assert.ok(r.out.indexOf('--token >') >= 0 || r.out.includes('--token > 環境変数 GODRA_TOKEN > 保存済みのトークン'));
});
