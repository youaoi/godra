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
import net from 'node:net';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import {
  SERVICE_TYPE, bonjourFromEnv, buildCommand, decide, displayName, instanceName, isLanAddress, startAdvertise, truncateBytes, txtRecords,
} from '../src/core/egg-bonjour.js';
import { ID_ACCEPTED, ID_FORMAT, loadOrCreateId } from '../src/core/egg-id.js';
import {
  MAX_LISTENERS, classifyHost, isLanAddress as lanOf, lanFromInterfaces, parseHostList, pickHosts, pickQrHost, bannerLines,
} from '../src/core/egg-serve.js';
import { pushHostOf } from '../src/core/egg-push.js';
import { listSessions } from '../src/core/session.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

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
  const end = Date.now() + scaled(ms); // 負荷が高いときは、期限を延ばす（test/helpers/gate.mjs）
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
  assert.match(lo.reason, /--lan（または --host <LAN のアドレス>）/);
  for (const h of ['localhost', '::1']) assert.equal(decide({ host: h, env: {} }).advertise, false, h);
  const ts = decide({ host: '100.101.102.103', env: {} });
  assert.equal(ts.advertise, false);
  assert.equal(ts.reason, 'Tailscale では Bonjour は使えません。同じ Wi-Fi でつなぐなら `--lan`（または `--host <LAN のアドレス>`）');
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

// 統合テストが見る偽の子（macOS は dns-sd、Linux は avahi-publish-service。egg serve が、その OS で起動するもの）
const SVC = process.platform === 'linux' ? 'avahi-publish-service' : 'dns-sd';
const recs = () => records(SVC);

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
    const [rec] = recs();
    assert.deepEqual(rec.argv, buildCommand({ platform: process.platform, port: s.port, instance: b.name, txt: ['v=1', `id=${b.id}`, `name=${displayName()}`] }).args); // macOS は dns-sd -R、Linux は avahi-publish-service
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

test('egg serve の画面: 広告中の行、広告しない理由の行（127.0.0.1 の既定・--no-bonjour）。広告しないときは dns-sd を起動しない', { timeout: 90_000 }, async () => {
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
    assert.match(b.out, /Bonjour: ループバック（127\.0\.0\.1）では Bonjour は届きません。同じ Wi-Fi でつなぐなら --lan（または --host <LAN のアドレス>）/);
    assert.equal(recs().length, 0);
    assert.match(fs.readFileSync(path.join(state, 'egg-id'), 'utf8').trim(), ID_FORMAT, 'ID は、広告しなくても、ペアリング URI の id=（M50）のために作る');
  } finally { await b.stop(); }

  const c = await serve({ args: ['--no-bonjour'] });
  try {
    assert.equal(c.info.bonjour.advertised, false);
    assert.equal(c.info.bonjour.name, null);
    assert.equal(c.info.bonjour.id, null);
    assert.match(c.info.bonjour.reason, /--no-bonjour/);
    assert.equal(recs().length, 0);
  } finally { await c.stop(); }
});

test('egg serve: GODRA_EGG_BONJOUR=1 で 127.0.0.1 でも広告、=0 で --host が LAN でも止める。--bonjour と --no-bonjour の併用・不正な環境変数は USAGE（起動しない）', { timeout: 90_000 }, async () => {
  reset();
  const a = await serve({ args: [], env: { GODRA_EGG_BONJOUR: '1' } });
  try { assert.equal(a.info.bonjour.advertised, true); assert.equal(recs().length, 1); } finally { await a.stop(); }
  resetLog();
  const b = await serve({ args: ['--bonjour'], env: { GODRA_EGG_BONJOUR: '0' } }); // フラグが勝つ
  try { assert.equal(b.info.bonjour.advertised, true); } finally { await b.stop(); }
  resetLog();
  const c = await serve({ args: [], env: { GODRA_EGG_BONJOUR: '0' } });
  try { assert.equal(c.info.bonjour.advertised, false); assert.match(c.info.bonjour.reason, /GODRA_EGG_BONJOUR=0/); assert.equal(recs().length, 0); } finally { await c.stop(); }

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
    assert.match(a.info.bonjour.reason, new RegExp(`広告できません（${SVC} が見つかりません）`));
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
  for (const x of recs()) assert.equal(alive(x.pid), false);
});

