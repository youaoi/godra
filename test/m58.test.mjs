// M58: godra egg serve の閲覧者（viewer）の、認証とブリッジとの別扱い。
// 単体（challenge の caps・viewer 用の proof・hello の形・上限の環境変数）→ 実際の `godra egg serve`（127.0.0.1 のポート 0）に、偽の端末（ws）でつなぐ:
//   viewer 無効のとき（caps が出ない・role:"viewer" は 4401）／有効のとき（caps・welcome・features・ラベルの分離・不正な hello）／
//   動いているブリッジに影響しない（置き換えない・session.json が変わらない・ready や返事を偽装できない）／認証前の枠と失敗の回数をブリッジと共有／
//   閲覧者の数の上限（viewer_busy）／閲覧者用の ping／起動の表示・設定（フラグ・環境変数・config.json・godra.toml には書けない）。
// proof は、src の関数ではなく、仕様のラベルを直接書いた独立の実装（test/fixtures/viewer/kit.mjs の spec）で作る。
// 本物の ~/.local/state/godra は使わない（GODRA_HOME は一時フォルダ）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import {
  CLOSE_REASONS, CLOSE_VIEWER_BUSY, VIEWER_CLOSE_REASONS, challengeMessage, makeProofCheck, maxViewersFrom, parseHelloViewer, parseHelloV2, viewerWelcomeMessage,
} from '../src/core/egg-serve.js';
import { acquireGate, scaled } from './helpers/gate.mjs';
import { LABELS, hex, makeKit, sleep, spec, until } from './fixtures/viewer/kit.mjs';

await acquireGate();

const kit = makeKit('m58');
const { root, state, serve, serveFails, viewerClient, authed, bridgeClient, godra } = kit;
after(() => kit.cleanup());

const closedWith = async (c, ms = 10_000) => Promise.race([c.closed, sleep(scaled(ms)).then(() => 'timeout')]);
const readSessionFile = (s) => fs.readFileSync(path.join(s.sdir, 'session.json'), 'utf8');

// ---------------------------------------------------------------- 単体

