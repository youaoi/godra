// M59: godra egg serve の閲覧者（viewer）の要求と安全: sessions / shot / input だけを受け、ほかのセッションの ctl.sock へ呼ぶ。
// 実際の `godra egg serve --viewer`（127.0.0.1 のポート 0）に、偽の端末（ws）でつなぐ。ほかのセッションは、偽の ctl（test/fixtures/viewer/kit.mjs の startFakeSession。
// session.json と ctl.sock を持つ。ブリッジの shot の契約 { inline:true, format, quality, maxWidth } → { format, data, width, height, view, drawn, frozen } のとおりに答える）か、
// 本物の supervisor（偽の Godot。--ttl の確認）。
//   sessions（egg serve 自身が出ない・絶対パスが出ない・gui / headless・shot / input の真偽値・掃除しない）／shot（引数・clamp・passive・1 件ずつ・NO_SESSION・つなぎっぱなし）／
//   input（--viewer-control が無ければ READ_ONLY・normalizeEvent・種類と数と長さの上限）／許可外のコマンド／壊れた入力／同時数の上限／
//   ctl クライアント（タイムアウト・つなぎ直し・上限）／--ttl（閲覧は操作に数えない。input は数える）／応答にパスが無い。
// 本物の ~/.local/state/godra は使わない（GODRA_HOME は一時フォルダ）。
import { test as rawTest, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCtlClients, INPUT_KINDS, MAX_EVENTS, MAX_IN_FLIGHT_PER_VIEWER, MAX_IN_FLIGHT_TOTAL, MAX_LINKS } from '../src/supervisor/viewer.js';
import { acquireGate, scaled } from './helpers/gate.mjs';
import { alive, makeKit, sleep, until } from './fixtures/viewer/kit.mjs';

await acquireGate();

const kit = makeKit('m59');
const { root, state, serve, authed, bridgeClient, startFakeSession, godra, ctlCall } = kit;
after(() => kit.cleanup());

const FAKE_GODOT = path.resolve('test/fixtures/split-supervisor/fake-godot.mjs'); // 本物の supervisor 用の偽の Godot（読み取りだけ）

// 共有の egg serve（閲覧だけ / 入力も許す）。最初に要るときに起動する。閲覧者は最大 8 人
const shared = {};
const getServe = (kind) => {
  shared[kind] ??= serve({ args: [kind === 'rw' ? '--viewer-control' : '--viewer'], env: { GODRA_EGG_MAX_VIEWERS: '8' } });
  return shared[kind];
};
const created = []; // 受け取った応答は、最後に、パスが含まれていないことを確かめる
const open = []; // いまのテストで開いた閲覧者（テストの終わりに閉じる。閲覧者の数には上限がある）
const test = (name, opts, fn) => rawTest(name, opts, async (t) => {
  try { await fn(t); } finally {
    const mine = open.splice(0);
    for (const v of mine) v.close();
    await Promise.all(mine.map((v) => v.closed));
  }
});
async function viewer(kind) {
  const s = await getServe(kind);
  const v = await authed(s.url, s.token);
  created.push(v);
  open.push(v);
  return { s, v };
}
const rows = (r) => Object.fromEntries(r.result.sessions.map((x) => [x.id, x]));
const code = (r) => (r.ok ? 'ok' : r.error.code);
const SHOT = { format: 'jpeg', data: Buffer.from('fake-jpeg-bytes').toString('base64'), width: 320, height: 180, view: { x: 0, y: 0, width: 1280, height: 720 }, drawn: 4242, frozen: false };
const gui = (extra = {}) => startFakeSession({ mode: 'gui', respond: (r) => (r.cmd === 'shot' ? { ...SHOT, ...extra } : r.cmd === 'input' ? { queued: r.args.events.length, frozen: false, warnings: [] } : {}) });
const click = (x = 10, y = 20, extra = {}) => ({ kind: 'click', x, y, ...extra });

// ---------------------------------------------------------------- sessions

