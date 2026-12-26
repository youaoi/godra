// M69: 閲覧者（viewer）が、Mac で事前に登録したプロジェクトだけを、godra で起動できる（godra egg serve --viewer-control --viewer-run <名前>=<パス>）。
// 実際の `godra egg serve`（127.0.0.1 のポート 0）に、偽の端末（ws）でつなぎ、projects / run を呼ぶ。起動される godra start は本物で、Godot だけ偽（test/fixtures/viewer-run/fake-godot.mjs。
// プロジェクトの中の印のファイルで、遅い・失敗・準備完了にならないを選ぶ）。窓（GUI）は開かない。
//   フラグの検証（--viewer-run だけ・名前の形式・重複・project.godot が無い・17 件目・GODRA_EGG_VIEWER_MAX_RUN）／起動時の表示と --json（パスを出さない）／
//   projects と welcome の features／run の成功（start --gui --realtime --no-exec）と、起動した子の環境（GODRA_SCENARIO_PROJECT を持ち込まない）／
//   ALREADY_RUNNING（session つき）・NO_PROJECT・READ_ONLY・認証前／引数の検証（型・長さ・__proto__・constructor）／
//   BUSY（同時・連打・閲覧者ごと・同時数の上限）／START_FAILED（固定文・パスが出ない）／子プロセスの回収（期限・supervisor の終了）／
//   すべての応答・ログ・表示に、登録したパスが出ない。
// 本物の ~/.local/state/godra は使わない（GODRA_HOME は一時フォルダ）。
import { test as rawTest, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchProject, featuresOf, RUN_MIN_INTERVAL_MS } from '../src/supervisor/viewer.js';
import { acquireGate, scaled } from './helpers/gate.mjs';
import { alive, makeKit, sleep, until } from './fixtures/viewer/kit.mjs';

await acquireGate();

const kit = makeKit('m69');
const { root, state, serve, serveFails, authed, viewerClient, godra } = kit;
after(() => kit.cleanup());

const FAKE = path.resolve('test/fixtures/viewer-run/fake-godot.mjs');
const RUN_ENV = { GODRA_GODOT: FAKE, GODRA_MAX_GUI: '6', GODRA_EGG_MAX_VIEWERS: '8' }; // gui.max は、同時に開ける GUI の数（既定 1）。同時数の上限の確認に、複数を許す
const RUN_TIMEOUT = 90_000;