// 終了の経路ごとに、子（偽の dns-sd）が止まること。記録した pid で確かめる
async function stopsOn(label, how) {
  reset();
  const s = await serve();
  const [rec] = recs();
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
    assert.equal(recs().length, 2);
    assert.equal(s.exited, null, 'serve は続いている');
  } finally { await s.stop(); }
  for (const x of recs()) assert.equal(alive(x.pid), false);
});

// ---------------------------------------------------------------- C: 複数のアドレスで同時に待ち受ける（--host a,b / --lan / --qr-host）

// このマシンの LAN のアドレス（プライベート IPv4）。無ければ、LAN を使うテストは skip
const lanIface = lanFromInterfaces(os.networkInterfaces());
const skipLan = lanIface ? false : 'このマシンに LAN のアドレス（プライベート IPv4）が無いため';
const LAN = lanIface?.host;
const sessionJson = (id) => { try { return JSON.parse(fs.readFileSync(path.join(state, 'sessions', id, 'session.json'), 'utf8')); } catch { return null; } };
const urlFor = (host, port) => `ws://${net.isIPv6(host) ? `[${host}]` : host}:${port}`;

// 偽の Egg: hello → ready を送る。localAddress で、こちらの送信元のアドレスを決められる（同じ相手（IP）として、別のリスナーにつなぐため）
function eggClient(url, token, { localAddress } = {}) {
  const ws = new WebSocket(url, { localAddress });
  const c = { ws, code: null, closed: null };
  c.closed = new Promise((resolve) => { ws.on('close', (code) => { c.code = code; resolve(code); }); ws.on('error', () => {}); });
  ws.on('open', () => {
    ws.send(JSON.stringify({ ev: 'hello', token, proto: 1, godot: '4.7-fake', headless: false }));
    ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
  });
  return c;
}
async function connectEgg(url, token, opts) {
  const c = eggClient(url, token, opts);
  await Promise.race([new Promise((res) => c.ws.once('open', res)), c.closed, sleep(scaled(5000))]);
  return c;
}
// 間違ったトークンで 1 回つないで、閉じられたコードを返す
async function wrongOnce(url, opts) {
  const c = eggClient(url, 'wrong-token-'.repeat(4), opts);
  return Promise.race([c.closed, sleep(scaled(5000)).then(() => 'timeout')]);
}
// 生の TCP を開けておく（hello を送らない = 認証前の枠を 1 つ使う）
async function rawHold(port, host, { localAddress } = {}) {
  const sock = net.connect({ port, host, localAddress });
  sock.on('error', () => {});
  const r = { sock, closed: false };
  sock.on('close', () => { r.closed = true; });
  await Promise.race([new Promise((res) => sock.once('connect', res)), new Promise((res) => sock.once('close', res))]);
  return r;
}
// 同時に開いた接続のうち、サーバーに断られた（閉じられた）数。
// 2 つのリスナー（別のアドレス）にまたがる接続は、サーバーが処理する順序が決まっていない（クライアントの connect の完了は、サーバーの枠の計上より先に終わる）。
// 負荷が高いと、あとから張った接続が先に数えられて、先に張った接続のほうが断られることがある。なので「どれが断られるか」ではなく「いくつ断られるか」を見る。
// 断られた数が expected に達するまで待ち（条件を待つ形。上限 5 秒より前に戻る）、そのあと少し待って、それ以上は断られないことも確かめる（認証前の 5 秒の期限より短い）
async function closedCount(conns, expected) {
  await until(() => conns.filter((c) => c.closed).length >= expected, { ms: 4000, step: 20, what: `${expected} 本が断られること` }).catch(() => {});
  await sleep(scaled(300));
  return conns.filter((c) => c.closed).length;
}
// 枠が戻るのを待つ: 持っていた接続を destroy しても、サーバーが close を処理して枠を戻すまでは、新しい接続は断られる（hello の前に閉じられる）。
// 認証に進めた（4401 が返った）ら、枠は戻っている。断られた分は、認証の失敗に数えない（枠の拒否は limiter.fail を呼ばない）ので、数は変わらない
const waitSlotBack = (url, opts) => until(async () => (await wrongOnce(url, opts)) === 4401, { ms: 15_000, step: 50, what: '枠が戻ること' });