test('sessions: 動いている gui / headless だけ。egg serve 自身・ほかの egg・終わったもの・壊れたものは出ない。絶対パスは出ない。掃除はしない', { timeout: 90_000 }, async () => {
  const g = await gui();
  const h = await startFakeSession({ mode: 'headless', branch: 'main' });
  const starting = await startFakeSession({ mode: 'gui', status: 'starting', branch: null });
  const otherEgg = await startFakeSession({ mode: 'egg' });
  const dead = await startFakeSession({ mode: 'gui' });
  dead.markDead();
  const broken = path.join(state, 'sessions', 'brokenone');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, 'session.json'), '{ not json');
  const mismatch = await startFakeSession({ mode: 'gui' });
  fs.writeFileSync(path.join(mismatch.sdir, 'session.json'), JSON.stringify({ ...mismatch.session, id: 'someoneelse' }));

  const { s: ro, v: vro } = await viewer('ro');
  const r = await vro.request('sessions');
  assert.equal(r.ok, true, JSON.stringify(r));
  const byId = rows(r);
  assert.deepEqual(Object.keys(byId).sort(), [g.id, h.id, starting.id].sort(), 'いま動いている gui / headless だけ');
  assert.equal(byId[ro.id], undefined, 'egg serve 自身は出さない');
  for (const row of r.result.sessions) assert.deepEqual(Object.keys(row).sort(), ['branch', 'id', 'input', 'mode', 'name', 'shot', 'startedAt', 'status'], '項目は決まっている');
  assert.deepEqual(byId[g.id], { id: g.id, name: g.name, mode: 'gui', status: 'ready', startedAt: g.session.startedAt, branch: 'feature/viewer', shot: true, input: false }, '--viewer（閲覧だけ）は input が false');
  assert.deepEqual({ mode: byId[h.id].mode, branch: byId[h.id].branch, shot: byId[h.id].shot, input: byId[h.id].input }, { mode: 'headless', branch: 'main', shot: false, input: false }, 'headless は画面を撮れない');
  assert.equal(byId[starting.id].branch, null, 'git の外は null');
  // プロジェクトの絶対パス（ユーザー名が入る）・状態フォルダ・ホームのパスは、どこにも出さない
  const text = JSON.stringify(r);
  for (const secret of [root, state, os.homedir(), g.project, h.project, 'project']) assert.equal(text.includes(secret), false, `出てはいけない値: ${secret}`);
  // 読むだけ: 死んだセッションや壊れたものを、掃除（reapStale）しない
  assert.equal(fs.existsSync(path.join(dead.sdir, 'session.json')), true);
  assert.equal(fs.existsSync(path.join(broken, 'session.json')), true);

  // --viewer-control では、操作を受けられるセッション（ready）が input: true。starting は false
  const { v: vrw } = await viewer('rw');
  const w = rows(await vrw.request('sessions'));
  assert.equal(w[g.id].input, true);
  assert.equal(w[h.id].input, true, 'headless も入力は受けられる');
  assert.equal(w[starting.id].input, false, '準備中は受けられない');
  assert.equal(w[starting.id].shot, true, 'shot は、gui かどうか');
  // 終わったセッションは、一覧から消える（0.5 秒のキャッシュのあと）
  g.die();
  h.markDead();
  await until(async () => { const x = rows(await vrw.request('sessions')); return x[g.id] === undefined && x[h.id] === undefined; }, { what: '終わったセッションが消える' });
  for (const f of [g, h, starting, otherEgg, dead, mismatch]) await f.stop();
});

test('sessions: 表示用の値は短く整える（名前・ブランチ・状態）。ブランチは今の値（git の中）', { timeout: 60_000 }, async () => {
  const f = await startFakeSession({ mode: 'gui', name: `長い名前\u0007${'x'.repeat(200)}`, branch: 'topic/a' });
  const { v } = await viewer('ro');
  const first = rows(await v.request('sessions'))[f.id];
  assert.equal(first.name.length, 64);
  assert.equal(/[\u0000-\u001f]/.test(first.name), false);
  assert.equal(first.branch, 'topic/a');
  execFileSync('git', ['-C', f.project, 'checkout', '-q', '-b', 'topic/b']);
  const next = await until(async () => { const x = rows(await v.request('sessions'))[f.id]; return x.branch === 'topic/b' ? x : null; }, { ms: 20_000, what: 'ブランチの更新（キャッシュのあと）' });
  assert.equal(next.branch, 'topic/b');
  await f.stop();
});

// ---------------------------------------------------------------- shot

test('shot: inline の引数・passive で、対象の ctl に 1 件送る。結果は決まった項目だけ（path などは返さない）。既定は png / 640 / 0.7', { timeout: 60_000 }, async () => {
  const f = await gui({ path: '/Users/someone/secret/x.png', note: 'extra' });
  const { v } = await viewer('ro');
  const r = await v.request('shot', { session: f.id });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.result, { format: 'jpeg', data: SHOT.data, width: 320, height: 180, view: SHOT.view, drawn: 4242, frozen: false }, 'data・format・view・drawn・frozen・width・height だけ');
  const sent = f.cmds('shot');
  assert.equal(sent.length, 1);
  const { timeoutMs, ...args } = sent[0].args;
  assert.deepEqual(args, { inline: true, format: 'png', quality: 0.7, maxWidth: 640 });
  assert.equal(typeof timeoutMs, 'number');
  assert.equal(sent[0].passive, true, '閲覧は操作ではない（passive）');
  assert.equal(Object.hasOwn(sent[0].args, 'path'), false, 'パスは送らない（画像は保存させない）');
  await f.stop();
});

