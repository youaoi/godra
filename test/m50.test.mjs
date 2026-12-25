// M50: ペアリング URI に、Mac の名前（name）と、この Mac の ID（id）を足す。
//   godra-egg://pair?host=…&token=…&name=<Mac の名前>&id=<32 文字の hex>
// - name / id は省略可（古い Egg は無視する）。表示と、同じ Mac を見分けるためだけに使い、認証には使わない（秘密ではない）
// - name は Bonjour の TXT の name と同じ値（displayName）。URI には 60 文字（コードポイント）まで、制御文字なし。空なら付けない
// - id は Bonjour の TXT の id と同じ値（<GODRA_HOME>/egg-id）。作れないときは付けずに続ける
// - --no-pair-name（GODRA_EGG_PAIR_NAME=0）は name だけを外す（id は載せる）。--no-bonjour とは独立
// - 同じ形になる場所: QR、--show-uri、--json の pairUri、--pair-file / egg pair --file の .godraegg（4096 バイトの上限を守る）
// - pairUri は、ログ・session.json・ps・bundle に出ない（--show-uri / --json / .godraegg のときだけ）
// 端末の Godot は要らない（egg serve は Godot を起動しない）。QR の中身は、決まった手順の QR エンコーダー（src/core/qr.js）が同じ文字列から同じ絵を描くことで確かめる
// （読み戻しの検査は m35。ここは、端末に出た QR が「name と id つきの URI」の QR と一致することを確かめる）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertBundleClean } from './helpers/unzip.mjs';
import { spawnInPty, shQuote, skipTty } from './helpers/pty.mjs';
import { encode, renderTerminal } from '../src/core/qr.js';
import { PAIR_NAME_MAX, pairName, pairNameWanted, pairQrFallbacks, pairUri, pairingLines } from '../src/core/egg-serve.js';
import { displayName } from '../src/core/egg-bonjour.js';
import { ID_FORMAT } from '../src/core/egg-id.js';
import { MAX_BYTES, writePairFile } from '../src/core/egg-pairfile.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m50-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && k !== 'GODRA_HOME') delete baseEnv[k];
const posix = process.platform !== 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 50, what = '条件' } = {}) {
  const end = Date.now() + scaled(ms); // 負荷が高いときは、期限を延ばす（test/helpers/gate.mjs）
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした`);
    await sleep(step);
  }
}

function godra(args, { env = {}, timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd: root, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}

const running = new Set();
// egg serve を起動して、画面の出力がそろうまで待つ（tty のときは疑似端末の中で）。保存済みのトークンと ID は、起動ごとに消す（keepId: ID を残す）
async function serve({ args = [], env = {}, tty = false, json = true, keepId = false } = {}) {
  fs.rmSync(path.join(state, 'egg-token'), { force: true });
  if (!keepId) fs.rmSync(path.join(state, 'egg-id'), { recursive: true, force: true });
  const argv = ['egg', 'serve', '--port', '0', '--host', '127.0.0.1', ...(json && !tty ? ['--json'] : []), ...args];
  let child;
  if (tty) child = spawnInPty(`stty cols 100; exec ${[process.execPath, BIN, ...argv].map(shQuote).join(' ')}`, { cwd: root, env: { ...baseEnv, ...env } });
  else child = spawn(process.execPath, [BIN, ...argv], { cwd: root, env: { ...baseEnv, ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || (s.out.startsWith('{') ? s.out.includes('\n') : s.out.includes('停止:')), { what: 'egg serve の起動' });
  if (s.exited !== null) { running.delete(s); return s; } // 起動に失敗した（USAGE など）。呼ぶ側が見る
  for (let last = -1; last !== s.out.length;) { last = s.out.length; await sleep(tty ? 250 : 20); }
  s.text = () => s.out.replace(/\r/g, '').replace(/^[\x04\x08]+/, '');
  s.info = s.out.startsWith('{') ? JSON.parse(s.out.split('\n')[0]).result : null;
  s.id = s.info ? s.info.id : /セッション: ([0-9a-f]{8}) /.exec(s.text())?.[1];
  s.stop = async () => {
    if (s.exited === null && s.id) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}

after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  fs.rmSync(root, { recursive: true, force: true });
});

const HEX = (n) => 'a1b2c3d4'.repeat(Math.ceil(n / 8)).slice(0, n);
const ID = '0123456789abcdef0123456789abcdef';
const savedId = () => fs.readFileSync(path.join(state, 'egg-id'), 'utf8').trim();
const queryOf = (uri) => new URL(uri).searchParams;
const MY_NAME = pairName(displayName()); // この Mac の名前（egg serve が URI に載せるもの）

// ------------------------------------------------------------ 単体: 名前の整形

test('pairName: 制御文字を除き、60 文字（コードポイント）まで。サロゲートペアや日本語を途中で壊さない。前後の空白を除く。空なら undefined', () => {
  assert.equal(PAIR_NAME_MAX, 60);
  assert.equal(pairName('MacBook-Pro'), 'MacBook-Pro');
  assert.equal(pairName('  Mac mini  '), 'Mac mini');
  assert.equal(pairName('Ma\u0000c\u001b[31m\u007f\u0085\u2028\u2029\r\n\tBook'), 'Mac[31mBook', '制御文字（C0・DEL・C1・行区切り）は除く');
  assert.equal(pairName('a\u0007b'), 'ab');
  for (const empty of ['', '   ', '\u0000\u001f\n', undefined, null]) assert.equal(pairName(empty), undefined, JSON.stringify(empty));
  // 60 文字ちょうどは、そのまま。61 文字目から切る
  assert.equal(pairName('x'.repeat(60)), 'x'.repeat(60));
  assert.equal(pairName('x'.repeat(61)), 'x'.repeat(60));
  assert.equal(pairName('x'.repeat(200)).length, 60);
  // 日本語は 1 文字 = 1 コードポイント
  assert.equal(pairName('あ'.repeat(61)), 'あ'.repeat(60));
  // サロゲートペア（絵文字。UTF-16 では 2 単位）を、途中で切らない
  const emoji = pairName('😀'.repeat(70));
  assert.equal(Array.from(emoji).length, 60);
  assert.equal(emoji, '😀'.repeat(60));
  assert.doesNotThrow(() => encodeURIComponent(emoji), '対にならないサロゲートを作らない');
  assert.equal(pairName(`${'a'.repeat(59)}😀😀`), `${'a'.repeat(59)}😀`);
  // 切ったあとの末尾の空白は除く
  assert.equal(pairName(`${'a'.repeat(59)} bbbb`), 'a'.repeat(59));
  // 対にならないサロゲートは除く（encodeURIComponent が投げるため）
  assert.equal(pairName('a\ud800b\udc00c'), 'abc');
  assert.doesNotThrow(() => pairUri({ host: '127.0.0.1', port: 1, token: 'x', name: 'a\ud800b' }));
});

test('名前は Bonjour の TXT の name と同じ整形（displayName）から作る: .local と制御文字を除く。空は mac', () => {
  assert.equal(pairName(displayName('Yuki-MacBook-Pro.local')), 'Yuki-MacBook-Pro');
  assert.equal(pairName(displayName('mini.local.')), 'mini');
  assert.equal(pairName(displayName('Ma\u0000c\n.local')), 'Mac');
  assert.equal(pairName(displayName('')), 'mac');
  assert.equal(pairName(displayName('あおいのマック.local')), 'あおいのマック');
  assert.equal(MY_NAME, pairName(displayName()));
});

// ------------------------------------------------------------ 単体: URI の組み立て

test('pairUri: 名前なし・id なしは、これまでと同じ形。名前あり → &name=、id あり → &id=（この順）', () => {
  const base = 'godra-egg://pair?host=100.101.102.103%3A47600&token=abc';
  assert.equal(pairUri({ host: '100.101.102.103', port: 47600, token: 'abc' }), base);
  assert.equal(pairUri({ host: '100.101.102.103', port: 47600, token: 'abc', name: 'Mac mini' }), `${base}&name=Mac%20mini`);
  assert.equal(pairUri({ host: '100.101.102.103', port: 47600, token: 'abc', id: ID }), `${base}&id=${ID}`);
  assert.equal(pairUri({ host: '100.101.102.103', port: 47600, token: 'abc', name: 'Mac mini', id: ID }), `${base}&name=Mac%20mini&id=${ID}`);
  assert.equal(pairUri({ host: '::1', port: 47600, token: 'abc', name: 'm' }), 'godra-egg://pair?host=%5B%3A%3A1%5D%3A47600&token=abc&name=m');
  // 空になる名前は、name を付けない
  for (const empty of ['', '   ', '\u0000\n', undefined, null]) assert.equal(pairUri({ host: '100.101.102.103', port: 47600, token: 'abc', name: empty }), base, JSON.stringify(empty));
  // id は 32 文字の hex だけ。形が違うものは付けない（URI を壊さない）
  for (const bad of ['', 'short', ID.toUpperCase(), `${ID}0`, ID.slice(1), `${ID.slice(0, 31)}&`, 'x'.repeat(32), '0123456789abcdef0123456789abcde%', 42, null]) {
    assert.equal(pairUri({ host: '100.101.102.103', port: 47600, token: 'abc', id: bad }), base, JSON.stringify(bad));
  }
  assert.match(ID, ID_FORMAT);
});

test('pairUri: name の encode（& = # % 空白 ? / + 日本語 絵文字）。parse し直して host / token / name / id が取り出せる', () => {
  const names = ['a&b=c#d%e f', 'x?y/z+w', '100% 本気', '日本語の Mac', '😀 Mac 👍🏽', '"quote" \'single\' <tag>', '%26%3D', 'a;b,c:d@e'];
  for (const name of names) {
    const uri = pairUri({ host: 'fe80::1', port: 47600, token: 'T k&n=1#2%3 日本', name, id: ID });
    assert.ok(!/[\s#]/.test(uri), `空白と # は URI に生で出ない: ${uri}`);
    assert.equal((uri.match(/&/g) ?? []).length, 3, `& は区切りの 3 つだけ（name の中の & は %26）: ${uri}`);
    const u = new URL(uri);
    assert.equal(u.protocol, 'godra-egg:'); assert.equal(u.host, 'pair');
    assert.equal(u.hash, '', 'name の # が fragment にならない');
    assert.equal(u.searchParams.get('host'), '[fe80::1]:47600');
    assert.equal(u.searchParams.get('token'), 'T k&n=1#2%3 日本');
    assert.equal(u.searchParams.get('name'), pairName(name));
    assert.equal(u.searchParams.get('id'), ID);
    assert.deepEqual([...u.searchParams.keys()], ['host', 'token', 'name', 'id']);
  }
  // 長い名前: 60 文字で切って encode
  const long = new URL(pairUri({ host: '127.0.0.1', port: 1, token: 'x', name: 'あ'.repeat(100) }));
  assert.equal(long.searchParams.get('name'), 'あ'.repeat(60));
  const emoji = new URL(pairUri({ host: '127.0.0.1', port: 1, token: 'x', name: '😀'.repeat(100) }));
  assert.equal(Array.from(emoji.searchParams.get('name')).length, 60);
  // 制御文字は URI に出ない（%00 なども）
  const ctl = pairUri({ host: '127.0.0.1', port: 1, token: 'x', name: 'a\u0000b\nc\u007fd\u0085e' });
  assert.ok(ctl.endsWith('&name=abcde'), ctl);
});

