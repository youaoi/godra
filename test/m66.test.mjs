// M66: 外部監査（0.6.0 のあとの viewer / inline shot / 複数経路 QR）の指摘 11 件の修正
//  S1 drag の steps と、押しっぱなし・展開後のイベントの上限／S2 入力の警告は固定の文／C1 ctl の接続の確立にも期限／C2 アイドルの接続を閉じて枠を空ける／
//  C3 shot.gd: 画像が無い・node / path が null（実 Godot の窓つき。GODRA_SKIP_GUI=1 で飛ばす）／C4 TOO_LARGE を返す・ブリッジが大きすぎる応答に小さなエラーを返す（実 Godot の headless）／
//  C5 QR の注意文と host の重複（大文字小文字）／S3 parsePairUri の長さと余計な要素／P1 ブランチは非同期（遅い git でイベントループを止めない）／
//  P2 送信バッファの上限（読まない閲覧者に、積み上げない。ハード上限で切る）／M1 docs の食い違い。
// 本物の ~/.local/state/godra は使わない（GODRA_HOME は一時フォルダ）。
import { findGodot } from '../src/core/godot.js';
import { test as rawTest, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createCtlClients, HARD_BUFFERED_BYTES, MAX_BUFFERED_BYTES, MAX_DRAG_STEPS, MAX_EXPANDED_EVENTS, MAX_LINKS, MAX_SHOTS_PER_VIEWER } from '../src/supervisor/viewer.js';
import { MAX_PAIR_HOSTS, pairQrFallbacks, pairUri, pickPairHosts } from '../src/core/egg-serve.js';
import { MAX_BYTES, parsePairUri } from '../src/core/egg-pairfile.js';
import { acquireGate, scaled } from './helpers/gate.mjs';
import { makeKit, sleep, until } from './fixtures/viewer/kit.mjs';

await acquireGate();

const kit = makeKit('m66');
const { root, serve, authed, startFakeSession, godra } = kit;
after(() => kit.cleanup());

const skipGui = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;
const STALL_PRELOAD = path.resolve('test/fixtures/viewer/stall-connect.mjs');
let GODOT = null; // 窓つきの C3 だけが直接起動する。見つからなければ、そのテストは落ちる前に findGodot が投げる
const godotBin = () => (GODOT ??= findGodot());

const shared = {};
const getServe = (kind, extra = {}) => {
  shared[kind] ??= serve({ args: [kind === 'rw' ? '--viewer-control' : '--viewer'], env: { GODRA_EGG_MAX_VIEWERS: '8', ...extra } });
  return shared[kind];
};
const open = [];
const test = (name, opts, fn) => rawTest(name, opts, async (t) => {
  try { await fn(t); } finally {
    const mine = open.splice(0);
    for (const v of mine) v.close();
    await Promise.all(mine.map((v) => v.closed));
  }
});
async function viewer(kind, extra) {
  const s = await getServe(kind, extra);
  const v = await authed(s.url, s.token);
  open.push(v);
  return { s, v };
}
const code = (r) => (r.ok ? 'ok' : r.error.code);
const SHOT = { format: 'jpeg', data: Buffer.from('fake-jpeg-bytes').toString('base64'), width: 320, height: 180, view: { x: 0, y: 0, width: 1280, height: 720 }, drawn: 1, frozen: false };
const gui = (opts = {}) => startFakeSession({ mode: 'gui', respond: (r) => (r.cmd === 'shot' ? SHOT : r.cmd === 'input' ? { queued: r.args.events.length, frozen: false, warnings: [] } : {}), ...opts });
const click = (x = 10, y = 20, extra = {}) => ({ kind: 'click', x, y, ...extra });
const drag = (extra = {}) => ({ kind: 'drag', x: 1, y: 2, x2: 30, y2: 40, ...extra });

// ---------------------------------------------------------------- S1: 押しっぱなしと展開後のイベントの上限

