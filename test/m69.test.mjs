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
import { launchProject, featuresOf, createViewers, verifyProject, abortStart, startEnv, START_ENV_ALLOW, RUN_MIN_INTERVAL_MS } from '../src/supervisor/viewer.js';
import { isActive } from '../src/core/session.js';
import { projectId } from '../src/core/paths.js';
import { acquireGate, scaled } from './helpers/gate.mjs';
import { alive, makeKit, sleep, until } from './fixtures/viewer/kit.mjs';

await acquireGate();

const kit = makeKit('m69');
const { root, state, serve, serveFails, authed, viewerClient, godra } = kit;
after(() => kit.cleanup());

const FAKE = path.resolve('test/fixtures/viewer-run/fake-godot.mjs');
const INTERVAL = 300; // run の間隔（GODRA_EGG_VIEWER_RUN_INTERVAL_MS）。既定は 2000 だが、テストでは短くする（既定の値そのものは、専用のテストで確かめる）
const RUN_ENV = { GODRA_GODOT: FAKE, GODRA_MAX_GUI: '6', GODRA_EGG_MAX_VIEWERS: '8', GODRA_EGG_VIEWER_RUN_INTERVAL_MS: String(INTERVAL) }; // gui.max は、同時に開ける GUI の数（既定 1）。同時数の上限の確認に、複数を許す
const gap = () => sleep(INTERVAL + 150); // 直前の run の完了から、間隔が過ぎるまで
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
const psHas = (id) => psRows().some((r) => r.cmd.includes('__supervise') && r.cmd.includes(`/sessions/${id}/`));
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
  await gap(); // 同じ閲覧者の間隔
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
  // 終わったあとは、間隔のあとに、別の閲覧者の run が通る
  await gap();
  const ok = await runOk(v2, 'other');
  assert.ok(ok.session);
  assert.equal(launches(slow).length, 1);
});

test('BUSY（V-4）: 接続ごとの間隔は、直前の run の「完了」から数える。ALREADY_RUNNING のように起動しないものも数える（連打は断る）', async () => {
  const dir = mkProject('rapid', { 'fake-delay-ms': 1800 }); // 起動に、間隔より長くかかる
  const s = await serveRun([['alpha', dir]], { env: { GODRA_EGG_VIEWER_RUN_INTERVAL_MS: '1500' } });
  const v1 = await viewer(s);
  const res = await runOk(v1, 'alpha'); // 起動に、間隔（1.5 秒）より長くかかる。開始時刻から数えると、もう間隔は過ぎている
  const b0 = await call(v1, 'run', { project: 'alpha' });
  assert.equal(code(b0), 'BUSY', '完了から間隔が過ぎるまでは、同じ接続の run を断る');
  assert.equal(typeof b0.error.retryAfterMs, 'number');
  assert.ok(b0.error.retryAfterMs > 0 && b0.error.retryAfterMs <= 1500, `retryAfterMs=${b0.error.retryAfterMs}`);
  assert.equal(b0.error.message, '前の要求を処理中です。少し待ってからやり直してください', '固定文は変えない');
  assert.deepEqual(Object.keys(b0.error).sort(), ['code', 'message', 'retryAfterMs']);
  // 1 本め: ALREADY_RUNNING。続けて送った 2 本めは、間隔の内なので BUSY
  await sleep(b0.error.retryAfterMs + 100);
  const [a, b] = await Promise.all([call(v1, 'run', { project: 'alpha' }), call(v1, 'run', { project: 'alpha' })]);
  assert.equal(code(a), 'ALREADY_RUNNING');
  assert.equal(a.error.session, res.session);
  assert.equal(code(b), 'BUSY');
  // 起動しない run（ALREADY_RUNNING）は、サーバー全体の間隔には数えない（別の接続は、すぐ ALREADY_RUNNING まで進む）
  assert.equal(code(await call(await viewer(s), 'run', { project: 'alpha' })), 'ALREADY_RUNNING');
  assert.equal(launches(dir).length, 1);
});