test('parseHostList / classifyHost / lanFromInterfaces: カンマ区切りの --host、アドレスの種類、LAN の選び方', () => {
  assert.deepEqual(parseHostList('127.0.0.1'), ['127.0.0.1']);
  assert.deepEqual(parseHostList('100.64.0.1, 192.168.0.5 ,100.64.0.1'), ['100.64.0.1', '192.168.0.5'], '空白を除き、同じものは 1 つ');
  for (const bad of ['', ',', '127.0.0.1,', ',127.0.0.1', '127.0.0.1,,::1', 'a b', '127.0.0.1;::1']) assert.throws(() => parseHostList(bad), (e) => e.code === 'USAGE', JSON.stringify(bad));
  assert.throws(() => parseHostList(Array.from({ length: MAX_LISTENERS + 1 }, (_, i) => `10.0.0.${i + 1}`).join(',')), (e) => e.code === 'USAGE' && /つまで/.test(e.message));
  const kinds = { '100.101.102.103': 'tailscale', '192.168.1.2': 'lan', '10.0.0.1': 'lan', '127.0.0.1': 'loopback', '::1': 'loopback', '0.0.0.0': 'any', '::': 'any', '8.8.8.8': 'other', 'mac.example.com': 'other', localhost: 'loopback' };
  for (const [h, k] of Object.entries(kinds)) assert.equal(classifyHost(h), k, h);
  const ifs = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    utun4: [{ address: '100.88.0.1', family: 'IPv4', internal: false }],
    en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
    en5: [{ address: '10.1.2.3', family: 'IPv4', internal: false }],
    bridge0: [{ address: '169.254.9.9', family: 'IPv4', internal: false }],
  };
  assert.equal(lanFromInterfaces(ifs, undefined).host, '192.168.1.20', '複数あれば、最初の 1 つ（プライベート IPv4 だけ。169.254 と IPv6 と Tailscale は除く）');
  assert.equal(lanFromInterfaces(ifs, '10.1.2.3').host, '10.1.2.3', '既定の経路のものを優先');
  assert.equal(lanFromInterfaces(ifs, '8.8.8.8').host, '192.168.1.20', '既定の経路が一覧に無ければ最初の 1 つ');
  assert.equal(lanFromInterfaces({ lo0: ifs.lo0, utun4: ifs.utun4, bridge0: ifs.bridge0 }, undefined), null);
});

test('pickHosts: 既定は LAN を足さない（Tailscale だけ。無ければ 127.0.0.1）。--lan で LAN を足す。--host a,b は複数。LAN が無ければ USAGE', async () => {
  const ifs = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    utun4: [{ address: '100.88.0.1', family: 'IPv4', internal: false }],
    en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
  };
  const noTs = { lo0: ifs.lo0, en0: ifs.en0 };
  const none = () => { throw new Error('tailscale がない'); };
  const hostsOf = (r) => r.listeners.map((l) => `${l.host}/${l.kind}`);
  assert.deepEqual(hostsOf(await pickHosts({ interfaces: ifs, tailscaleRun: none })), ['100.88.0.1/tailscale'], '既定: LAN があっても足さない');
  const fallback = await pickHosts({ interfaces: noTs, tailscaleRun: none });
  assert.deepEqual(hostsOf(fallback), ['127.0.0.1/loopback']);
  assert.match(fallback.notice, /Tailscale が見つからない/);
  const both = await pickHosts({ interfaces: ifs, tailscaleRun: none, lan: true, defaultAddress: '192.168.1.20' });
  assert.deepEqual(hostsOf(both), ['100.88.0.1/tailscale', '192.168.1.20/lan']);
  assert.equal(both.listeners[1].source, 'lan');
  const lanOnly = await pickHosts({ interfaces: noTs, tailscaleRun: none, lan: true, defaultAddress: null });
  assert.deepEqual(hostsOf(lanOnly), ['192.168.1.20/lan'], 'Tailscale が無ければ LAN だけ（127.0.0.1 には戻さない）');
  assert.match(lanOnly.notice, /LAN のアドレス（192\.168\.1\.20）だけで待ち受けます/);
  assert.deepEqual(hostsOf(await pickHosts({ host: '100.64.0.9,192.168.5.5', interfaces: ifs, tailscaleRun: none })), ['100.64.0.9/tailscale', '192.168.5.5/lan']);
  assert.deepEqual(hostsOf(await pickHosts({ host: '127.0.0.1', lan: true, interfaces: ifs, tailscaleRun: none, defaultAddress: null })), ['127.0.0.1/loopback', '192.168.1.20/lan']);
  assert.deepEqual(hostsOf(await pickHosts({ host: '192.168.1.20', lan: true, interfaces: ifs, tailscaleRun: none, defaultAddress: null })), ['192.168.1.20/lan'], '同じアドレスは 2 つにしない');
  await assert.rejects(pickHosts({ interfaces: { lo0: ifs.lo0 }, tailscaleRun: none, lan: true, defaultAddress: null }), (e) => e.code === 'USAGE' && /LAN のアドレス/.test(e.message));
});