test('S1: drag の steps は 60 まで。at + steps + hold は 600 フレームまで。1 回の input の展開後は 256 個まで（超えたら USAGE。ctl には送らない）', { timeout: 90_000 }, async () => {
  assert.equal(MAX_DRAG_STEPS, 60);
  assert.equal(MAX_EXPANDED_EVENTS, 256);
  const f = await gui();
  const { v } = await viewer('rw');
  const bad = [
    ['steps 61', [drag({ steps: 61 })]],
    ['steps 1000（normalizeEvent の上限）', [drag({ steps: 1000 })]],
    ['steps 60 + hold 601 フレーム（hold 単独の上限でも断られる）', [drag({ steps: 60, hold: 601 })]],
    ['steps 60 + hold 541（合計 601）', [drag({ steps: 60, hold: 541 })]],
    ['steps 60 + hold 600（合計 660。個別の上限は通る）', [drag({ steps: 60, hold: 600 })]],
    ['at 300 + steps 60 + hold 300（合計 660）', [drag({ at: 300, steps: 60, hold: 300 })]],
    ['at 10 秒 + hold 1（合計 601）', [click(1, 2, { at: '10s', hold: 1 })]],
    ['at 5 秒 + hold 5.5 秒（時間でも、合計を見る）', [click(1, 2, { at: '5s', hold: '5500ms' })]],
    ['drag が 5 つ（steps 60 × 5 = 展開後 315 個）', Array.from({ length: 5 }, () => drag({ steps: 60 }))],
    ['drag 32 件（steps 60。events の件数の上限の内側でも、展開後が 2016 個）', Array.from({ length: 32 }, () => drag({ steps: 60 }))],
    ['click 29 件 + drag（steps 60）3 つ（展開後 116 + 189 = 305 個）', [...Array.from({ length: 29 }, () => click()), drag({ steps: 60 }), drag({ steps: 60 }), drag({ steps: 60 })]],
  ];
  for (const [label, events] of bad) {
    const r = await v.request('input', { session: f.id, events });
    assert.equal(code(r), 'USAGE', `${label}: ${JSON.stringify(r)}`);
  }
  assert.equal(f.requests.length, 0, '断った要求は、ctl に送らない');
  // 上限ちょうどは通る
  const okCases = [
    ['steps 60 + hold 540（合計 600）', [drag({ steps: 60, hold: 540 })]],
    ['at 10 秒だけ（合計 600）', [click(1, 2, { at: '10s' })]],
    ['hold 600 フレームだけ', [click(1, 2, { hold: 600 })]],
    ['drag 4 つ（steps 60 × 4 = 展開後 252 個）', Array.from({ length: 4 }, () => drag({ steps: 60 }))],
    ['click 32 件（展開後 128 個以内）', Array.from({ length: 32 }, () => click())],
    ['drag（steps なし）32 件（既定の steps 5 → 8 個 × 32 = 256 個ちょうど）', Array.from({ length: 32 }, () => drag())],
  ];
  for (const [label, events] of okCases) {
    const r = await v.request('input', { session: f.id, events });
    assert.equal(code(r), 'ok', `${label}: ${JSON.stringify(r)}`);
  }
  assert.equal(f.requests.length, okCases.length);
  await f.stop();
});

// ---------------------------------------------------------------- S2: 警告は固定の文