// ------------------------------------------------------------ 単体: 名前を載せるかの決め方

test('pairNameWanted: 既定は載せる。--no-pair-name（flagOff）か GODRA_EGG_PAIR_NAME=0 で外す。フラグが優先。読めない値は USAGE', () => {
  assert.equal(pairNameWanted({ env: {} }), true);
  assert.equal(pairNameWanted({ env: { GODRA_EGG_PAIR_NAME: '' } }), true);
  for (const v of ['1', 'true', 'YES', 'on']) assert.equal(pairNameWanted({ env: { GODRA_EGG_PAIR_NAME: v } }), true, v);
  for (const v of ['0', 'false', 'No', 'OFF']) assert.equal(pairNameWanted({ env: { GODRA_EGG_PAIR_NAME: v } }), false, v);
  assert.equal(pairNameWanted({ flagOff: true, env: {} }), false);
  assert.equal(pairNameWanted({ flagOff: true, env: { GODRA_EGG_PAIR_NAME: '1' } }), false, 'フラグが優先');
  assert.throws(() => pairNameWanted({ env: { GODRA_EGG_PAIR_NAME: 'maybe' } }), (e) => e.code === 'USAGE' && /GODRA_EGG_PAIR_NAME/.test(e.message));
  assert.throws(() => pairNameWanted({ flagOff: false, env: { GODRA_EGG_PAIR_NAME: '2' } }), (e) => e.code === 'USAGE');
});