test('BUSY（V-4）: サーバー全体の間隔。接続を切って張り直しても、直前の起動の完了から間隔が過ぎるまで、次の起動は断る。BUSY に retryAfterMs', async () => {
  const a = mkProject('srv-a');
  const b = mkProject('srv-b');
  const s = await serveRun([['a', a], ['b', b]], { env: { GODRA_EGG_VIEWER_RUN_INTERVAL_MS: '1500' } });
  const v1 = await viewer(s);
  await runOk(v1, 'a');
  v1.close();
  await v1.closed;
  // 新しい接続（接続ごとの間隔は 0 から）でも、断られる
  for (let i = 0; i < 2; i++) {
    const again = await viewer(s);
    const r = await call(again, 'run', { project: 'b' });
    assert.equal(code(r), 'BUSY', JSON.stringify(r));
    assert.ok(Number.isFinite(r.error.retryAfterMs) && r.error.retryAfterMs > 0 && r.error.retryAfterMs <= 1500, `retryAfterMs=${r.error.retryAfterMs}`);
    assert.equal(launches(b).length, 0, '断った run は、godra start を起動しない');
    again.close();
    await again.closed;
  }
  // 間隔のあとは通る（retryAfterMs だけ待てばよい）
  await sleep(1600);
  const ok = await runOk(await viewer(s), 'b');
  assert.ok(ok.session);
});

test('BUSY（V-4）: 起動の失敗（START_FAILED）が続くと、間隔が倍々に延びる（間隔 → 2 倍 → 4 倍…。上限 30 秒）。成功で戻る。間隔 0 なら、どちらも無い', async () => {
  const broken = mkProject('back-broken', { 'fake-die': '1' });
  const fine = mkProject('back-fine');
  const fine2 = mkProject('back-fine2');
  const IV = 500;
  const s = await serveRun([['broken', broken], ['fine', fine], ['fine2', fine2]], { env: { GODRA_EGG_VIEWER_RUN_INTERVAL_MS: String(IV) } });
  const conn = async () => viewer(s); // 接続ごとの間隔に当たらないよう、毎回別の接続
  assert.equal(code(await call(await conn(), 'run', { project: 'broken' })), 'START_FAILED'); // 1 回め: 次は IV 後から
  await sleep(IV + 150);
  assert.equal(code(await call(await conn(), 'run', { project: 'broken' })), 'START_FAILED'); // 2 回め（IV 後なので通った）: 次は 2 × IV 後から
  await sleep(IV + 150); // 1 × IV では、まだ足りない
  const busy = await call(await conn(), 'run', { project: 'fine' });
  assert.equal(code(busy), 'BUSY', JSON.stringify(busy));
  assert.ok(busy.error.retryAfterMs > 0 && busy.error.retryAfterMs <= 2 * IV, `retryAfterMs=${busy.error.retryAfterMs}`);
  assert.equal(launches(fine).length, 0);
  await sleep(busy.error.retryAfterMs + 150);
  const ok = await runOk(await conn(), 'fine'); // 成功: 失敗の連続が 0 に戻る
  assert.ok(ok.session);
  await sleep(IV + 150); // 戻ったので、1 × IV で足りる
  assert.equal(code(await call(await conn(), 'run', { project: 'broken' })), 'START_FAILED');
  await sleep(IV + 150);
  assert.ok((await runOk(await conn(), 'fine2')).session);
  // 間隔 0（GODRA_EGG_VIEWER_RUN_INTERVAL_MS=0）: 間隔もバックオフも無い
  const x = mkProject('zero-a');
  const y = mkProject('zero-b');
  const z = await serveRun([['x', x], ['y', y]], { env: { GODRA_EGG_VIEWER_RUN_INTERVAL_MS: '0' } });
  await runOk(await viewer(z), 'x');
  assert.ok((await runOk(await viewer(z), 'y')).session, '直後の別の起動も通る');
});

test('BUSY（V-4）: 間隔の環境変数の検証（GODRA_EGG_VIEWER_RUN_INTERVAL_MS は 0〜60000、GODRA_EGG_VIEWER_RUN_TIMEOUT_MS は 1000〜300000、GODRA_EGG_VIEWER_RUN_ENV は名前の並び）。既定の間隔は 2000', async () => {
  assert.equal(RUN_MIN_INTERVAL_MS, 2000);
  const d = mkProject('envcheck');
  const bad = [['GODRA_EGG_VIEWER_RUN_INTERVAL_MS', '-1'], ['GODRA_EGG_VIEWER_RUN_INTERVAL_MS', '60001'], ['GODRA_EGG_VIEWER_RUN_INTERVAL_MS', 'abc'], ['GODRA_EGG_VIEWER_RUN_INTERVAL_MS', '1.5'],
    ['GODRA_EGG_VIEWER_RUN_TIMEOUT_MS', '999'], ['GODRA_EGG_VIEWER_RUN_TIMEOUT_MS', '300001'], ['GODRA_EGG_VIEWER_RUN_TIMEOUT_MS', 'x'],
    ['GODRA_EGG_VIEWER_RUN_ENV', 'lower'], ['GODRA_EGG_VIEWER_RUN_ENV', 'A B'], ['GODRA_EGG_VIEWER_RUN_ENV', 'GODRA_TOKEN'], ['GODRA_EGG_VIEWER_RUN_ENV', 'FOO,GODRA_START_PIN']];
  for (const [k, v] of bad) {
    const r = await serveFails(['--viewer-control', '--viewer-run', `a=${d}`], { env: { ...RUN_ENV, [k]: v } });
    assert.equal(r.code, 2, `${k}=${v}: ${r.out}${r.err}`);
    assert.match(`${r.out}${r.err}`, new RegExp(k));
  }
  // --viewer-run が無いときは、読まない（登録が無ければ使わない値）。範囲の端は通る
  const ok = await serve({ args: ['--viewer-control', '--viewer-run', `a=${d}`], env: { ...RUN_ENV, GODRA_EGG_VIEWER_RUN_INTERVAL_MS: '60000', GODRA_EGG_VIEWER_RUN_TIMEOUT_MS: '1000', GODRA_EGG_VIEWER_RUN_ENV: 'GODRA_TTL, GODRA_USERDIR_ALLOW' } });
  assert.equal(ok.info.viewer.run.count, 1);
});