test('S2: input の warnings は、対象のブリッジが返した文字列をそのまま返さない（既知の型だけ固定の文。パス・座標・ユーザー名は出ない。重複は 1 つ、最大 8 つ）', { timeout: 60_000 }, async () => {
  const leak = '/Users/someone/secret-game';
  const warnings = [
    'click 120,80 はウィンドウの外です（座標系=viewport。ウィンドウ 100x100、画面 100x100、画面→ウィンドウの倍率 1.0000）',
    'drag の終点 5,5 はウィンドウの外です（座標系=viewport。ウィンドウ 1x1、画面 1x1、画面→ウィンドウの倍率 1.0000）',
    `${leak}/Btn は disabled です（押しても反応しません）`,
    `token=abc ${leak}`, 5, null, { path: leak },
  ];
  const f = await startFakeSession({ mode: 'gui', respond: (r) => ({ queued: 1, frozen: false, warnings: r.args.events[0].x === 1 ? warnings : Array.from({ length: 50 }, (_, i) => `${leak}/n${i} は disabled です`) }) });
  const { v } = await viewer('rw');
  const r = await v.request('input', { session: f.id, events: [click(1, 2)] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.result.warnings, ['座標がウィンドウの外です', '入力に注意があります（詳しくは Mac の godra で確かめてください）'], '同じ型は 1 つにまとめる');
  assert.equal(JSON.stringify(r).includes('someone'), false);
  assert.equal(JSON.stringify(r).includes('abc'), false);
  const many = await v.request('input', { session: f.id, events: [click(2, 2)] });
  assert.deepEqual(many.result.warnings, ['入力に注意があります（詳しくは Mac の godra で確かめてください）'], '50 個でも 1 つ');
  const none = await startFakeSession({ mode: 'gui', respond: () => ({ queued: 1, frozen: false, warnings: 'not-an-array' }) });
  assert.deepEqual((await v.request('input', { session: none.id, events: [click()] })).result.warnings, []);
  await f.stop(); await none.stop();
});

// ---------------------------------------------------------------- C1: ctl の接続の確立にも期限

// 接続が確立しない相手（つながらないソケット）に差し替える。net.createConnection の差し替えは、finally で戻す
async function withStalledConnect(fn) {
  const real = net.createConnection;
  net.createConnection = () => new net.Socket(); // connect しない
  try { return await fn(); } finally { net.createConnection = real; }
}

test('C1（単体）: 接続が確立しない相手でも、timeoutMs で TIMEOUT になり、接続は捨てられる（待っているほかの要求も終わる）。次の要求は、また新しく張る', { timeout: 60_000 }, async () => {
  await withStalledConnect(async () => {
    const clients = createCtlClients();
    const t0 = Date.now();
    const a = clients.request('k', '/nowhere', 'x', {}, { timeoutMs: 300 }).catch((e) => e);
    const b = clients.request('k', '/nowhere', 'y', {}, { timeoutMs: 20_000 }).catch((e) => e); // 同じ接続で待つ 2 件めも、捨てられた接続の失敗で終わる
    const ra = await a;
    assert.equal(ra.code, 'TIMEOUT');
    assert.ok(Date.now() - t0 < scaled(5000), `期限（300ms）で終わる: ${Date.now() - t0}ms`);
    assert.equal(clients.size, 0, 'つながらない接続は、枠に残さない');
    assert.equal((await b).code, 'TIMEOUT');
    // 期限は「接続 + 応答」の合計。枠は戻っているので、また張れる
    const c = await clients.request('k2', '/nowhere', 'z', {}, { timeoutMs: 200 }).catch((e) => e);
    assert.equal(c.code, 'TIMEOUT');
    assert.equal(clients.size, 0);
    clients.close();
  });
});

test('C1（実 egg serve）: 対象の ctl に接続できないとき、shot / input は期限で TIMEOUT を返し、同時数・shot の実行中の印・接続の枠が戻る', { timeout: 120_000 }, async () => {
  const s = await serve({ args: ['--viewer-control'], env: { GODRA_EGG_MAX_VIEWERS: '4', NODE_OPTIONS: `--import ${STALL_PRELOAD}` } });
  const f = await startFakeSession({ id: 'stall0001', mode: 'gui', respond: (r) => (r.cmd === 'shot' ? SHOT : { queued: 1, frozen: false, warnings: [] }) });
  const ok = await gui();
  const v = await authed(s.url, s.token);
  open.push(v);
  const t0 = Date.now();
  const r1 = await v.request('input', { session: f.id, events: [click()] }, { timeout: 30_000 });
  assert.equal(code(r1), 'TIMEOUT', JSON.stringify(r1));
  assert.ok(Date.now() - t0 < scaled(20_000), `INPUT_TIMEOUT_MS（7 秒）の近くで終わる: ${Date.now() - t0}ms`);
  // shot の実行中の印（shotBusy）・閲覧者ごとの shot の数・全体の同時数が、戻っている: もう一度、BUSY でなく TIMEOUT になる
  const r2 = await v.request('shot', { session: f.id }, { timeout: 40_000 });
  assert.equal(code(r2), 'TIMEOUT', JSON.stringify(r2));
  const r3 = await v.request('shot', { session: f.id }, { timeout: 40_000 });
  assert.equal(code(r3), 'TIMEOUT', 'shotBusy が残っていない（BUSY にならない）');
  // ほかのセッションは、普通に使える
  assert.equal(code(await v.request('shot', { session: ok.id })), 'ok');
  assert.equal(code(await v.request('input', { session: ok.id, events: [click()] })), 'ok');
  await f.stop(); await ok.stop(); await s.stop();
});

// ---------------------------------------------------------------- C2: アイドルの接続を閉じて、枠を空ける

test('C2（単体）: 枠（16）がアイドルの接続で埋まっていても、新しい接続を張れる（最も古いアイドルを閉じる）。全部が使用中のときだけ BUSY', { timeout: 60_000 }, async () => {
  const f = await startFakeSession({ mode: 'gui', respond: (r) => (r.args?.stall ? undefined : { echo: r.cmd }) });
  const clients = createCtlClients();
  try {
    for (let i = 0; i < MAX_LINKS; i++) assert.deepEqual(await clients.request(`k${i}`, f.sock, 'x', {}, { timeoutMs: 5000 }), { echo: 'x' });
    assert.equal(clients.size, MAX_LINKS, 'アイドルの接続が 16 本');
    assert.equal(f.conns, MAX_LINKS);
    assert.deepEqual(await clients.request('new', f.sock, 'x', {}, { timeoutMs: 5000 }), { echo: 'x' }, '枠が埋まっていても張れる');
    assert.equal(clients.size, MAX_LINKS, '上限は超えない');
    assert.equal(f.conns, MAX_LINKS + 1);
    // 最も古い（k0）が閉じられた: k0 は、次の要求で張り直す。ほかの k1 は、つなぎっぱなしのまま（接続は増えない）
    await until(() => f.sockets.size === MAX_LINKS, { what: '古い接続が閉じる' });
    assert.deepEqual(await clients.request('k5', f.sock, 'x', {}, { timeoutMs: 5000 }), { echo: 'x' });
    assert.equal(f.conns, MAX_LINKS + 1, '使っていない k5 は、そのまま使われた（張り直していない）');
    assert.deepEqual(await clients.request('k0', f.sock, 'x', {}, { timeoutMs: 5000 }), { echo: 'x' });
    assert.equal(f.conns, MAX_LINKS + 2, '閉じられた k0 は、張り直した');
  } finally { clients.close(); }
  // 全部が使用中（応答待ち）なら、閉じずに BUSY
  const g = await startFakeSession({ mode: 'gui', respond: () => undefined });
  const many = createCtlClients();
  try {
    const held = Array.from({ length: MAX_LINKS }, (_, i) => many.request(`h${i}`, g.sock, 'x', {}, { timeoutMs: 5000 }).catch((e) => e));
    await until(() => many.size === MAX_LINKS && g.requests.length === MAX_LINKS, { what: '16 本が使用中' });
    await assert.rejects(many.request('extra', g.sock, 'x', {}, { timeoutMs: 1000 }), (e) => e.code === 'BUSY');
    assert.equal(many.size, MAX_LINKS, '使用中の接続は、閉じない');
    many.close();
    for (const r of await Promise.all(held)) assert.equal(r.code, 'NO_SESSION');
  } finally { many.close(); await g.stop(); await f.stop(); }
});

test('C2（実 egg serve）: 8 つの GUI セッションに shot / input をして 16 本がアイドルになっても、9 つめのセッションへつながる', { timeout: 120_000 }, async () => {
  const fakes = [];
  for (let i = 0; i < 9; i++) fakes.push(await gui());
  const { v } = await viewer('rw');
  for (const f of fakes.slice(0, 8)) {
    assert.equal(code(await v.request('shot', { session: f.id })), 'ok');
    assert.equal(code(await v.request('input', { session: f.id, events: [click()] })), 'ok');
  }
  const last = fakes[8];
  assert.equal(code(await v.request('shot', { session: last.id })), 'ok', '17 本めも、アイドルを閉じて張れる（BUSY にならない）');
  assert.equal(code(await v.request('input', { session: last.id, events: [click()] })), 'ok');
  for (const f of fakes) await f.stop();
});

// ---------------------------------------------------------------- C4(1): TOO_LARGE

test('C4(1): ブリッジの TOO_LARGE は閲覧者にも TOO_LARGE（固定の文）。ENCODE_FAILED は SHOT_FAILED。ほかの未知のコードは ERROR のまま', { timeout: 60_000 }, async () => {
  const leak = '/Users/someone/game.png';
  const errors = { toolarge: { code: 'TOO_LARGE', message: `画像が大きすぎます（${leak}）`, hint: leak }, encode: { code: 'ENCODE_FAILED', message: leak }, odd: { code: 'SAVE_FAILED', message: leak } };
  let mode = 'toolarge';
  const f = await startFakeSession({ mode: 'gui', respond: () => ({ error: errors[mode] }) });
  const { v } = await viewer('ro');
  const r = await v.request('shot', { session: f.id });
  assert.equal(code(r), 'TOO_LARGE');
  assert.match(r.error.message, /大きすぎ/);
  assert.match(r.error.message, /maxWidth/);
  assert.match(r.error.message, /jpeg/);
  assert.equal(JSON.stringify(r).includes('someone'), false);
  mode = 'encode';
  const e = await v.request('shot', { session: f.id });
  assert.equal(code(e), 'SHOT_FAILED');
  assert.equal(JSON.stringify(e).includes('someone'), false);
  mode = 'odd';
  assert.equal(code(await v.request('shot', { session: f.id })), 'ERROR');
  await f.stop();
});

// ---------------------------------------------------------------- P1: ブランチは非同期

test('P1: 遅い git でも、sessions の応答は git を待たず（500ms まで）、イベントループを止めない（別の閲覧者の ping が遅れない）。git は重ねて起動しない', { timeout: 120_000 }, async () => {
  const realGit = execFileSync('/usr/bin/env', ['which', 'git'], { encoding: 'utf8' }).trim();
  const bin = path.join(root, 'fakebin');
  fs.mkdirSync(bin, { recursive: true });
  const gitLog = path.join(root, 'git-calls.log');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *symbolic-ref*) echo "$*" >> "${gitLog}"; exec sleep 8;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const s = await serve({ args: ['--viewer'], env: { GODRA_EGG_MAX_VIEWERS: '4', PATH: `${bin}:${process.env.PATH}` } });
  const fakes = [];
  for (let i = 0; i < 3; i++) fakes.push(await gui());
  const a = await authed(s.url, s.token);
  const b = await authed(s.url, s.token);
  open.push(a, b);
  // 2 本の接続が、つながっている状態で、a が sessions、b が ping（pong が返るまで）
  const pong = new Promise((resolve) => { b.ws.once('pong', () => resolve(Date.now())); });
  const t0 = Date.now();
  const sessionsP = a.request('sessions').then((r) => ({ r, at: Date.now() }));
  b.ws.ping();
  const [ps, pn] = await Promise.all([sessionsP, pong]);
  assert.equal(ps.r.ok, true, JSON.stringify(ps.r));
  assert.equal(ps.r.result.sessions.length, 3);
  assert.ok(ps.at - t0 < scaled(5000), `sessions は git（8 秒）を待たない: ${ps.at - t0}ms`);
  assert.ok(pn - t0 < scaled(3000), `ほかの閲覧者の ping が遅れない（イベントループが止まっていない）: ${pn - t0}ms`);
  for (const row of ps.r.result.sessions) assert.equal(row.branch, null, '取れていない分は null');
  // git は、プロジェクトごとに 1 回だけ（同時に来た sessions で重ねない）
  await a.request('sessions');
  await a.request('sessions');
  const calls = fs.readFileSync(gitLog, 'utf8').split('\n').filter((l) => l.includes(`${path.sep}project-`)); // egg serve 自身のプロジェクトへの git は、数えない
  assert.ok(calls.length <= 3, `git の起動は、プロジェクトごとに 1 回まで: ${calls.join(' / ')}`);
  assert.equal(calls.length, 3);
  for (const f of fakes) await f.stop();
  await s.stop();
});