test('shot: maxWidth は 64〜1920、quality は 0.3〜0.95 に収める。format は png / jpeg だけ。不正な引数は USAGE で、ctl には送らない', { timeout: 60_000 }, async () => {
  const f = await gui();
  const { v } = await viewer('ro');
  const argsOf = async (args) => { const before = f.cmds('shot').length; const r = await v.request('shot', { session: f.id, ...args }); assert.equal(r.ok, true, JSON.stringify(r)); const c = f.cmds('shot'); assert.equal(c.length, before + 1); return c.at(-1).args; };
  assert.equal((await argsOf({ maxWidth: 5000 })).maxWidth, 1920);
  assert.equal((await argsOf({ maxWidth: 1 })).maxWidth, 64);
  assert.equal((await argsOf({ maxWidth: 800.4 })).maxWidth, 800);
  assert.equal((await argsOf({ quality: 0.1 })).quality, 0.3);
  assert.equal((await argsOf({ quality: 2 })).quality, 0.95);
  const a = await argsOf({ format: 'jpeg', quality: 0.5, maxWidth: 1000 });
  assert.deepEqual([a.format, a.quality, a.maxWidth], ['jpeg', 0.5, 1000]);
  const count = f.cmds('shot').length;
  for (const bad of [{ format: 'gif' }, { format: 5 }, { maxWidth: 'wide' }, { maxWidth: null }, { quality: '0.5' }, { quality: null }, { session: undefined }, { session: 5 }, { session: '../x' }, { session: 'a b' }, { session: '' }, { session: 'x'.repeat(65) }]) {
    const r = await v.request('shot', { session: f.id, ...bad });
    assert.equal(code(r), 'USAGE', JSON.stringify(bad));
  }
  assert.equal(f.cmds('shot').length, count, '不正な要求は、ctl に送らない');
  await f.stop();
});

test('shot: 撮れないとき（headless・存在しない・終わった・egg serve 自身・ほかの egg・画像が無い）は、決まったコードで断る', { timeout: 60_000 }, async () => {
  const h = await startFakeSession({ mode: 'headless' });
  const dead = await gui();
  dead.markDead();
  const egg = await startFakeSession({ mode: 'egg' });
  const noData = await startFakeSession({ mode: 'gui', respond: () => ({ path: '/Users/someone/x.png' }) }); // 古いブリッジ: 画像を保存しただけ
  const { s, v } = await viewer('ro');
  assert.equal(code(await v.request('shot', { session: h.id })), 'WRONG_MODE');
  assert.equal(h.requests.length, 0, 'headless には、ctl の呼び出しもしない');
  for (const id of ['00000000', dead.id, egg.id, s.id]) assert.equal(code(await v.request('shot', { session: id })), 'NO_SESSION', id);
  assert.equal(dead.requests.length + egg.requests.length, 0);
  const r = await v.request('shot', { session: noData.id });
  assert.equal(code(r), 'SHOT_FAILED');
  assert.equal(JSON.stringify(r).includes('/Users/someone'), false);
  for (const f of [h, dead, egg, noData]) await f.stop();
});

test('shot: 同じセッションへは 1 件ずつ（実行中は積まずに BUSY）。1 人の閲覧者の shot も 1 件ずつ。別の閲覧者は、ほかのセッションを同時に撮れる。終われば、また撮れる', { timeout: 60_000 }, async () => {
  const a = await gui();
  const b = await gui();
  const { v } = await viewer('ro');
  a.holding = true;
  const first = v.request('shot', { session: a.id });
  await until(() => a.cmds('shot').length === 1, { what: '1 件めが対象に届く' });
  const second = await v.request('shot', { session: a.id });
  assert.equal(code(second), 'BUSY', '実行中は断る');
  assert.equal(a.cmds('shot').length, 1, '積み上げない');
  assert.equal(code(await v.request('shot', { session: b.id })), 'BUSY', '1 人の閲覧者は、並列に撮らせられない（送信バッファに、画像を積み上げない）');
  // 別の閲覧者は、ほかのセッションを同時に撮れる。同じセッションは、やはり 1 件ずつ
  const { v: other } = await viewer('ro');
  assert.equal(code(await other.request('shot', { session: b.id })), 'ok', 'ほかの閲覧者は、ほかのセッションを撮れる');
  assert.equal(code(await other.request('shot', { session: a.id })), 'BUSY');
  a.release();
  assert.equal(code(await first), 'ok');
  assert.equal(code(await v.request('shot', { session: a.id })), 'ok', '終われば、また撮れる');
  // 失敗で終わっても、実行中の印は残らない
  a.closeOnRequest = true;
  assert.equal(code(await v.request('shot', { session: a.id })), 'NO_SESSION');
  a.closeOnRequest = false;
  assert.equal(code(await v.request('shot', { session: a.id })), 'ok');
  await a.stop(); await b.stop();
});