test('BUSY: viewer から起動したセッションの同時数の上限（GODRA_EGG_VIEWER_MAX_RUN。既定 2）。止めると、また起動できる', async () => {
  const dirs = ['a', 'b', 'c'].map((n) => mkProject(`cap-${n}`));
  const s = await serveRun(dirs.map((d, i) => [`p${i}`, d]));
  const run = async (name) => { await gap(); return call(await viewer(s), 'run', { project: name }); }; // 間隔（直前の起動の完了から）に当たらないよう、待ってから、別の接続で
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
  await gap();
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
  await gap();
  const g = await call(v, 'run', { project: 'gone' });
  assert.deepEqual(g.error, { code: 'START_FAILED', message: FIXED.START_FAILED });
  assert.equal((await call(v, 'projects')).result.projects.length, 3);
  // 失敗は、起動の実行中の印を残さない（BUSY のままにならない）
  await gap();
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
  await assert.rejects(launchProject(hang, { timeoutMs: scaled(3000), id: projectId(hang), track: (c) => { if (c) child = c; } }), (e) => e.code === 'START_FAILED' && e.message === FIXED.START_FAILED && e.viewerSafe === true);
  assert.ok(child, '子を追跡した');
  assert.ok(Date.now() - t0 < 30_000);
  assert.equal(alive(child.pid), false, 'godra start の子が残っていない');
  assert.equal(child.signalCode, 'SIGKILL');
  // 切り離された supervisor（と Godot）も残らない（以前は、ここに残って --timeout まで動き続けた）
  assert.equal(isActive(projectId(hang)), false);
  assert.equal(psHas(projectId(hang)), false);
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
  await gap();
  v.request('run', { project: 'slow' }, { timeout: 5000 }).catch(() => null); // supervisor が終わると、接続ごと切れる。応答は返らない（待たない。短い待ち上限で、テストの終了を遅らせない）
  const child = await until(() => psRows().find((r) => r.ppid === sup && /bin\/godra\.js start /.test(r.cmd)), { what: '起動の途中の godra start' });
  // 起動の引数は固定（いまの godra の bin・start --gui --realtime --no-exec --json）。閲覧者の値も、パスも入っていない
  assert.match(child.cmd, new RegExp(`${path.resolve('bin/godra.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} start --gui --realtime --no-exec --no-takeover --wait 0s --json --timeout 45s --name slow$`));
  assert.equal(child.cmd.includes(slow), false);
  const slowId = projectId(slow);
  await until(() => launches(slow).length === 1, { what: '偽の Godot が動き出す（起動の途中のセッションがある）' });
  const slowPid = launches(slow)[0].pid;
  await s.stop();
  await until(() => !alive(child.pid), { what: '起動の途中の子が回収される' });
  // godra start だけでなく、その起動で出来かけたセッション（切り離された supervisor と Godot）も残らない（V-3）
  await until(() => !isActive(slowId) && !alive(slowPid), { what: '起動の途中のセッションが止まる' });
  assert.equal(psRows().some((r) => r.cmd.includes('__supervise') && r.cmd.includes(`/sessions/${slowId}/`)), false);
  // 起動済みのセッションは、serve が終わっても残る
  assert.equal(alive(sessionJson(finished.session).pid), true);
});

// ---------------------------------------------------------------- 監査 第 5 回（V-1〜V-7）