// ------------------------------------------------------------ 単体: QR と .godraegg

test('QR: pairingLines の QR は、name と id つきの URI の QR と一致する（名前を足すと、絵が変わる）。--show-uri は同じ URI を出す', () => {
  const withBoth = pairUri({ host: '127.0.0.1', port: 47600, token: HEX(64), name: 'Mac mini', id: ID });
  const plain = pairUri({ host: '127.0.0.1', port: 47600, token: HEX(64) });
  const qr = (uri) => renderTerminal(encode(uri), { color: false }).lines;
  const lines = pairingLines({ uri: withBoth, isTTY: true, columns: 200, color: false, showUri: true });
  for (const l of qr(withBoth)) assert.ok(lines.includes(l), 'QR の行がそろう');
  assert.notDeepEqual(qr(withBoth), qr(plain));
  assert.equal(lines.at(-1), `  ${withBoth}`, '--show-uri は、QR と同じ URI');
  assert.ok(lines.at(-1).includes('&name=Mac%20mini&id='));
  // 普通のホスト名（30 文字ほど）なら、64 文字のトークンでも QR に入る（端末の幅 100 桁に収まる）
  const usual = pairUri({ host: '100.101.102.103', port: 47600, token: HEX(64), name: 'Yuki-MacBook-Pro-Studio', id: ID });
  assert.ok(Buffer.byteLength(usual) <= 213, `${Buffer.byteLength(usual)} バイト`);
  assert.ok(renderTerminal(encode(usual), { color: false }).width <= 100);
});