test('単体: challenge の caps（無いときは今のキーのまま）・viewer 用の proof（ブリッジ用と別のラベル）・hello の形・閲覧者の数の環境変数', () => {
  const nonce = 'a'.repeat(32);
  assert.deepEqual(Object.keys(JSON.parse(challengeMessage(nonce))).sort(), ['ev', 'nonce', 'v']);
  assert.deepEqual(Object.keys(JSON.parse(challengeMessage(nonce, undefined))).sort(), ['ev', 'nonce', 'v']);
  assert.deepEqual(Object.keys(JSON.parse(challengeMessage(nonce, []))).sort(), ['ev', 'nonce', 'v'], '空の caps は付けない');
  assert.deepEqual(JSON.parse(challengeMessage(nonce, ['viewer'])), { ev: 'challenge', v: 2, nonce, caps: ['viewer'] });
  assert.deepEqual(JSON.parse(viewerWelcomeMessage('b'.repeat(64), ['jpeg'])), { ev: 'welcome', proof: 'b'.repeat(64), features: ['jpeg'] });

  const token = 'unit-token-0123456789abcdef0123';
  const cnonce = hex(16);
  const check = makeProofCheck(token);
  assert.equal(check.verifyViewer(nonce, cnonce, spec(token, LABELS.viewer, nonce, cnonce)), true);
  assert.equal(check.verifyClient(nonce, cnonce, spec(token, LABELS.viewer, nonce, cnonce)), false, '閲覧者の proof は、ブリッジとしては通らない');
  assert.equal(check.verifyViewer(nonce, cnonce, spec(token, LABELS.client, nonce, cnonce)), false, 'ブリッジの proof は、閲覧者としては通らない');
  assert.equal(check.verifyViewer(nonce, cnonce, spec(token, LABELS.server, nonce, cnonce)), false, 'ブリッジ用の server の proof も通らない');
  assert.equal(check.verifyViewer(nonce, cnonce, spec('other-token-0123456789abcdef0123', LABELS.viewer, nonce, cnonce)), false);
  assert.equal(check.verifyViewer(nonce, cnonce, 'zz'), false);
  assert.equal(check.verifyViewer(nonce, cnonce, undefined), false);
  assert.equal(check.viewerWelcomeProof(nonce, cnonce), spec(token, LABELS.viewerServer, nonce, cnonce));
  assert.notEqual(check.viewerWelcomeProof(nonce, cnonce), check.welcomeProof(nonce, cnonce), 'ブリッジ宛ての welcome とは別の proof');

  const good = { ev: 'hello', proto: 2, role: 'viewer', cnonce: 'a'.repeat(32), proof: 'b'.repeat(64) };
  assert.deepEqual(parseHelloViewer(good), { cnonce: 'a'.repeat(32), proof: 'b'.repeat(64) });
  for (const bad of [
    { ...good, role: 'bridge' }, { ...good, role: undefined }, { ...good, role: 'Viewer' }, { ...good, proto: 1 }, { ...good, ev: 'ready' }, { ...good, token: 'x' },
    { ...good, cnonce: 'A'.repeat(32) }, { ...good, cnonce: 'a'.repeat(31) }, { ...good, proof: 'b'.repeat(63) }, { ...good, proof: 7 }, null, [], 'viewer',
  ]) assert.equal(parseHelloViewer(bad), null, JSON.stringify(bad));
  // ブリッジの hello の検証は、role を見ない（role の振り分けは bridge-link.js）。今までの形は、そのまま通る
  assert.notEqual(parseHelloV2({ ev: 'hello', proto: 2, cnonce: 'a'.repeat(32), proof: 'b'.repeat(64) }), null);

  assert.equal(maxViewersFrom({}), 2);
  assert.equal(maxViewersFrom({ GODRA_EGG_MAX_VIEWERS: '' }), 2);
  assert.equal(maxViewersFrom({ GODRA_EGG_MAX_VIEWERS: '1' }), 1);
  assert.equal(maxViewersFrom({ GODRA_EGG_MAX_VIEWERS: '8' }), 8);
  for (const bad of ['0', '9', '-1', '1.5', 'abc', '2 ', ' 2', '1e1']) {
    assert.throws(() => maxViewersFrom({ GODRA_EGG_MAX_VIEWERS: bad }), (e) => e.code === 'USAGE' && e.exit === 2, bad);
  }
  // 認証の失敗の close コードの表は変えない（m49 が固定している）。viewer_busy は、別の表
  assert.deepEqual(CLOSE_REASONS, { 4401: 'unauthorized', 4408: 'hello timeout', 4429: 'too many failures' });
  assert.deepEqual(VIEWER_CLOSE_REASONS, { [CLOSE_VIEWER_BUSY]: 'viewer_busy' });
});

// ---------------------------------------------------------------- viewer 無効（既定）