test('pickQrHost: 既定は Tailscale、無ければ LAN、無ければ先頭。--qr-host tailscale|lan|<待ち受けているアドレス>。待ち受けていないものは USAGE', () => {
  const L = (host) => ({ host, kind: classifyHost(host) });
  const ts = L('100.88.0.1'); const lan = L('192.168.1.2'); const lo = L('127.0.0.1');
  assert.equal(pickQrHost([lo, lan, ts]), ts);
  assert.equal(pickQrHost([lo, lan]), lan);
  assert.equal(pickQrHost([lo]), lo);
  assert.equal(pickQrHost([ts, lan], 'lan'), lan);
  assert.equal(pickQrHost([ts, lan], 'tailscale'), ts);
  assert.equal(pickQrHost([ts, lan], '192.168.1.2'), lan);
  assert.equal(pickQrHost([ts, lo], 'loopback'), lo);
  assert.throws(() => pickQrHost([ts], 'lan'), (e) => e.code === 'USAGE' && /--lan/.test(e.hint));
  assert.throws(() => pickQrHost([lan], 'tailscale'), (e) => e.code === 'USAGE');
  assert.throws(() => pickQrHost([ts], '192.168.9.9'), (e) => e.code === 'USAGE' && /待ち受けていません/.test(e.message));
  assert.throws(() => pickQrHost([ts], 'not a host'), (e) => e.code === 'USAGE');
});

test('bannerLines: 待ち受けが複数なら、先頭に種類を添え、残りを並べる（1 つなら、これまでどおり）', () => {
  const base = { token: undefined, tokenSource: 'saved', tokenFile: '/x/egg-token', sessionId: 'abcd1234', name: 'egg-1', notices: [] };
  const one = bannerLines({ ...base, url: 'ws://127.0.0.1:1' });
  assert.ok(one.includes('  接続先:   ws://127.0.0.1:1'));
  const two = bannerLines({ ...base, url: 'ws://100.1.1.1:1', kind: 'tailscale', extraUrls: [{ url: 'ws://192.168.0.2:1', kind: 'lan' }] });
  assert.ok(two.includes('  接続先:   ws://100.1.1.1:1（Tailscale。QR / .godraegg はこちら）'));
  assert.ok(two.includes('            ws://192.168.0.2:1（LAN）'));
});

test('egg serve --host 127.0.0.1,::1: 2 つのアドレスで同じポートを待ち受け、どちらからも認証できる。--json の listen と session の listeners。接続の置き換えは共有', { timeout: 90_000 }, async () => {
  reset();
  const s = await serve({ host: null, args: ['--host', '127.0.0.1,::1', '--no-bonjour'] });
  try {
    const port = s.port;
    assert.deepEqual(s.info.listen, [{ host: '127.0.0.1', port, kind: 'loopback' }, { host: '::1', port, kind: 'loopback' }]);
    assert.equal(s.info.host, '127.0.0.1', '互換: host / url は先頭');
    assert.equal(s.info.url, `ws://127.0.0.1:${port}`);
    assert.match(s.info.pairUri, new RegExp(`^godra-egg://pair\\?host=127\\.0\\.0\\.1%3A${port}&token=`), 'URI の形は変えない（host= は 1 つ）');
    const j = sessionJson(s.id);
    assert.deepEqual(j.listen, { host: '127.0.0.1', port }, '互換: listen は先頭の単数');
    assert.deepEqual(j.listeners, [{ host: '127.0.0.1', port, kind: 'loopback' }, { host: '::1', port, kind: 'loopback' }]);
    // どちらからも認証できて、via が接続の経路のアドレスになる。push のホストもそれに合う
    const a = await connectEgg(urlFor('127.0.0.1', port), s.token);
    await until(() => sessionJson(s.id)?.status === 'ready' && sessionJson(s.id)?.via === '127.0.0.1', { what: 'IPv4 で ready' });
    assert.equal(pushHostOf(listSessions().find((x) => x.id === s.id)), '127.0.0.1');
    // 別のリスナーから認証が通ると、古い接続は置き換えられる（接続の 1 本の枠は共有）
    const b = await connectEgg(urlFor('::1', port), s.token);
    await until(() => sessionJson(s.id)?.via === '::1' && sessionJson(s.id)?.status === 'ready', { what: 'IPv6 に置き換わる' });
    assert.notEqual(await Promise.race([a.closed, sleep(5000).then(() => 'still open')]), 'still open', '古い接続は閉じられる');
    assert.equal(pushHostOf(listSessions().find((x) => x.id === s.id)), '::1', '端末がつないでいる経路に合わせる');
    // 切れたら via は消え、push のホストは先頭に戻る
    b.ws.close();
    await until(() => sessionJson(s.id)?.status === 'waiting' && sessionJson(s.id)?.via === null, { what: '切断' });
    assert.equal(pushHostOf(listSessions().find((x) => x.id === s.id)), '127.0.0.1');
    // 間違ったトークンは、どちらのリスナーでも 4401
    assert.equal(await wrongOnce(urlFor('127.0.0.1', port)), 4401);
    assert.equal(await wrongOnce(urlFor('::1', port)), 4401);
    // godra stop で、どちらのポートも閉じる
    await s.stop();
    for (const h of ['127.0.0.1', '::1']) {
      const r = await rawHold(port, h);
      assert.equal(r.closed || r.sock.destroyed, true, `${h} は閉じた`);
      r.sock.destroy();
    }
  } finally { await s.stop(); }
});