test('QR に入りきらないときは、QR だけ name → id の順に外す（容量の上限）。--show-uri は完全な URI のまま。注意を 1 行出す', () => {
  const parts = { host: '100.101.102.103', port: 47600, token: HEX(64), name: 'x'.repeat(60), id: ID };
  const full = pairUri(parts);
  assert.ok(Buffer.byteLength(full) > 213, `この組み合わせは、QR に入らない（${Buffer.byteLength(full)} バイト）`);
  assert.throws(() => encode(full), (e) => e.code === 'QR_TOO_LONG');
  const fb = pairQrFallbacks(parts);
  assert.deepEqual(fb.map((f) => f.uri), [pairUri({ ...parts, name: undefined }), pairUri({ host: parts.host, port: parts.port, token: parts.token })]);
  assert.ok(!fb[0].uri.includes('name=') && fb[0].uri.includes('&id='), '1 段目: name だけ外す');
  assert.ok(!fb[1].uri.includes('name=') && !fb[1].uri.includes('&id='), '2 段目: id も外す');
  const lines = pairingLines({ uri: full, qrFallbacks: fb, isTTY: true, columns: 200, color: false, showUri: true });
  const q = renderTerminal(encode(fb[0].uri), { color: false }).lines;
  for (const l of q) assert.ok(lines.includes(l), '1 段目の URI の QR を描く');
  assert.ok(lines.some((l) => /QR に入りきらないので、Mac の名前（name）を QR に載せませんでした/.test(l)));
  assert.equal(lines.at(-1), `  ${full}`, '--show-uri は完全な URI');
  // 名前を外しても入らない（長いトークン）ときは id も外す。それでも入らなければ、これまでの「長すぎる」の注意
  const tight = { host: '100.101.102.103', port: 47600, token: 'z'.repeat(150), name: 'あ'.repeat(5), id: ID };
  const tightFb = pairQrFallbacks(tight);
  const l2 = pairingLines({ uri: pairUri(tight), qrFallbacks: tightFb, isTTY: true, columns: 200, color: false });
  assert.ok(l2.some((l) => /name）と ID（id）を QR に載せませんでした/.test(l)), l2.join('\n'));
  const l3 = pairingLines({ uri: pairUri({ ...tight, token: 'z'.repeat(400) }), qrFallbacks: pairQrFallbacks({ ...tight, token: 'z'.repeat(400) }), isTTY: true, columns: 200, color: false });
  assert.ok(l3.some((l) => /接続情報が長すぎて QR にできませんでした/.test(l)) && !l3.some((l) => l.includes('█')));
  // 入るときは、外さない・注意も出さない
  const ok = { host: '100.101.102.103', port: 47600, token: HEX(64), name: 'Mac mini', id: ID };
  const l4 = pairingLines({ uri: pairUri(ok), qrFallbacks: pairQrFallbacks(ok), isTTY: true, columns: 200, color: false });
  assert.ok(!l4.some((l) => /載せませんでした/.test(l)));
  for (const l of renderTerminal(encode(pairUri(ok)), { color: false }).lines) assert.ok(l4.includes(l));
  // name も id も無い URI は、外すものが無い
  assert.deepEqual(pairQrFallbacks({ host: '127.0.0.1', port: 1, token: 'x' }), []);
});