// ---- 道具 ----
const registered = []; // 登録したパス（すべての応答・ログに出てはいけない）
const seen = []; // 受け取った応答・表示・ログ（最後にまとめて、パスが無いことを確かめる）
let seq = 0;
function mkProject(name, marks = {}) {
  const dir = path.join(root, `proj-${name}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n[application]\nconfig/name="m69"\n');
  for (const [k, v] of Object.entries(marks)) fs.writeFileSync(path.join(dir, k), String(v));
  registered.push(dir);
  return dir;
}
const launches = (dir) => { try { return fs.readFileSync(path.join(dir, 'fake-launches'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const runFlags = (list) => list.flatMap(([n, d]) => ['--viewer-run', `${n}=${d}`]);
const serveRun = (list, { env = {}, args = [] } = {}) => serve({ args: ['--viewer-control', ...runFlags(list), ...args], env: { ...RUN_ENV, ...env } });

const open = []; // いまのテストで開いた閲覧者
const started = new Set(); // 閲覧者から起動したセッション（テストの終わりに止める）
const test = (name, a, b) => rawTest(name, { timeout: RUN_TIMEOUT, ...(typeof a === 'function' ? {} : a) }, async (t) => {
  const fn = typeof a === 'function' ? a : b;
  try { await fn(t); } finally {
    const mine = open.splice(0);
    for (const v of mine) v.close();
    await Promise.all(mine.map((v) => v.closed));
    for (const id of [...started]) { await godra(['stop', '-s', id, '--force']); started.delete(id); }
  }
});
async function viewer(s) {
  const v = await authed(s.url, s.token);
  open.push(v);
  return v;
}
const call = async (v, cmd, args) => {
  const r = await v.request(cmd, args, { timeout: 70_000 });
  seen.push(JSON.stringify(r));
  return r;
};
const code = (r) => (r.ok ? 'ok' : r.error.code);
const runOk = async (v, project) => {
  const r = await call(v, 'run', { project });
  assert.equal(r.ok, true, JSON.stringify(r));
  started.add(r.result.session);
  return r.result;
};
const sessionJson = (id) => JSON.parse(fs.readFileSync(path.join(state, 'sessions', id, 'session.json'), 'utf8'));
const psRows = () => execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
const FIXED = {
  NO_PROJECT: '登録されていないプロジェクトです（Mac で godra egg serve --viewer-run <名前>=<パス> と指定して登録します）',
  ALREADY_RUNNING: 'このプロジェクトは、すでに動いています',
  START_FAILED: 'プロジェクトを起動できませんでした（詳しくは Mac の godra で確かめてください）',
};

// ---------------------------------------------------------------- フラグの検証

test('フラグ: --viewer-run だけ（--viewer-control が無い）は USAGE。--viewer だけでも USAGE', async () => {
  const d = mkProject('flag');
  for (const extra of [[], ['--viewer']]) {
    const r = await serveFails([...extra, '--viewer-run', `a=${d}`], { env: RUN_ENV });
    assert.equal(r.code, 2, `${extra}: ${r.out}${r.err}`);
    assert.match(`${r.out}${r.err}`, /--viewer-control/);
    assert.equal(`${r.out}${r.err}`.includes(d), false, 'パスは出さない');
  }
});

test('フラグ: 名前の形式・重複・パス・project.godot・17 件目・GODRA_EGG_VIEWER_MAX_RUN は、起動する前に USAGE（パスは出さない）', async () => {
  const d = mkProject('ok');
  const noProject = path.join(root, 'plain-folder');
  fs.mkdirSync(noProject, { recursive: true });
  const aFile = path.join(root, 'a-file.txt');
  fs.writeFileSync(aFile, 'x');
  const godotIsDir = path.join(root, 'godot-is-dir');
  fs.mkdirSync(path.join(godotIsDir, 'project.godot'), { recursive: true });
  const missing = path.join(root, 'missing-folder');
  const bad = [
    ['Upper', `Upper=${d}`], ['先頭が記号', `_x=${d}`], ['先頭がハイフン', `-x=${d}`], ['空の名前', `=${d}`], ['空白', `a b=${d}`], ['スラッシュ', `a/b=${d}`],
    ['33 文字', `${'a'.repeat(33)}=${d}`], ['= が無い', 'justname'], ['パスが空', 'a='],
    ['存在しない', `a=${missing}`], ['ファイル', `a=${aFile}`], ['project.godot が無い', `a=${noProject}`], ['project.godot がフォルダ', `a=${godotIsDir}`],
  ];
  for (const [what, value] of bad) {
    const r = await serveFails(['--viewer-control', '--viewer-run', value], { env: RUN_ENV });
    assert.equal(r.code, 2, `${what}: ${r.out}${r.err}`);
    const text = `${r.out}${r.err}`;
    for (const p of [d, noProject, aFile, godotIsDir, missing]) assert.equal(text.includes(p), false, `${what}: パスを出さない`);
  }
  // 重複
  const dup = await serveFails(['--viewer-control', '--viewer-run', `a=${d}`, '--viewer-run', `a=${d}`], { env: RUN_ENV });
  assert.equal(dup.code, 2);
  assert.match(`${dup.out}${dup.err}`, /重複/);
  // 17 件目
  const many = Array.from({ length: 17 }, (_, i) => [`p${i}`, d]);
  const r17 = await serveFails(['--viewer-control', ...runFlags(many)], { env: RUN_ENV });
  assert.equal(r17.code, 2, `${r17.out}${r17.err}`);
  assert.match(`${r17.out}${r17.err}`, /16/);
  // GODRA_EGG_VIEWER_MAX_RUN
  for (const v of ['0', '9', 'abc', '1.5', '-1']) {
    const r = await serveFails(['--viewer-control', '--viewer-run', `a=${d}`], { env: { ...RUN_ENV, GODRA_EGG_VIEWER_MAX_RUN: v } });
    assert.equal(r.code, 2, `MAX_RUN=${v}: ${r.out}${r.err}`);
    assert.match(`${r.out}${r.err}`, /GODRA_EGG_VIEWER_MAX_RUN/);
  }
  // egg serve を動かしているプロジェクト自身は、登録できない（セッションの id が godra start と同じになる）
  const self = await serveFails(['--viewer-control', '--viewer-run', `self=${d}`], { env: RUN_ENV, cwd: d });
  assert.equal(self.code, 2, `${self.out}${self.err}`);
  assert.equal(`${self.out}${self.err}`.includes(d), false);
});

test('フラグ: 16 件までは登録できる。環境変数 GODRA_EGG_VIEWER_RUN では登録できない（フラグだけ）', async () => {
  const d = mkProject('sixteen');
  const sixteen = Array.from({ length: 16 }, (_, i) => [`p${i}`, d]);
  const s = await serveRun(sixteen);
  assert.equal(s.info.viewer.run.count, 16);
  const v = await viewer(s);
  assert.equal(v.welcome.features.includes('run'), true);
  const r = await call(v, 'projects');
  assert.equal(r.result.projects.length, 16);
  await s.stop();
  // 環境変数・設定では登録されない
  const e = await serve({ args: ['--viewer-control'], env: { ...RUN_ENV, GODRA_EGG_VIEWER_RUN: `x=${d}`, GODRA_EGG_VIEWER_RUNS: `x=${d}` } });
  assert.equal(Object.hasOwn(e.info.viewer, 'run'), false);
  const ve = await viewer(e);
  assert.deepEqual(ve.welcome.features, ['jpeg']);
  assert.deepEqual((await call(ve, 'projects')).result, { projects: [], run: false });
});

// ---------------------------------------------------------------- 起動時の表示

test('起動時の表示: 通常の表示と --json（viewer.run は count と名前だけ。既存のキーは変えない）。パスは出さない', async () => {
  const a = mkProject('shown-a');
  const b = mkProject('shown-b');
  const plain = await serve({ json: false, args: ['--viewer-control', ...runFlags([['alpha', a], ['beta', b]])], env: RUN_ENV });
  assert.match(plain.out, /登録したプロジェクトは、iPhone から起動できます（プロジェクトのコードが、この Mac で動きます）。登録した名前だけを表示します/);
  assert.match(plain.out, /alpha/);
  assert.match(plain.out, /beta/);
  seen.push(plain.out, plain.err);
  await plain.stop();
  const j = await serveRun([['alpha', a], ['beta', b]]);
  assert.deepEqual(j.info.viewer, { enabled: true, control: true, max: 8, run: { count: 2, names: ['alpha', 'beta'] } });
  assert.ok(j.info.warnings.some((w) => w.includes('iPhone から起動できます')), '注意に出る');
  seen.push(j.out, j.err, JSON.stringify(j.info), j.log());
  // 登録が無いときの形は、今までと同じ（run を足さない）
  const plainViewer = await serve({ args: ['--viewer-control'], env: RUN_ENV });
  assert.deepEqual(plainViewer.info.viewer, { enabled: true, control: true, max: 8 });
  assert.equal(plainViewer.info.warnings.some((w) => w.includes('iPhone から起動できます')), false);
  // session.json に、パスも名前も入れない
  const sj = JSON.stringify(j.session());
  for (const p of [a, b]) assert.equal(sj.includes(p), false);
  // スーパーバイザーのログにも、パスは無い
  assert.equal(j.log().includes(a), false);
});

// ---------------------------------------------------------------- projects / features

test('projects と welcome の features: 登録があれば projects と run。--viewer-control だけなら jpeg だけ。--viewer は run:false。ブリッジの welcome は変えない', async () => {
  assert.deepEqual(featuresOf(), ['jpeg']);
  assert.deepEqual(featuresOf({ runCount: 2, control: true }), ['jpeg', 'projects', 'run']);
  assert.deepEqual(featuresOf({ runCount: 2, control: false }), ['jpeg', 'projects']);
  assert.deepEqual(featuresOf({ runCount: 0, control: true }), ['jpeg']);
  const a = mkProject('proj-a');
  const b = mkProject('proj-b');
  const s = await serveRun([['alpha', a], ['beta', b]]);
  const v = await viewer(s);
  assert.deepEqual(v.welcome.features, ['jpeg', 'projects', 'run']);
  const r = await call(v, 'projects');
  assert.deepEqual(r.result, { projects: [{ name: 'alpha', running: false, session: null }, { name: 'beta', running: false, session: null }], run: true });
  assert.deepEqual(Object.keys(r.result.projects[0]).sort(), ['name', 'running', 'session'], '項目は決まっている（パスは無い）');
  // ブリッジ宛ての welcome は、今までと同じ（ev と proof だけ）
  const bridge = kit.bridgeClient(s.url, s.token);
  await until(() => bridge.welcomeOk !== null, { what: 'ブリッジの welcome' });
  const bw = bridge.msgs.find((m) => m.ev === 'welcome');
  assert.deepEqual(Object.keys(bw).sort(), ['ev', 'proof']);
  // 登録が無い --viewer-control / --viewer
  const rw = await serve({ args: ['--viewer-control'], env: RUN_ENV });
  const vrw = await viewer(rw);
  assert.deepEqual(vrw.welcome.features, ['jpeg']);
  assert.deepEqual((await call(vrw, 'projects')).result, { projects: [], run: false });
  const ro = await serve({ args: ['--viewer'], env: RUN_ENV });
  const vro = await viewer(ro);
  assert.deepEqual(vro.welcome.features, ['jpeg']);
  assert.deepEqual((await call(vro, 'projects')).result, { projects: [], run: false });
});

// ---------------------------------------------------------------- run の成功

test('run: godra start --gui --realtime --no-exec で起動して、準備完了になってから session を返す。sessions に出る。起動した子の cwd・環境（GODRA_SCENARIO_PROJECT を持ち込まない）', async () => {
  const dir = mkProject('alpha');
  const decoy = mkProject('decoy');
  const s = await serveRun([['alpha', dir]], { env: { GODRA_SCENARIO_PROJECT: decoy } });
  const v = await viewer(s);
  const res = await runOk(v, 'alpha');
  assert.deepEqual(Object.keys(res).sort(), ['name', 'session']);
  assert.equal(res.name, 'alpha');
  // 準備完了になってから返る
  const sj = sessionJson(res.session);
  assert.equal(sj.status, 'ready');
  assert.equal(sj.mode, 'gui', '--gui');
  assert.equal(sj.project, dir, 'cwd = 登録したパス（GODRA_SCENARIO_PROJECT の別のプロジェクトではない）');
  assert.equal(sj.realtime, true, '--realtime');
  assert.notEqual(sj.project, decoy);
  assert.equal(launches(decoy).length, 0);
  // godot に渡った引数: --path は登録したパス。egg のトークンは渡っていない
  const l = launches(dir);
  assert.equal(l.length, 1);
  assert.equal(l[0].argv[l[0].argv.indexOf('--path') + 1], dir);
  assert.notEqual(l[0].token, s.token, 'egg のトークンを、起動したセッションに渡さない');
  assert.equal(fs.readFileSync(path.join(dir, 'fake-launches'), 'utf8').includes(s.token), false);
  // --no-exec: 任意のコードを実行できない
  const ex = await godra(['exec', '1+1', '-s', res.session]);
  assert.notEqual(ex.code, 0, `${ex.out}${ex.err}`);
  assert.match(`${ex.out}${ex.err}`, /exec|EXEC/i);
  // sessions に出る・projects で running になる
  const rows = Object.fromEntries((await call(v, 'sessions')).result.sessions.map((x) => [x.id, x]));
  assert.equal(rows[res.session]?.mode, 'gui');
  assert.equal(rows[res.session]?.status, 'ready');
  assert.deepEqual((await call(v, 'projects')).result.projects, [{ name: 'alpha', running: true, session: res.session }]);
  // 止めると、running が外れる（もう一度起動できる）
  await godra(['stop', '-s', res.session]);
  started.delete(res.session);
  await until(async () => (await call(v, 'projects')).result.projects[0].running === false, { what: '止まったら running が外れる' });
  await sleep(RUN_MIN_INTERVAL_MS + 200); // 同じ閲覧者の間隔
  const again = await runOk(v, 'alpha');
  assert.notEqual(again.session, undefined);
});

test('run: すでに動いている（ALREADY_RUNNING に session つき）。別の閲覧者が起動したものも、手で godra start したものも', async () => {
  const dir = mkProject('already');
  const s = await serveRun([['alpha', dir]]);
  const v1 = await viewer(s);
  const v2 = await viewer(s);
  const res = await runOk(v1, 'alpha');
  const r = await call(v2, 'run', { project: 'alpha' });
  assert.deepEqual(r, { id: r.id, ok: false, error: { code: 'ALREADY_RUNNING', message: FIXED.ALREADY_RUNNING, session: res.session } });
  assert.equal(launches(dir).length, 1, '2 本めは起動しない');
  // 手で止めて、手で起動した（viewer 経由でない）セッションも、ALREADY_RUNNING
  await godra(['stop', '-s', res.session]);
  started.delete(res.session);
  const manual = await godra(['start', '--gui', '--realtime', '--import', 'never', '--json'], { cwd: dir, env: RUN_ENV, timeout: 60_000 });
  assert.equal(manual.code, 0, manual.err);
  const mid = JSON.parse(manual.out).result.id;
  started.add(mid);
  const v3 = await viewer(s); // v2 は、直前の run から 2 秒以内かもしれない（連打の間隔）。別の閲覧者で呼ぶ
  const r2 = await call(v3, 'run', { project: 'alpha' });
  assert.equal(code(r2), 'ALREADY_RUNNING');
  assert.equal(r2.error.session, mid);
  assert.deepEqual((await call(v3, 'projects')).result.projects, [{ name: 'alpha', running: true, session: mid }]);
});

// ---------------------------------------------------------------- 断る要求

test('NO_PROJECT / READ_ONLY / 認証前: 登録に無い名前・--viewer だけ・認証前の接続からは、起動しない', async () => {
  const dir = mkProject('refuse');
  const s = await serveRun([['alpha', dir]]);
  const v = await viewer(s);
  const r = await call(v, 'run', { project: 'nope' });
  assert.deepEqual(r.error, { code: 'NO_PROJECT', message: FIXED.NO_PROJECT });
  // --viewer だけ（入力を受けない）: 引数が不正でも、検証より先に READ_ONLY
  const ro = await serve({ args: ['--viewer'], env: RUN_ENV });
  const vro = await viewer(ro);
  for (const args of [{ project: 'alpha' }, undefined, { project: [] }, { x: 1 }]) assert.equal(code(await call(vro, 'run', args)), 'READ_ONLY', JSON.stringify(args));
  // --viewer-control だけ（登録が無い）: どの名前も NO_PROJECT
  const rw = await serve({ args: ['--viewer-control'], env: RUN_ENV });
  assert.equal(code(await call(await viewer(rw), 'run', { project: 'alpha' })), 'NO_PROJECT');
  // 認証前の接続（hello を送らない・間違った proof）は、run を送っても通らない
  const noHello = viewerClient(s.url, s.token, { send: false });
  open.push(noHello);
  await until(() => noHello.challenge, { what: 'challenge' });
  noHello.sendRaw(JSON.stringify({ id: 1, cmd: 'run', args: { project: 'alpha' } }));
  const bad = viewerClient(s.url, s.token, { mutate: (h) => ({ ...h, proof: 'f'.repeat(64) }) });
  open.push(bad);
  await Promise.all([noHello.closed, bad.closed]);
  assert.equal(noHello.code, 4401);
  assert.equal(bad.code, 4401);
  assert.equal(noHello.msgs.some((m) => m.id === 1), false, '応答は返らない');
  assert.equal(launches(dir).length, 0);
  assert.equal(fs.readdirSync(path.join(state, 'sessions')).some((id) => { try { return sessionJson(id).project === dir; } catch { return false; } }), false, '起動していない');
});

test('run の引数の検証: 型・長さ・余計な引数は USAGE。__proto__・constructor などの名前は NO_PROJECT。どれも起動しない', async () => {
  const dir = mkProject('args');
  const s = await serveRun([['alpha', dir]]);
  const v = await viewer(s);
  const usage = [
    undefined, {}, { project: '' }, { project: 123 }, { project: null }, { project: true }, { project: ['alpha'] }, { project: { name: 'alpha' } }, { project: { toString: 1 } },
    { project: 'a'.repeat(65) }, { project: 'a'.repeat(4000) },
    { project: 'alpha', extra: 1 }, { project: 'alpha', path: '/tmp' }, { project: 'alpha', scene: 'res://x.tscn' }, { project: 'alpha', args: ['--x'] }, { project: 'alpha', session: 'abc' },
    { name: 'alpha' }, { path: dir }, { project: 'alpha', project2: 'x' }, [], 'alpha', 7,
  ];
  for (const args of usage) {
    const r = await call(v, 'run', args);
    assert.equal(code(r), 'USAGE', `${JSON.stringify(args)?.slice(0, 80)} → ${JSON.stringify(r).slice(0, 200)}`);
  }
  // __proto__ をキーにしたもの（JSON.parse は自前のプロパティにする）
  const raw = await new Promise((resolve, reject) => {
    const id = 4242;
    const t = setTimeout(() => reject(new Error('応答が来ません')), scaled(10_000));
    v.replies.set(id, (m) => { clearTimeout(t); resolve(m); });
    v.sendRaw(`{"id":${id},"cmd":"run","args":{"__proto__":{"project":"alpha"}}}`);
  });
  assert.equal(code(raw), 'USAGE');
  const raw2 = await new Promise((resolve, reject) => {
    const id = 4243;
    const t = setTimeout(() => reject(new Error('応答が来ません')), scaled(10_000));
    v.replies.set(id, (m) => { clearTimeout(t); resolve(m); });
    v.sendRaw(`{"id":${id},"cmd":"run","args":{"project":"alpha","__proto__":{"project":"alpha"}}}`);
  });
  assert.equal(code(raw2), 'USAGE');
  for (const name of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf', 'ALPHA', 'alpha ', ' alpha', 'alpha\n', '../alpha', '__defineGetter__']) {
    const r = await call(v, 'run', { project: name });
    assert.equal(code(r), 'NO_PROJECT', `${JSON.stringify(name)} → ${JSON.stringify(r)}`);
    assert.equal(r.error.message, FIXED.NO_PROJECT);
  }
  assert.equal(launches(dir).length, 0, '1 度も起動していない');
  // 検証で断ったものは、連打の間隔に数えない（正しい名前が、すぐ通る）
  const ok = await runOk(v, 'alpha');
  assert.equal(launches(dir).length, 1);
  assert.ok(ok.session);
  // projects は引数を見ない・返す形は決まっている
  assert.deepEqual(Object.keys((await call(v, 'projects', { project: 'x', path: '/tmp' })).result).sort(), ['projects', 'run']);
});

// ---------------------------------------------------------------- BUSY

test('BUSY: 起動の実行中は、別の閲覧者の run も BUSY（同時に走る起動は 1 件）。終わったら通る', async () => {
  const slow = mkProject('slow', { 'fake-delay-ms': 2500 });
  const other = mkProject('other');
  const s = await serveRun([['slow', slow], ['other', other]]);
  const v1 = await viewer(s);
  const v2 = await viewer(s);
  const first = call(v1, 'run', { project: 'slow' });
  await until(() => launches(slow).length === 1 || fs.existsSync(path.join(slow, 'fake-launches')), { what: '起動が始まる' });
  const busy = await call(v2, 'run', { project: 'other' });
  assert.equal(code(busy), 'BUSY', JSON.stringify(busy));
  assert.equal(launches(other).length, 0);
  // 同じ閲覧者の、同じ名前も BUSY
  assert.equal(code(await call(v1, 'run', { project: 'slow' })), 'BUSY');
  const r = await first;
  assert.equal(r.ok, true, JSON.stringify(r));
  started.add(r.result.session);
  // 終わったあとは、別の閲覧者の run が通る
  const ok = await runOk(v2, 'other');
  assert.ok(ok.session);
  assert.equal(launches(slow).length, 1);
});

test('BUSY: 同じ閲覧者の連打（直前の run から 2 秒）は BUSY。ほかの閲覧者には効かない', async () => {
  const dir = mkProject('rapid');
  const s = await serveRun([['alpha', dir]]);
  const v1 = await viewer(s);
  const v2 = await viewer(s);
  const res = await runOk(v1, 'alpha');
  await sleep(RUN_MIN_INTERVAL_MS + 300);
  // 1 本め: ALREADY_RUNNING。続けて送った 2 本めは、2 秒以内なので BUSY
  const [a, b] = await Promise.all([call(v1, 'run', { project: 'alpha' }), call(v1, 'run', { project: 'alpha' })]);
  assert.equal(code(a), 'ALREADY_RUNNING');
  assert.equal(a.error.session, res.session);
  assert.equal(code(b), 'BUSY');
  // ほかの閲覧者は、この閲覧者の間隔に数えられない
  assert.equal(code(await call(v2, 'run', { project: 'alpha' })), 'ALREADY_RUNNING');
  // 2 秒たてば、また通る（今度は ALREADY_RUNNING まで進む）
  await until(async () => code(await call(v1, 'run', { project: 'alpha' })) === 'ALREADY_RUNNING', { ms: 10_000, what: '間隔のあと' });
  assert.equal(launches(dir).length, 1);
});

test('BUSY: viewer から起動したセッションの同時数の上限（GODRA_EGG_VIEWER_MAX_RUN。既定 2）。止めると、また起動できる', async () => {
  const dirs = ['a', 'b', 'c'].map((n) => mkProject(`cap-${n}`));
  const s = await serveRun(dirs.map((d, i) => [`p${i}`, d]));
  const run = async (name) => call(await viewer(s), 'run', { project: name }); // 閲覧者ごとの間隔に当たらないよう、毎回別の接続
  const r0 = await run('p0');
  const r1 = await run('p1');
  assert.equal(r0.ok && r1.ok, true, `${JSON.stringify(r0)} ${JSON.stringify(r1)}`);
  started.add(r0.result.session);
  started.add(r1.result.session);
  const r2 = await run('p2');
  assert.equal(code(r2), 'BUSY', JSON.stringify(r2));
  assert.equal(launches(dirs[2]).length, 0, '上限のときは起動しない');
  await godra(['stop', '-s', r0.result.session]);
  started.delete(r0.result.session);
  const r3 = await run('p2');
  assert.equal(r3.ok, true, JSON.stringify(r3));
  started.add(r3.result.session);
  // 上限を 1 にすると、1 本で BUSY
  const one = await serveRun([['q0', mkProject('one-a')], ['q1', mkProject('one-b')]], { env: { GODRA_EGG_VIEWER_MAX_RUN: '1' } });
  const o0 = await call(await viewer(one), 'run', { project: 'q0' });
  assert.equal(o0.ok, true, JSON.stringify(o0));
  started.add(o0.result.session);
  assert.equal(code(await call(await viewer(one), 'run', { project: 'q1' })), 'BUSY');
});

// ---------------------------------------------------------------- START_FAILED

test('START_FAILED: 起動に失敗すると固定の文だけ（パス・Godot の出力・内部のエラーを返さない）。失敗のあとも、次の起動を受ける', async () => {
  const broken = mkProject('broken', { 'fake-die': '1' });
  const gone = mkProject('gone');
  const fine = mkProject('fine');
  const s = await serveRun([['broken', broken], ['gone', gone], ['fine', fine]]);
  const v = await viewer(s);
  const r = await call(v, 'run', { project: 'broken' });
  assert.deepEqual(r.error, { code: 'START_FAILED', message: FIXED.START_FAILED });
  assert.equal(launches(broken).length, 1);
  // 登録したあとにフォルダが消えた: 起動できないが、固定の文だけ。projects は答える
  fs.rmSync(gone, { recursive: true, force: true });
  await sleep(RUN_MIN_INTERVAL_MS + 300);
  const g = await call(v, 'run', { project: 'gone' });
  assert.deepEqual(g.error, { code: 'START_FAILED', message: FIXED.START_FAILED });
  assert.equal((await call(v, 'projects')).result.projects.length, 3);
  // 失敗は、起動の実行中の印を残さない（BUSY のままにならない）
  await sleep(RUN_MIN_INTERVAL_MS + 300);
  const ok = await runOk(v, 'fine');
  assert.ok(ok.session);
  // ログには、名前だけ（パス・Godot の出力は残さない）
  const log = s.log();
  assert.match(log, /viewer: run broken の起動に失敗しました/);
  assert.equal(registered.some((p) => log.includes(p)), false, 'ログにパスは無い');
  assert.equal(log.includes('FAKE-GODOT'), false);
  seen.push(log);
});

// ---------------------------------------------------------------- 子プロセスの回収

test('子プロセスの回収: 期限を過ぎた godra start は SIGKILL で回収する（launchProject）。失敗した起動の子も残らない', async () => {
  Object.assign(process.env, { GODRA_GODOT: FAKE, GODRA_MAX_GUI: '6' }); // launchProject は、このプロセスの環境を継承する（egg serve の supervisor と同じ）
  const hang = mkProject('hang', { 'fake-hang': '1' });
  let child = null;
  const t0 = Date.now();
  await assert.rejects(launchProject(hang, { timeoutMs: scaled(3000), track: (c) => { if (c) child = c; } }), (e) => e.code === 'START_FAILED' && e.message === FIXED.START_FAILED && e.viewerSafe === true);
  assert.ok(child, '子を追跡した');
  assert.ok(Date.now() - t0 < 30_000);
  assert.equal(alive(child.pid), false, 'godra start の子が残っていない');
  assert.equal(child.signalCode, 'SIGKILL');
  // ここで残るのは、独立した supervisor（--timeout で自分で終わる）。テストの後始末（stop --all）が止める
  const die = mkProject('die', { 'fake-die': '1' });
  let child2 = null;
  await assert.rejects(launchProject(die, { track: (c) => { if (c) child2 = c; } }), (e) => e.code === 'START_FAILED');
  assert.equal(alive(child2.pid), false);
  // 起動の引数は固定（閲覧者の値は入らない）: 成功すると id を返す
  const fine = mkProject('fine-unit');
  const id = await launchProject(fine);
  started.add(id);
  assert.match(id, /^[0-9a-f]{8}$/);
  assert.equal(sessionJson(id).project, fine);
});

test('子プロセスの回収: supervisor が終わるとき、起動の途中の godra start を回収する（起動済みのセッションは残る）', async () => {
  const slow = mkProject('closing', { 'fake-delay-ms': 30_000 });
  const done = mkProject('closing-done');
  const s = await serveRun([['slow', slow], ['done', done]]);
  const sup = s.session().pid;
  const v = await viewer(s);
  const finished = await runOk(v, 'done'); // 起動済み（独立したセッション）
  await sleep(RUN_MIN_INTERVAL_MS + 300);
  v.request('run', { project: 'slow' }, { timeout: 5000 }).catch(() => null); // supervisor が終わると、接続ごと切れる。応答は返らない（待たない。短い待ち上限で、テストの終了を遅らせない）
  const child = await until(() => psRows().find((r) => r.ppid === sup && /bin\/godra\.js start /.test(r.cmd)), { what: '起動の途中の godra start' });
  // 起動の引数は固定（いまの godra の bin・start --gui --realtime --no-exec --json）。閲覧者の値も、パスも入っていない
  assert.match(child.cmd, new RegExp(`${path.resolve('bin/godra.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} start --gui --realtime --no-exec --json --timeout 45s$`));
  assert.equal(child.cmd.includes(slow), false);
  await s.stop();
  await until(() => !alive(child.pid), { what: '起動の途中の子が回収される' });
  // 起動済みのセッションは、serve が終わっても残る
  assert.equal(alive(sessionJson(finished.session).pid), true);
});

// ---------------------------------------------------------------- パスが出ない

test('すべての応答・表示・ログに、登録したパスも、状態フォルダも出ない', async () => {
  const dir = mkProject('final');
  const s = await serveRun([['alpha', dir], ['missing', mkProject('final-b')]]);
  const v = await viewer(s);
  await call(v, 'sessions');
  await call(v, 'projects');
  await call(v, 'run', { project: 'nope' });
  await call(v, 'run', { project: dir }); // パスそのものを名前に渡しても、通らない
  await call(v, 'run', { project: 'alpha', path: dir });
  const res = await runOk(v, 'alpha');
  await sleep(RUN_MIN_INTERVAL_MS + 300);
  await call(v, 'run', { project: 'alpha' }); // ALREADY_RUNNING
  await call(v, 'projects');
  seen.push(s.out, s.err, s.log(), JSON.stringify(v.msgs), JSON.stringify(v.others));
  const all = seen.join('\n');
  assert.ok(all.length > 1000, '検査する内容がある');
  for (const p of registered) assert.equal(all.includes(p), false, `出てはいけない値: ${p}`);
  assert.equal(all.includes(root), false, '一時フォルダ（状態フォルダ・プロジェクトの置き場）');
  assert.equal(all.includes(state), false);
  assert.ok(res.session);
});