test('pushHostOf: 待ち受けが 1 つなら listen の host（これまでどおり）。複数で via が分からなければ先頭', () => {
  assert.equal(pushHostOf({ id: 'nope', listen: { host: '100.1.1.1', port: 1 } }), '100.1.1.1');
  assert.equal(pushHostOf({ id: 'nope', listen: { host: '100.1.1.1', port: 1 }, listeners: [{ host: '100.1.1.1' }, { host: '192.168.0.2' }] }), '100.1.1.1');
  assert.equal(pushHostOf({ id: 'nope' }), undefined);
});

test('認証前の接続の枠（全体 16）は、アドレスをまたいで共有する', { timeout: 60_000 }, async () => {
  reset();
  const s = await serve({ host: null, args: ['--host', '127.0.0.1,::1', '--no-bonjour'], env: { GODRA_EGG_MAX_PRE_AUTH_PER_IP: '64' } });
  const held = [];
  try {
    for (let i = 0; i < 8; i++) held.push(await rawHold(s.port, '127.0.0.1'));
    for (let i = 0; i < 8; i++) held.push(await rawHold(s.port, '::1'));
    assert.equal(held.filter((h) => h.closed).length, 0, '16 本までは通る');
    // 17 本目と 18 本目（IPv6 側と IPv4 側）。サーバーが数える順序は決まっていないので、どれが断られるかは見ない
    held.push(await rawHold(s.port, '::1'));
    held.push(await rawHold(s.port, '127.0.0.1'));
    assert.equal(await closedCount(held, 2), 2, '全体で 16 本まで: 18 本のうち、ちょうど 2 本が（アドレスをまたいで）断られる');
    for (const h of held) h.sock.destroy();
    // 枠が戻れば、また通る（認証に進める。固定の sleep ではなく、戻るまで待つ）
    await waitSlotBack(urlFor('::1', s.port));
    const z = await rawHold(s.port, '::1');
    await sleep(scaled(300));
    assert.equal(z.closed, false);
    z.sock.destroy();
  } finally { for (const h of held) h.sock.destroy(); await s.stop(); }
});