// ---------------------------------------------------------------- P2: 送信バッファの上限

test('P2: 読まない閲覧者に、送信を積み上げない。shot は 1 人 1 件ずつ・溜まったら断る。ハード上限（32MiB）を超えたら切る。ほかの閲覧者は影響を受けない', { timeout: 180_000 }, async () => {
  assert.equal(MAX_SHOTS_PER_VIEWER, 1);
  assert.equal(MAX_BUFFERED_BYTES, 16 * 1024 * 1024);
  assert.equal(HARD_BUFFERED_BYTES, 32 * 1024 * 1024);
  const big = Buffer.alloc(9 * 1024 * 1024, 7).toString('base64'); // 9MiB の画像（base64 で 12MiB）
  const fakes = [];
  for (let i = 0; i < 4; i++) fakes.push(await startFakeSession({ mode: 'gui', respond: () => ({ ...SHOT, data: big }) }));
  const { s, v: slow } = await viewer('ro');
  const other = await authed(s.url, s.token);
  open.push(other);
  // 並列の shot は、1 人 1 件（ほかのセッション宛でも、2 件めは BUSY）
  const parallel = [slow.request('shot', { session: fakes[0].id }, { timeout: 60_000 }), slow.request('shot', { session: fakes[1].id }, { timeout: 60_000 })];
  assert.deepEqual((await Promise.all(parallel)).map(code).sort(), ['BUSY', 'ok']);
  const shotsSeen = () => fakes.map((f) => f.cmds('shot').length);
  const before = shotsSeen();
  // ここから、読まない（受信を止める。サーバーの送信が、カーネルのバッファのあとで溜まる）。画像を 1 枚ずつ頼む
  let received = 0;
  slow.ws._socket.on('data', (d) => { received += d.length; });
  slow.ws._socket.pause();
  for (let i = 0; i < 4; i++) {
    slow.ws.send(JSON.stringify({ id: 100 + i, cmd: 'shot', args: { session: fakes[i].id } }));
    await sleep(scaled(1500));
  }
  const after = shotsSeen();
  const asked = after.map((n, i) => n - before[i]);
  assert.equal(asked.reduce((a, b) => a + b, 0), 2, `溜まったら（16MiB 超）、あとの shot は対象に送らず断る: ${JSON.stringify(asked)}`);
  // 溜まっている間に、短い要求を大量に送る。応答（BUSY）は小さいが積み上がり、ハード上限で切られる
  const flood = JSON.stringify({ id: 1, cmd: 'sessions' });
  for (let batch = 0; batch < 90 && slow.ws.readyState === 1; batch++) {
    for (let i = 0; i < 2000; i++) slow.ws.send(flood);
    await sleep(20);
  }
  slow.ws._socket.resume(); // 読み始める。切られていれば、ここで close が来る
  await Promise.race([slow.closed, sleep(scaled(30_000))]);
  assert.notEqual(slow.code, null, 'ハード上限を超えた閲覧者は切られる');
  assert.ok(received < 40 * 1024 * 1024, `積み上がりは上限（32MiB）の内側: ${received} バイト`);
  // ほかの閲覧者と、egg serve 自体は、影響を受けない
  assert.equal(code(await other.request('sessions')), 'ok');
  assert.equal(code(await other.request('shot', { session: fakes[2].id }, { timeout: 60_000 })), 'ok');
  for (const f of fakes) await f.stop();
});

