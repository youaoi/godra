// M46: godra egg serve の Bonjour（mDNS）広告。
// ・単体: Mac ごとの ID（egg-id）、表示名と TXT の整形、dns-sd / avahi の引数、広告するかどうかの判定（アドレス・フラグ・環境変数）、dns-sd が無い・落ちるときの挙動
// ・統合: 偽の dns-sd（引数を記録して居座る node のスクリプト）を PATH に差して egg serve を動かし、
//   正しい引数が渡ること / TXT にトークンが入らないこと / --json の bonjour / 終了（SIGINT・SIGTERM・supervisor の死・godra stop）で子が止まること（子の pid を覚えて確かめる。pkill は使わない）
// ・実機（GODRA_M46_REAL=1、macOS のみ）: 本物の dns-sd -B / -L で、広告が見えて、止めると消えること
// GODRA_HOME と TMPDIR は一時フォルダ（本物の状態フォルダを使わない）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  SERVICE_TYPE, bonjourFromEnv, buildCommand, decide, displayName, instanceName, isLanAddress, startAdvertise, truncateBytes, txtRecords,
} from '../src/core/egg-bonjour.js';
import { ID_ACCEPTED, ID_FORMAT, loadOrCreateId } from '../src/core/egg-id.js';

const BIN = path.resolve('bin/godra.js');
const posix = process.platform !== 'win32';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m46-')));
const state = path.join(root, 'state');
const tmp = path.join(root, 'tmp');
const fakeBin = path.join(root, 'fakebin'); // 偽の dns-sd を置く（PATH の先頭に差す）
const emptyBin = path.join(root, 'emptybin'); // 何も無い（dns-sd が見つからない）
const logDir = path.join(root, 'fakelog');
for (const d of [state, tmp, fakeBin, emptyBin, logDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
process.env.GODRA_HOME = state;
const baseEnv = { ...process.env, GODRA_HOME: state, TMPDIR: tmp, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && k !== 'GODRA_HOME') delete baseEnv[k];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 50, what = '条件' } = {}) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした（${last instanceof Error ? last.message : JSON.stringify(last)}）`);
    await sleep(step);
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const mode = (f) => fs.statSync(f).mode & 0o777;

// 偽の dns-sd / avahi-publish-service: 引数と pid を <FAKE_LOG>/<名前>.jsonl に 1 行で記録し、「登録できた」を出して居座る（SIGTERM で終わる）。
//   FAKE_MODE=ok（既定）| fail（すぐ終わる）| die（FAKE_DIE_MS 後に終わる。記録は毎回）
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const name = require('node:path').basename(process.argv[1]);
fs.appendFileSync(process.env.FAKE_LOG + '/' + name + '.jsonl', JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + '\\n');
const m = process.env.FAKE_MODE || 'ok';
if (m === 'fail') { console.error('DNSServiceRegister failed -65563'); process.exit(1); }
console.log('Registering Service ' + process.argv[3] + ' port ' + process.argv[6]);
console.log('Got a reply for service x: Name now registered and active');
if (m === 'die') setTimeout(() => process.exit(2), Number(process.env.FAKE_DIE_MS || 300));
else setInterval(() => {}, 1000);
`;
for (const n of ['dns-sd', 'avahi-publish-service']) {
  fs.writeFileSync(path.join(fakeBin, n), FAKE, { mode: 0o755 });
}
const fakeEnv = (extra = {}) => ({ PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: logDir, ...extra });
const records = (name = 'dns-sd') => {
  try { return fs.readFileSync(path.join(logDir, `${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const resetLog = () => fs.rmSync(logDir, { recursive: true, force: true }) || fs.mkdirSync(logDir, { recursive: true });

const running = new Set();
function godra(args, { env = {}, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd: root, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}
after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  // 偽の dns-sd が残っていれば止める（記録した pid だけ。pkill は使わない）
  for (const n of ['dns-sd', 'avahi-publish-service']) for (const r of records(n)) { try { process.kill(r.pid, 'SIGKILL'); } catch { /* もう無い */ } }
  fs.rmSync(root, { recursive: true, force: true });
});

// egg serve を前面で起動（--json の 1 行を読む）。既定は、検証用に --bonjour --host 127.0.0.1
async function serve({ args = ['--bonjour'], env = {}, host = '127.0.0.1', json = true } = {}) {
  const argv = ['egg', 'serve', '--port', '0', ...(host ? ['--host', host] : []), ...(json ? ['--json'] : []), ...args];
  const child = spawn(process.execPath, [BIN, ...argv], { cwd: root, env: { ...baseEnv, ...fakeEnv(), ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || (json ? s.out.includes('\n') : s.out.includes('停止:')), { what: 'egg serve の起動' });
  if (s.exited !== null) throw new Error(`egg serve が終わりました: ${s.out}${s.err}`);
  if (json) { s.info = JSON.parse(s.out.split('\n')[0]).result; s.id = s.info.id; s.port = Number(new URL(s.info.url).port); } else s.id = /セッション: ([0-9a-f]{8}) /.exec(s.out)?.[1];
  s.token = fs.readFileSync(path.join(state, 'egg-token'), 'utf8').trim();
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}
const reset = () => { for (const f of ['egg-id', 'egg-token']) fs.rmSync(path.join(state, f), { force: true }); resetLog(); };

// ---------------------------------------------------------------- 単体: ID

test('egg-id: 初回は 32 文字の hex を 0600 で保存し、以降は同じ値。Egg の受け付ける形（8〜64 の英数字とハイフン）に収まる', () => {
  const dir = fs.mkdtempSync(path.join(root, 'id-'));
  const file = path.join(dir, 'egg-id');
  const a = loadOrCreateId({ file });
  assert.match(a.id, ID_FORMAT);
  assert.match(a.id, ID_ACCEPTED);
  assert.equal(a.created, true);
  assert.deepEqual(a.warnings, []);
  if (posix) assert.equal(mode(file), 0o600);
  const b = loadOrCreateId({ file });
  assert.equal(b.id, a.id);
  assert.equal(b.created, false);
  assert.equal(fs.readFileSync(file, 'utf8'), `${a.id}\n`);
  assert.deepEqual(fs.readdirSync(dir), ['egg-id'], '一時ファイルが残らない');
});

test('egg-id: 壊れている（空・短い・形が違う）/ 他人が書ける / シンボリックリンク / ディレクトリ は、警告を 1 行付けて作り直す', () => {
  const dir = fs.mkdtempSync(path.join(root, 'id-'));
  const file = path.join(dir, 'egg-id');
  const cases = [
    ['空', () => fs.writeFileSync(file, '', { mode: 0o600 })],
    ['短い', () => fs.writeFileSync(file, 'abc\n', { mode: 0o600 })],
    ['形が違う', () => fs.writeFileSync(file, `${'z'.repeat(32)}\n`, { mode: 0o600 })],
    ...(posix ? [
      ['他人が書ける', () => { fs.writeFileSync(file, `${'a'.repeat(32)}\n`); fs.chmodSync(file, 0o666); }],
      ['シンボリックリンク', () => { fs.writeFileSync(path.join(dir, 'real'), `${'b'.repeat(32)}\n`, { mode: 0o600 }); fs.symlinkSync(path.join(dir, 'real'), file); }],
    ] : []),
  ];
  for (const [label, make] of cases) {
    fs.rmSync(file, { force: true });
    make();
    const r = loadOrCreateId({ file });
    assert.match(r.id, ID_FORMAT, label);
    assert.equal(r.created, true, label);
    assert.equal(r.warnings.length, 1, label);
    assert.match(r.warnings[0], /作り直します/, label);
    assert.equal(fs.lstatSync(file).isFile(), true, `${label}: 通常のファイルに置き換わる`);
    assert.equal(loadOrCreateId({ file }).id, r.id, `${label}: 次からは同じ値`);
    if (posix) assert.equal(mode(file), 0o600, label);
  }
  // 読めるだけの 0644 は、直さずにそのまま使う（秘密ではない。書き換えられないことだけを見る）
  if (posix) {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, `${'c'.repeat(32)}\n`); fs.chmodSync(file, 0o644);
    const r = loadOrCreateId({ file });
    assert.equal(r.id, 'c'.repeat(32));
    assert.deepEqual(r.warnings, []);
  }
});

test('egg-id: 同時に 2 つ作っても、先に作られた 1 つを両方が使う', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'id-'));
  const file = path.join(dir, 'egg-id');
  const results = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => setImmediate(() => resolve(loadOrCreateId({ file }).id)))));
  assert.equal(new Set(results).size, 1);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), results[0]);
});

// ---------------------------------------------------------------- 単体: 名前・TXT・引数

test('displayName: .local と制御文字と \\ を除き、63 バイト以内（文字の途中で切らない）。空なら mac', () => {
  assert.equal(displayName('Ashs-MacBook-Pro.local'), 'Ashs-MacBook-Pro');
  assert.equal(displayName('Host.LOCAL.'), 'Host');
  assert.equal(displayName('a.local.example'), 'a.local.example', '途中の .local は残す');
  assert.equal(displayName('mac\u0000\u001b[31m\nbook\u007f\u0085'), 'mac[31mbook');
  assert.equal(displayName('a\\b\\\\c'), 'abc');
  assert.equal(displayName('.local'), 'mac');
  assert.equal(displayName(''), 'mac');
  assert.equal(displayName(null), 'mac');
  const long = displayName('あ'.repeat(40)); // 3 バイト × 40 = 120
  assert.ok(Buffer.byteLength(long) <= 63);
  assert.equal(long, 'あ'.repeat(21));
  assert.ok(Buffer.byteLength(displayName('x'.repeat(200))) <= 63);
  assert.equal(truncateBytes('a😀b', 4), 'a'); // 😀 は 4 バイト。途中で切らず、収まる所までにする
  assert.equal(truncateBytes('a😀b', 5), 'a😀');
});

test('instanceName: godra-<name>、63 バイト以内。TXT は v=1 / id / name の 3 つだけ', () => {
  assert.equal(instanceName('Mac'), 'godra-Mac');
  assert.ok(Buffer.byteLength(instanceName('x'.repeat(63))) <= 63);
  assert.ok(Buffer.byteLength(instanceName('あ'.repeat(21))) <= 63);
  assert.deepEqual(txtRecords({ id: 'a'.repeat(32), name: 'Mac' }), ['v=1', `id=${'a'.repeat(32)}`, 'name=Mac']);
});

test('buildCommand: macOS は dns-sd -R、Linux は avahi-publish-service、Windows は広告しない', () => {
  const txt = txtRecords({ id: 'a'.repeat(32), name: 'Mac' });
  assert.deepEqual(buildCommand({ platform: 'darwin', port: 47600, instance: 'godra-Mac', txt }), {
    cmd: 'dns-sd', args: ['-R', 'godra-Mac', SERVICE_TYPE, 'local', '47600', 'v=1', `id=${'a'.repeat(32)}`, 'name=Mac'],
  });
  assert.deepEqual(buildCommand({ platform: 'linux', port: 1, instance: 'godra-Mac', txt }), {
    cmd: 'avahi-publish-service', args: ['godra-Mac', SERVICE_TYPE, '1', 'v=1', `id=${'a'.repeat(32)}`, 'name=Mac'],
  });
  assert.match(buildCommand({ platform: 'win32', port: 1, instance: 'x', txt }).reason, /Windows/);
  assert.ok(buildCommand({ platform: 'freebsd', port: 1, instance: 'x', txt }).reason);
});

// ---------------------------------------------------------------- 単体: 広告するかどうか

test('isLanAddress: プライベート IPv4 とリンクローカルだけ。ループバック・Tailscale・公開アドレス・ホスト名は違う', () => {
  for (const a of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.1.20', '169.254.10.20', 'fe80::1', 'FE80::abcd', 'fd12:3456::1', 'fc00::1']) assert.equal(isLanAddress(a), true, a);
  for (const a of ['127.0.0.1', '100.64.0.1', '100.101.102.103', '172.15.0.1', '172.32.0.1', '192.167.1.1', '11.0.0.1', '8.8.8.8', '::1', '0.0.0.0', 'localhost', 'mac.example.com', '10.0.0.256', '']) assert.equal(isLanAddress(a), false, a);
});

test('decide: 既定は LAN のアドレスと 0.0.0.0 だけ広告する。127.x と Tailscale は、理由つきで広告しない', () => {
  for (const h of ['192.168.0.5', '10.1.2.3', '172.20.0.1', '169.254.1.1', '0.0.0.0', '::']) assert.deepEqual(decide({ host: h, env: {} }), { advertise: true, source: 'default' }, h);
  const lo = decide({ host: '127.0.0.1', env: {} });
  assert.equal(lo.advertise, false);
  assert.match(lo.reason, /ループバック/);
  assert.match(lo.reason, /--host <LAN のアドレス>/);
  for (const h of ['localhost', '::1']) assert.equal(decide({ host: h, env: {} }).advertise, false, h);
  const ts = decide({ host: '100.101.102.103', env: {} });
  assert.equal(ts.advertise, false);
  assert.equal(ts.reason, 'Tailscale では Bonjour は使えません。同じ Wi-Fi でつなぐなら `--host <LAN のアドレス>`');
  const pub = decide({ host: '8.8.8.8', env: {} });
  assert.equal(pub.advertise, false);
  assert.match(pub.reason, /--bonjour/);
});

test('decide: --no-bonjour は常に止める。--bonjour はアドレスに関係なく出す（届かないアドレスには警告）。環境変数は、フラグより弱い', () => {
  assert.equal(decide({ host: '192.168.0.5', flagOff: true, env: {} }).advertise, false);
  assert.match(decide({ host: '192.168.0.5', flagOff: true, env: {} }).reason, /--no-bonjour/);
  assert.equal(decide({ host: '192.168.0.5', flagOff: true, env: { GODRA_EGG_BONJOUR: '1' } }).advertise, false, 'フラグが環境変数に勝つ');
  const ok = decide({ host: '192.168.0.5', flagOn: true, env: {} });
  assert.equal(ok.advertise, true);
  assert.equal(ok.warning, undefined);
  for (const h of ['127.0.0.1', '100.101.102.103']) {
    const d = decide({ host: h, flagOn: true, env: {} });
    assert.equal(d.advertise, true, h);
    assert.match(d.warning, /届きません/, h);
  }
  assert.equal(decide({ host: '127.0.0.1', flagOn: true, env: { GODRA_EGG_BONJOUR: '0' } }).advertise, true, 'フラグが環境変数に勝つ');
  assert.equal(decide({ host: '127.0.0.1', env: { GODRA_EGG_BONJOUR: '1' } }).advertise, true);
  assert.equal(decide({ host: '192.168.0.5', env: { GODRA_EGG_BONJOUR: '0' } }).advertise, false);
  assert.match(decide({ host: '192.168.0.5', env: { GODRA_EGG_BONJOUR: '0' } }).reason, /GODRA_EGG_BONJOUR=0/);
  assert.equal(decide({ host: '192.168.0.5', env: { GODRA_EGG_BONJOUR: '' } }).advertise, true, '空は未指定');
  assert.throws(() => decide({ host: '192.168.0.5', flagOn: true, flagOff: true, env: {} }), (e) => e.code === 'USAGE');
  assert.throws(() => bonjourFromEnv({ GODRA_EGG_BONJOUR: 'maybe' }), (e) => e.code === 'USAGE' && /0（広告しない）か 1/.test(e.hint));
  for (const [v, want] of [['1', true], ['true', true], ['ON', true], ['0', false], ['false', false], ['No', false], [undefined, undefined]]) assert.equal(bonjourFromEnv({ GODRA_EGG_BONJOUR: v }), want, String(v));
});

// ---------------------------------------------------------------- 単体: 子プロセス

test('startAdvertise: 偽の dns-sd に、シェルを通さず配列で渡る（特殊文字を含む名前でも、コマンドとして読まれない）。stop で子が終わる', async () => {
  resetLog();
  const marker = path.join(root, 'injected');
  const name = displayName(`x"; touch ${marker}; $(touch ${marker}) \`touch ${marker}\` '\n a b|c&d>e`);
  const adv = await startAdvertise({ port: 47600, id: 'f'.repeat(32), name, platform: 'darwin', env: fakeEnv() });
  assert.equal(adv.advertised, true);
  const pid = adv.pid();
  assert.ok(pid > 0);
  const [rec] = records();
  assert.equal(rec.pid, pid);
  assert.deepEqual(rec.argv, ['-R', instanceName(name), SERVICE_TYPE, 'local', '47600', 'v=1', `id=${'f'.repeat(32)}`, `name=${name}`]);
  assert.equal(fs.existsSync(marker), false, 'シェルとして解釈されていない');
  assert.ok(alive(pid));
  await adv.stop();
  await until(() => !alive(pid), { what: '子の終了' });
  await adv.stop(); // 何度呼んでもよい
});

test('startAdvertise: Linux は avahi-publish-service。Windows は広告せず理由を返す', async () => {
  resetLog();
  const adv = await startAdvertise({ port: 9, id: 'e'.repeat(32), name: 'Box', platform: 'linux', env: fakeEnv() });
  assert.equal(adv.advertised, true);
  assert.deepEqual(records('avahi-publish-service')[0].argv, ['godra-Box', SERVICE_TYPE, '9', 'v=1', `id=${'e'.repeat(32)}`, 'name=Box']);
  await adv.stop();
  const w = await startAdvertise({ port: 9, id: 'e'.repeat(32), name: 'Box', platform: 'win32', env: fakeEnv() });
  assert.deepEqual(w, { advertised: false, reason: 'Windows では Bonjour の広告をしません' });
});

test('startAdvertise: dns-sd が無い → 広告できません（理由つき。投げない・再起動もしない）', async () => {
  const t0 = Date.now();
  const r = await startAdvertise({ port: 9, id: 'e'.repeat(32), name: 'Box', platform: 'darwin', env: { PATH: emptyBin } });
  assert.equal(r.advertised, false);
  assert.match(r.reason, /広告できません（dns-sd が見つかりません）/);
  assert.ok(Date.now() - t0 < 1500, '待たされない');
  const l = await startAdvertise({ port: 9, id: 'e'.repeat(32), name: 'Box', platform: 'linux', env: { PATH: emptyBin } });
  assert.match(l.reason, /avahi-publish-service が見つかりません/);
});

test('startAdvertise: すぐ終わる（失敗する）dns-sd → 1 回だけやり直して、だめなら広告できません', async () => {
  resetLog();
  const r = await startAdvertise({ port: 9, id: 'e'.repeat(32), name: 'Box', platform: 'darwin', env: fakeEnv({ FAKE_MODE: 'fail' }), restartDelayMs: 20 });
  assert.equal(r.advertised, false);
  assert.match(r.reason, /広告できません（dns-sd が終了しました（コード 1: DNSServiceRegister failed/);
  assert.equal(records().length, 2, '起動 1 回 + やり直し 1 回');
  for (const x of records()) assert.equal(alive(x.pid), false);
});

test('startAdvertise: 途中で終わったら、1 回だけ再起動する。2 回目も終わったら 1 行知らせて諦める（子は残らない）', async () => {
  resetLog();
  const notices = [];
  const adv = await startAdvertise({ port: 9, id: 'e'.repeat(32), name: 'Box', platform: 'darwin', env: fakeEnv({ FAKE_MODE: 'die', FAKE_DIE_MS: '150' }), onNotice: (t) => notices.push(t), restartDelayMs: 20 });
  assert.equal(adv.advertised, true);
  await until(() => notices.some((n) => /広告が止まりました/.test(n)), { what: '断念の知らせ' });
  assert.equal(records().length, 2, '最初 + 再起動 1 回（それ以上は試さない）');
  assert.match(notices[0], /1 回だけ、やり直します/);
  assert.match(notices.at(-1), /広告が止まりました/);
  await sleep(400);
  assert.equal(records().length, 2);
  for (const x of records()) assert.equal(alive(x.pid), false);
  await adv.stop();
});

test('startAdvertise: beginStop のあとに子が終わっても、再起動しない', async () => {
  resetLog();
  const notices = [];
  const adv = await startAdvertise({ port: 9, id: 'e'.repeat(32), name: 'Box', platform: 'darwin', env: fakeEnv(), onNotice: (t) => notices.push(t), restartDelayMs: 20 });
  const pid = adv.pid();
  adv.beginStop();
  await until(() => !alive(pid), { what: '子の終了' });
  await sleep(300);
  assert.equal(records().length, 1);
  assert.deepEqual(notices, []);
});

// ---------------------------------------------------------------- 統合: egg serve

test('egg serve --bonjour: 偽の dns-sd に正しい引数が渡り、TXT は v / id / name だけ（トークンは入らない）。--json に bonjour が出て、トークンは含まれない', { timeout: 90_000 }, async () => {
  reset();
  const s = await serve();
  try {
    const b = s.info.bonjour;
    assert.equal(b.advertised, true);
    assert.equal(b.name, instanceName(displayName()));
    assert.match(b.id, ID_FORMAT);
    assert.equal(b.reason, undefined);
    assert.equal(fs.readFileSync(path.join(state, 'egg-id'), 'utf8').trim(), b.id);
    if (posix) assert.equal(mode(path.join(state, 'egg-id')), 0o600);
    const [rec] = records();
    assert.deepEqual(rec.argv, ['-R', b.name, SERVICE_TYPE, 'local', String(s.port), 'v=1', `id=${b.id}`, `name=${displayName()}`]);
    assert.ok(alive(rec.pid));
    // トークン（保存済みの 64 文字の hex）は、広告にも --json の bonjour にも、画面にも出ない
    assert.equal(JSON.stringify(rec).includes(s.token), false);
    assert.equal(JSON.stringify(b).includes(s.token), false);
    assert.ok(rec.argv.every((a) => !a.includes(s.token.slice(0, 16))));
    assert.ok(s.info.warnings.some((w) => /届きません/.test(w)), '127.0.0.1 に --bonjour を付けたときの警告');
    // 2 回目も、同じ id
    await s.stop();
    await until(() => !alive(rec.pid), { what: '子の終了' });
    const s2 = await serve();
    assert.equal(s2.info.bonjour.id, b.id);
    await s2.stop();
  } finally { await s.stop(); }
});

test('egg serve の画面: 広告中の行、広告しない理由の行（127.0.0.1 の既定・--no-bonjour）。広告しないときは dns-sd を起動せず、ID も作らない', { timeout: 90_000 }, async () => {
  reset();
  const a = await serve({ json: false });
  try {
    assert.match(a.out, new RegExp(`Bonjour: 広告中（godra-.+。${SERVICE_TYPE}、ポート ${/ws:\/\/\S+:(\d+)/.exec(a.out)[1]}）`));
    assert.match(a.out, /注意: .*ループバック.*届きません/);
    assert.equal(a.out.split('\n').find((l) => l.includes('Bonjour:')).includes(a.token), false);
  } finally { await a.stop(); }

  reset();
  const b = await serve({ json: false, args: [] }); // 127.0.0.1 の既定
  try {
    assert.match(b.out, /Bonjour: ループバック（127\.0\.0\.1）では Bonjour は届きません。同じ Wi-Fi でつなぐなら --host <LAN のアドレス>/);
    assert.equal(records().length, 0);
    assert.equal(fs.existsSync(path.join(state, 'egg-id')), false);
  } finally { await b.stop(); }

  const c = await serve({ args: ['--no-bonjour'] });
  try {
    assert.equal(c.info.bonjour.advertised, false);
    assert.equal(c.info.bonjour.name, null);
    assert.equal(c.info.bonjour.id, null);
    assert.match(c.info.bonjour.reason, /--no-bonjour/);
    assert.equal(records().length, 0);
  } finally { await c.stop(); }
});

test('egg serve: GODRA_EGG_BONJOUR=1 で 127.0.0.1 でも広告、=0 で --host が LAN でも止める。--bonjour と --no-bonjour の併用・不正な環境変数は USAGE（起動しない）', { timeout: 90_000 }, async () => {
  reset();
  const a = await serve({ args: [], env: { GODRA_EGG_BONJOUR: '1' } });
  try { assert.equal(a.info.bonjour.advertised, true); assert.equal(records().length, 1); } finally { await a.stop(); }
  resetLog();
  const b = await serve({ args: ['--bonjour'], env: { GODRA_EGG_BONJOUR: '0' } }); // フラグが勝つ
  try { assert.equal(b.info.bonjour.advertised, true); } finally { await b.stop(); }
  resetLog();
  const c = await serve({ args: [], env: { GODRA_EGG_BONJOUR: '0' } });
  try { assert.equal(c.info.bonjour.advertised, false); assert.match(c.info.bonjour.reason, /GODRA_EGG_BONJOUR=0/); assert.equal(records().length, 0); } finally { await c.stop(); }

  const both = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--bonjour', '--no-bonjour', '--json']);
  assert.equal(both.code, 2);
  assert.match(both.err, /いっしょに使えません/);
  const bad = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--json'], { env: { GODRA_EGG_BONJOUR: 'maybe' } });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /GODRA_EGG_BONJOUR/);
  const other = await godra(['egg', 'ls', '--bonjour']);
  assert.equal(other.code, 2, 'serve 以外には使えない');
});

test('egg serve: dns-sd が無い・失敗するときは、理由を出して待ち受けは続ける（--json の bonjour.reason）', { timeout: 90_000 }, async () => {
  reset();
  const a = await serve({ env: { PATH: emptyBin } });
  try {
    assert.equal(a.info.bonjour.advertised, false);
    assert.match(a.info.bonjour.reason, /広告できません（dns-sd が見つかりません）/);
    const r = await godra(['ps', '--json']);
    assert.ok(JSON.parse(r.out).result.sessions?.some?.((x) => x.id === a.id) ?? r.out.includes(a.id), 'serve は動いている');
  } finally { await a.stop(); }
  reset();
  const b = await serve({ env: fakeEnv({ FAKE_MODE: 'fail' }) });
  try {
    assert.equal(b.info.bonjour.advertised, false);
    assert.match(b.info.bonjour.reason, /広告できません/);
    assert.equal(b.exited, null);
  } finally { await b.stop(); }
  for (const x of records()) assert.equal(alive(x.pid), false);
});

// 終了の経路ごとに、子（偽の dns-sd）が止まること。記録した pid で確かめる
async function stopsOn(label, how) {
  reset();
  const s = await serve();
  const [rec] = records();
  assert.ok(alive(rec.pid), `${label}: 始めは動いている`);
  await how(s);
  await Promise.race([s.closed, sleep(15_000)]);
  assert.notEqual(s.exited, null, `${label}: serve が終わる`);
  await until(() => !alive(rec.pid), { what: `${label}: 子の終了`, ms: 8000 });
  running.delete(s);
  return s;
}

test('終了で子が止まる: SIGINT（Ctrl-C）', { timeout: 60_000 }, async () => {
  const s = await stopsOn('SIGINT', async (x) => { x.child.kill('SIGINT'); });
  assert.equal(s.exited, 0, 'supervisor が正常に終わった終わり方（0）');
});
test('終了で子が止まる: SIGTERM', { timeout: 60_000 }, async () => {
  const s = await stopsOn('SIGTERM', async (x) => { x.child.kill('SIGTERM'); });
  assert.equal(s.exited, 0, 'supervisor が正常に終わった終わり方（0）');
});
test('終了で子が止まる: godra stop', { timeout: 60_000 }, async () => {
  await stopsOn('godra stop', async (x) => { await godra(['stop', '-s', x.id]); });
});
test('終了で子が止まる: supervisor が殺された（SIGKILL）', { timeout: 60_000 }, async () => {
  await stopsOn('supervisor の死', async (x) => { process.kill(x.info.pid, 'SIGKILL'); });
});

test('egg serve: 広告の子が途中で死んでも serve は続く（1 回だけ再起動し、だめなら 1 行出して諦める）。止めれば子は残らない', { timeout: 90_000 }, async () => {
  reset();
  const s = await serve({ env: fakeEnv({ FAKE_MODE: 'die', FAKE_DIE_MS: '200' }) });
  try {
    await until(() => /広告が止まりました/.test(s.err), { what: '断念の 1 行' });
    assert.equal(records().length, 2);
    assert.equal(s.exited, null, 'serve は続いている');
  } finally { await s.stop(); }
  for (const x of records()) assert.equal(alive(x.pid), false);
});

// ---------------------------------------------------------------- 実機（macOS の dns-sd）

const real = process.platform === 'darwin' && process.env.GODRA_M46_REAL === '1' ? false : '実機の確認は GODRA_M46_REAL=1（macOS）のときだけ';

// dns-sd をタイムアウト付きで動かし、出力を集めて、必ず終わらせる（pid を覚えて SIGKILL まで）
function dnsSd(args, ms) {
  return new Promise((resolve) => {
    const c = spawn('dns-sd', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    setTimeout(() => { c.kill('SIGTERM'); setTimeout(() => { if (alive(c.pid)) c.kill('SIGKILL'); }, 1000); }, ms);
    c.on('close', () => resolve(out));
  });
}

test('実機: 本物の dns-sd -B / -L で、広告が見えて（TXT の v / id / name とポート）、serve を止めると消える', { skip: real, timeout: 120_000 }, async () => {
  reset();
  const s = await serve({ env: { PATH: process.env.PATH } }); // 偽の dns-sd を使わない
  try {
    assert.equal(s.info.bonjour.advertised, true, s.info.bonjour.reason);
    const inst = s.info.bonjour.name;
    const browse = await dnsSd(['-B', SERVICE_TYPE, 'local'], 4000);
    assert.ok(browse.includes(inst), `ブラウズに ${inst} が出る:\n${browse}`);
    const lookup = await dnsSd(['-L', inst, SERVICE_TYPE, 'local'], 4000);
    assert.ok(lookup.includes(`port ${s.port}`) || lookup.includes(`:${s.port}`), `ポート ${s.port}:\n${lookup}`);
    assert.match(lookup, /v=1/);
    assert.ok(lookup.includes(`id=${s.info.bonjour.id}`));
    assert.ok(lookup.includes(`name=${displayName()}`));
    assert.equal(lookup.includes(s.token), false);
    await s.stop();
    const after = await dnsSd(['-B', SERVICE_TYPE, 'local'], 5000);
    // 止めた直後は、キャッシュの Add が先に出て、そのあと Rmv（goodbye）が来る。最後には、Add と Rmv の数が合う（= 残っていない）
    const lines = after.split('\n').filter((l) => l.includes(inst));
    const adds = lines.filter((l) => /\sAdd\s/.test(l)).length;
    const rmvs = lines.filter((l) => /\sRmv\s/.test(l)).length;
    assert.equal(adds, rmvs, `止めたあとは消える:\n${after}`);
  } finally { await s.stop(); }
});