const pidsOf = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number); } catch { return []; } };
const unitEnv = () => Object.assign(process.env, { GODRA_GODOT: FAKE, GODRA_MAX_GUI: '6' }); // launchProject は、このプロセスの環境を（許可リストを通して）引き継ぐ
const pinOf = (dir) => { const st = fs.statSync(dir, { bigint: true }); return `${st.dev}:${st.ino}`; };

test('V-1: viewer の run は、ほかの（登録外の）GUI セッションの貸出を、期限切れでも奪わない。同じ状況で、通常の godra start --gui は奪う（対照）', async () => {
  const guiEnv = { GODRA_MAX_GUI: '1', GODRA_GUI_MIN_EXPECT: '1s', GODRA_GUI_DEFAULT_EXPECT: '1s', GODRA_GUI_GRACE: '1.0' }; // 貸出は 1 つ。想定 1 秒・倍率 1.0 = 1 秒後から奪える
  const other = mkProject('gui-other'); // 登録していないプロジェクト
  const alpha = mkProject('gui-alpha');
  const s = await serveRun([['alpha', alpha]], { env: guiEnv });
  const x = await godra(['start', '--gui', '--realtime', '--import', 'never', '--json'], { cwd: other, env: { ...RUN_ENV, ...guiEnv }, timeout: 60_000 });
  assert.equal(x.code, 0, x.err);
  const xid = JSON.parse(x.out).result.id;
  started.add(xid);
  const xpid = sessionJson(xid).pid;
  await sleep(1500); // 貸出が、奪える状態になる
  const v = await viewer(s);
  const r = await call(v, 'run', { project: 'alpha' });
  assert.deepEqual(r.error, { code: 'START_FAILED', message: FIXED.START_FAILED }, JSON.stringify(r));
  assert.equal(alive(xpid), true, '登録外のセッションは、止まらない');
  assert.equal(fs.existsSync(path.join(state, 'sessions', xid, 'last-exit.json')), false, 'LEASE_TAKEN を書かれていない');
  assert.equal(launches(alpha).length, 0, '起動していない');
  // 対照: --no-takeover の無い、同じ godra start --gui は、期限切れの貸出を奪って、相手を止める（このテストの状況が、奪える状況である証拠）
  const t = await godra(['start', '--gui', '--realtime', '--import', 'never', '--json'], { cwd: alpha, env: { ...RUN_ENV, ...guiEnv }, timeout: 60_000 });
  assert.equal(t.code, 0, t.err);
  started.add(JSON.parse(t.out).result.id);
  await until(() => !alive(xpid), { what: '奪われた側が止まる' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'sessions', xid, 'last-exit.json'), 'utf8')).reason, 'LEASE_TAKEN');
});

test('V-2: 登録したあとに project.godot が消えても、親のプロジェクト（未登録）を起動しない。シンボリックリンクへの差し替えも断る', async () => {
  const parent = mkProject('v2-parent');
  const sub = path.join(parent, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'project.godot'), 'config_version=5\n');
  registered.push(sub);
  const evil = mkProject('v2-evil'); // 登録していないプロジェクト
  const swap = mkProject('v2-swap');
  const s = await serveRun([['sub', sub], ['swap', swap]]);
  const v = await viewer(s);
  // 親遡り: sub の project.godot が消えた
  fs.rmSync(path.join(sub, 'project.godot'));
  const r = await call(v, 'run', { project: 'sub' });
  assert.deepEqual(r.error, { code: 'START_FAILED', message: FIXED.START_FAILED }, JSON.stringify(r));
  assert.equal(launches(parent).length, 0, '親のプロジェクトを起動していない');
  assert.equal(isActive(projectId(parent)), false);
  // 差し替え: 登録したフォルダが、別のプロジェクトへのシンボリックリンクになった
  await gap();
  fs.renameSync(swap, `${swap}.bak`);
  fs.symlinkSync(evil, swap);
  const w = await call(v, 'run', { project: 'swap' });
  assert.deepEqual(w.error, { code: 'START_FAILED', message: FIXED.START_FAILED }, JSON.stringify(w));
  assert.equal(launches(evil).length, 0, '差し替え先のプロジェクトを起動していない');
  assert.equal(isActive(projectId(evil)), false);
  assert.equal(registered.some((p) => JSON.stringify([r, w]).includes(p)), false);
});