test('LAN のアドレスと 127.0.0.1 の両方: 同じ相手（IP）の枠と、認証の失敗の回数は、リスナーをまたいで共有する', { skip: skipLan, timeout: 90_000 }, async () => {
  reset();
  const s = await serve({ host: null, args: ['--host', `127.0.0.1,${LAN}`, '--no-bonjour'] });
  const held = [];
  try {
    const A = ['127.0.0.1', s.port]; const B = [LAN, s.port];
    const from = { localAddress: '127.0.0.1' }; // どちらのリスナーにも、同じ送信元（= 同じ相手）でつなぐ
    // 1) 同じ相手の認証前の枠（4 本）: 一方で 3 本・他方で 1 本使うと、どちらの 5 本目も断られる
    for (let i = 0; i < 3; i++) held.push(await rawHold(A[1], A[0], from));
    held.push(await rawHold(B[1], B[0], from));
    assert.equal(held.filter((h) => h.closed).length, 0, '4 本までは通る');
    // 5 本目と 6 本目（LAN 側と 127.0.0.1 側）。サーバーが数える順序は、リスナーをまたぐと決まっていない（負荷が高いと、先に張った LAN 側の 4 本目が断られることがある）ので、どれが断られるかは見ない。
    // リスナーごとに数えていれば、どちらも通って 6 本が残る。共有なら、ちょうど 2 本が断られる
    held.push(await rawHold(B[1], B[0], from));
    held.push(await rawHold(A[1], A[0], from));
    assert.equal(await closedCount(held, 2), 2, '同じ相手（IP）の枠は 4 本まで: 6 本のうち、ちょうど 2 本が（リスナーをまたいで）断られる');
    for (const h of held) h.sock.destroy();
    held.length = 0;
    // 2) 認証の失敗: 10 回（一方で 5、他方で 5）で、その相手は両方のリスナーで 4429（拒否中）になる
    const urlA = urlFor(...A); const urlB = urlFor(...B);
    await waitSlotBack(urlA, from); // 枠が戻るまで待つ（これが 1 回目の失敗。断られた分は数えない）。固定の sleep だと、負荷で枠が戻る前に始まって、1006 で落ちた
    for (let i = 0; i < 4; i++) assert.equal(await wrongOnce(urlA, from), 4401);
    for (let i = 0; i < 5; i++) assert.equal(await wrongOnce(urlB, from), 4401);
    assert.equal(await wrongOnce(urlA, from), 4429, '一方（127.0.0.1 側）でも拒否中');
    assert.equal(await wrongOnce(urlB, from), 4429, '他方（LAN 側）でも拒否中');
    const good = await connectEgg(urlB, s.token, from);
    assert.equal(await Promise.race([good.closed, sleep(scaled(3000)).then(() => 'open')]), 4429, '正しいトークンでも、拒否中は通らない');
  } finally { for (const h of held) h.sock.destroy(); await s.stop(); }
});

test('--lan: 既定の待ち受けに LAN を足す。警告を 1 行出す。Tailscale が無ければ LAN だけ。--lan なしでは LAN で待ち受けない', { skip: skipLan, timeout: 90_000 }, async () => {
  reset();
  const plain = await serve({ host: null, args: ['--host', '127.0.0.1', '--no-bonjour'] });
  try {
    assert.deepEqual(plain.info.listen.map((l) => l.kind), ['loopback']);
    const r = await rawHold(plain.port, LAN);
    assert.equal(r.closed || r.sock.destroyed, true, 'LAN のアドレスには、つながらない');
    r.sock.destroy();
    assert.ok(!plain.info.warnings.some((w) => /LAN の接続では、トークンは送られませんが/.test(w)));
  } finally { await plain.stop(); }

  const s = await serve({ host: null, args: ['--host', '127.0.0.1', '--lan', '--no-bonjour', '--legacy-auth'] }); // proto 1 の偽の Egg を LAN で受けるために --legacy-auth
  try {
    assert.deepEqual(s.info.listen.map((l) => `${l.host}/${l.kind}`).sort(), [`${LAN}/lan`, '127.0.0.1/loopback'].sort());
    assert.equal(s.info.host, LAN, 'QR の host は、Tailscale が無ければ LAN（loopback より優先）');
    assert.equal(s.info.url, `ws://${LAN}:${s.port}`);
    assert.ok(s.info.warnings.includes(`LAN の接続では、トークンは送られませんが、通信の内容は暗号化されません。信頼できる Wi-Fi でだけ使ってください（${LAN}）`), s.info.warnings.join('\n'));
    assert.match(s.info.pairUri, new RegExp(`host=${LAN.replace(/\./g, '\\.')}%3A${s.port}&`));
    assert.equal(sessionJson(s.id).listen.host, LAN, '互換の listen は QR のアドレス');
    const c = await connectEgg(urlFor(LAN, s.port), s.token);
    await until(() => sessionJson(s.id)?.via === LAN && sessionJson(s.id)?.status === 'ready', { what: 'LAN の via' });
    assert.equal(pushHostOf(listSessions().find((x) => x.id === s.id)), LAN);
    c.ws.close();
  } finally { await s.stop(); }

  const e = await serve({ host: null, args: ['--host', '127.0.0.1', '--no-bonjour'], env: { GODRA_EGG_LAN: '1' } });
  try { assert.ok(e.info.listen.some((l) => l.kind === 'lan')); } finally { await e.stop(); }
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ egg: { lan: true } }));
  const f = await serve({ host: null, args: ['--host', '127.0.0.1', '--no-bonjour'] });
  try { assert.ok(f.info.listen.some((l) => l.kind === 'lan')); } finally { await f.stop(); fs.rmSync(path.join(state, 'config.json')); }
});