test('viewer 無効（既定）: challenge に caps が出ない。role:"viewer" の hello は、4401（認証の失敗）で断る。ブリッジは今までどおり', { timeout: 60_000 }, async () => {
  const s = await serve({ env: { GODRA_EGG_MAX_VIEWERS: '99' } }); // 無効なら、閲覧者の数の環境変数は読まない
  try {
    assert.deepEqual(s.info.viewer, { enabled: false, control: false });
    assert.equal(s.session().viewer, undefined, '無効のときは、session.json に印を足さない（キーは今までどおり）');
    const v = viewerClient(s.url, s.token);
    assert.equal(await closedWith(v), 4401);
    assert.equal(v.reason, 'unauthorized');
    assert.deepEqual(Object.keys(v.challenge).sort(), ['ev', 'nonce', 'v'], 'caps は出さない');
    assert.equal(v.welcome, null, '閲覧者に welcome は返さない');
    assert.equal(v.msgs.length, 1, 'challenge のほかは、何も返さない');

    const b = bridgeClient(s.url, s.token);
    await until(() => s.session()?.status === 'ready', { what: 'ブリッジの ready' });
    assert.equal(b.welcomeOk, true);
    assert.deepEqual(Object.keys(b.msgs[0]).sort(), ['ev', 'nonce', 'v']);
    assert.deepEqual(Object.keys(b.msgs[1]).sort(), ['ev', 'proof'], 'ブリッジ宛ての welcome は変えない');
    assert.equal(b.code, null, '失敗した閲覧者の hello は、動いているブリッジに影響しない');
    // 失敗は、認証の失敗として数えて、画面とログに知らせる（相手のアドレスだけ）
    await until(() => /auth failed: peer=127\.0\.0\.1 code=4401/.test(s.log()), { what: '失敗のログ' });
    const j = await godra(['exec', 'return 2', '-s', s.id, '--json']);
    assert.equal(j.code, 0, j.err);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- viewer 有効

test('viewer 有効: challenge に caps:["viewer"]。hello の role:"viewer" と viewer 用の proof で welcome（独立の proof・features に jpeg）', { timeout: 60_000 }, async () => {
  const s = await serve({ args: ['--viewer'] });
  try {
    assert.deepEqual(s.info.viewer, { enabled: true, control: false, max: 2 });
    assert.deepEqual(s.session().viewer, { enabled: true, control: false, max: 2 });
    const v = await authed(s.url, s.token);
    assert.deepEqual(v.challenge.caps, ['viewer']);
    assert.deepEqual(Object.keys(v.challenge).sort(), ['caps', 'ev', 'nonce', 'v']);
    assert.equal(v.challenge.v, 2);
    assert.match(v.challenge.nonce, /^[0-9a-f]{32}$/);
    assert.deepEqual(Object.keys(v.welcome).sort(), ['ev', 'features', 'proof']);
    assert.equal(v.welcome.ev, 'welcome');
    assert.match(v.welcome.proof, /^[0-9a-f]{64}$/);
    assert.deepEqual(v.welcome.features, ['jpeg'], 'jpeg は常に入る');
    assert.equal(v.welcomeOk, true, 'welcome の proof は、viewer-server のラベルで、サーバーもトークンを知っていると示す');
    assert.notEqual(v.welcome.proof, spec(s.token, LABELS.server, v.nonce, v.cnonce), 'ブリッジ用の server のラベルではない');
    // 認証後は、要求に答える
    const r = await v.request('sessions');
    assert.equal(r.ok, true);
    assert.deepEqual(r.result, { sessions: [] }, 'egg serve 自身は含めない');
    // 接続ごとに nonce は新しい
    const v2 = await authed(s.url, s.token);
    assert.notEqual(v2.nonce, v.nonce);
    // 閲覧者はブリッジではない: ブリッジが居ない間も、session.json は待機のまま
    assert.equal(s.session().status, 'waiting');
    assert.equal(s.session().hello, undefined, 'ブリッジの hello の情報は入らない');
  } finally { await s.stop(); }
});

test('viewer 有効: 不正な hello はどれも 4401（ラベル違い・role 違い・token 混じり・形の不正・proto 1 に role）。数えて、認証前の枠は返す', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--viewer'] });
  try {
    const cases = {
      'ブリッジ用のラベルの proof': (h, c) => ({ ...h, proof: spec(s.token, LABELS.client, c.nonce, c.cnonce) }),
      'トークン違い': (h, c) => ({ ...h, proof: spec('x'.repeat(30), LABELS.viewer, c.nonce, c.cnonce) }),
      'role が viewer 以外': (h) => ({ ...h, role: 'admin' }),
      'role が null': (h) => ({ ...h, role: null }),
      'proto 2 の hello に token': (h) => ({ ...h, token: s.token }),
      'cnonce の形の不正': (h) => ({ ...h, cnonce: 'xyz' }),
      'proof が無い': (h) => { const { proof, ...rest } = h; return rest; },
    };
    for (const [label, mutate] of Object.entries(cases)) {
      const v = viewerClient(s.url, s.token, { mutate });
      assert.equal(await closedWith(v), 4401, label);
      assert.equal(v.welcome, null, label);
    }
    // 閲覧者の proof を、ブリッジ（role なし）として送る → 4401
    const b = bridgeClient(s.url, s.token, { mutate: (h, c) => ({ ...h, proof: spec(s.token, LABELS.viewer, c.nonce, c.cnonce) }) });
    assert.equal(await closedWith(b), 4401, '閲覧者の proof は、ブリッジとしては通らない');
    // proto 1（トークンを平文で送る旧方式。127.0.0.1 では受ける）に role が混じったら断る
    const legacy = (extra) => new Promise((resolve) => {
      const ws = new WebSocket(s.url);
      const r = { code: null, msgs: [] };
      ws.on('error', () => {});
      ws.on('message', (d) => r.msgs.push(JSON.parse(String(d))));
      ws.on('open', () => ws.send(JSON.stringify({ ev: 'hello', token: s.token, proto: 1, godot: '4.7-fake', headless: false, ...extra })));
      ws.on('close', (code) => { r.code = code; resolve(r); });
      setTimeout(() => { r.code ??= 'timeout'; ws.terminate(); resolve(r); }, scaled(8000)).unref();
    });
    const withRole = await legacy({ role: 'viewer' });
    assert.equal(withRole.code, 4401, 'proto 1 に role は混ぜられない');
    assert.equal(s.session().status, 'waiting', '断ったので、ブリッジとして確立していない');
    // 失敗は数える（ログに、相手のアドレスだけ）。認証前の枠は戻る（次の閲覧者が普通に通る）
    await until(() => /auth failed: peer=127\.0\.0\.1 code=4401/.test(s.log()), { what: '失敗のログ' });
    const ok = await authed(s.url, s.token);
    assert.equal(ok.welcomeOk, true);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- ブリッジに影響しない

test('閲覧者の接続中・切断後も、動いているブリッジは切れず・置き換わらず、session.json も変わらない', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--viewer-control'] });
  try {
    const b = bridgeClient(s.url, s.token);
    await until(() => s.session()?.status === 'ready', { what: 'ブリッジの ready' });
    const before = readSessionFile(s);
    const v = await authed(s.url, s.token);
    assert.equal(s.session().status, 'ready');
    // 閲覧者が、ブリッジのふりをした項目を送っても、無視される（ready・hello・返事の id）。要求として扱われ、USAGE / UNKNOWN_CMD の応答が返るだけ
    v.sendRaw(JSON.stringify({ ev: 'ready', scene: 'res://evil.tscn' }));
    v.sendRaw(JSON.stringify({ ev: 'hello', proto: 2, cnonce: hex(16), proof: hex(32) }));
    v.sendRaw(JSON.stringify({ id: 1, ok: true, result: { value: 'forged' } }));
    const sessions = await v.request('sessions');
    assert.equal(sessions.ok, true);
    assert.equal((await v.request('exec', { code: '1' })).error.code, 'UNKNOWN_CMD');
    v.close();
    await v.closed;
    await sleep(scaled(300));
    assert.equal(b.code, null, 'ブリッジの接続は切れない');
    assert.equal(readSessionFile(s), before, 'session.json は 1 バイトも変わらない（scene も connectedAt も、そのまま）');
    // ブリッジが、いまも supervisor の ctx.bridge である（コマンドが通り、偽の端末が答える）
    const st = await godra(['exec', 'return 2', '-s', s.id, '--json']);
    assert.equal(st.code, 0, st.err);
    assert.deepEqual(JSON.parse(st.out).result, { value: 2 });
    assert.ok(b.cmds.some((m) => m.cmd === 'exec'));
    // 新しいブリッジが来れば、今までどおり置き換わる（閲覧者が居ても）。閲覧者のほうは、切れない
    const v2 = await authed(s.url, s.token);
    const b2 = bridgeClient(s.url, s.token);
    assert.notEqual(await closedWith(b), 'timeout', '古いブリッジは切られる');
    await until(() => b2.welcomeOk === true, { what: '新しいブリッジの welcome' });
    assert.equal(v2.code, null, 'ブリッジの置き換えで、閲覧者は切れない');
    assert.equal((await v2.request('sessions')).ok, true);
    // ログに、トークン・nonce・proof は残らない
    const log = s.log();
    for (const secret of [s.token, v.nonce, v.cnonce, v.hello.proof, v.welcome.proof]) assert.equal(log.includes(secret), false);
  } finally { await s.stop(); }
});

test('閲覧者は、ブリッジへの要求の返事を偽装できない（実行中の exec に、同じ id で偽の結果を送っても、届かない）', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--viewer'] });
  try {
    let pendingId = null;
    // exec は、止めておく（返事は、あとで偽の端末が返す）
    const b = bridgeClient(s.url, s.token, { handler: (m) => (m.cmd === 'exec' ? (pendingId = m.id, undefined) : kit.FAKE_STATE) });
    await until(() => s.session()?.status === 'ready', { what: 'ブリッジの ready' });
    const v = await authed(s.url, s.token);
    const exec = godra(['exec', 'return 2', '-s', s.id, '--json']);
    await until(() => pendingId !== null, { what: '偽の端末が exec を受ける' });
    // 閲覧者が、同じ id で「成功」を返す。supervisor は、これを返事として扱わない
    v.sendRaw(JSON.stringify({ id: pendingId, ok: true, result: { value: 'forged' } }));
    v.sendRaw(JSON.stringify({ ev: 'ready' }));
    await v.request('sessions'); // 上の 2 件が処理されたあと
    await sleep(scaled(300));
    b.reply(pendingId, { value: 2 }); // 本物の返事
    const r = await exec;
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out).result, { value: 2 }, '偽の返事ではなく、ブリッジの返事が使われる');
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- 認証前の枠と失敗の回数の共有

test('失敗の回数は、ブリッジと閲覧者で共有する（合わせて 10 回で、その相手を拒否 = 4429）', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--viewer'] });
  try {
    for (let i = 0; i < 5; i += 1) {
      const v = viewerClient(s.url, s.token, { mutate: (h) => ({ ...h, proof: hex(32) }) });
      assert.equal(await closedWith(v), 4401, `閲覧者の失敗 ${i + 1}`);
    }
    for (let i = 0; i < 5; i += 1) {
      const b = bridgeClient(s.url, s.token, { mutate: (h) => ({ ...h, proof: hex(32) }) });
      assert.equal(await closedWith(b), 4401, `ブリッジの失敗 ${i + 1}`);
    }
    // 10 回めまでが数えられた。次は、閲覧者でも、ブリッジでも、正しい proof でも、拒否される（challenge も送らない）
    const v = viewerClient(s.url, s.token);
    assert.equal(await closedWith(v), 4429);
    assert.equal(v.msgs.length, 0);
    const b = bridgeClient(s.url, s.token);
    assert.equal(await closedWith(b), 4429);
    assert.equal(b.msgs.length, 0);
  } finally { await s.stop(); }
});

test('認証前の枠は、ブリッジと閲覧者で共有する。閲覧者の認証が通れば、枠は戻る', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--viewer'], env: { GODRA_EGG_MAX_PRE_AUTH_PER_IP: '2', GODRA_EGG_MAX_VIEWERS: '4' } });
  try {
    // hello を送らずに持ち続ける接続を 2 本（上限）
    const idle1 = viewerClient(s.url, s.token, { send: false });
    const idle2 = viewerClient(s.url, s.token, { send: false });
    await until(() => idle1.challenge && idle2.challenge, { what: '2 本の challenge' });
    // 3 本めは、challenge も返さずに切られる
    const third = viewerClient(s.url, s.token);
    await closedWith(third);
    assert.equal(third.challenge, null, '枠が無いので、challenge も返さない');
    assert.equal(third.welcome, null);
    // 1 本が閉じれば、閲覧者が通る
    idle1.close();
    const a = await until(async () => { const c = viewerClient(s.url, s.token); const ok = await Promise.race([c.ready, c.closed.then(() => false)]); return ok === true ? c : null; }, { what: '枠が戻ったあとの閲覧者の認証' });
    // 認証が通った閲覧者は、枠を持たない: 古い 1 本（idle2）が残っていても、続けて 3 人が通る
    const more = [];
    for (let i = 0; i < 3; i += 1) more.push(await authed(s.url, s.token));
    assert.equal(more.length, 3);
    assert.equal(a.code, null);
    idle2.close();
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- 閲覧者の数の上限

test('閲覧者の数の上限（GODRA_EGG_MAX_VIEWERS、既定 2）: 超えたら、認証のあとに viewer_busy（4409）で閉じる。ほかが切れれば入れる。ブリッジには影響しない', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--viewer'], env: { GODRA_EGG_MAX_VIEWERS: '1' } });
  try {
    assert.equal(s.info.viewer.max, 1);
    const b = bridgeClient(s.url, s.token);
    await until(() => s.session()?.status === 'ready', { what: 'ブリッジの ready' });
    const a = await authed(s.url, s.token);
    const busy = viewerClient(s.url, s.token);
    await busy.ready; // 認証は通る（welcome が返る）
    assert.equal(busy.welcomeOk, true);
    assert.equal(await closedWith(busy), CLOSE_VIEWER_BUSY);
    assert.equal(busy.reason, 'viewer_busy');
    assert.equal(a.code, null, '先の閲覧者は切れない');
    assert.equal((await a.request('sessions')).ok, true);
    // 上限で断ったものは、認証の失敗としては数えない（ログに auth failed が無い）
    assert.equal(/auth failed/.test(s.log()), false);
    // 先の閲覧者が切れたら、入れる
    a.close();
    const c = await until(async () => { const v = viewerClient(s.url, s.token); await v.ready; return (await Promise.race([v.closed, sleep(scaled(300)).then(() => null)])) === null ? v : null; }, { ms: 15_000, what: '空きができたあとの閲覧者' });
    assert.equal((await c.request('sessions')).ok, true);
    assert.equal(b.code, null, 'ブリッジには影響しない');
  } finally { await s.stop(); }
  // 既定は 2
  const d = await serve({ args: ['--viewer'] });
  try {
    assert.equal(d.info.viewer.max, 2);
    await authed(d.url, d.token); await authed(d.url, d.token);
    const third = viewerClient(d.url, d.token);
    assert.equal(await closedWith(third), CLOSE_VIEWER_BUSY);
  } finally { await d.stop(); }
});

test('GODRA_EGG_MAX_VIEWERS が不正なら、起動する前に USAGE（終了コード 2）', { timeout: 60_000 }, async () => {
  for (const bad of ['0', '9', 'many', '1.5']) {
    const r = await serveFails(['--viewer'], { env: { GODRA_EGG_MAX_VIEWERS: bad } });
    assert.equal(r.code, 2, bad);
    assert.match(`${r.out}${r.err}`, /GODRA_EGG_MAX_VIEWERS は 1〜8 の整数/);
  }
});

// ---------------------------------------------------------------- ping

test('閲覧者用の ping: 応える閲覧者は残り、pong を返さない閲覧者は切る。ブリッジの ping とは別', { timeout: 90_000 }, async () => {
  const s = await serve({ args: ['--viewer'], env: { GODRA_EGG_PING_MS: '200' } });
  try {
    const b = bridgeClient(s.url, s.token);
    await until(() => s.session()?.status === 'ready', { what: 'ブリッジの ready' });
    const good = await authed(s.url, s.token);
    const mute = await authed(s.url, s.token, { ws: { autoPong: false } }); // pong を返さない
    await until(() => good.pings >= 2, { what: '閲覧者への ping' });
    assert.equal(await closedWith(mute, 15_000) !== 'timeout', true, 'pong を返さない閲覧者は、切られる');
    assert.equal(good.code, null, 'pong を返す閲覧者は残る');
    assert.equal((await good.request('sessions')).ok, true);
    await sleep(scaled(600));
    assert.equal(b.code, null, '閲覧者の ping は、ブリッジに影響しない');
    assert.ok(b.pings >= 2, 'ブリッジへの ping も、今までどおり');
  } finally { await s.stop(); }
});

test('ping が閲覧者を切っても、ブリッジが居なければ、ブリッジの ping は何もしない（閲覧者だけでも動く）', { timeout: 60_000 }, async () => {
  const s = await serve({ args: ['--viewer'], env: { GODRA_EGG_PING_MS: '200' } });
  try {
    const good = await authed(s.url, s.token);
    await until(() => good.pings >= 3, { what: 'ping' });
    assert.equal(good.code, null);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- 表示と設定

test('起動の表示: --viewer のとき、通信が暗号化されないことと、受ける範囲を出す。無効のときは出さない', { timeout: 90_000 }, async () => {
  const on = await serve({ args: ['--viewer'], json: false });
  try {
    assert.match(on.out, /閲覧者の通信は暗号化されません。画面と入力が同じネットワークの人に見えうる。Tailscale 経由なら Tailscale が暗号化します/);
    assert.match(on.out, /閲覧者を受け付けます（一覧と画面だけ。入力は受けません。同時に 2 人まで）/);
  } finally { await on.stop(); }
  const ctl = await serve({ args: ['--viewer-control'], json: false });
  try {
    assert.match(ctl.out, /閲覧者の通信は暗号化されません/);
    assert.match(ctl.out, /閲覧者を受け付けます（一覧・画面・入力。同時に 2 人まで）/);
  } finally { await ctl.stop(); }
  const off = await serve({ json: false });
  try {
    assert.equal(/閲覧者/.test(off.out), false);
  } finally { await off.stop(); }
});

test('設定: --viewer / --viewer-control（--viewer を含む）、環境変数、config.json で有効にできる。godra.toml からは有効にできない', { timeout: 150_000 }, async () => {
  const check = async (opts, want) => {
    const s = await serve(opts);
    try {
      assert.deepEqual({ enabled: s.info.viewer.enabled, control: s.info.viewer.control }, want);
      assert.equal(!!s.session().viewer?.enabled, want.enabled);
      const v = viewerClient(s.url, s.token);
      if (want.enabled) { assert.equal(await Promise.race([v.ready, v.closed.then(() => false)]), true); assert.deepEqual(v.challenge.caps, ['viewer']); }
      else assert.equal(await closedWith(v), 4401);
    } finally { await s.stop(); }
  };
  await check({ args: ['--viewer'] }, { enabled: true, control: false });
  await check({ args: ['--viewer-control'] }, { enabled: true, control: true });
  await check({ args: ['--viewer', '--viewer-control'] }, { enabled: true, control: true });
  await check({ env: { GODRA_EGG_VIEWER: '1' } }, { enabled: true, control: false });
  await check({ env: { GODRA_EGG_VIEWER_CONTROL: '1' } }, { enabled: true, control: true });
  await check({ env: { GODRA_EGG_VIEWER: '0' } }, { enabled: false, control: false });
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ egg: { viewer: true } }));
  try { await check({}, { enabled: true, control: false }); } finally { fs.rmSync(path.join(state, 'config.json')); }
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ egg: { viewerControl: true } }));
  try { await check({}, { enabled: true, control: true }); } finally { fs.rmSync(path.join(state, 'config.json')); }
  // godra.toml（リポジトリに入るファイル）からは、有効にできない（このマシン全体の設定）
  for (const key of ['viewer', 'viewerControl']) {
    const dir = fs.mkdtempSync(path.join(root, 'proj-'));
    fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n');
    fs.writeFileSync(path.join(dir, 'godra.toml'), `[egg]\n${key} = true\n`);
    const r = await serveFails([], { cwd: dir });
    assert.notEqual(r.code, 0, key);
    assert.match(`${r.out}${r.err}`, new RegExp(`egg\\.${key} は、このマシン全体の設定なので、godra\\.toml には書けません`));
  }
  // 閲覧者のフラグは、egg serve だけのもの
  const other = await godra(['egg', 'ls', '--viewer']);
  assert.equal(other.code, 2);
  assert.match(other.err, /--viewer は egg ls では使えません/);
});