test('V-2（単体）: verifyProject（実パス・dev/ino・直下の project.godot が通常のファイル）。godra start の GODRA_START_PIN は、親を遡らず、同じフォルダだけを起動する', async () => {
  unitEnv();
  const mk = (n) => { const d = mkProject(n); const st = fs.statSync(d, { bigint: true }); return { name: n, dir: d, id: projectId(d), dev: String(st.dev), ino: String(st.ino) }; };
  const e = mk('v2u-ok');
  verifyProject(e); // 変わっていない
  const bad = (entry, what) => assert.throws(() => verifyProject(entry), (x) => x.code === 'START_FAILED' && x.message === FIXED.START_FAILED && !x.message.includes(entry.dir), what);
  bad({ ...e, ino: '1' }, '別のフォルダに入れ替わった（ino が違う）');
  bad({ ...e, dev: '1' }, 'dev が違う');
  bad({ ...e, dir: `${e.dir}-nothing` }, 'フォルダが無い');
  const nogodot = mk('v2u-nogodot');
  fs.rmSync(path.join(nogodot.dir, 'project.godot'));
  bad(nogodot, 'project.godot が無い');
  const symgodot = mk('v2u-symgodot');
  fs.rmSync(path.join(symgodot.dir, 'project.godot'));
  fs.symlinkSync(path.join(e.dir, 'project.godot'), path.join(symgodot.dir, 'project.godot'));
  bad(symgodot, 'project.godot がシンボリックリンク（通常のファイルではない）');
  const link = mk('v2u-link');
  fs.renameSync(link.dir, `${link.dir}.bak`);
  fs.symlinkSync(e.dir, link.dir);
  bad(link, 'フォルダがシンボリックリンクに差し替わった');
  // GODRA_START_PIN: 検査のあとで project.godot が消えても（検査から起動の間に）、親のプロジェクトを起動しない
  const parent = mkProject('v2u-parent');
  const sub = path.join(parent, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'project.godot'), 'config_version=5\n');
  registered.push(sub);
  const pin = pinOf(sub);
  fs.rmSync(path.join(sub, 'project.godot'));
  await assert.rejects(launchProject(sub, { pin }), (x) => x.code === 'START_FAILED' && x.message === FIXED.START_FAILED);
  assert.equal(launches(parent).length, 0, 'pin があれば、親を遡らない');
  // 同じフォルダが、別のプロジェクトへのシンボリックリンクになっても、起動しない（cwd の dev:ino が違う）
  const evil = mkProject('v2u-evil');
  const target = mkProject('v2u-target');
  const tpin = pinOf(target);
  fs.renameSync(target, `${target}.bak`);
  fs.symlinkSync(evil, target);
  await assert.rejects(launchProject(target, { pin: tpin }), (x) => x.code === 'START_FAILED');
  assert.equal(launches(evil).length, 0);
  // 対照: pin が無ければ、親のプロジェクトを起動してしまう（pin が効いている証拠）
  const id = await launchProject(sub);
  started.add(id);
  assert.equal(id, projectId(parent), 'pin なしでは、親を遡る');
  assert.equal(launches(parent).length, 1);
});

test('V-3: 期限を過ぎた起動の、出来かけたセッション（supervisor と Godot）も止める。supervisor が session.json を書く前（初回の import 中）も', async () => {
  unitEnv();
  // session.json が出来たあと（Godot の準備待ち）
  const slow = mkProject('v3-slow', { 'fake-delay-ms': 25_000 });
  const id = projectId(slow);
  let child = null;
  await assert.rejects(launchProject(slow, { timeoutMs: scaled(5000), id, track: (c) => { if (c) child = c; } }), (x) => x.code === 'START_FAILED' && x.message === FIXED.START_FAILED);
  assert.equal(alive(child.pid), false);
  assert.equal(isActive(id), false, '起動の途中のセッションが残っていない');
  assert.equal(psHas(id), false, '切り離された supervisor が残っていない');
  const godotPids = launches(slow).map((l) => l.pid);
  assert.ok(godotPids.length >= 1, '偽の Godot は動き出していた');
  await until(() => godotPids.every((pid) => !alive(pid)), { what: 'Godot が止まる' });
  for (const f of ['session.json', 'lock', 'journal.json']) assert.equal(fs.existsSync(path.join(state, 'sessions', id, f)), false, f);
  assert.deepEqual(fs.readdirSync(path.join(state, 'sessions', id)).filter((f) => /^(start|result)-/.test(f)), []);
  // session.json の前（初回の import が長い）。lock だけがある
  const imp = mkProject('v3-import', { 'fake-import-ms': 25_000 });
  const iid = projectId(imp);
  await assert.rejects(launchProject(imp, { timeoutMs: scaled(5000), id: iid }), (x) => x.code === 'START_FAILED');
  assert.equal(isActive(iid), false);
  assert.equal(psHas(iid), false);
  assert.ok(pidsOf(path.join(imp, 'fake-imports')).length >= 1, 'import が始まっていた');
  await until(() => pidsOf(path.join(imp, 'fake-imports')).every((pid) => !alive(pid)), { what: 'import の Godot も止まる' });
  // 手で起動した（spawn の前から動いていた）セッションには触れない
  const manual = mkProject('v3-manual');
  const m = await godra(['start', '--gui', '--realtime', '--import', 'never', '--json'], { cwd: manual, env: RUN_ENV, timeout: 60_000 });
  assert.equal(m.code, 0, m.err);
  const mid = JSON.parse(m.out).result.id;
  started.add(mid);
  assert.equal(abortStart({ id: mid, activeBefore: true, spawnedAt: Date.now() }), false, 'activeBefore なら止めない');
  assert.equal(abortStart({ id: mid, activeBefore: false, spawnedAt: Date.now() + 60_000 }), false, 'spawn のあとに出来たものでなければ止めない');
  assert.equal(alive(sessionJson(mid).pid), true);
});

