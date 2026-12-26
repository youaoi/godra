// M65: ペアリング URI に、同じ Mac の複数の経路（host= の繰り返し）を並べる。
//   godra-egg://pair?host=100.101.102.103%3A47600&host=192.168.0.5%3A47600&token=T&name=…&id=…
// - 並べるのは、待ち受けている tailscale / lan のアドレス（loopback は入れない）。先頭は、今の QR のアドレス（pickQrHost）。最大 4、同じものは 1 つ
// - --qr-host <アドレス|種類> は、そのアドレス 1 つだけ。--qr-host all と、指定なし（待ち受けが複数のとき）は、全経路。待ち受けが 1 つなら、今と同じ URI
// - QR に入りきらないときの外す順: name → id → 追加の host（後ろから 1 つずつ）。先頭の host と token は外さない。--show-uri と .godraegg は、いつも完全な形
// - 読む側: parsePairUri（host= の繰り返し。最大 4、重複と読めないものは飛ばす。先頭が読めなければ全体を拒否）
// 単体は、待ち受けの一覧（{ host, kind }）を直接組んで確かめる。CLI は、このマシンに tailscale / lan のアドレスが 2 つ以上あるときだけ（無ければ skip）。
// 待ち受けは、認証をしない（つながない）ので、ほかのテストと枠を共有しない。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { spawnInPty, shQuote, skipTty } from './helpers/pty.mjs';
import { encode, renderTerminal, MAX_BYTES as QR_MAX } from '../src/core/qr.js';
import { MAX_PAIR_HOSTS, classifyHost, pairQrFallbacks, pairUri, pairingLines, pickPairHosts, pickQrHost } from '../src/core/egg-serve.js';
import { parsePairUri } from '../src/core/egg-pairfile.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m65-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k]; // 親の GODRA_* を持ち込まない
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 50, what = '条件' } = {}) {
  const end = Date.now() + scaled(ms);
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
// egg serve を起動する（--json の 1 行、または疑似端末の画面がそろうまで待つ）。保存済みのトークンと ID は、起動ごとに消す
async function serve({ args = [], env = {}, tty = false } = {}) {
  fs.rmSync(path.join(state, 'egg-token'), { force: true });
  fs.rmSync(path.join(state, 'egg-id'), { recursive: true, force: true });
  const argv = ['egg', 'serve', '--port', '0', '--no-bonjour', ...(tty ? [] : ['--json']), ...args];
  const child = tty
    ? spawnInPty(`stty cols 100; exec ${[process.execPath, BIN, ...argv].map(shQuote).join(' ')}`, { cwd: root, env: { ...baseEnv, ...env } })
    : spawn(process.execPath, [BIN, ...argv], { cwd: root, env: { ...baseEnv, ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || (s.out.startsWith('{') ? s.out.includes('\n') : s.out.includes('停止:')), { what: 'egg serve の起動' });
  if (s.exited !== null) { running.delete(s); return s; }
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

const TS = { host: '100.101.102.103', kind: 'tailscale' };
const TS2 = { host: '100.64.0.9', kind: 'tailscale' };
const LAN = { host: '192.168.0.5', kind: 'lan' };
const LAN2 = { host: '10.0.0.7', kind: 'lan' };
const LAN3 = { host: '172.16.4.2', kind: 'lan' };
const LO = { host: '127.0.0.1', kind: 'loopback' };
const LO6 = { host: '::1', kind: 'loopback' };
const ANY = { host: '0.0.0.0', kind: 'any' };
const OTHER = { host: 'example.com', kind: 'other' };
const hostsOf = (ls) => ls.map((l) => l.host);
const HEX = (n) => 'a1b2c3d4'.repeat(Math.ceil(n / 8)).slice(0, n);
const ID = '0123456789abcdef0123456789abcdef';
const HOST_PARAMS = (uri) => new URL(uri).searchParams.getAll('host');
const KEYS = (uri) => [...new URL(uri).searchParams.keys()];

// ------------------------------------------------------------ 単体: pairUri

test('pairUri: hosts が 1 つ・省略なら、これまでと同じ URI（host= は 1 つ）。複数なら host= を繰り返す（先頭が既定。token・name・id の順は同じ）', () => {
  const one = 'godra-egg://pair?host=100.101.102.103%3A47600&token=abc';
  assert.equal(pairUri({ host: TS.host, port: 47600, token: 'abc' }), one);
  assert.equal(pairUri({ hosts: [TS.host], port: 47600, token: 'abc' }), one, 'hosts が 1 つでも、host と同じ');
  assert.equal(pairUri({ host: TS.host, hosts: [], port: 47600, token: 'abc' }), one, '空の hosts は無いのと同じ');
  const two = pairUri({ hosts: [TS.host, LAN.host], port: 47600, token: 'T', name: 'Mac mini', id: ID });
  assert.equal(two, `godra-egg://pair?host=100.101.102.103%3A47600&host=192.168.0.5%3A47600&token=T&name=Mac%20mini&id=${ID}`);
  assert.deepEqual(KEYS(two), ['host', 'host', 'token', 'name', 'id']);
  assert.deepEqual(HOST_PARAMS(two), ['100.101.102.103:47600', '192.168.0.5:47600']);
  // IPv6 は [...] で囲む
  assert.deepEqual(HOST_PARAMS(pairUri({ hosts: ['fe80::1', LAN.host], port: 9, token: 'T' })), ['[fe80::1]:9', '192.168.0.5:9']);
});

test('pairUri: 同じ host は 1 つにまとめ、最大 4 つ（MAX_PAIR_HOSTS）で打ち切る', () => {
  assert.equal(MAX_PAIR_HOSTS, 4);
  assert.deepEqual(HOST_PARAMS(pairUri({ hosts: [TS.host, LAN.host, TS.host, LAN.host], port: 1, token: 'T' })), ['100.101.102.103:1', '192.168.0.5:1']);
  const five = pairUri({ hosts: [TS.host, TS2.host, LAN.host, LAN2.host, LAN3.host], port: 1, token: 'T' });
  assert.deepEqual(HOST_PARAMS(five), ['100.101.102.103:1', '100.64.0.9:1', '192.168.0.5:1', '10.0.0.7:1'], '5 つ目は載せない');
});

// ------------------------------------------------------------ 単体: pickPairHosts（待ち受けの一覧 → URI の経路）

test('pickPairHosts: 待ち受けが 1 つなら、pickQrHost と同じ 1 つだけ（今と同じ URI になる）', () => {
  for (const ls of [[TS], [LAN], [LO], [ANY], [OTHER]]) {
    assert.deepEqual(pickPairHosts(ls), [pickQrHost(ls)]);
    assert.deepEqual(pickPairHosts(ls, 'all'), [pickQrHost(ls)]);
  }
});

test('pickPairHosts: 指定なしと all は、先頭が QR のアドレス（Tailscale、無ければ LAN）、残りは tailscale / lan だけを待ち受けの順に。loopback・全アドレス・その他は入れない', () => {
  for (const want of [undefined, 'all']) {
    assert.deepEqual(hostsOf(pickPairHosts([LAN, TS], want)), [TS.host, LAN.host], 'Tailscale が先頭に来る');
    assert.deepEqual(hostsOf(pickPairHosts([LO, LAN, TS, LO6], want)), [TS.host, LAN.host], 'loopback は入れない');
    assert.deepEqual(hostsOf(pickPairHosts([LAN, LO, LAN2, ANY, OTHER], want)), [LAN.host, LAN2.host], '全アドレスとその他は入れない。LAN だけなら、先頭の LAN が既定');
    assert.deepEqual(hostsOf(pickPairHosts([LO, LAN2, TS2, TS, LAN], want)), [TS2.host, LAN2.host, TS.host, LAN.host], '先頭は最初の Tailscale。残りは待ち受けの順');
    assert.deepEqual(hostsOf(pickPairHosts([LO, LO6], want)), [LO.host], 'loopback だけなら、今と同じ（先頭の 1 つ）');
    assert.deepEqual(hostsOf(pickPairHosts([ANY, LO], want)), [ANY.host], '全アドレスと loopback だけなら、今と同じ（先頭の 1 つ）');
  }
});

test('pickPairHosts: 最大 4 つ。同じアドレスは 1 つ', () => {
  assert.deepEqual(hostsOf(pickPairHosts([TS, TS2, LAN, LAN2, LAN3])), [TS.host, TS2.host, LAN.host, LAN2.host]);
  assert.deepEqual(hostsOf(pickPairHosts([TS, { ...TS }, LAN, { ...LAN }])), [TS.host, LAN.host]);
  assert.ok(pickPairHosts([TS, TS2, LAN, LAN2, LAN3]).length <= MAX_PAIR_HOSTS);
});

test('pickPairHosts: --qr-host <アドレス|種類> は、そのアドレス 1 つだけ（複数にしない）。待ち受けていないものは USAGE', () => {
  assert.deepEqual(hostsOf(pickPairHosts([TS, LAN], LAN.host)), [LAN.host]);
  assert.deepEqual(hostsOf(pickPairHosts([TS, LAN], 'tailscale')), [TS.host]);
  assert.deepEqual(hostsOf(pickPairHosts([TS, LAN], 'lan')), [LAN.host]);
  assert.deepEqual(hostsOf(pickPairHosts([TS, LAN, LO], 'loopback')), [LO.host], '明示した loopback は、そのまま 1 つ（利用者の指定）');
  assert.throws(() => pickPairHosts([TS], 'lan'), (e) => e.code === 'USAGE');
  assert.throws(() => pickPairHosts([TS], '192.168.9.9'), (e) => e.code === 'USAGE' && /待ち受けていません/.test(e.message));
});

test('pickPairHosts: kind が無い一覧でも、classifyHost で決める入力（egg pair が session から作る形）に使える。kind は classifyHost と同じ分類', () => {
  assert.equal(classifyHost('100.101.102.103'), 'tailscale');
  assert.equal(classifyHost('192.168.0.5'), 'lan');
  assert.equal(classifyHost('127.0.0.1'), 'loopback');
  assert.deepEqual(hostsOf(pickPairHosts([{ host: '127.0.0.1' }, { host: '192.168.0.5' }, { host: '100.101.102.103' }].map((l) => ({ ...l, kind: classifyHost(l.host) })))), ['100.101.102.103', '192.168.0.5']);
  assert.deepEqual(hostsOf(pickPairHosts([{ host: '127.0.0.1', kind: 'loopback' }, { host: '192.168.0.5' }, { host: '10.1.1.1' }])), ['192.168.0.5', '10.1.1.1'], 'kind が無いものも、アドレスから判定する');
});

// ------------------------------------------------------------ 単体: QR の外す順

// QR が入りきる最大のものを、pairingLines に通して、どの段階が描かれたかを調べる
const qrOf = (uri) => renderTerminal(encode(uri), { color: false }).lines;
const fitsQr = (uri) => { try { encode(uri); return true; } catch { return false; } };
const drawnUri = (lines, candidates) => candidates.filter(fitsQr).find((c) => {
  const want = qrOf(c);
  const at = lines.findIndex((l) => l === want[0]);
  return at >= 0 && JSON.stringify(lines.slice(at, at + want.length)) === JSON.stringify(want);
});

test('pairQrFallbacks: 単一の host は、これまでと同じ（name を外す → id も外す。同じなら省く）', () => {
  const p = { host: TS.host, port: 47600, token: HEX(64), name: 'Mac', id: ID };
  assert.deepEqual(pairQrFallbacks(p).map((f) => f.uri), [pairUri({ ...p, name: undefined }), pairUri({ host: p.host, port: p.port, token: p.token })]);
  assert.deepEqual(pairQrFallbacks({ host: TS.host, port: 1, token: 'x' }), []);
  assert.deepEqual(pairQrFallbacks({ hosts: [TS.host], port: 1, token: 'x' }), []);
});

test('pairQrFallbacks: 外す順は name → id → 追加の host（後ろから 1 つずつ）。先頭の host と token は、どの段階にも残る', () => {
  const hosts = [TS.host, LAN.host, LAN2.host];
  const p = { hosts, port: 47600, token: HEX(64), name: 'Mac mini', id: ID };
  const steps = pairQrFallbacks(p).map((f) => f.uri);
  assert.deepEqual(steps, [
    pairUri({ hosts, port: 47600, token: p.token, id: ID }), // name なし
    pairUri({ hosts, port: 47600, token: p.token }), // id もなし
    pairUri({ hosts: [TS.host, LAN.host], port: 47600, token: p.token }), // 後ろの host を 1 つ
    pairUri({ hosts: [TS.host], port: 47600, token: p.token }), // 先頭だけ
  ]);
  for (const u of steps) {
    assert.equal(HOST_PARAMS(u)[0], `${TS.host}:47600`, '先頭の host は残る');
    assert.equal(new URL(u).searchParams.get('token'), p.token, 'token は残る');
  }
  // name も id も無いときは、host から外す
  const bare = pairQrFallbacks({ hosts, port: 1, token: 'T' }).map((f) => f.uri);
  assert.deepEqual(bare, [pairUri({ hosts: [TS.host, LAN.host], port: 1, token: 'T' }), pairUri({ hosts: [TS.host], port: 1, token: 'T' })]);
  // note に、外したものが分かる文を載せる
  const notes = pairQrFallbacks(p).map((f) => f.note);
  assert.match(notes[0], /name/);
  assert.match(notes[1], /name.*id/);
  assert.match(notes[2], /追加の経路（host）1 個/);
  assert.match(notes[3], /追加の経路（host）2 個/);
});

test('pairingLines: 容量（QR の上限）に合わせて、name → id → 追加の host の順に外した QR を描く。--show-uri は、いつも完全な URI', () => {
  assert.equal(QR_MAX, 213, 'QR の容量（バイト）');
  const hosts = [TS.host, LAN.host, LAN2.host];
  const base = { hosts, port: 47600, id: ID, name: 'Mac mini' };
  const lenOf = (o) => Buffer.byteLength(pairUri({ ...base, ...o }));
  // token の長さを、段階ごとの「ちょうど入る」「1 バイト超える」に合わせる
  const cases = [
    // [ラベル, 完全な URI が QR に入りきらない token の長さ, 期待する段階（fallbacks の添字。-1 は完全な形）]
    ['すべて入る', 40, -1],
    ['name を外す', QR_MAX - lenOf({ name: undefined, token: '' }), 0],
    ['id も外す', QR_MAX - lenOf({ name: undefined, id: undefined, token: '' }), 1],
    ['host を 1 つ外す', QR_MAX - lenOf({ name: undefined, id: undefined, hosts: [TS.host, LAN.host], token: '' }), 2],
    ['host を 2 つ外す（先頭だけ）', QR_MAX - lenOf({ name: undefined, id: undefined, hosts: [TS.host], token: '' }), 3],
  ];
  for (const [label, tokenLen, stage] of cases) {
    const token = 'z'.repeat(tokenLen);
    const parts = { ...base, token };
    const full = pairUri(parts);
    const fb = pairQrFallbacks(parts);
    const lines = pairingLines({ uri: full, qrFallbacks: fb, isTTY: true, columns: 300, color: false, showUri: true });
    const candidates = [full, ...fb.map((f) => f.uri)];
    const expectedUri = candidates.find(fitsQr); // 入る最初のもの（外す順に並んでいる）
    assert.equal(drawnUri(lines, candidates), expectedUri, `${label}: 外す順で、最初に入るものを描く`);
    assert.equal(candidates.indexOf(expectedUri), stage + 1, `${label}: 想定した段階`);
    assert.ok(lines.includes(`  ${full}`), `${label}: --show-uri は完全な URI`);
    const shown = new URL(expectedUri).searchParams;
    assert.equal(shown.getAll('host')[0], `${TS.host}:47600`, `${label}: 先頭の host`);
    assert.equal(shown.get('token'), token, `${label}: token`);
  }
  // 先頭 1 つでも入らなければ、QR を出さず、URI の案内（今までの動き）
  const tooLong = { ...base, token: 'z'.repeat(QR_MAX) };
  const l = pairingLines({ uri: pairUri(tooLong), qrFallbacks: pairQrFallbacks(tooLong), isTTY: true, columns: 300, color: false, showUri: true });
  assert.ok(l.some((x) => /QR にできませんでした/.test(x)), l.join('\n'));
  assert.ok(l.includes(`  ${pairUri(tooLong)}`), '--show-uri の URI は完全な形');
  assert.ok(!l.some((x) => /端末のカメラで読み取ると/.test(x)), 'QR は出さない');
});

// ------------------------------------------------------------ 単体: 読む側（parsePairUri）

test('parsePairUri: host= の繰り返しを、順に読む（最大 4）。token・name・id も取り出す。pairUri で作ったものを、そのまま読める', () => {
  const uri = pairUri({ hosts: [TS.host, LAN.host, 'fe80::1'], port: 47600, token: 'T k&n=1#2%3 日本', name: 'Yuki の Mac', id: ID });
  const r = parsePairUri(uri);
  assert.deepEqual(r.hosts, [{ host: TS.host, port: 47600 }, { host: LAN.host, port: 47600 }, { host: 'fe80::1', port: 47600 }]);
  assert.equal(r.token, 'T k&n=1#2%3 日本');
  assert.equal(r.name, 'Yuki の Mac');
  assert.equal(r.id, ID);
  // 1 つだけの（古い）形も読める
  assert.deepEqual(parsePairUri('godra-egg://pair?host=100.101.102.103%3A47600&token=abc'), { hosts: [{ host: TS.host, port: 47600 }], token: 'abc' });
  // 前後の空白・改行（.godraegg の読み込み）は許す
  assert.equal(parsePairUri(`  ${uri}\n`).hosts.length, 3);
});

test('parsePairUri: 5 つ目以降は読まない。重複（大文字小文字を区別しない）と、読めない host は飛ばす', () => {
  const q = (...h) => `godra-egg://pair?${h.map((x) => `host=${encodeURIComponent(x)}`).join('&')}&token=T`;
  const five = parsePairUri(q('100.101.102.103:1', '192.168.0.5:1', '10.0.0.7:1', '172.16.4.2:1', '100.64.0.9:1'));
  assert.deepEqual(five.hosts.map((h) => h.host), ['100.101.102.103', '192.168.0.5', '10.0.0.7', '172.16.4.2']);
  const dup = parsePairUri(q('Mac.local:1', 'mac.LOCAL:1', '192.168.0.5:1', '192.168.0.5:1', '192.168.0.5:2'));
  assert.deepEqual(dup.hosts, [{ host: 'Mac.local', port: 1 }, { host: '192.168.0.5', port: 1 }, { host: '192.168.0.5', port: 2 }], '同じホストでもポートが違えば別');
  // 読めないものを飛ばしたあとの数で、4 つまで
  const skip = parsePairUri(q('100.101.102.103:1', 'no-port', ':5', '192.168.0.5:0', '192.168.0.5:99999', '127.1:1', 'a b:1', '[zzz]:1', '10.0.0.7:1', '172.16.4.2:1', '100.64.0.9:1', '10.0.0.8:1'));
  assert.deepEqual(skip.hosts.map((h) => h.host), ['100.101.102.103', '10.0.0.7', '172.16.4.2', '100.64.0.9']);
});

test('parsePairUri: 先頭の host が読めなければ、全体を拒否する（PAIR_URI_INVALID）。host も token も無いもの、別の形も拒否', () => {
  const bad = (u) => assert.throws(() => parsePairUri(u), (e) => e.code === 'PAIR_URI_INVALID', u);
  bad('godra-egg://pair?host=oops&host=192.168.0.5%3A1&token=T'); // 先頭が読めない（2 つ目が読めても、全体を拒否）
  bad('godra-egg://pair?host=192.168.0.5%3A0&host=10.0.0.7%3A1&token=T');
  bad('godra-egg://pair?host=127.1%3A1&token=T');
  bad('godra-egg://pair?host=&host=10.0.0.7%3A1&token=T');
  bad('godra-egg://pair?token=T');
  bad('godra-egg://pair?host=10.0.0.7%3A1');
  bad('godra-egg://pair?host=10.0.0.7%3A1&token=');
  bad('http://pair?host=10.0.0.7%3A1&token=T');
  bad('godra-egg://other?host=10.0.0.7%3A1&token=T');
  bad('not a url');
  bad('');
  // name と id は、読めなければ付けない（全体は拒否しない）
  const r = parsePairUri('godra-egg://pair?host=10.0.0.7%3A1&token=T&name=%00%01&id=XYZ');
  assert.deepEqual(r, { hosts: [{ host: '10.0.0.7', port: 1 }], token: 'T' });
});

// ------------------------------------------------------------ CLI（egg serve）。tailscale / lan のアドレスが 2 つ以上あるときだけ

// このマシンの、tailscale / lan のアドレス（IPv4）。先頭に Tailscale を置く（既定の QR のアドレスの決め方と同じ）
const own = Object.values(os.networkInterfaces()).flat().filter((a) => a && !a.internal && net.isIPv4(a.address));
const tsAddrs = own.filter((a) => classifyHost(a.address) === 'tailscale').map((a) => a.address);
const lanAddrs = own.filter((a) => classifyHost(a.address) === 'lan' && !/^169\.254\./.test(a.address)).map((a) => a.address);
const routable = [...new Set([...tsAddrs, ...lanAddrs])];
const skipMulti = routable.length >= 2 ? false : 'このマシンに、Tailscale / LAN のアドレスが 2 つ以上ないため';
const expectedOrder = (given) => hostsOfKinds(given); // given: --host に渡した順
function hostsOfKinds(given) {
  const ls = given.map((h) => ({ host: h, kind: classifyHost(h) }));
  return pickPairHosts(ls).map((l) => l.host);
}

test('egg serve --host a,b（Tailscale / LAN 2 つ）: pairUri の host= が全経路。先頭は既定の QR のアドレス。--json の pairHosts、listen と一致する。127.0.0.1 は入らない', { skip: skipMulti, timeout: 90_000 }, async () => {
  const given = ['127.0.0.1', ...routable.slice(0, 2).reverse()]; // loopback を先頭、残りを逆順に渡す（並べ替えと除外を確かめる）
  const want = expectedOrder(given);
  assert.equal(want.length, 2);
  const s = await serve({ args: ['--host', given.join(',')] });
  try {
    assert.equal(s.exited, null, `起動できた: ${s.out}${s.err}`);
    const port = s.info.port;
    assert.deepEqual(HOST_PARAMS(s.info.pairUri), want.map((h) => `${h}:${port}`), 'host= は、tailscale / lan の全経路（loopback なし）。Tailscale が先頭');
    assert.deepEqual(s.info.pairHosts, want.map((h) => `${h}:${port}`));
    assert.equal(s.info.host, want[0], '互換: host / url は先頭（QR のアドレス）');
    assert.deepEqual(s.info.listen.map((l) => l.host).sort(), [...given].sort(), 'listen は、待ち受けている全部（loopback も）');
    assert.deepEqual(KEYS(s.info.pairUri), ['host', 'host', 'token', 'name', 'id'].filter((k) => k !== 'name' || s.info.pairUri.includes('&name=')));
    assert.deepEqual(parsePairUri(s.info.pairUri).hosts.map((h) => h.host), want, '読む側でも、同じ順に読める');
    assert.equal(new URL(s.info.pairUri).searchParams.get('token'), s.info.token ?? fs.readFileSync(path.join(state, 'egg-token'), 'utf8').trim());
  } finally { await s.stop(); }
});

test('egg serve: --qr-host <アドレス> は 1 つだけ。--qr-host all は全経路。待ち受けが 1 つなら、どれでも 1 つ（今と同じ）', { skip: skipMulti, timeout: 120_000 }, async () => {
  const two = routable.slice(0, 2);
  const want = expectedOrder(two);
  const hostArg = ['--host', two.join(',')];
  const one = await serve({ args: [...hostArg, '--qr-host', two[1]] });
  try {
    assert.equal(one.exited, null, one.out + one.err);
    assert.deepEqual(HOST_PARAMS(one.info.pairUri), [`${two[1]}:${one.info.port}`], '明示したアドレス 1 つだけ');
    assert.deepEqual(one.info.pairHosts, [`${two[1]}:${one.info.port}`]);
    assert.equal(one.info.host, two[1]);
    assert.equal(one.info.listen.length, 2, '待ち受けは 2 つのまま');
  } finally { await one.stop(); }

  const all = await serve({ args: [...hostArg, '--qr-host', 'all'] });
  try {
    assert.equal(all.exited, null, all.out + all.err);
    assert.deepEqual(HOST_PARAMS(all.info.pairUri), want.map((h) => `${h}:${all.info.port}`));
  } finally { await all.stop(); }

  const def = await serve({ args: hostArg });
  try { assert.deepEqual(HOST_PARAMS(def.info.pairUri), want.map((h) => `${h}:${def.info.port}`), '指定なしで複数なら、全経路'); } finally { await def.stop(); }

  const single = await serve({ args: ['--host', two[0]] });
  try {
    assert.deepEqual(HOST_PARAMS(single.info.pairUri), [`${two[0]}:${single.info.port}`], '待ち受けが 1 つなら 1 つ');
    assert.equal(single.info.pairUri, pairUri({ host: two[0], port: single.info.port, token: fs.readFileSync(path.join(state, 'egg-token'), 'utf8').trim(), name: new URL(single.info.pairUri).searchParams.get('name') ?? undefined, id: new URL(single.info.pairUri).searchParams.get('id') ?? undefined }), '従来の関数の形と同一');
  } finally { await single.stop(); }

  const bad = await serve({ args: [...hostArg, '--qr-host', '192.0.2.99'] });
  assert.equal(bad.exited, 2, '待ち受けていないアドレスは USAGE');
});

test('egg serve --host 127.0.0.1,::1: loopback だけなら、host= は先頭の 1 つ（loopback は追加の経路にしない）', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--host', '127.0.0.1,::1'] });
  try {
    assert.equal(s.exited, null, s.out + s.err);
    assert.deepEqual(HOST_PARAMS(s.info.pairUri), [`127.0.0.1:${s.info.port}`]);
    assert.deepEqual(s.info.pairHosts, [`127.0.0.1:${s.info.port}`]);
    assert.equal(s.info.listen.length, 2);
  } finally { await s.stop(); }
});

test('egg serve --pair-file と egg pair --file: .godraegg は、常に完全な形（全経路・name・id）。--json の pairUri と一致し、parsePairUri で読める。--host / --qr-host <アドレス> の egg pair は 1 つだけ', { skip: skipMulti, timeout: 120_000 }, async () => {
  const two = routable.slice(0, 2);
  const want = expectedOrder(two);
  const s = await serve({ args: ['--host', two.join(','), '--pair-file'] });
  try {
    assert.equal(s.exited, null, s.out + s.err);
    const body = fs.readFileSync(s.info.pairFile, 'utf8');
    assert.equal(body, s.info.pairUri, '.godraegg の中身は、--json の pairUri と同じ');
    const r = parsePairUri(body);
    assert.deepEqual(r.hosts.map((h) => h.host), want);
    assert.ok(r.name !== undefined || process.env.GODRA_EGG_PAIR_NAME === '0', 'name が載る');
    assert.match(r.id, /^[0-9a-f]{32}$/);
    // egg pair --file: 動いている egg serve の待ち受けから、同じ全経路
    const out = path.join(root, 'pair-out');
    const p = await godra(['egg', 'pair', '--file', '--out', out, '--json'], { env: {} });
    assert.equal(p.code, 0, p.out + p.err);
    const d = JSON.parse(p.out).result ?? JSON.parse(p.out).data ?? JSON.parse(p.out);
    assert.deepEqual(d.hosts, want, '--json の hosts（経路が複数のときだけ入る）');
    assert.equal(d.host, want[0]);
    const f = parsePairUri(fs.readFileSync(path.join(out, 'godra-egg.godraegg'), 'utf8'));
    assert.deepEqual(f.hosts.map((h) => h.host), want);
    assert.equal(f.token, r.token);
    assert.ok(!p.out.includes(r.token), '--json にトークンは出ない');
    // --qr-host <アドレス> は 1 つ、--qr-host all は全経路、--host は渡した 1 つ
    const one = await godra(['egg', 'pair', '--file', '--out', path.join(root, 'pair-one'), '--qr-host', two[1], '--json']);
    assert.equal(one.code, 0, one.out + one.err);
    assert.deepEqual(parsePairUri(fs.readFileSync(path.join(root, 'pair-one', 'godra-egg.godraegg'), 'utf8')).hosts.map((h) => h.host), [two[1]]);
    assert.deepEqual(Object.keys(JSON.parse(one.out).result ?? JSON.parse(one.out).data ?? JSON.parse(one.out)).sort(), ['bytes', 'dir', 'file', 'host', 'port', 'temporary'], '1 つのときの --json は、これまでと同じキー');
    const all = await godra(['egg', 'pair', '--file', '--out', path.join(root, 'pair-all'), '--qr-host', 'all', '--json']);
    assert.equal(all.code, 0, all.out + all.err);
    assert.deepEqual(parsePairUri(fs.readFileSync(path.join(root, 'pair-all', 'godra-egg.godraegg'), 'utf8')).hosts.map((h) => h.host), want);
    const h = await godra(['egg', 'pair', '--file', '--out', path.join(root, 'pair-host'), '--host', two[0], '--json']);
    assert.equal(h.code, 0, h.out + h.err);
    assert.deepEqual(parsePairUri(fs.readFileSync(path.join(root, 'pair-host', 'godra-egg.godraegg'), 'utf8')).hosts.map((x) => x.host), [two[0]]);
  } finally { await s.stop(); }
});

test('egg pair --file: egg serve が動いていないときは 1 つ（--qr-host all も、既定と同じ）。--host の 1 つ', { timeout: 60_000 }, async () => {
  const s = await serve({ args: ['--host', '127.0.0.1'] }); // 保存済みのトークンを作る
  await s.stop();
  const hostsIn = (dir) => parsePairUri(fs.readFileSync(path.join(dir, 'godra-egg.godraegg'), 'utf8')).hosts.map((x) => x.host);
  for (const [label, args, want] of [
    ['--host', ['--host', '127.0.0.1'], ['127.0.0.1']],
    ['--qr-host loopback', ['--qr-host', 'loopback'], ['127.0.0.1']],
    ['--qr-host all', ['--qr-host', 'all'], null], // 既定の決め方（Tailscale、無ければ 127.0.0.1）の 1 つ
    ['指定なし', [], null],
  ]) {
    const out = path.join(root, `pair-off-${label.replace(/\W/g, '')}`);
    const p = await godra(['egg', 'pair', '--file', '--out', out, ...args, '--json']);
    assert.equal(p.code, 0, `${label}: ${p.out}${p.err}`);
    const hosts = hostsIn(out);
    assert.equal(hosts.length, 1, `${label}: 動いていないと、待ち受けの一覧が無いので 1 つ`);
    if (want) assert.deepEqual(hosts, want, label);
  }
});

test('TTY: 全経路の QR（--show-uri つき）。容量に入りきらないときは、追加の host から外した QR が描かれ、--show-uri の URI は全経路のまま', { skip: skipMulti || skipTty, timeout: 120_000 }, async () => {
  const two = routable.slice(0, 2);
  const want = expectedOrder(two);
  // token の長さを、先頭 1 つなら入る（ちょうど 213 バイト）、2 つなら入らない長さにする（name と id も外れる）
  const probe = pairUri({ hosts: [want[0]], port: 65_000, token: '' });
  const tokenLen = QR_MAX - (Buffer.byteLength(probe) - 0) - 0;
  const token = 'Zz'.repeat(Math.ceil(tokenLen / 2)).slice(0, tokenLen);
  assert.ok(token.length >= 24, 'token の最小長');
  const s = await serve({ tty: true, args: ['--host', two.join(','), '--show-uri', '--token', token] });
  try {
    assert.equal(s.exited, null, s.out + s.err);
    const text = s.text();
    const port = Number(/ws:\/\/[\d.]+:(\d+)/.exec(text)[1]);
    const uriLine = text.split('\n').filter((l) => l !== '').at(-1).trim();
    const id = new URL(uriLine).searchParams.get('id');
    const name = new URL(uriLine).searchParams.get('name') ?? undefined;
    const full = pairUri({ hosts: want, port, token, name, id });
    assert.equal(uriLine, full, '--show-uri は、全経路・name・id の完全な形');
    const lines = text.split('\n');
    const fb = pairQrFallbacks({ hosts: want, port, token, name, id });
    const drawn = drawnUri(lines, [full, ...fb.map((f) => f.uri)]);
    const fits = [full, ...fb.map((f) => f.uri)].find(fitsQr);
    assert.ok(Buffer.byteLength(pairUri({ hosts: [want[0]], port, token })) <= QR_MAX, '先頭の host だけなら入る長さにしてある');
    assert.ok(Buffer.byteLength(pairUri({ hosts: want, port, token })) > QR_MAX, '2 つでは入らない');
    assert.equal(drawn, fits, '入る最初の段階の QR が描かれる');
    assert.deepEqual(HOST_PARAMS(drawn), [`${want[0]}:${port}`], '追加の経路は QR から外れる（先頭と token は残る）');
    assert.equal(new URL(drawn).searchParams.get('token'), token);
    assert.match(text, /追加の経路（host）1 個/);
  } finally { await s.stop(); }
});