test('shot: ctl の失敗は、決まった文だけ返す（相手の文字列・パスは返さない）。つなぎっぱなしで、切れたら次の要求で張り直す。大きな画像も壊さない', { timeout: 90_000 }, async () => {
  const leak = '/Users/someone/projects/secret-game/main.gd';
  let mode = 'ok';
  const big = Buffer.alloc(3 * 1024 * 1024, 7).toString('base64'); // 4MB 超の応答
  const f = await startFakeSession({
    mode: 'gui',
    respond: (r) => {
      if (mode === 'ok') return { ...SHOT };
      if (mode === 'big') return { ...SHOT, data: big };
      if (mode === 'wrong') return { error: { code: 'WRONG_MODE', message: `headless ${leak}`, exit: 4 } };
      if (mode === 'timeout') return { error: { code: 'TIMEOUT', message: leak } };
      if (mode === 'weird') return { error: { code: 'something-odd', message: `エラー ${leak}`, hint: leak } };
      return {};
    },
  });
  const { v } = await viewer('ro');
  assert.equal(code(await v.request('shot', { session: f.id })), 'ok');
  assert.equal(code(await v.request('shot', { session: f.id })), 'ok');
  assert.equal(f.conns, 1, 'つなぎっぱなし（要求のたびに張らない）');
  mode = 'big';
  const bigReply = await v.request('shot', { session: f.id });
  assert.equal(bigReply.ok, true);
  assert.equal(bigReply.result.data, big, '大きな画像も、そのまま届く');
  assert.equal(f.conns, 1);
  for (const [m, want] of [['wrong', 'WRONG_MODE'], ['timeout', 'TIMEOUT'], ['weird', 'ERROR']]) {
    mode = m;
    const r = await v.request('shot', { session: f.id });
    assert.equal(code(r), want, m);
    assert.equal(JSON.stringify(r).includes('Users'), false, `${m}: 相手の文字列は返さない`);
    assert.equal(typeof r.error.message, 'string');
    assert.ok(r.error.message.length > 0 && r.error.message.length < 100, '決まった短い文');
  }
  // 切れたら、次の要求で張り直す
  mode = 'ok';
  f.closeOnRequest = true;
  assert.equal(code(await v.request('shot', { session: f.id })), 'NO_SESSION', '返事の前に閉じられた = セッションが終わった');
  f.closeOnRequest = false;
  assert.equal(code(await v.request('shot', { session: f.id })), 'ok');
  assert.ok(f.conns >= 2, '張り直した');
  await f.stop();
});

test('shot: セッションが消えたら NO_SESSION（つなぎっぱなしの接続が残っていても）', { timeout: 60_000 }, async () => {
  const f = await gui();
  const { v } = await viewer('ro');
  assert.equal(code(await v.request('shot', { session: f.id })), 'ok');
  f.die();
  assert.equal(code(await v.request('shot', { session: f.id })), 'NO_SESSION');
  await f.stop();
});

// ---------------------------------------------------------------- input

test('input: --viewer-control が無いと READ_ONLY（検証より先に断る。ctl には送らない）', { timeout: 60_000 }, async () => {
  const f = await gui();
  const { v } = await viewer('ro');
  for (const args of [{ session: f.id, events: [click()] }, { session: f.id, events: 'broken' }, {}, { session: '../x', events: [] }]) {
    const r = await v.request('input', args);
    assert.equal(code(r), 'READ_ONLY');
    assert.match(r.error.message, /--viewer-control/);
  }
  assert.equal(f.requests.length, 0);
  await f.stop();
});

test('input: click / drag / key を normalizeEvent で検証して、ctl の input に送る（passive にしない）。結果は queued / frozen / warnings', { timeout: 60_000 }, async () => {
  const f = await startFakeSession({ mode: 'gui', respond: (r) => (r.cmd === 'input' ? { queued: r.args.events.length, frozen: true, span: 4, warnings: ['click 120,80 はウィンドウの外です（座標系=viewport。ウィンドウ 100x100、画面 100x100、画面→ウィンドウの倍率 1.0000）', '/Users/someone/game/Btn は disabled です（押しても反応しません）'], path: '/Users/someone/x', other: 1 } : {}) });
  const { v } = await viewer('rw');
  const events = [click(120, 80, { hold: 3, button: '1' }), { kind: 'drag', x: '10', y: 20, x2: 300, y2: 40.5, steps: 8 }, { kind: 'key', key: 'Space', hold: '200ms' }];
  const r = await v.request('input', { session: f.id, events });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.result, { queued: 3, frozen: true, span: 4, warnings: ['座標がウィンドウの外です', '入力に注意があります（詳しくは Mac の godra で確かめてください）'] }, 'queued / frozen / warnings（と span）だけ。警告は固定の文（パス・座標は返さない。m66 で詳しく）');
  assert.equal(JSON.stringify(r).includes('someone'), false);
  const sent = f.cmds('input');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].passive, false, '入力は操作なので、--ttl を延ばす');
  assert.deepEqual(sent[0].args.events, [
    { kind: 'click', x: 120, y: 80, button: 1, hold: { f: 3 } },
    { kind: 'drag', x: 10, y: 20, x2: 300, y2: 40.5, steps: 8 },
    { kind: 'key', key: 'Space', hold: { ms: 200 } },
  ], 'normalizeEvent を通った形（数値・{ f } / { ms }）');
  assert.equal(typeof sent[0].args.timeoutMs, 'number');
  assert.deepEqual([...INPUT_KINDS].sort(), ['click', 'drag', 'key']);
  await f.stop();
});