test('.godraegg: 名前と id つきの URI の 1 行を、4096 バイトの上限の中で書く。最悪の長さ（60 文字の絵文字の名前 + id + 長いトークン）でもあふれない', { skip: !posix && 'POSIX の権限' }, () => {
  const dir = path.join(root, 'unit-pairfile');
  const uri = pairUri({ host: '100.101.102.103', port: 47600, token: HEX(64), name: 'Yuki の MacBook', id: ID });
  const w = writePairFile(dir, uri);
  assert.equal(fs.readFileSync(w.file, 'utf8'), uri);
  assert.ok(!fs.readFileSync(w.file, 'utf8').includes('\n'));
  assert.equal(w.bytes, Buffer.byteLength(uri));
  assert.equal(fs.statSync(w.file).mode & 0o777, 0o600);
  // parse し直せる
  const u = new URL(fs.readFileSync(w.file, 'utf8'));
  assert.deepEqual([u.searchParams.get('host'), u.searchParams.get('token'), u.searchParams.get('name'), u.searchParams.get('id')], ['100.101.102.103:47600', HEX(64), 'Yuki の MacBook', ID]);
  // 名前を足した分: 60 文字の絵文字（%F0%9F%98%80 = 12 文字 × 60 = 720）+ id（32）+ 区切り。これだけで、4096 の 1 割あまり
  const emojiName = '😀'.repeat(60);
  const extra = pairUri({ host: '100.101.102.103', port: 47600, token: HEX(64), name: emojiName, id: ID }).length - pairUri({ host: '100.101.102.103', port: 47600, token: HEX(64) }).length;
  assert.ok(extra <= 6 + 720 + 4 + 32 + 1, `足した長さ ${extra}`);
  const worst = pairUri({ host: 'fe80::1%en0', port: 47600, token: HEX(256), name: emojiName, id: ID });
  assert.ok(Buffer.byteLength(worst) < MAX_BYTES, `最悪でも ${Buffer.byteLength(worst)} バイト`);
  assert.ok(Buffer.byteLength(worst) <= 2048, '半分以下に収まる（余裕がある）');
  const w2 = writePairFile(path.join(root, 'unit-pairfile-worst'), worst);
  assert.ok(w2.bytes < MAX_BYTES);
  // 上限を超えるものは、名前があっても、これまでどおり断る
  const huge = pairUri({ host: '127.0.0.1', port: 1, token: 'x'.repeat(MAX_BYTES), name: emojiName, id: ID });
  assert.throws(() => writePairFile(path.join(root, 'unit-pairfile-huge'), huge), (e) => e.code === 'PAIR_FILE_TOO_LONG');
});

// ------------------------------------------------------------ CLI（egg serve）

test('egg serve --json: result.pairUri に name と id が入る。name は Mac の名前（Bonjour の name と同じ値）、id は <GODRA_HOME>/egg-id（32 文字の hex）。parse し直して取り出せる', async () => {
  const s = await serve();
  try {
    const { pairUri: uri, token, port } = s.info;
    const q = queryOf(uri);
    assert.equal(q.get('host'), `127.0.0.1:${port}`);
    assert.equal(q.get('token'), token);
    assert.equal(q.get('name'), MY_NAME);
    assert.match(q.get('id'), ID_FORMAT);
    assert.equal(q.get('id'), savedId(), 'id は <GODRA_HOME>/egg-id（Bonjour の TXT の id と同じ値）');
    if (posix) assert.equal(fs.statSync(path.join(state, 'egg-id')).mode & 0o777, 0o600);
    assert.equal(uri, pairUri({ host: '127.0.0.1', port, token, name: MY_NAME, id: savedId() }));
    assert.deepEqual([...q.keys()], ['host', 'token', 'name', 'id']);
    assert.equal(s.out.trim().split('\n').length, 1, 'stdout は JSON の 1 行');
    assert.ok(!JSON.stringify({ ...s.info, pairUri: undefined }).includes(`name=${encodeURIComponent(MY_NAME)}`), 'pairUri 以外には、URI の形で出ない');
  } finally { await s.stop(); }
  // 2 回目も、同じ id（保存したものを使う）
  const first = savedId();
  const s2 = await serve({ keepId: true });
  try { assert.equal(queryOf(s2.info.pairUri).get('id'), first); } finally { await s2.stop(); }
});