test('egg.lan は godra.toml からは変えられない（このマシン全体の設定）', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(root, 'proj-'));
  fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n');
  fs.writeFileSync(path.join(dir, 'godra.toml'), '[egg]\nlan = true\n');
  const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--json'], { cwd: dir, env: { ...baseEnv } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), 15_000);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
  assert.notEqual(r.code, 0);
  assert.match(`${r.out}${r.err}`, /egg\.lan は、このマシン全体の設定なので、godra\.toml には書けません/);
});

test('--qr-host: QR / .godraegg に入れるアドレスを、待ち受けているものから選ぶ。待ち受けていないものは USAGE。egg pair --file も同じ', { timeout: 90_000 }, async () => {
  reset();
  const s = await serve({ host: null, args: ['--host', '127.0.0.1,::1', '--qr-host', '::1', '--no-bonjour', '--pair-file'] });
  try {
    assert.equal(s.info.host, '::1');
    assert.equal(s.info.url, `ws://[::1]:${s.port}`);
    assert.match(s.info.pairUri, new RegExp(`host=%5B%3A%3A1%5D%3A${s.port}&`));
    assert.deepEqual(s.info.listen.map((l) => l.host), ['::1', '127.0.0.1'], '先頭は QR のアドレス');
    assert.ok(fs.readFileSync(s.info.pairFile, 'utf8').includes(`host=%5B%3A%3A1%5D%3A${s.port}`), '.godraegg も同じアドレス');
    const out = fs.mkdtempSync(path.join(root, 'pair-'));
    const p1 = await godra(['egg', 'pair', '--file', '--out', out, '-s', s.id, '--qr-host', '127.0.0.1', '--json']);
    assert.equal(p1.code, 0, p1.err);
    assert.equal(JSON.parse(p1.out).result.host, '127.0.0.1');
    const p2 = await godra(['egg', 'pair', '--file', '--out', out, '--force', '-s', s.id, '--json']);
    assert.equal(JSON.parse(p2.out).result.host, '::1', '既定は session の先頭（QR のアドレス）');
    const p3 = await godra(['egg', 'pair', '--file', '--out', out, '--force', '-s', s.id, '--qr-host', 'lan']);
    assert.equal(p3.code, 2);
    const p4 = await godra(['egg', 'pair', '--file', '--out', out, '--force', '-s', s.id, '--host', '127.0.0.1', '--qr-host', 'lan']);
    assert.equal(p4.code, 2, '--host と --qr-host は併用できない');
  } finally { await s.stop(); }
  const bad = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--qr-host', 'lan', '--json']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--qr-host lan/);
  const bad2 = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--qr-host', '10.9.9.9', '--json']);
  assert.equal(bad2.code, 2);
  const empty = await godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1,', '--json']);
  assert.equal(empty.code, 2, '空の要素');
});

test('Bonjour は、LAN のアドレスで待ち受けているとき、既定で広告する（--lan で LAN を足せば、127.0.0.1 と一緒でも）。LAN が無ければ広告しない', { skip: skipLan, timeout: 90_000 }, async () => {
  reset();
  const s = await serve({ host: null, args: ['--host', '127.0.0.1', '--lan'] });
  try {
    assert.equal(s.info.bonjour.advertised, true, s.info.bonjour.reason);
    assert.equal(recs().length, 1);
    for (const part of ['_godra-egg._tcp', String(s.port)]) assert.ok(recs()[0].argv.includes(part), `${part} が引数にある`);
    assert.ok(!s.info.warnings.some((w) => /届きません/.test(w)), 'LAN があるので、「届きません」の注意は出ない');
  } finally { await s.stop(); }
  resetLog();
  const t = await serve({ host: null, args: ['--host', '127.0.0.1,::1'] });
  try { assert.equal(t.info.bonjour.advertised, false); assert.equal(recs().length, 0); } finally { await t.stop(); }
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