// ---------------------------------------------------------------- S3 / C5（単体）

const TOKEN = 'T'.repeat(32);
const base = (extra = '') => `godra-egg://pair?host=${encodeURIComponent('10.0.0.1:47600')}&token=${TOKEN}${extra}`;

test('S3: parsePairUri は 4096 バイトまで。ユーザー・パスワード・ポート・パス・フラグメントの付いた URI は拒否する（正規の形だけ受ける）', () => {
  assert.equal(MAX_BYTES, 4096);
  const ok = parsePairUri(base());
  assert.deepEqual(ok.hosts, [{ host: '10.0.0.1', port: 47600 }]);
  // 前後の空白・改行は、今までどおり許す（.godraegg を読む側が trim する）
  assert.deepEqual(parsePairUri(`  ${base()}\n`).hosts, ok.hosts);
  for (const [label, uri] of [
    ['user@', `godra-egg://user@pair?host=${encodeURIComponent('10.0.0.1:47600')}&token=${TOKEN}`],
    ['user:pass@', `godra-egg://user:pass@pair?host=${encodeURIComponent('10.0.0.1:47600')}&token=${TOKEN}`],
    ['ポート', `godra-egg://pair:9999?host=${encodeURIComponent('10.0.0.1:47600')}&token=${TOKEN}`],
    ['パス', `godra-egg://pair/extra?host=${encodeURIComponent('10.0.0.1:47600')}&token=${TOKEN}`],
    ['末尾のスラッシュ', `godra-egg://pair/?host=${encodeURIComponent('10.0.0.1:47600')}&token=${TOKEN}`],
    ['フラグメント', `${base()}#x`],
    ['全部', `godra-egg://user@pair:9999/extra?host=${encodeURIComponent('10.0.0.1:47600')}&token=${TOKEN}#x`],
  ]) {
    assert.throws(() => parsePairUri(uri), (e) => e.code === 'PAIR_URI_INVALID', label);
  }
  // 長さ: ちょうど 4096 バイトは通る。4097 は、中身を見る前に断る
  const pad = (n) => base(`&name=${'a'.repeat(n)}`);
  const room = MAX_BYTES - Buffer.byteLength(base('&name='), 'utf8');
  assert.equal(Buffer.byteLength(pad(room), 'utf8'), MAX_BYTES);
  assert.doesNotThrow(() => parsePairUri(pad(room)));
  assert.throws(() => parsePairUri(pad(room + 1)), (e) => e.code === 'PAIR_URI_INVALID' && /長すぎ/.test(e.message));
  // 無効な host= を大量に並べた URI も、長さで先に断る（走査しない）
  assert.throws(() => parsePairUri(base(`&host=x`.repeat(5000))), (e) => e.code === 'PAIR_URI_INVALID' && /長すぎ/.test(e.message));
  // 日本語は 3 バイト（文字数でなくバイト数で見る）
  assert.throws(() => parsePairUri(base(`&name=${encodeURIComponent('あ'.repeat(600))}`)), (e) => e.code === 'PAIR_URI_INVALID');
  assert.throws(() => parsePairUri(`${base()}&x=${'あ'.repeat(1400)}`), (e) => e.code === 'PAIR_URI_INVALID' && /長すぎ/.test(e.message));
});