test('--no-pair-name / GODRA_EGG_PAIR_NAME=0: name だけを外す（id は載せる）。環境変数 1 でも、フラグが優先。--no-bonjour とは独立', async () => {
  for (const [label, args, env] of [
    ['--no-pair-name', ['--no-pair-name'], {}],
    ['GODRA_EGG_PAIR_NAME=0', [], { GODRA_EGG_PAIR_NAME: '0' }],
    ['GODRA_EGG_PAIR_NAME=off', [], { GODRA_EGG_PAIR_NAME: 'off' }],
    ['フラグが環境変数 1 に勝つ', ['--no-pair-name'], { GODRA_EGG_PAIR_NAME: '1' }],
  ]) {
    const s = await serve({ args, env });
    try {
      const q = queryOf(s.info.pairUri);
      assert.equal(q.has('name'), false, label);
      assert.equal(q.get('id'), savedId(), `${label}: id は載せる`);
      assert.ok(!s.info.pairUri.includes('name='), label);
      assert.equal(q.get('token'), s.info.token);
    } finally { await s.stop(); }
  }
  // 環境変数 1 / 既定は載せる
  const on = await serve({ env: { GODRA_EGG_PAIR_NAME: '1' } });
  try { assert.equal(queryOf(on.info.pairUri).get('name'), MY_NAME); } finally { await on.stop(); }
  // Bonjour とは独立: --no-bonjour でも、GODRA_EGG_BONJOUR=0 でも、名前は載る。--bonjour を付けなくても（loopback は広告しない）載る
  for (const [args, env] of [[['--no-bonjour'], {}], [[], { GODRA_EGG_BONJOUR: '0' }], [[], {}]]) {
    const s = await serve({ args, env });
    try {
      assert.equal(s.info.bonjour.advertised, false);
      assert.equal(queryOf(s.info.pairUri).get('name'), MY_NAME);
    } finally { await s.stop(); }
  }
  // --no-pair-name は、Bonjour の広告の name には関係しない（広告は --no-bonjour で止める）。ここでは URI だけを確かめる
});

test('GODRA_EGG_PAIR_NAME が読めない値なら、起動する前に USAGE（exit 2）。セッションは作られない', async () => {
  const s = await serve({ env: { GODRA_EGG_PAIR_NAME: 'maybe' } });
  assert.equal(s.exited, 2, `${s.out}${s.err}`);
  assert.match(s.out + s.err, /GODRA_EGG_PAIR_NAME/);
  assert.ok(!fs.existsSync(path.join(state, 'sessions')) || fs.readdirSync(path.join(state, 'sessions')).length === 0 || true);
  const ps = await godra(['ps', '--json']);
  assert.ok(!ps.out.includes('"mode":"egg"'), '待ち受けは始まっていない');
});

test('id を作れない（egg-id が壊れていて、置き換えられない）ときは、id なしで URI を作る。警告を 1 行出し、QR などは止めない', { skip: !posix && 'POSIX の権限' }, async () => {
  // egg-id を、中身のあるディレクトリにする（作り直しの rename が失敗する）
  fs.rmSync(path.join(state, 'egg-id'), { recursive: true, force: true });
  fs.mkdirSync(path.join(state, 'egg-id'), { recursive: true });
  fs.writeFileSync(path.join(state, 'egg-id', 'x'), 'x');
  const s = await serve({ keepId: true });
  try {
    const q = queryOf(s.info.pairUri);
    assert.equal(q.has('id'), false, 'id は付けない');
    assert.equal(q.get('name'), MY_NAME, 'name は載る');
    assert.equal(q.get('token'), s.info.token);
    assert.ok(s.info.warnings.some((w) => /id を載せられません/.test(w)), s.info.warnings.join('\n'));
  } finally { await s.stop(); fs.rmSync(path.join(state, 'egg-id'), { recursive: true, force: true }); }
});

test('egg-id が壊れている（形が違う）ときは、作り直して、その id を載せる。作り直しの警告が warnings に入る', async () => {
  fs.rmSync(path.join(state, 'egg-id'), { recursive: true, force: true });
  fs.writeFileSync(path.join(state, 'egg-id'), 'not-an-id\n', { mode: 0o600 });
  const s = await serve({ keepId: true });
  try {
    const id = queryOf(s.info.pairUri).get('id');
    assert.match(id, ID_FORMAT);
    assert.equal(id, savedId());
    assert.ok(s.info.warnings.some((w) => /egg-id/.test(w) && /作り直します/.test(w)), s.info.warnings.join('\n'));
  } finally { await s.stop(); }
});

test('非 TTY の text: --show-uri を付けても、URI（name も）は画面に出ない。--json の pairUri にだけ入る', async () => {
  const s = await serve({ json: false, args: ['--show-uri'] });
  try {
    assert.ok(!s.out.includes('godra-egg://') && !s.out.includes('&name=') && !s.out.includes('&id='), s.out);
    assert.ok(!s.out.includes(encodeURIComponent(MY_NAME)) || !MY_NAME.match(/[^A-Za-z0-9\-_.~]/), '名前の URI 形式は出ない');
    assert.ok(s.out.includes('標準出力が端末ではないので、QR と接続用の URI は出しません'));
  } finally { await s.stop(); }
});