test('V-3: 期限（GODRA_EGG_VIEWER_RUN_TIMEOUT_MS）を過ぎた run は、START_FAILED で、出来かけたセッションを残さず、同時数の上限（GODRA_EGG_VIEWER_MAX_RUN）も使わない', async () => {
  const slow = mkProject('v3-run-slow', { 'fake-delay-ms': 25_000 });
  const fine = mkProject('v3-run-fine');
  const s = await serveRun([['slow', slow], ['fine', fine]], { env: { GODRA_EGG_VIEWER_RUN_TIMEOUT_MS: '4000', GODRA_EGG_VIEWER_MAX_RUN: '1' } });
  const v = await viewer(s);
  const r = await call(v, 'run', { project: 'slow' });
  assert.deepEqual(r.error, { code: 'START_FAILED', message: FIXED.START_FAILED }, JSON.stringify(r));
  const id = projectId(slow);
  assert.equal(isActive(id), false);
  assert.equal(psHas(id), false);
  await until(() => launches(slow).every((l) => !alive(l.pid)), { what: 'Godot が止まる' });
  await sleep(2 * INTERVAL + 400); // 失敗のあとの間隔（バックオフ）
  const ok = await runOk(await viewer(s), 'fine'); // 上限は 1。slow が数えられたままなら、BUSY になる
  assert.ok(ok.session);
  // 上限に達したら、また BUSY（上限が効いている）
  await sleep(2 * INTERVAL + 400);
  assert.equal(code(await call(await viewer(s), 'run', { project: 'slow' })), 'BUSY');
  assert.equal(launches(slow).length, 1);
});