test('C5: --no-pair-name（name なし）で id だけを外すときの注意文は ID（id）だけ。name も id も載せるときは両方。host の重複は大文字小文字を区別しない', () => {
  const id = 'a'.repeat(32);
  const common = { port: 47600, token: TOKEN };
  const noName = pairQrFallbacks({ ...common, hosts: ['100.64.0.1'], name: undefined, id });
  assert.equal(noName.length, 1, 'name を外す段は無い（同じ URI になるので省く）');
  assert.match(noName[0].note, /ID（id）/);
  assert.doesNotMatch(noName[0].note, /name/, 'name は載せていないので、載せませんでしたと言わない');
  assert.equal(noName[0].uri.includes('id='), false);
  const both = pairQrFallbacks({ ...common, hosts: ['100.64.0.1'], name: 'My Mac', id });
  assert.equal(both.length, 2);
  assert.match(both[0].note, /name/);
  assert.doesNotMatch(both[0].note, /ID（id）/);
  assert.match(both[1].note, /Mac の名前（name）と ID（id）/);
  // 経路を外す段にも、name が無いなら name と書かない
  const multi = pairQrFallbacks({ ...common, hosts: ['100.64.0.1', '192.168.1.5'], name: undefined, id });
  assert.equal(multi.length, 2);
  for (const step of multi) assert.doesNotMatch(step.note, /name/);
  assert.match(multi[1].note, /ID（id）・追加の経路（host）1 個/);
  // name だけ（id なし）
  const onlyName = pairQrFallbacks({ ...common, hosts: ['100.64.0.1'], name: 'My Mac' });
  assert.equal(onlyName.length, 1);
  assert.match(onlyName[0].note, /name/);

  // host の重複: pairUri・pairQrFallbacks・pickPairHosts は、大文字小文字を区別しない（parsePairUri と同じ）
  const u = pairUri({ ...common, hosts: ['FE80::1', 'fe80::1', 'Host.Example', 'host.example'] });
  assert.equal(new URL(u).searchParams.getAll('host').length, 2, u);
  assert.deepEqual(parsePairUri(u).hosts.map((h) => h.host), ['FE80::1', 'Host.Example']);
  const fb = pairQrFallbacks({ ...common, hosts: ['A.example', 'a.example', 'b.example'], id });
  assert.ok(fb.every((x) => new URL(x.uri).searchParams.getAll('host').length <= 2));
  const picked = pickPairHosts([{ host: '100.64.0.1', kind: 'tailscale' }, { host: 'LAN.local', kind: 'lan' }, { host: 'lan.LOCAL', kind: 'lan' }], undefined);
  assert.deepEqual(picked.map((l) => l.host), ['100.64.0.1', 'LAN.local']);
  assert.ok(MAX_PAIR_HOSTS >= 2);
  assert.equal(pickPairHosts([{ host: 'fe80::1', kind: 'lan' }, { host: 'FE80::1', kind: 'lan' }], undefined).length, 1);
});