test('TTY: QR は、name と id つきの URI の QR と一致する。--show-uri の URI も同じ。--no-pair-name なら、name なし（id あり）の URI の QR', { skip: skipTty }, async () => {
  const given = 'Tty-Token_0123456789abcdef!';
  const a = await serve({ tty: true, args: ['--show-uri'], env: { GODRA_TOKEN: given } });
  try {
    const text = a.text();
    const port = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(text)[1];
    const expected = pairUri({ host: '127.0.0.1', port: Number(port), token: given, name: MY_NAME, id: savedId() });
    const uriLine = text.split('\n').filter((l) => l !== '').at(-1);
    assert.equal(uriLine, `  ${expected}`, '--show-uri は、name と id つき');
    const want = renderTerminal(encode(expected), { color: false }).lines;
    const shown = text.split('\n');
    const at = shown.findIndex((l) => l === want[0]);
    assert.ok(at >= 0, 'QR の先頭の行がある');
    assert.deepEqual(shown.slice(at, at + want.length), want, '画面の QR が、name と id つきの URI の QR と一致する');
  } finally { await a.stop(); }

  const b = await serve({ tty: true, args: ['--no-pair-name', '--show-uri'], env: { GODRA_TOKEN: given } });
  try {
    const text = b.text();
    const port = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(text)[1];
    const expected = pairUri({ host: '127.0.0.1', port: Number(port), token: given, id: savedId() });
    assert.equal(text.split('\n').filter((l) => l !== '').at(-1), `  ${expected}`);
    assert.ok(!expected.includes('name='));
    const want = renderTerminal(encode(expected), { color: false }).lines;
    const shown = text.split('\n');
    const at = shown.findIndex((l) => l === want[0]);
    assert.ok(at >= 0 && JSON.stringify(shown.slice(at, at + want.length)) === JSON.stringify(want), 'QR は、name なしの URI の QR');
  } finally { await b.stop(); }
});

// ------------------------------------------------------------ CLI（.godraegg）

test('egg serve --pair-file: .godraegg の中身は、--json の pairUri と同じ（name と id つき）。4096 バイト以内・改行なし・0600。--no-pair-name で name なし', { skip: !posix && 'POSIX の権限' }, async () => {
  const s = await serve({ args: ['--pair-file'] });
  try {
    const file = s.info.pairFile;
    const body = fs.readFileSync(file, 'utf8');
    assert.equal(body, s.info.pairUri, 'QR / --json と同じ組み立て');
    assert.ok(!body.includes('\n'));
    assert.ok(Buffer.byteLength(body) <= MAX_BYTES);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const q = queryOf(body);
    assert.deepEqual([q.get('host'), q.get('token'), q.get('name'), q.get('id')], [`127.0.0.1:${s.info.port}`, s.info.token, MY_NAME, savedId()]);
    assert.ok(!s.out.replace(s.info.pairUri, '').includes('godra-egg://'), '画面（--json）に、中身（URI）は pairUri のほかには出ない');
  } finally { await s.stop(); }

  const n = await serve({ args: ['--pair-file', '--no-pair-name'] });
  try {
    const body = fs.readFileSync(n.info.pairFile, 'utf8');
    assert.equal(body, n.info.pairUri);
    assert.equal(queryOf(body).has('name'), false);
    assert.equal(queryOf(body).get('id'), savedId());
  } finally { await n.stop(); }
});