test('input: 許可しない種類・不正な値・数と長さの上限は、USAGE（決まった文。値は返さない）。ctl には送らない', { timeout: 60_000 }, async () => {
  const f = await gui();
  const { v } = await viewer('rw');
  const bad = [
    ['種類: text', [{ kind: 'text', text: 'hi' }]], ['種類: scroll', [{ kind: 'scroll', x: 1, y: 2, direction: 'up' }]], ['種類: click_node', [{ kind: 'click_node', path: '/root/A' }]],
    ['種類: action', [{ kind: 'action', action: 'jump' }]], ['種類: 未知', [{ kind: 'format_disk' }]], ['kind が無い', [{ x: 1, y: 2 }]], ['kind が文字列でない', [{ kind: 5 }]],
    ['要素が配列', [[1, 2]]], ['要素が null', [null]], ['要素が文字列', ['click']],
    ['x が数でない', [{ kind: 'click', x: 'abc', y: 1 }]], ['x が大きすぎる', [{ kind: 'click', x: 1e9, y: 1 }]], ['y が無い', [{ kind: 'click', x: 1 }]], ['key が空', [{ kind: 'key', key: '' }]],
    ['未知の項目', [{ kind: 'click', x: 1, y: 2, exec: 'OS.kill()' }]], ['steps が範囲外', [{ kind: 'drag', x: 1, y: 2, x2: 3, y2: 4, steps: 5000 }]],
    ['hold が長い（フレーム）', [click(1, 2, { hold: 601 })]], ['hold が長い（時間）', [click(1, 2, { hold: '11s' })]], ['at が遠い', [click(1, 2, { at: '1m' })]], ['hold が読めない', [click(1, 2, { hold: 'long' })]],
    ['events が空', []], ['events が配列でない', { kind: 'click' }], ['events が無い', undefined], ['events が多すぎる', Array.from({ length: MAX_EVENTS + 1 }, () => click())],
  ];
  for (const [label, events] of bad) {
    const r = await v.request('input', { session: f.id, events });
    assert.equal(code(r), 'USAGE', label);
    assert.equal(/abc|format_disk|OS\.kill/.test(JSON.stringify(r)), false, `${label}: 送られた値を、そのまま返さない`);
  }
  assert.equal(f.requests.length, 0, '不正な要求は、ctl に送らない');
  // 上限ちょうどは通る。at / hold の上限ちょうども通る
  assert.equal(code(await v.request('input', { session: f.id, events: Array.from({ length: MAX_EVENTS }, () => click()) })), 'ok');
  assert.equal(code(await v.request('input', { session: f.id, events: [click(1, 2, { hold: 600 }), click(1, 2, { at: '10s' }), click(1, 2, { hold: '10s' })] })), 'ok');
  // セッションの指定が不正・存在しない
  assert.equal(code(await v.request('input', { session: '../x', events: [click()] })), 'USAGE');
  assert.equal(code(await v.request('input', { session: '00000000', events: [click()] })), 'NO_SESSION');
  await f.stop();
});

test('input: 認証後の 1 メッセージは 64KB まで（認証前の 4KB より広い）。超えたら切る', { timeout: 60_000 }, async () => {
  const f = await gui();
  const { v } = await viewer('rw');
  const note = 'x'.repeat(300);
  const events = Array.from({ length: MAX_EVENTS }, () => click(1, 2, { note })); // 約 11KB（4KB を超える）
  assert.ok(JSON.stringify({ id: 1, cmd: 'input', args: { session: f.id, events } }).length > 4096);
  assert.equal(code(await v.request('input', { session: f.id, events })), 'ok');
  assert.equal(f.cmds('input').at(-1).args.events.some((e) => 'note' in e), false, '注釈は、ctl に送らない');
  const huge = await viewer('rw');
  huge.v.sendRaw(JSON.stringify({ id: 1, cmd: 'input', args: { session: f.id, events: [click()], pad: 'y'.repeat(70_000) } }));
  assert.equal(await Promise.race([huge.v.closed, sleep(scaled(10_000)).then(() => 'timeout')]), 1009, '64KB を超えたら、接続を閉じる');
  await f.stop();
});