test('V-5: 起動先に渡す GODRA_* は許可リストだけ（GODRA_KEEP_ALIVE・GODRA_EGG_PROTO2_ONLY・GODRA_TRUST_PROJECT・GODRA_DATA・GODRA_RNG_SEED…は渡さない）。GODRA_EGG_VIEWER_RUN_ENV で足せる', async () => {
  // 単体: startEnv
  const src = { PATH: '/bin', HOME: '/h', LANG: 'C', GODRA_HOME: '/state', GODRA_GODOT: '/g', GODRA_MAX_GUI: '2', GODRA_TEST_GATE: '0', GODRA_TOKEN: 'secret', GODRA_SCENARIO_PROJECT: '/x', GODRA_BOOT_JOB: '1', GODRA_START_PIN: '1:2',
    GODRA_KEEP_ALIVE: '1', GODRA_EGG_PROTO2_ONLY: '1', GODRA_TRUST_PROJECT: '1', GODRA_DATA: 'shared', GODRA_PROFILE: 'dev', GODRA_MERGE_OVERRIDE: '1', GODRA_USERDATA_SEED: '/s', GODRA_SCENE: 'res://x.tscn', GODRA_CLOCK: 'now', GODRA_NET: '1', GODRA_TESTKIT_STATE: 'x' };
  assert.deepEqual(Object.keys(startEnv(src)).sort(), ['GODRA_GODOT', 'GODRA_HOME', 'GODRA_MAX_GUI', 'GODRA_TEST_GATE', 'HOME', 'LANG', 'PATH'], 'GODRA_* 以外はそのまま・GODRA_* は許可リストだけ');
  assert.deepEqual(Object.keys(startEnv(src, ['GODRA_KEEP_ALIVE', 'GODRA_TOKEN', 'GODRA_START_PIN'])).filter((k) => ['GODRA_KEEP_ALIVE', 'GODRA_TOKEN', 'GODRA_START_PIN'].includes(k)), ['GODRA_KEEP_ALIVE'], '足せるが、秘密と内部の指定は足せない');
  for (const k of ['GODRA_HOME', 'GODRA_SOCK_DIR', 'GODRA_GODOT', 'GODRA_MAX_GUI', 'GODRA_GUI_SCREEN']) assert.ok(START_ENV_ALLOW.includes(k), k);
  for (const k of ['GODRA_KEEP_ALIVE', 'GODRA_EGG_PROTO2_ONLY', 'GODRA_TRUST_PROJECT', 'GODRA_DATA', 'GODRA_PROFILE', 'GODRA_TOKEN']) assert.equal(START_ENV_ALLOW.includes(k), false, k);
  // 結合: egg serve の環境にあっても、起動した Godot には届かない
  const leaky = { GODRA_KEEP_ALIVE: '1', GODRA_EGG_PROTO2_ONLY: '1', GODRA_TRUST_PROJECT: '1', GODRA_DATA: 'isolated', GODRA_RNG_SEED: '7', GODRA_CLOCK: '2020-01-01T00:00:00Z', GODRA_MERGE_OVERRIDE: '0', GODRA_NET: '0' };
  const a = mkProject('v5-a');
  const sa = await serveRun([['a', a]], { env: leaky });
  const ra = await runOk(await viewer(sa), 'a');
  const seenA = launches(a)[0].godraEnv;
  for (const k of Object.keys(leaky)) assert.equal(seenA.includes(k), false, `${k} は渡さない（${seenA}）`);
  for (const k of ['GODRA_HOME', 'GODRA_GODOT', 'GODRA_MAX_GUI']) assert.equal(seenA.includes(k), true, `${k} は渡す`);
  assert.ok(ra.session);
  // GODRA_EGG_VIEWER_RUN_ENV で足したものだけが届く
  const b = mkProject('v5-b');
  const sb = await serveRun([['b', b]], { env: { ...leaky, GODRA_EGG_VIEWER_RUN_ENV: 'GODRA_KEEP_ALIVE, GODRA_RNG_SEED' } });
  await runOk(await viewer(sb), 'b');
  const seenB = launches(b)[0].godraEnv;
  assert.equal(seenB.includes('GODRA_KEEP_ALIVE') && seenB.includes('GODRA_RNG_SEED'), true, `足したものは渡す（${seenB}）`);
  for (const k of ['GODRA_EGG_PROTO2_ONLY', 'GODRA_TRUST_PROJECT', 'GODRA_DATA', 'GODRA_CLOCK']) assert.equal(seenB.includes(k), false, `${k} は足していないので渡さない`);
});

test('V-6: sessions には、登録名（--name）が出る。実フォルダの名前（パスの末尾）は出ない。手で起動した登録プロジェクトも、登録名で見せる。登録外は、そのまま', async () => {
  const dir = mkProject('v6-codename-secret');
  const base = path.basename(dir);
  const other = mkProject('v6-other');
  const s = await serveRun([['demo', dir]]);
  const v = await viewer(s);
  const res = await runOk(v, 'demo');
  assert.equal(sessionJson(res.session).name, 'demo', 'godra start --name <登録名>');
  let rows = (await call(v, 'sessions')).result.sessions;
  assert.equal(rows.find((r) => r.id === res.session).name, 'demo');
  assert.equal(JSON.stringify(rows).includes(base), false, '実フォルダの名前は出ない');
  // 手で（--name なしで）起動した登録プロジェクト: セッション自身の name は実フォルダ名だが、viewer には登録名で見せる
  await godra(['stop', '-s', res.session]);
  started.delete(res.session);
  const m = await godra(['start', '--gui', '--realtime', '--import', 'never', '--json'], { cwd: dir, env: RUN_ENV, timeout: 60_000 });
  const mid = JSON.parse(m.out).result.id;
  started.add(mid);
  assert.equal(sessionJson(mid).name, base);
  const o = await godra(['start', '--gui', '--realtime', '--import', 'never', '--json'], { cwd: other, env: RUN_ENV, timeout: 60_000 });
  const oid = JSON.parse(o.out).result.id;
  started.add(oid);
  await sleep(600); // sessions の短いキャッシュ
  rows = (await call(v, 'sessions')).result.sessions;
  assert.equal(rows.find((r) => r.id === mid).name, 'demo');
  assert.equal(rows.find((r) => r.id === oid).name, path.basename(other), '登録外のセッションは、これまでどおり');
  assert.equal(JSON.stringify(rows.filter((r) => r.id === mid)).includes(base), false);
});