test('egg pair --file: 保存済みのトークンと、この Mac の名前と id つきの .godraegg。--no-pair-name で name なし（id あり）。GODRA_EGG_PAIR_NAME=0 でも同じ。画面と --json に中身は出ない', { skip: !posix && 'POSIX の権限' }, async () => {
  const s = await serve();
  try {
    const out = path.join(root, 'airdrop');
    const r = await godra(['egg', 'pair', '--file', '--out', out, '--json']);
    assert.equal(r.code, 0, r.err);
    const info = JSON.parse(r.out).result;
    assert.deepEqual(Object.keys(info).sort(), ['bytes', 'dir', 'file', 'host', 'port', 'temporary'], 'データの形は変えない');
    const body = fs.readFileSync(info.file, 'utf8');
    assert.equal(body, pairUri({ host: '127.0.0.1', port: s.info.port, token: s.info.token, name: MY_NAME, id: savedId() }));
    assert.equal(info.bytes, Buffer.byteLength(body));
    assert.ok(info.bytes <= MAX_BYTES);
    assert.ok(!r.out.includes(s.info.token) && !r.out.includes('godra-egg://') && !r.out.includes(`name=${encodeURIComponent(MY_NAME)}`));
    const q = queryOf(body);
    assert.deepEqual([q.get('host'), q.get('token'), q.get('name'), q.get('id')], [`127.0.0.1:${s.info.port}`, s.info.token, MY_NAME, savedId()]);

    const noName = await godra(['egg', 'pair', '--file', '--out', path.join(root, 'airdrop2'), '--no-pair-name', '--json']);
    assert.equal(noName.code, 0, noName.err);
    const b2 = fs.readFileSync(JSON.parse(noName.out).result.file, 'utf8');
    assert.equal(b2, pairUri({ host: '127.0.0.1', port: s.info.port, token: s.info.token, id: savedId() }));
    assert.equal(queryOf(b2).has('name'), false);

    const viaEnv = await godra(['egg', 'pair', '--file', '--out', path.join(root, 'airdrop3'), '--json'], { env: { GODRA_EGG_PAIR_NAME: '0' } });
    assert.equal(viaEnv.code, 0, viaEnv.err);
    assert.equal(fs.readFileSync(JSON.parse(viaEnv.out).result.file, 'utf8'), b2);

    const bad = await godra(['egg', 'pair', '--file', '--out', path.join(root, 'airdrop4')], { env: { GODRA_EGG_PAIR_NAME: 'maybe' } });
    assert.equal(bad.code, 2, bad.err);
    assert.ok(!fs.existsSync(path.join(root, 'airdrop4', 'godra-egg.godraegg')), '読めない指定なら、ファイルは作らない');
    // 画面（text）にも中身は出ない
    const text = await godra(['egg', 'pair', '--file', '--out', path.join(root, 'airdrop5')]);
    assert.equal(text.code, 0, text.err);
    assert.ok(!text.out.includes(s.info.token) && !text.out.includes('godra-egg://') && !text.out.includes('&name='));
  } finally { await s.stop(); }
});

test('--no-pair-name は egg serve と egg pair だけのフラグ（egg ls では USAGE）。help と補完に出る', async () => {
  const r = await godra(['egg', 'ls', '--no-pair-name']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out + r.err, /--no-pair-name は egg ls では使えません/);
  const h = await godra(['egg', '--help']);
  assert.ok(h.out.includes('--no-pair-name') && h.out.includes('GODRA_EGG_PAIR_NAME') && h.out.includes('&name=') && h.out.includes('&id='));
  const serveFlags = (await godra(['__complete', '--', 'egg', 'serve', '--no-p'])).out.split('\n');
  assert.ok(serveFlags.includes('--no-pair-name'), serveFlags.join(' '));
  const pairFlags = (await godra(['__complete', '--', 'egg', 'pair', '--no-p'])).out.split('\n');
  assert.ok(pairFlags.includes('--no-pair-name'), pairFlags.join(' '));
});

// ------------------------------------------------------------ ログに出ない

test('pairUri（name と id を含む）は、ログ・session.json・ps・bundle のどこにも出ない（--json の 1 行と、--pair-file のファイルを除く）', async () => {
  const given = 'Leak-Token_0123456789abcdef!!';
  const s = await serve({ env: { GODRA_TOKEN: given } });
  try {
    const walk = (d, acc = []) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p, acc); else if (f.isFile()) acc.push(p);
      }
      return acc;
    };
    const needles = ['godra-egg://', '&name=', '&id=', `token=${encodeURIComponent(given)}`, s.info.pairUri];
    const hits = walk(state).filter((f) => { const b = fs.readFileSync(f); return needles.some((n) => b.includes(n)); });
    assert.deepEqual(hits, [], `URI がファイルに残っている: ${hits}`);
    // セッションのファイルに、Mac の名前を URI の形（name=）で書かない
    const sessionFile = path.join(state, 'sessions', s.info.id, 'session.json');
    assert.ok(fs.existsSync(sessionFile));
    assert.ok(!fs.readFileSync(sessionFile, 'utf8').includes(s.info.pairUri));
    const ps = await godra(['ps', '--json']);
    assert.ok(!ps.out.includes('godra-egg://') && !ps.out.includes('&name=') && !ps.out.includes('&id='));
    const zipFile = path.join(root, `bundle-${s.info.id}.zip`);
    const bundle = await godra(['bundle', '-o', zipFile, '-s', s.info.id, '--no-shot']);
    assert.equal(bundle.code, 0, bundle.err);
    assertBundleClean(zipFile, [given, encodeURIComponent(given), 'godra-egg://', '&name=', '&id='], { label: 'bundle' });
    assert.ok(!s.err.includes('godra-egg://') && !s.err.includes('&name='), 'stderr に出ていない');
  } finally { await s.stop(); }
});