// ---------------------------------------------------------------- 許可外・壊れた入力・同時数

test('許可外のコマンド（exec・stop・state・拡張のコマンドなど）は UNKNOWN_CMD。ブリッジにも、ほかのセッションにも、何も送らない', { timeout: 90_000 }, async () => {
  const f = await gui();
  const s = await getServe('rw');
  const b = bridgeClient(s.url, s.token);
  await until(() => s.session()?.status === 'ready', { what: 'ブリッジの ready' });
  const { v } = await viewer('rw');
  const cmds = ['exec', 'stop', 'quit', 'state', 'find', 'step', 'freeze', 'thaw', 'userdir_info', 'ping', 'info', 'health', 'ops', 'wait_for', 'emit', 'call', 'type_into', 'press', 'monkey', 'snapshot', 'dx_state', 'expect', 'video.start', 'shot ', 'SHOT', 'Sessions', '', 'toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf'];
  for (const cmd of cmds) {
    const r = await v.request(cmd, { session: f.id, code: 'OS.kill()', events: [click()] });
    assert.equal(code(r), 'UNKNOWN_CMD', JSON.stringify(cmd));
  }
  for (const cmd of [5, null, true, ['sessions'], { cmd: 'sessions' }]) {
    const reply = new Promise((resolve) => { v.replies.set(4242, resolve); });
    v.sendRaw(JSON.stringify({ id: 4242, cmd }));
    assert.equal(code(await reply), 'UNKNOWN_CMD', JSON.stringify(cmd));
  }
  assert.equal(f.requests.length, 0, 'ほかのセッションへは、何も送らない');
  assert.deepEqual(b.cmds, [], 'ブリッジ（動いているゲーム）へも、何も送らない');
  assert.equal(b.code, null);
  assert.equal(code(await v.request('sessions')), 'ok', '許可した 3 つは、いままでどおり');
  b.close();
  await f.stop();
});

test('壊れた入力（JSON でない・配列・null・バイナリ）は USAGE で返し、接続は続く。id の無い要求は id:null で返す', { timeout: 60_000 }, async () => {
  const { v } = await viewer('ro');
  const next = (id) => new Promise((resolve) => { v.replies.set(id, resolve); });
  for (const raw of ['not json', '[1,2]', 'null', '"str"', '42', '{', Buffer.from([0, 1, 2, 255])]) {
    const n = v.others.length;
    v.sendRaw(raw);
    await until(() => v.others.length > n, { what: '応答' });
    const r = v.others.at(-1);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'USAGE');
    assert.equal(r.id, null);
  }
  v.sendRaw(JSON.stringify({ cmd: 'sessions' }));
  const noId = await until(() => v.others.find((m) => m.ok === true && m.id === null), { what: 'id なしの要求の応答' });
  assert.deepEqual(noId.result, { sessions: noId.result.sessions });
  // 文字列の id も、そのまま返す。長すぎる・型違いの id は null
  const p = next('abc');
  v.sendRaw(JSON.stringify({ id: 'abc', cmd: 'sessions' }));
  assert.equal((await p).ok, true);
  const n = v.others.length;
  v.sendRaw(JSON.stringify({ id: { evil: 1 }, cmd: 'sessions' }));
  await until(() => v.others.length > n, { what: '応答' });
  assert.equal(v.others.at(-1).id, null);
  assert.equal(code(await v.request('sessions')), 'ok', '接続は続いている');
});

test('同時数の上限: 1 人の閲覧者は同時に 4 件まで（超えたら BUSY）。全閲覧者の合計は 8 件まで', { timeout: 90_000 }, async () => {
  assert.equal(MAX_IN_FLIGHT_PER_VIEWER, 4);
  assert.equal(MAX_IN_FLIGHT_TOTAL, 8);
  const a = await gui();
  const b = await gui();
  const c = await gui();
  a.holding = true; b.holding = true; c.holding = true;
  const v1 = (await viewer('rw')).v;
  const v2 = (await viewer('rw')).v;
  const v3 = (await viewer('rw')).v;
  const pend1 = Array.from({ length: 4 }, () => v1.request('input', { session: a.id, events: [click()] }));
  const pend2 = Array.from({ length: 4 }, () => v2.request('input', { session: b.id, events: [click()] }));
  await until(() => a.cmds('input').length === 4 && b.cmds('input').length === 4, { what: '8 件が対象に届く' });
  assert.equal(code(await v1.request('input', { session: a.id, events: [click()] })), 'BUSY', '1 人 4 件まで');
  assert.equal(code(await v3.request('input', { session: c.id, events: [click()] })), 'BUSY', '全体で 8 件まで');
  assert.equal(code(await v3.request('sessions')), 'ok', '一覧は、ほかのセッションを呼ばないので、断らない');
  a.release(); b.release(); c.release();
  for (const r of await Promise.all([...pend1, ...pend2])) assert.equal(code(r), 'ok');
  assert.equal(code(await v3.request('input', { session: c.id, events: [click()] })), 'ok', '空けば通る');
  for (const f of [a, b, c]) await f.stop();
});