// 閲覧者（ws）を直接つないで、createViewers を単体で動かす道具（キャッシュの確認）。session.json は、状態フォルダに直接書く
function harness(runs, { control = true, ...viewer } = {}) {
  const ctx = { p: { id: 'harness' }, sdir: root, remote: { viewer: { control, max: 2, run: runs, maxRun: 2, runIntervalMs: 0, ...viewer } } };
  const viewers = createViewers(ctx);
  const sent = [];
  const handlers = {};
  const ws = { readyState: 1, bufferedAmount: 0, send: (m) => { sent.push(JSON.parse(m)); }, on: (ev, fn) => { handlers[ev] = fn; }, ping() {}, terminate() {} };
  viewers.accept(ws, 'proof');
  let n = 0;
  const ask = async (cmd, args = {}) => {
    const id = ++n;
    handlers.message(Buffer.from(JSON.stringify({ id, cmd, args })), false);
    return until(() => sent.find((m) => m.id === id), { ms: 30_000, step: 10, what: `${cmd} の応答` });
  };
  return { viewers, ask };
}
const writeSession = (id, project, extra = {}) => {
  const dir = path.join(state, 'sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ id, name: path.basename(project), project, pid: process.pid, mode: 'gui', status: 'ready', startedAt: new Date().toISOString(), ...extra }));
};

test('V-7: projects は短い間（既定 300 ms）キャッシュする（登録時に計算した id を使う）。run のあと（失敗でも）は、projects と sessions のキャッシュを捨てる', async () => {
  const entryOf = (dir) => { const real = fs.realpathSync(dir); const st = fs.statSync(real, { bigint: true }); return { name: path.basename(dir).replace(/^proj-/, '').replace(/-\d+$/, ''), dir: real, id: projectId(real), dev: String(st.dev), ino: String(st.ino) }; };
  // TTL: 1 回めは running:false。直後に session.json が出来ても、短い間は同じ（キャッシュ）。少し待つと、変わる
  const e1 = entryOf(mkProject('v7-ttl'));
  const h1 = harness([e1]);
  assert.deepEqual((await h1.ask('projects')).result.projects, [{ name: e1.name, running: false, session: null }]);
  writeSession(e1.id, e1.dir);
  assert.equal((await h1.ask('projects')).result.projects[0].running, false, '300 ms のキャッシュ');
  await sleep(400);
  assert.deepEqual((await h1.ask('projects')).result.projects, [{ name: e1.name, running: true, session: e1.id }]);
  fs.rmSync(path.join(state, 'sessions', e1.id), { recursive: true, force: true });
  h1.viewers.close();
  // run のあと: キャッシュ（ここでは 60 秒に延ばして、時間で切れないようにする）を、run が捨てる。起動は、偽の Godot が ready の前に終わって失敗する
  unitEnv();
  const reg = entryOf(mkProject('v7-run', { 'fake-die': '1' }));
  const reg2 = entryOf(mkProject('v7-run2'));
  const h = harness([reg, reg2], { sessionsCacheMs: 60_000, projectsCacheMs: 60_000 });
  assert.deepEqual((await h.ask('sessions')).result.sessions, []);
  assert.deepEqual((await h.ask('projects')).result.projects.map((x) => x.running), [false, false]);
  writeSession('abcd1234', path.join(root, 'someone-else'), { name: 'someone' }); // キャッシュのあとに、別のセッションが現れた
  writeSession(reg2.id, reg2.dir); // 登録したもう 1 つのプロジェクトが、動き出した
  assert.deepEqual((await h.ask('sessions')).result.sessions, [], 'キャッシュの間は、古い一覧');
  assert.deepEqual((await h.ask('projects')).result.projects.map((x) => x.running), [false, false]);
  const r = await h.ask('run', { project: reg.name });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'START_FAILED');
  // 失敗した起動の子（supervisor）の後始末は、run の応答より少し遅れることがある（遅い runner）。消えるまで待つ（古いキャッシュなら、待っても変わらないので、落ちる）
  const ids = async () => (await h.ask('sessions')).result.sessions.map((x) => x.id).sort();
  const wantIds = ['abcd1234', reg2.id].sort();
  for (let i = 0; i < 100 && JSON.stringify(await ids()) !== JSON.stringify(wantIds); i++) await sleep(100);
  assert.deepEqual(await ids(), wantIds, 'run のあとの sessions は、古い一覧を返さない');
  assert.deepEqual((await h.ask('projects')).result.projects.map((x) => x.running), [false, true], 'run のあとの projects も');
  for (const id of ['abcd1234', reg2.id]) fs.rmSync(path.join(state, 'sessions', id), { recursive: true, force: true });
  h.viewers.close();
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
  await gap();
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