// ---------------------------------------------------------------- M1: docs

test('M1: docs/features/egg.md と viewer.js の古い記述が残っていない（内部の分担メモ・QR の外す順・構文欄・input の結果の span・ctx.viewers の作り手）', () => {
  const egg = fs.readFileSync('docs/features/egg.md', 'utf8');
  assert.equal(/持ち主の担当/.test(egg), false, '並列開発の分担メモは、公開の文書に残さない');
  assert.equal(egg.includes('`name`、それでも入らなければ `id`'), false, 'QR の外す順の古い記述');
  assert.ok(egg.includes('`name` → `id` → 追加の `host`（後ろから 1 つずつ）の順に外した URI'), '外す順は name → id → 追加の host');
  assert.equal(/--qr-host tailscale\|lan\|<addr>\]/.test(egg), false, '構文欄に |all が要る');
  const syntax = egg.split('\n').filter((l) => /^godra egg (serve|pair)/.test(l) && l.includes('--qr-host'));
  assert.equal(syntax.length, 2);
  for (const l of syntax) assert.ok(l.includes('--qr-host tailscale|lan|<addr>|all'), l);
  assert.ok(syntax.find((l) => l.startsWith('godra egg pair')).includes('[--no-pair-name]'), 'egg pair の構文に --no-pair-name');
  const inputRow = egg.split('\n').find((l) => l.startsWith('| `input` |'));
  assert.ok(inputRow && /\bspan\b/.test(inputRow), 'input の結果の表に span');
  const viewer = fs.readFileSync('src/supervisor/viewer.js', 'utf8');
  assert.equal(viewer.includes('remote.js の setupRemote が作る'), false);
  assert.match(viewer, /bridge-link\.js の attachBridge/);
  // docs 全体にも（公開されないもの docs/dev は除く）、同じ古い記述が無い
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk('docs').filter((x) => x.endsWith('.md') && !x.includes(`${path.sep}dev${path.sep}`))) {
    const t = fs.readFileSync(f, 'utf8');
    assert.equal(/持ち主の担当/.test(t), false, f);
    assert.equal(/--qr-host tailscale\|lan\|<addr>\]/.test(t), false, f);
  }
});

// ---------------------------------------------------------------- C4(2): ブリッジが大きすぎる応答に、小さなエラーを返す（実 Godot）