// ---------------------------------------------------------------- ctl クライアント（単体）

test('ctl クライアント: タイムアウトで接続を捨てて、次の要求で張り直す。相手が消えたら NO_SESSION。passive を送る。接続の数に上限', { timeout: 90_000 }, async () => {
  const f = await startFakeSession({ mode: 'gui', respond: (r) => (r.args?.stall ? undefined : { echo: r.cmd }) });
  const clients = createCtlClients();
  try {
    assert.deepEqual(await clients.request('k', f.sock, 'x', {}, { timeoutMs: 5000 }), { echo: 'x' });
    assert.deepEqual(await clients.request('k', f.sock, 'x', {}, { timeoutMs: 5000, passive: true }), { echo: 'x' });
    assert.deepEqual(f.requests.map((r) => r.passive), [false, true]);
    assert.equal(f.conns, 1);
    const t0 = Date.now();
    await assert.rejects(clients.request('k', f.sock, 'x', { stall: true }, { timeoutMs: 300 }), (e) => e.code === 'TIMEOUT');
    assert.ok(Date.now() - t0 < scaled(5000));
    assert.equal(clients.size, 0, 'タイムアウトした接続は捨てる');
    assert.deepEqual(await clients.request('k', f.sock, 'x', {}, { timeoutMs: 5000 }), { echo: 'x' }, '次の要求で張り直す');
    assert.equal(f.conns, 2);
    await assert.rejects(clients.request('gone', path.join(root, 'nothing.sock'), 'x', {}, { timeoutMs: 1000 }), (e) => e.code === 'NO_SESSION');
    // 相手が落ちたら、待っている要求は NO_SESSION
    f.holding = true;
    const pending = clients.request('k', f.sock, 'x', {}, { timeoutMs: 8000 });
    await until(() => f.held.length === 1, { what: '要求が届く' });
    f.dropAll();
    await assert.rejects(pending, (e) => e.code === 'NO_SESSION');
    assert.equal(clients.size, 0);
  } finally { clients.close(); await f.stop(); }
  // 接続の数に上限
  const g = await startFakeSession({ mode: 'gui', respond: () => undefined });
  const many = createCtlClients();
  try {
    const held = Array.from({ length: MAX_LINKS }, (_, i) => many.request(`k${i}`, g.sock, 'x', {}, { timeoutMs: 3000 }).catch((e) => e));
    await until(() => many.size === MAX_LINKS, { what: '接続が上限まで' });
    await assert.rejects(many.request('extra', g.sock, 'x', {}, { timeoutMs: 1000 }), (e) => e.code === 'BUSY');
    many.close();
    for (const r of await Promise.all(held)) assert.equal(r.code, 'NO_SESSION');
  } finally { many.close(); await g.stop(); }
});

// ---------------------------------------------------------------- --ttl（本物の supervisor）

let projSeq = 0;
function mkProject() {
  const dir = path.join(root, `real-${++projSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n[application]\nconfig/name="ttl"\n');
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  return dir;
}
const ttlSeconds = () => Math.max(3, Math.ceil(scaled(3000) / 1000));
async function startReal(ttl) {
  const fakeLog = path.join(root, `fake-${projSeq + 1}.jsonl`);
  const r = await godra(['start', '--godot', FAKE_GODOT, '--import', 'never', '--json'], { cwd: mkProject(), env: { GODRA_TTL: `${ttl}s`, FAKE_LOG: fakeLog }, timeout: 90_000 });
  assert.equal(r.code, 0, r.err);
  const info = JSON.parse(r.out).result;
  const sdir = path.join(state, 'sessions', info.id);
  const session = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
  kit.pids.add(session.pid);
  if (session.godotPid) kit.pids.add(session.godotPid);
  return {
    id: info.id, sup: session.pid, sock: session.sock, sdir, fakeLog,
    fake: () => { try { return fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
    tomb: () => { try { return JSON.parse(fs.readFileSync(path.join(sdir, 'last-exit.json'), 'utf8')); } catch { return null; } },
  };
}
// 周期で fn を呼びながら、supervisor が終わるまで（上限つき）待つ。終わるまでの時間を返す
async function drive(real, fn, { everyMs = 250, limitMs }) {
  const t0 = Date.now();
  while (alive(real.sup)) {
    if (Date.now() - t0 > limitMs) return null;
    try { await fn(); } catch { /* 終わりかけ */ }
    await sleep(everyMs);
  }
  return Date.now() - t0;
}

test('--ttl: passive の要求（閲覧）は、無操作の時間を延ばさない。passive でない要求は延ばす', { timeout: 150_000 }, async () => {
  const ttl = ttlSeconds();
  const a = await startReal(ttl);
  const t0 = Date.now();
  // passive だけを送り続ける → ttl のあたりで止まる（ping も操作に数えない）
  const diedAfter = await drive(a, async () => { await ctlCall(a.sock, 'state', {}, { passive: true }); await ctlCall(a.sock, 'ping'); }, { limitMs: ttl * 1000 * 4 });
  assert.notEqual(diedAfter, null, `passive だけでは自動停止が延びない（${ttl} 秒の ttl）`);
  assert.ok(Date.now() - t0 < ttl * 1000 * 3 + scaled(8000), `ttl（${ttl} 秒）の近くで止まる（${Date.now() - t0}ms）`);
  await until(() => a.tomb()?.reason === 'IDLE_TTL' || fs.existsSync(path.join(a.sdir, 'tombstone.json')) || !fs.existsSync(path.join(a.sdir, 'session.json')), { what: '後片付け' });

  // passive でない要求は、操作に数える: ttl の 2 倍以上、生き続ける
  const b = await startReal(ttl);
  const t1 = Date.now();
  const diedB = await drive(b, () => ctlCall(b.sock, 'state'), { limitMs: ttl * 1000 * 2.2 });
  assert.equal(diedB, null, '操作が続いている間は、止まらない');
  assert.ok(Date.now() - t1 >= ttl * 1000 * 2, '操作の分だけ延びた');
  assert.equal(alive(b.sup), true);
  // 操作をやめれば、止まる
  const stopped = await drive(b, async () => {}, { limitMs: ttl * 1000 * 4 });
  assert.notEqual(stopped, null, '操作をやめたら止まる');
  for (const r of [a, b]) if (alive(r.sup)) await godra(['stop', '-s', r.id, '--force']); // 共有の egg serve は止めない（--all は使わない）
});

test('--ttl: 閲覧者の sessions と shot は無操作の時間を延ばさず、input は延ばす（実際の supervisor。egg serve --viewer-control 経由）', { timeout: 150_000 }, async () => {
  const ttl = ttlSeconds();
  const { v } = await viewer('rw');
  // 閲覧だけ: ttl のあたりで止まる
  const a = await startReal(ttl);
  const t0 = Date.now();
  const first = rows(await v.request('sessions'))[a.id];
  assert.deepEqual({ mode: first.mode, status: first.status, branch: first.branch, shot: first.shot, input: first.input }, { mode: 'headless', status: 'ready', branch: 'main', shot: false, input: true });
  const diedA = await drive(a, async () => { await v.request('sessions'); assert.equal(code(await v.request('shot', { session: a.id })), 'WRONG_MODE'); }, { limitMs: ttl * 1000 * 4 });
  assert.notEqual(diedA, null, '閲覧だけでは、自動停止が延びない');
  assert.ok(Date.now() - t0 < ttl * 1000 * 3 + scaled(8000), `ttl（${ttl} 秒）の近くで止まる（${Date.now() - t0}ms）`);
  assert.equal(a.fake().some((e) => e.ev === 'cmd' && e.cmd === 'input'), false, '閲覧は、ゲームに入力を送らない');

  // input: 操作に数える。続けている間は止まらず、ゲームには入力が届く。やめれば止まる
  const b = await startReal(ttl);
  const t1 = Date.now();
  const diedB = await drive(b, async () => { assert.equal(code(await v.request('input', { session: b.id, events: [click(5, 6)] })), 'ok'); }, { limitMs: ttl * 1000 * 2.2 });
  assert.equal(diedB, null, '入力が続いている間は、止まらない');
  assert.ok(Date.now() - t1 >= ttl * 1000 * 2);
  const gameInputs = b.fake().filter((e) => e.ev === 'cmd' && e.cmd === 'input');
  assert.ok(gameInputs.length >= 2);
  assert.deepEqual(gameInputs[0].args.events, [{ kind: 'click', x: 5, y: 6 }], 'ゲームには、検証済みの events だけが届く');
  assert.equal(await drive(b, async () => {}, { limitMs: ttl * 1000 * 4 }) !== null, true, '入力をやめたら止まる');
  for (const r of [a, b]) if (alive(r.sup)) await godra(['stop', '-s', r.id, '--force']);
});

// ---------------------------------------------------------------- パスが出ない

test('閲覧者が受け取った応答のどこにも、プロジェクトの絶対パス・状態フォルダ・ホームのパスは入っていない', () => {
  assert.ok(created.length >= 5);
  const text = JSON.stringify(created.flatMap((c) => [...c.msgs]));
  for (const secret of [root, state, os.homedir(), '/Users/', '/Volumes/', '/private/var']) assert.equal(text.includes(secret), false, `出てはいけない値: ${secret}`);
});