test('C4(2): 送信バッファ（16MiB）を超える応答は、黙って落とさず TOO_LARGE で返す（呼び出し側が、タイムアウトまで待たされない）。そのあとも使える', { timeout: 240_000 }, async () => {
  const proj = path.join(root, 'big-proj');
  fs.cpSync(path.resolve('test/fixtures/shot-inline'), proj, { recursive: true });
  execFileSync('git', ['-C', proj, 'init', '-q', '-b', 'main']);
  const start = await godra(['start', '--json'], { cwd: proj, timeout: 120_000 });
  assert.equal(start.code, 0, start.err);
  const info = JSON.parse(start.out).result;
  try {
    const t0 = Date.now();
    const big = await godra(['exec', '"x".repeat(20000000)', '-s', info.id, '--json'], { cwd: proj, timeout: 60_000 });
    const text = big.err || big.out; // 失敗は stderr に JSON で出る
    const body = JSON.parse(text);
    assert.equal(body.ok, false, text.slice(0, 200));
    assert.equal(body.error.code, 'TOO_LARGE', text.slice(0, 300));
    assert.ok(Date.now() - t0 < scaled(9000), `exec の既定の待ち（10 秒）を使い切らない: ${Date.now() - t0}ms`);
    assert.ok(!text.includes(root), '絶対パスは入らない');
    // 小さな応答は、そのまま
    const small = JSON.parse((await godra(['exec', '1 + 1', '-s', info.id, '--json'], { cwd: proj })).out);
    assert.deepEqual(small, { ok: true, result: { value: 2 } });
    // 4MB（バッファの内側）は、今までどおり返る
    const mid = JSON.parse((await godra(['exec', '"x".repeat(4000000)', '-s', info.id, '--json'], { cwd: proj })).out);
    assert.equal(mid.result.value.length, 4000000);
  } finally {
    await godra(['stop', '-s', info.id]);
  }
});

// ---------------------------------------------------------------- C3: shot.gd（実 Godot の窓つき）

// shot.gd を、b の代わりの偽物で呼ぶ（SceneTree のスクリプト。窓は開く）: 画面の画像が null / 空のとき、応答が返る（ENCODE_FAILED）
test('C3: 画面の画像が取れない（texture が null・画像が空）とき、shot.gd は ENCODE_FAILED を返す（応答が返らなくならない）。node / path が null のときの扱い', { skip: skipGui, timeout: 180_000 }, async () => {
  const dir = path.join(root, 'c3');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n[application]\nconfig/name="c3"\n');
  const shotGd = path.resolve('bridge/lib/shot.gd');
  fs.writeFileSync(path.join(dir, 'run.gd'), `extends SceneTree
const Shot := preload("${shotGd}")

class Img extends RefCounted:
	var image
	func get_image():
		return image

class Port extends RefCounted:
	var tex
	func get_texture():
		return tex

class Bridge extends RefCounted:
	var tree: SceneTree
	var port := Port.new()
	var out := []
	func get_tree():
		return tree
	func get_viewport():
		return port
	func _send(msg):
		out.append(msg)
	func _err(id, code, message, hint := ""):
		out.append({"id": id, "ok": false, "error": {"code": code, "message": message}})

func _initialize():
	var b := Bridge.new()
	b.tree = self
	var results := {}
	# 1) texture が null
	b.port.tex = null
	await Shot.shot(b, 1, {"inline": true})
	results["null_texture"] = b.out.pop_back()
	# 2) 画像が null
	var t := Img.new()
	t.image = null
	b.port.tex = t
	await Shot.shot(b, 2, {"inline": true})
	results["null_image"] = b.out.pop_back()
	# 3) 画像が空
	t.image = Image.new()
	await Shot.shot(b, 3, {"inline": true})
	results["empty_image"] = b.out.pop_back()
	# 4) path が null（inline でない）
	t.image = Image.create(8, 8, false, Image.FORMAT_RGBA8)
	await Shot.shot(b, 4, {"path": null})
	results["null_path"] = b.out.pop_back()
	await Shot.shot(b, 5, {"path": 5})
	results["int_path"] = b.out.pop_back()
	# 5) node が null: 指定なし（<null> というパスを探さない）
	await Shot.shot(b, 6, {"inline": true, "node": null})
	var r = b.out.pop_back()
	results["null_node"] = {"ok": r.get("ok"), "w": r.get("result", {}).get("width"), "error": r.get("error", {}).get("code")}
	print("RESULT:" + JSON.stringify(results))
	quit()
`);
  const r = spawnSync(godotBin(), ['--path', dir, '-s', 'res://run.gd'], { encoding: 'utf8', timeout: scaled(120_000), env: { ...process.env, GODRA_URL: '' } });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT:'));
  assert.ok(line, `Godot の出力に RESULT が無い: ${r.stdout?.slice(-500)} ${r.stderr?.slice(-500)}`);
  const res = JSON.parse(line.slice('RESULT:'.length));
  for (const k of ['null_texture', 'null_image', 'empty_image']) {
    assert.equal(res[k].ok, false, k);
    assert.equal(res[k].error.code, 'ENCODE_FAILED', k);
  }
  assert.equal(res.null_path.error.code, 'BAD_ARGS');
  assert.equal(res.int_path.error.code, 'BAD_ARGS');
  assert.deepEqual(res.null_node, { ok: true, w: 8, error: null }, 'node: null は、指定なし（NODE_NOT_FOUND にならない）');
});
