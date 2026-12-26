// M47: supervisor（src/supervisor/）の分割（保守性 M1）で、挙動が変わっていないことの確認。純粋なリファクタリングなので、公開されているもの（契約）を形で押さえる。
// ・ローカルの Godot（偽の Godot: test/fixtures/split-supervisor/fake-godot.mjs）: 起動の引数と環境、session.json の形、ctl の全コマンドの応答、
//   --no-exec・exec.log・停止中（drain）・タイムアウト・ハング検知（HUNG）・GODRA_TTL の自動停止・Godot の死・起動の失敗（DEAD / TIMEOUT / 古い Godot / 起動できない）
// ・終了の後始末（godra stop / SIGTERM / SIGINT / ハング / 死 / TTL）: ソケット・session.json・lock・journal・override.cfg・.godra_bridge が消え、子（Godot）も supervisor も残らない（pid を覚えて確かめる。pkill は使わない）
// ・egg serve（偽の Egg = ws クライアント）: 認証（4401 / 4408 / 4429）、認証前の大きなメッセージ、接続の置き換え、ping、session.json の遷移、ctl の応答（NOT_CONNECTED / WRONG_MODE）、複数アドレス
// 期待値は、コマンドや項目を足しても壊れない粒度（形・コード・終了コード・決まった文言）にする。旧版と実行時に比べない。
// 旧版との突き合わせ（調査用）: GODRA_M47_DUMP=<file> を付けると、ctl の応答と session.json の遷移を（パス・時刻・pid を伏せて）書き出す。分割前後で diff を取れる。
// GODRA_HOME と TMPDIR は一時フォルダ（本物の状態フォルダを使わない）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { authFailureLine } from '../src/core/egg-serve.js';
import { projectId } from '../src/core/paths.js';
import { findGodot } from '../src/core/godot.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FAKE_GODOT = path.resolve('test/fixtures/split-supervisor/fake-godot.mjs');
let realGodot = null;
try { realGodot = findGodot(); } catch { /* 見つからなければ、実際の Godot を使うテストは skip */ }
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m47-')));
const state = path.join(root, 'state');
const tmp = path.join(root, 'tmp');
fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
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
const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const keys = (o) => Object.keys(o).sort();

function godra(args, { cwd = root, env = {}, timeout = 90_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}
const okJson = (r) => JSON.parse(r.out).result;
const errJson = (r) => JSON.parse(r.err).error;

const running = new Set(); // 後片付け用（前面で動かす egg serve）
const sessions = []; // 後片付け用（起動したセッションの supervisor / Godot の pid）
after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  for (const pid of sessions) { try { process.kill(pid, 'SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 記録（GODRA_M47_DUMP）
// パス・id・時刻・pid を伏せて、旧版と新版で diff が取れる形にする
const transcript = [];
const volatile = new Set(['pid', 'godotPid', 'frames', 'beatAgeMs', 'frameAgeMs', 'port', 'ws', 'hb', 'cpu', 'nodes', 'godotStart']);
function norm(v, ctx = {}, key = '') {
  if (typeof v === 'string') {
    if (key === 'godotStart') return '<lstart>';
    let s = v.split(FAKE_GODOT).join('<fake-godot>').split(root).join('<root>');
    if (ctx.id) s = s.split(ctx.id).join('<id>');
    if (ctx.sock) s = s.split(ctx.sock).join('<sock>');
    return s.replace(/\/sessions\/[0-9a-f]{8}\//g, '/sessions/<id>/').replace(/CPU [\d.]+%/g, 'CPU <n>%').replace(/\d+ 秒以上/g, '<n> 秒以上').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<iso>').replace(/ports?[:=]\s?\d+/g, 'port=<n>').replace(/:\d{4,5}\b/g, ':<port>').replace(/pid[= ]\d+/g, 'pid=<n>');
  }
  if (typeof v === 'number' || (v === null && volatile.has(key))) return volatile.has(key) ? '<n>' : v;
  if (Array.isArray(v)) return v.map((x) => norm(x, ctx, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k], ctx, k)]));
  return v;
}
const note = (label, value, ctx) => { transcript.push([label, norm(value, ctx)]); };
after(() => { if (process.env.GODRA_M47_DUMP) fs.writeFileSync(process.env.GODRA_M47_DUMP, `${JSON.stringify(transcript, null, 1)}\n`); });

// ---------------------------------------------------------------- ctl（UNIX ソケット。NDJSON）
// 1 本の接続に、行を送って、n 件の応答を読む。chunks を渡すと、バイト列をそのまま、間を置いて送る
function rawCtl(sock, { lines = [], chunks, n = lines.length, timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sock);
    const got = [];
    let buf = '';
    const timer = setTimeout(() => { conn.destroy(); reject(new Error(`ctl の応答を待ちきれませんでした（${got.length}/${n}）`)); }, timeout);
    conn.setEncoding('utf8');
    conn.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        got.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
        if (got.length >= n) { clearTimeout(timer); conn.end(); resolve(got); return; }
      }
    });
    conn.on('close', () => { clearTimeout(timer); if (got.length < n) reject(new Error(`ctl が閉じました（${got.length}/${n}）`)); });
    conn.on('error', reject);
    conn.on('connect', async () => {
      if (chunks) { for (const c of chunks) { conn.write(c); await sleep(60); } } else conn.write(lines.join('\n') + (lines.length ? '\n' : ''));
    });
  });
}
let nextReq = 100;
const ctl = async (sock, cmd, args = {}, { noExec = false, timeout } = {}) => {
  const id = nextReq++;
  const [r] = await rawCtl(sock, { lines: [JSON.stringify({ id, cmd, args, ...(noExec ? { noExec: true } : {}) })], timeout });
  assert.equal(r.id, id);
  return r;
};
const failure = (r, code, exit) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error.code, code, JSON.stringify(r));
  if (exit !== undefined) assert.equal(r.error.exit, exit, JSON.stringify(r));
  return r.error;
};
const EXIT = { GAME: 1, USAGE: 2, WRONG_MODE: 4, TIMEOUT: 5, DEAD: 6 };

// ---------------------------------------------------------------- ローカル（偽の Godot）
let projSeq = 0;
function mkProject() {
  const dir = path.join(root, `p${++projSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n[application]\nconfig/name="fake"\n');
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  return dir;
}
const sdirOf = (id) => path.join(state, 'sessions', id);

// godra start（偽の Godot）。env の FAKE_* と GODRA_TTL は、supervisor を通って偽の Godot に届く
async function startLocal({ env = {}, args = [], dir = mkProject(), godot = FAKE_GODOT, importMode = 'never' } = {}) {
  const fakeLog = path.join(root, `fake-${projSeq}.jsonl`);
  const r = await godra(['start', '--godot', godot, '--import', importMode, '--json', ...args], { cwd: dir, env: { FAKE_LOG: fakeLog, ...env } });
  const fake = () => { try { return fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  if (r.code !== 0) return { dir, r, fakeLog, fake };
  const info = okJson(r);
  const id = info.id;
  const sess = readJson(path.join(sdirOf(id), 'session.json'));
  sessions.push(sess.pid, sess.godotPid);
  const s = {
    dir, r, info, id, sess, fakeLog, sdir: sdirOf(id), sock: sess.sock, sup: sess.pid, godotPid: sess.godotPid,
    session: () => readJson(path.join(sdirOf(id), 'session.json')),
    ctl: (cmd, a, o) => ctl(sess.sock, cmd, a, o),
    fake,
    exec: () => { try { return fs.readFileSync(path.join(sdirOf(id), 'exec.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } },
    tomb: () => readJson(path.join(sdirOf(id), 'last-exit.json')),
    ctx: { id, sock: sess.sock },
  };
  return s;
}
// 終わったあとの状態: supervisor も Godot も居ない。ソケット・session.json・lock・journal が無い。注入した override.cfg と .godra_bridge が残らない
async function assertCleaned(s, { godotPid = s.godotPid } = {}) {
  await until(() => !alive(s.sup), { what: 'supervisor の終了', ms: 30_000 });
  await until(() => !alive(godotPid), { what: 'Godot の終了', ms: 15_000 });
  for (const f of ['session.json', 'lock', 'journal.json']) assert.equal(exists(path.join(s.sdir, f)), false, `${f} が残っています`);
  assert.equal(exists(s.sock), false, 'ctl のソケットが残っています');
  assert.equal(exists(path.join(s.dir, 'override.cfg')), false, 'override.cfg が残っています');
  assert.equal(exists(path.join(s.dir, '.godra_bridge')), false, '.godra_bridge が残っています');
  const left = fs.readdirSync(s.sdir).filter((n) => /^(start|result)-[0-9a-f]+\.json$/.test(n));
  assert.deepEqual(left, [], '起動の受け渡しのファイルが残っています');
}

const SESSION_KEYS = ['git', 'godot', 'godotPid', 'godotStart', 'hello', 'id', 'mode', 'name', 'pid', 'ports', 'project', 'realtime', 'scene', 'sock', 'startedAt', 'status'];

test('ローカル: 起動の引数・環境・session.json、ctl の全コマンドの応答、exec.log、停止の後始末', async () => {
  const s = await startLocal({ args: ['--hang-after', '3s'] });
  assert.equal(s.r.code, 0, s.r.err);
  assert.deepEqual(keys(s.info), ['id', 'mode', 'name', 'pid', 'scene']);
  assert.equal(s.info.mode, 'headless');
  assert.equal(s.info.scene, 'res://fake.tscn');
  assert.equal(s.info.pid, s.godotPid);
  note('start', s.info, s.ctx);

  // session.json（ready）
  const sess = s.session();
  assert.deepEqual(keys(sess), SESSION_KEYS);
  assert.equal(sess.status, 'ready');
  assert.deepEqual(sess.hello, { godot: '4.7-fake', headless: true, proto: 1 });
  assert.deepEqual(Object.keys(sess.ports).sort(), ['hb', 'ws']);
  assert.equal(sess.mode, 'headless');
  assert.equal(sess.realtime, false);
  assert.equal(sess.godot, FAKE_GODOT);
  assert.equal(sess.project, s.dir);
  assert.match(sess.startedAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  assert.ok(sess.godotStart === null || typeof sess.godotStart === 'string');
  note('session.json(ready)', sess, s.ctx);

  // 偽の Godot に渡った引数と環境
  const start = s.fake().find((e) => e.ev === 'start');
  assert.equal(start.url, `ws://127.0.0.1:${sess.ports.ws}`);
  assert.equal(start.session, s.id);
  assert.equal(start.fixedFps, '60');
  assert.equal(start.frozen, '0');
  assert.equal(start.hasToken, true);
  assert.equal(start.hbPort, true);
  const godotLog = fs.readFileSync(path.join(s.sdir, 'godot.log'), 'utf8');
  assert.match(godotLog, /FAKE-GODOT argv=\["--headless","--fixed-fps","60","--path","[^"]+p\d+"\]/);
  note('godot.log', godotLog.trim(), s.ctx);
  assert.equal(fs.statSync(path.join(s.sdir, 'supervisor.log')).isFile(), true);
  // 起動のパラメータ（トークン入りの受け渡しファイル）は、読んですぐ消える
  assert.deepEqual(fs.readdirSync(s.sdir).filter((n) => /^(start|result)-[0-9a-f]+\.json$/.test(n)), []);

  // 注入したものは、hello（ブリッジの読み込み）のあとすぐ回収される
  assert.equal(exists(path.join(s.dir, 'override.cfg')), false);
  assert.equal(exists(path.join(s.dir, '.godra_bridge')), false);

  const rec = async (label, cmd, args, opts) => { const r = await s.ctl(cmd, args, opts); note(label, r, s.ctx); return r; };

  // 基本
  assert.deepEqual((await rec('ping', 'ping')).result, { pong: true });
  assert.deepEqual((await s.ctl('info')).result, s.session());
  let h = (await rec('health(0)', 'health')).result;
  assert.deepEqual(keys(h), ['beatAgeMs', 'connected', 'frameAgeMs', 'frames', 'hangAfterMs', 'lastCommand', 'pending', 'ready']);
  assert.equal(h.ready, true);
  assert.equal(h.connected, true);
  assert.equal(h.hangAfterMs, 3000);
  assert.equal(h.pending, 0);
  assert.equal(h.lastCommand, null); // ping / info / health は、ゲームに何も送らない
  assert.equal(typeof h.frames, 'number');
  assert.ok(h.beatAgeMs === null || typeof h.beatAgeMs === 'number'); // 最初の心拍が届くまでは null

  // ゲームへ転送するもの
  const st = (await rec('state', 'state', { x: 1 })).result;
  assert.deepEqual(keys(st), ['frames', 'nodes', 'paused', 'scene']);
  assert.equal(st.scene, 'res://fake.tscn');
  // timeoutMs は転送する引数に入れない
  assert.deepEqual((await rec('find', 'find', { q: 'a', timeoutMs: 5000 })).result, { cmd: 'find', args: { q: 'a' } });
  assert.deepEqual((await rec('freeze', 'freeze')).result, { frozen: true });
  assert.deepEqual((await rec('thaw', 'thaw')).result, { frozen: false });
  assert.deepEqual((await rec('input', 'input', { kind: 'click', at: [1, 2] })).result, { cmd: 'input', args: { kind: 'click', at: [1, 2] } });
  // step: ブリッジにも実時間の期限（deadlineMs = 要求のタイムアウト - 500、下限 500）を渡す
  assert.deepEqual((await rec('step', 'step', { frames: 2, timeoutMs: 2000 })).result, { cmd: 'step', args: { frames: 2, deadlineMs: 1500 } });
  assert.equal((await s.ctl('step', { frames: 1 })).result.args.deadlineMs, 9500);
  assert.equal((await s.ctl('step', { frames: 1, timeoutMs: 600 })).result.args.deadlineMs, 500);
  h = (await s.ctl('health')).result;
  assert.equal(h.lastCommand, 'step');

  // step の until / report は式の評価: --no-exec で拒否され、許すときは exec.log に残る
  failure(await rec('step until noExec', 'step', { until: 'x==1' }, { noExec: true }), 'EXEC_DISABLED', EXIT.WRONG_MODE);
  assert.deepEqual(s.exec(), []);
  assert.equal((await s.ctl('step', { until: 'x==1', reports: ['y'] })).ok, true);
  assert.match(s.exec().at(-1), /^\d{4}-\d\d-\d\dT[\d:.]+Z step \["x==1","y"\]$/);

  // exec
  assert.deepEqual((await rec('exec', 'exec', { code: 'abc' })).result, { value: 3 });
  assert.match(s.exec().at(-1), /^\d{4}-\d\d-\d\dT[\d:.]+Z "abc"$/);
  const noExec = failure(await rec('exec noExec', 'exec', { code: 'abc' }, { noExec: true }), 'EXEC_DISABLED', EXIT.WRONG_MODE);
  assert.match(noExec.message, /--no-exec/);
  const before = s.exec().length;
  const bad = failure(await rec('exec ERR', 'exec', { code: 'ERR' }), 'FAKE_ERR', EXIT.GAME);
  assert.equal(bad.message, 'fake error');
  assert.equal(bad.hint, 'fake hint');
  assert.equal(s.exec().length, before + 1); // 失敗しても、実行しようとしたことは残る
  assert.deepEqual((await s.ctl('exec', { code: 'e', timeoutMs: 3000 })).result, { value: 1 });
  const mode = fs.statSync(path.join(s.sdir, 'exec.log')).mode & 0o777;
  assert.equal(mode, 0o600);

  // shot（headless では撮れない）
  const shot = failure(await rec('shot', 'shot', { path: '/x.png' }), 'WRONG_MODE', EXIT.WRONG_MODE);
  assert.match(shot.message, /headless/);
  assert.equal(shot.hint, 'godra start --gui --restart');

  // userdir_info: ブリッジの応答（dir）は信頼しない
  const ud = await rec('userdir_info', 'userdir_info');
  assert.equal(ud.ok, true);
  assert.deepEqual(keys(ud.result), ['dir']);
  assert.ok(ud.result.dir.startsWith(path.join(state, 'data', s.id, 'home')), ud.result.dir);
  const out = failure(await rec('userdir_info outside', 'userdir_info', { fakeDir: '/etc' }), 'USERDIR_OUTSIDE', EXIT.GAME);
  assert.match(out.message, /外です。走査しません/);
  assert.match(out.hint, /GODRA_USERDIR_ALLOW/);

  // bridge/ext/*.json のコマンド: そのままブリッジへ。exec: true は --no-exec で拒否して、exec.log に残す
  assert.deepEqual((await rec('ext perf', 'perf', { a: 1 })).result, { cmd: 'perf', args: { a: 1 } });
  assert.equal((await s.ctl('perf', {}, { noExec: true })).ok, true);
  const n0 = s.exec().length;
  assert.deepEqual((await rec('ext reload', 'reload', { a: 1 })).result, { cmd: 'reload', args: { a: 1 } });
  assert.equal(s.exec().length, n0 + 1);
  assert.match(s.exec().at(-1), /^\d{4}-\d\d-\d\dT[\d:.]+Z reload /);
  failure(await rec('ext reload noExec', 'reload', {}, { noExec: true }), 'EXEC_DISABLED', EXIT.WRONG_MODE);
  assert.equal(s.exec().length, n0 + 1);

  // 未知のコマンド（継承されたプロパティは、コマンドにならない）
  for (const cmd of ['nope', 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    const e = failure(await s.ctl(cmd), 'UNKNOWN_CMD', EXIT.USAGE);
    assert.equal(e.message, `未対応のコマンド: ${cmd}`);
  }
  failure(await rec('unknown', 'nope'), 'UNKNOWN_CMD', EXIT.USAGE);
  const [num] = await rawCtl(s.sock, { lines: [JSON.stringify({ id: 7, cmd: 5 })] });
  failure(num, 'UNKNOWN_CMD', EXIT.USAGE);

  // 行の扱い: 壊れた行・オブジェクトでない行は黙って捨てる。続けて届いたものは、届いた順に 1 件ずつ答える。応答は {id, ok, result|error} の 1 行
  const piped = await rawCtl(s.sock, { lines: ['not json', '[]', 'null', '"x"', JSON.stringify({ id: 1, cmd: 'ping' }), JSON.stringify({ id: 2, cmd: 'exec', args: { code: 'SLEEP:200' } }), JSON.stringify({ id: 3, cmd: 'ping' })], n: 3 });
  assert.deepEqual(piped.map((x) => x.id), [1, 2, 3]);
  assert.deepEqual(piped.map((x) => x.ok), [true, true, true]);
  assert.deepEqual(keys(piped[0]), ['id', 'ok', 'result']);
  // チャンクの切れ目をまたぐ多バイト文字（日本語）を壊さない
  const bytes = Buffer.from(`${JSON.stringify({ id: 9, cmd: 'exec', args: { code: '日本語' } })}\n`);
  const cut = bytes.indexOf(Buffer.from('日本語')) + 1;
  const [mb] = await rawCtl(s.sock, { chunks: [bytes.subarray(0, cut), bytes.subarray(cut)], n: 1 });
  assert.deepEqual(mb.result, { value: 3 });

  // 実行中のコマンド数: 別の接続から見える
  const slow = s.ctl('exec', { code: 'SLEEP:700' });
  await sleep(250);
  assert.equal((await s.ctl('health')).result.pending, 1);
  assert.deepEqual((await slow).result, { slept: 700 });
  assert.equal((await s.ctl('health')).result.pending, 0);

  // 応答が間に合わないとき: TIMEOUT（Godot は止まっていないので、理由のヒントは付かない）
  const to = failure(await rec('timeout', 'exec', { code: 'SLEEP:2500', timeoutMs: 400 }), 'TIMEOUT', EXIT.TIMEOUT);
  assert.equal(to.message, 'exec が 400ms 以内に返りませんでした');
  assert.equal(to.hint, undefined);
  await sleep(2200); // 遅れた応答は捨てられる（次のコマンドの応答と混ざらない）
  assert.deepEqual((await s.ctl('exec', { code: 'z' })).result, { value: 1 });

  // 偽の Godot が受けたコマンドの流れ（ping / info / health は届かない）
  const cmds = s.fake().filter((e) => e.ev === 'cmd').map((e) => e.cmd);
  assert.equal(cmds.includes('ping'), false);
  assert.equal(cmds.includes('health'), false);
  assert.equal(cmds.includes('shot'), false); // headless では、転送する前に断る
  assert.equal(cmds[0], 'state');

  // 停止: quit → 偽の Godot が終わり、supervisor が後始末をして終わる
  const stop = await godra(['stop', '--json'], { cwd: s.dir });
  assert.equal(stop.code, 0, stop.err);
  assert.deepEqual(okJson(stop), { id: s.id, stopped: true });
  await assertCleaned(s);
  assert.equal(s.fake().some((e) => e.ev === 'cmd' && e.cmd === 'quit'), true);
  assert.equal(s.tomb(), null, '通常の停止では、終了の記録（last-exit.json）を残さない');
});

test('ローカル: 起動の引数（--realtime --frozen --scene -- ユーザー引数）と、seed / fresh / import', async () => {
  const seed = path.join(root, 'seed');
  fs.mkdirSync(path.join(seed, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'sub', 'save.dat'), 'seed');
  fs.symlinkSync('/etc', path.join(seed, 'link'));
  const dir = mkProject();
  const fakeLog = path.join(root, `fake-${projSeq}.jsonl`);
  const r = await godra(['start', '--godot', FAKE_GODOT, '--import', 'always', '--json', '--realtime', '--frozen', '--scene', 'res://a.tscn', '--seed', seed, '--', 'foo', '--bar'], { cwd: dir, env: { FAKE_LOG: fakeLog } });
  assert.equal(r.code, 0, r.err);
  const id = okJson(r).id;
  const sess = readJson(path.join(sdirOf(id), 'session.json'));
  sessions.push(sess.pid, sess.godotPid);
  assert.equal(sess.realtime, true);
  assert.match(fs.readFileSync(path.join(sdirOf(id), 'godot.log'), 'utf8'), new RegExp(`FAKE-GODOT argv=\\["--headless","--path","[^"]+","res://a.tscn","--","foo","--bar"\\]`));
  const start = fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.ev === 'start');
  assert.equal(start.fixedFps, '0');
  assert.equal(start.frozen, '1');
  // import は注入より前（偽の Godot の --import が走る）。seed は、きれいなコピーから始める（シンボリックリンクは持ち込まない）
  assert.equal(exists(path.join(sdirOf(id), 'import.log')), true);
  const home = path.join(state, 'data', id, 'home');
  assert.equal(fs.readFileSync(path.join(home, 'sub', 'save.dat'), 'utf8'), 'seed');
  assert.equal(exists(path.join(home, 'link')), false);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.deepEqual((await godra(['stop', '--json'], { cwd: dir })).code, 0);
  await until(() => !alive(sess.pid), { what: 'supervisor の終了' });
});

test('起動の失敗: Godot が起動中に終わる（DEAD）/ ready にならない（TIMEOUT）/ 古い Godot / 指定の Godot が無い。どれも後始末される', async () => {
  // 起動中に終わる
  let s = await startLocal({ env: { FAKE_DIE_START: '1' } });
  assert.equal(s.r.code, EXIT.DEAD);
  let e = errJson(s.r);
  assert.equal(e.code, 'DEAD');
  assert.equal(e.message, 'Godot が起動中に終了しました（code=3）');
  assert.match(e.hint, /^ログ: .+godot\.log\n/);
  note('start DEAD', e, {});
  const id1 = projectId(s.dir);
  const tomb = readJson(path.join(sdirOf(id1), 'last-exit.json'));
  assert.deepEqual(keys(tomb), ['at', 'hint', 'message', 'reason']);
  assert.equal(tomb.reason, 'CRASHED');
  assert.match(tomb.message, /^Godot が予期せず終了しました（code=3）$/);
  for (const f of ['session.json', 'lock', 'journal.json']) assert.equal(exists(path.join(sdirOf(id1), f)), false);
  assert.equal(exists(path.join(s.dir, 'override.cfg')), false);
  assert.equal(exists(path.join(s.dir, '.godra_bridge')), false);

  // ready にならない（hello は届く）。supervisor が SIGKILL して終わる
  s = await startLocal({ env: { FAKE_NO_READY: '1' }, args: ['--timeout', '2s'] });
  assert.equal(s.r.code, EXIT.TIMEOUT);
  e = errJson(s.r);
  assert.equal(e.code, 'TIMEOUT');
  assert.equal(e.message, '2 秒以内に ready になりませんでした');
  assert.match(e.hint, /^ログ: .+godot\.log/);
  const pid = s.fake().find((x) => x.ev === 'start').pid;
  await until(() => !alive(pid), { what: '偽の Godot の終了' });
  assert.equal(exists(path.join(s.dir, 'override.cfg')), false);
  assert.equal(exists(path.join(s.dir, '.godra_bridge')), false);

  // Godot が古い
  s = await startLocal({ env: { FAKE_VERSION: '4.3.stable.fake' } });
  assert.equal(s.r.code, EXIT.USAGE);
  e = errJson(s.r);
  assert.equal(e.code, 'GODOT_TOO_OLD');
  assert.match(e.message, /^Godot 4\.3\.stable\.fake は古すぎます（4\.5 以上が必要です）$/);
  assert.match(e.hint, /--godot/);
  assert.equal(s.fake().length, 0, '古い Godot は、起動しない');

  // 指定した Godot が実行できない
  const dir = mkProject();
  const r = await godra(['start', '--godot', path.join(root, 'no-such-godot'), '--json'], { cwd: dir });
  assert.equal(r.code, EXIT.USAGE);
  assert.equal(errJson(r).code, 'NO_GODOT');
});

test('起動できない Godot（spawn の失敗）: 想定外の例外として、理由を残して片付ける（SUPERVISOR_ERROR）', async () => {
  const broken = path.join(root, 'broken-godot');
  fs.writeFileSync(broken, '#!/no/such/interpreter\n', { mode: 0o755 });
  const dir = mkProject();
  // --import never: import の段階（下の別のテスト）ではなく、本体の起動で spawn が失敗する場合
  const r = await godra(['start', '--godot', broken, '--import', 'never', '--json'], { cwd: dir });
  assert.equal(r.code, EXIT.DEAD);
  const e = errJson(r);
  assert.equal(e.code, 'DEAD');
  assert.equal(e.message, 'supervisor が結果を残さずに終了しました');
  const id = projectId(dir);
  const tomb = readJson(path.join(sdirOf(id), 'last-exit.json'));
  assert.match(tomb.message, /^supervisor で想定外のエラーが起きました: /);
  assert.match(tomb.hint, /supervisor\.log$/);
  assert.match(fs.readFileSync(path.join(sdirOf(id), 'supervisor.log'), 'utf8'), /uncaught: Error: spawn /);
  for (const f of ['session.json', 'lock', 'journal.json']) assert.equal(exists(path.join(sdirOf(id), f)), false);
  assert.equal(exists(path.join(dir, 'override.cfg')), false);
  assert.equal(exists(path.join(dir, '.godra_bridge')), false);
});

test('起動できない Godot で import が必要なとき（spawn の失敗）: IMPORT_FAILED で断る（結果が残らない DEAD にしない）', async () => {
  const broken = path.join(root, 'broken-godot-import');
  fs.writeFileSync(broken, '#!/no/such/interpreter\n', { mode: 0o755 });
  const dir = mkProject();
  const r = await godra(['start', '--godot', broken, '--import', 'always', '--json'], { cwd: dir });
  assert.equal(r.code, EXIT.DEAD);
  const e = errJson(r);
  assert.equal(e.code, 'IMPORT_FAILED');
  assert.match(e.message, /--import を起動できませんでした/);
  const id = projectId(dir);
  for (const f of ['session.json', 'lock', 'journal.json']) assert.equal(exists(path.join(sdirOf(id), f)), false);
  assert.equal(exists(path.join(dir, 'override.cfg')), false);
});

test('停止中（drain）: 実行中のコマンドは終わるまで待ち、新しいコマンドは DEAD で断る（ping だけ通る）', async () => {
  const s = await startLocal();
  assert.equal(s.r.code, 0, s.r.err);
  const slow = s.ctl('exec', { code: 'SLEEP:1200' });
  await sleep(300);
  const stop = await s.ctl('stop');
  assert.deepEqual(stop.result, { stopping: true });
  const e = failure(await s.ctl('state'), 'DEAD', EXIT.DEAD);
  assert.equal(e.message, 'セッションは停止中です');
  assert.deepEqual((await s.ctl('ping')).result, { pong: true });
  assert.deepEqual((await slow).result, { slept: 1200 }); // 実行中のものは、最後まで答える
  await assertCleaned(s);
  assert.equal(s.tomb(), null);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  test(`終了: supervisor に ${sig} → quit を送って後始末する`, async () => {
    const s = await startLocal();
    assert.equal(s.r.code, 0, s.r.err);
    process.kill(s.sup, sig);
    await assertCleaned(s);
    assert.equal(s.fake().some((e) => e.ev === 'cmd' && e.cmd === 'quit'), true);
    assert.equal(s.tomb(), null);
  });
}

test('終了: Godot が quit も SIGTERM も無視すると、quit（2 秒）→ SIGTERM（さらに 3 秒）→ SIGKILL（さらに 3 秒）と進めて、孤児を残さない', async () => {
  const s = await startLocal({ env: { FAKE_QUIT: 'ignore', FAKE_TRAP_TERM: '1' } });
  assert.equal(s.r.code, 0, s.r.err);
  const t0 = Date.now();
  process.kill(s.sup, 'SIGTERM');
  await assertCleaned(s);
  const took = Date.now() - t0;
  assert.ok(took >= 7500 && took < 14_000, `約 8 秒（${took}ms）`);
  assert.match(fs.readFileSync(path.join(s.sdir, 'godot.log'), 'utf8'), /FAKE-GODOT: SIGTERM ignored/);
  assert.equal(s.fake().some((e) => e.ev === 'cmd' && e.cmd === 'quit'), true);
});

test('Godot の死: 予期せぬ終了を記録して（CRASHED）、supervisor も後始末して終わる', async () => {
  const s = await startLocal();
  assert.equal(s.r.code, 0, s.r.err);
  const r = await s.ctl('exec', { code: 'CRASH' }).catch((e) => ({ ok: false, error: { code: 'DEAD', message: e.message } }));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'DEAD'); // 「ゲームとの接続が切れました」か、supervisor が先に終わって応答が届かない。どちらも DEAD
  await assertCleaned(s);
  const tomb = s.tomb();
  assert.deepEqual(keys(tomb), ['at', 'hint', 'message', 'reason']);
  assert.equal(tomb.reason, 'CRASHED');
  assert.equal(tomb.message, 'Godot が予期せず終了しました（code=9）');
  assert.match(tomb.hint, /^ログ: .+godot\.log$/);
  note('tombstone CRASHED', tomb, s.ctx);
});

test('ハング検知: 心拍は届くがフレームが進まない → HUNG（理由・場所・レポート）。待っていたコマンドも失敗し、Godot も supervisor も片付く', async () => {
  const s = await startLocal({ args: ['--hang-after', '2s'] });
  assert.equal(s.r.code, 0, s.r.err);
  assert.equal((await s.ctl('health')).result.hangAfterMs, 2000);
  const t0 = Date.now();
  const hung = await s.ctl('exec', { code: 'HANG', timeoutMs: 20_000 }, { timeout: 40_000 });
  const e = failure(hung, 'HUNG', EXIT.DEAD);
  assert.match(e.message, /^メインスレッドが \d+ 秒以上止まっています（CPU [\d.]+%） at run \(gdscript:\/\/exec:9\) = exec の 3 行目$/);
  assert.equal(e.hint, `レポート: ${path.join(s.sdir, 'hang-report.txt')}`);
  assert.ok(Date.now() - t0 < 15_000);
  note('hung', hung, s.ctx);
  // 確定したあとの新しいコマンドも HUNG（supervisor が終わるまでの短い間）
  const again = await s.ctl('state', {}, { timeout: 5000 }).catch(() => null);
  if (again) failure(again, 'HUNG', EXIT.DEAD);
  await assertCleaned(s);
  const report = fs.readFileSync(path.join(s.sdir, 'hang-report.txt'), 'utf8');
  assert.match(report, /^HUNG: メインスレッドが \d+ 秒以上止まっています/);
  assert.match(report, /\nlast command: \{"cmd":"exec","args":\{"code":"HANG"\}\}\nframes: \d+\n\n--- godot\.log \(末尾\)\n/);
  assert.match(report, /GDScript backtrace/);
  const tomb = s.tomb();
  assert.equal(tomb.reason, 'HUNG');
  assert.equal(tomb.hint, `レポート: ${path.join(s.sdir, 'hang-report.txt')}`);
  assert.match(tomb.message, /^メインスレッドが/);
});

test('GODRA_TTL: 操作が無いと自動で止める（ping は操作に数えない。ほかのコマンドは数える）。シナリオの実績は残さない', async () => {
  const s = await startLocal({ env: { GODRA_TTL: '3s' } });
  assert.equal(s.r.code, 0, s.r.err);
  const t0 = Date.now();
  while (Date.now() - t0 < 2000) { await s.ctl('ping'); await sleep(250); }
  assert.equal((await s.ctl('state')).ok, true); // 2 秒のところで操作 → 期限は 5 秒のあたりまで延びる
  await sleep(1200);
  assert.equal(alive(s.sup), true, '操作から 3 秒は経っていないので、まだ生きている');
  await assertCleaned(s);
  assert.ok(Date.now() - t0 >= 4800, `操作の分だけ延びたはず（${Date.now() - t0}ms）`);
  const tomb = s.tomb();
  assert.equal(tomb.reason, 'IDLE_TTL');
  assert.equal(tomb.message, '3 秒間、操作が無かったので自動で止めました');
  assert.equal(tomb.hint, 'godra start（--ttl 0 で自動停止なし）');
  assert.equal(s.fake().some((e) => e.ev === 'cmd' && e.cmd === 'quit'), true);
});

test('起動の失敗でも、既存の override.cfg（--merge-override）は 1 バイトも変わらず戻る（hello の前に Godot が死ぬ）', async () => {
  const dir = mkProject();
  const original = '; ユーザーの設定\n[display]\nwindow/size/viewport_width=320\n';
  fs.writeFileSync(path.join(dir, 'override.cfg'), original);
  const s = await startLocal({ dir, env: { FAKE_DIE_START: '1' }, args: ['--merge-override'] });
  assert.equal(s.r.code, EXIT.DEAD);
  assert.equal(errJson(s.r).code, 'DEAD');
  // 後始末は supervisor が `start` の応答のあとに終える（CI の遅い runner では間に合わないことがある）ので、戻るのを待つ
  await until(() => fs.readFileSync(path.join(dir, 'override.cfg'), 'utf8') === original, { what: 'override.cfg が元に戻る' });
  assert.equal(fs.readFileSync(path.join(dir, 'override.cfg'), 'utf8'), original);
  await until(() => !exists(path.join(dir, '.godra_bridge')), { what: '.godra_bridge が消える' });
  assert.equal(exists(path.join(dir, '.godra_bridge')), false);
  const sd = sdirOf(projectId(dir));
  assert.equal(exists(path.join(sd, 'journal.json')), false);
  assert.equal(exists(`${path.join(sd, 'journal.json')}.override.orig`), false);
});

test('実際の Godot（headless）: ctl の主なコマンドの応答の形と、停止の後始末', { skip: realGodot ? false : 'Godot が見つからないため' }, async () => {
  const dir = path.join(root, 'real');
  fs.cpSync(path.resolve('test/fixtures/counter'), dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  const s = await startLocal({ dir, godot: realGodot, importMode: 'auto', args: ['--hang-after', '10s'] });
  assert.equal(s.r.code, 0, s.r.err);
  assert.deepEqual(keys(s.info), ['id', 'mode', 'name', 'pid', 'scene']);
  assert.equal(s.info.scene, 'res://main.tscn');
  const sess = s.session();
  assert.deepEqual(keys(sess), SESSION_KEYS);
  assert.equal(sess.status, 'ready');
  assert.equal(typeof sess.hello.godot, 'string');
  note('real: session keys', keys(sess), s.ctx);
  const shapeOf = (v) => (Array.isArray(v) ? [v.length ? shapeOf(v[0]) : null] : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shapeOf(v[k])])) : v === null ? 'null' : typeof v);
  const rec = async (label, cmd, args) => { const r = await s.ctl(cmd, args); note(`real: ${label}`, r.ok ? { ok: true, shape: shapeOf(r.result) } : { ok: false, error: { code: r.error.code, exit: r.error.exit } }, s.ctx); return r; };
  assert.deepEqual((await rec('ping', 'ping')).result, { pong: true });
  const h = (await rec('health', 'health')).result;
  assert.deepEqual(keys(h), ['beatAgeMs', 'connected', 'frameAgeMs', 'frames', 'hangAfterMs', 'lastCommand', 'pending', 'ready']);
  assert.equal(h.hangAfterMs, 10_000);
  assert.deepEqual(keys((await rec('state', 'state')).result), ['fps', 'frames', 'headless', 'nodes', 'paused', 'scene', 'time', 'watched']);
  assert.deepEqual(keys((await rec('find', 'find', { name: 'Player' })).result), ['matches', 'total']);
  assert.deepEqual((await rec('exec', 'exec', { code: '1+1' })).result, { value: 2 });
  assert.deepEqual((await rec('freeze', 'freeze')).result, { frozen: true });
  assert.deepEqual(keys((await rec('step', 'step', { frames: 2 })).result), ['frames', 'reports', 'time']);
  assert.deepEqual((await rec('thaw', 'thaw')).result, { frozen: false });
  failure(await rec('shot', 'shot', { path: '/x.png' }), 'WRONG_MODE', EXIT.WRONG_MODE);
  const ud = (await rec('userdir_info', 'userdir_info')).result;
  assert.ok(ud.dir.startsWith(path.join(state, 'data', s.id, 'home')), ud.dir);
  assert.equal((await rec('perf', 'perf')).ok, true);
  failure(await rec('unknown', 'nope'), 'UNKNOWN_CMD', EXIT.USAGE);
  const stop = await godra(['stop', '--json'], { cwd: dir });
  assert.equal(stop.code, 0, stop.err);
  await assertCleaned(s);
});

// 依存の向き: 上が下を使い、下は上を知らない（src/supervisor/main.js の冒頭の図）。新しいファイルを足すときは、ここに段を書く
test('supervisor の依存の向き: 各ファイルは、自分より下の段のファイルだけを import する', () => {
  const dir = path.resolve('src/supervisor');
  const level = {
    'state.js': 0, 'lock.js': 0, 'log.js': 0, 'ext-meta.js': 0,
    'godot-proc.js': 1, 'remote.js': 1, 'viewer.js': 1,
    'hang.js': 2,
    'bridge-link.js': 3,
    'ctl-handlers.js': 4, 'ctl-server.js': 4, 'lifecycle.js': 4,
    'main.js': 5,
  };
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort();
  assert.deepEqual(files, Object.keys(level).sort(), '段の表に無い（または、無くなった）ファイルがあります');
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/^import .* from '\.\/([\w-]+\.js)';$/gm)) {
      assert.ok(level[m[1]] < level[f], `${f}（段 ${level[f]}）が、同じか上の段の ${m[1]}（段 ${level[m[1]]}）を import しています`);
    }
    // 状態は ctx に集める: モジュールの直下に、変わる値を持たない
    assert.equal(/^(let|var) /m.test(src), false, `${f}: モジュール直下の let / var（状態は ctx に置く）`);
  }
});

// ---------------------------------------------------------------- egg serve（偽の Egg）
const fakeStatus = { scene: 'res://egg.tscn', frames: 1, paused: false };
function fakeEgg(url, token, { handler, autoPong = true, ready = true, hello = {}, send: sendHello = true } = {}) {
  const ws = new WebSocket(url, { autoPong });
  const b = { ws, got: [], opened: false, code: null };
  b.closed = new Promise((res) => ws.on('close', (code) => { b.code = code; res(code); }));
  ws.on('open', () => {
    b.opened = true;
    if (!sendHello) return;
    ws.send(JSON.stringify({ ev: 'hello', token, proto: 1, godot: '4.7-fake', headless: false, ...hello }));
    if (ready) ws.send(JSON.stringify({ ev: 'ready', scene: 'res://egg.tscn' }));
  });
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.id === undefined) return; // challenge など（id の無いもの）は、proto 1 のブリッジと同じく、無視する
    b.got.push(m);
    const r = handler ? handler(m) : (m.cmd === 'state' ? fakeStatus : {});
    if (r !== undefined) ws.send(JSON.stringify({ id: m.id, ok: true, result: r }));
  });
  ws.on('error', () => {});
  b.close = () => ws.terminate();
  return b;
}
async function serve({ args = [], env = {}, host = '127.0.0.1' } = {}) {
  fs.rmSync(path.join(state, 'egg-token'), { force: true });
  const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', '0', '--host', host, '--json', ...args], { cwd: root, env: { ...baseEnv, GODRA_EGG_PING_MS: '300', ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || s.out.includes('\n'), { what: 'egg serve の起動' });
  if (s.exited !== null) throw new Error(`egg serve が終わりました: ${s.out}${s.err}`);
  s.info = JSON.parse(s.out.split('\n')[0]).result;
  s.id = s.info.id; s.url = s.info.url; s.token = s.info.token; s.port = Number(new URL(s.info.url).port);
  s.session = () => readJson(path.join(sdirOf(s.id), 'session.json'));
  s.sdir = sdirOf(s.id);
  s.sock = s.session().sock;
  s.sup = s.session().pid;
  s.ctx = { id: s.id, sock: s.sock };
  s.ctl = (cmd, a, o) => ctl(s.sock, cmd, a, o);
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  sessions.push(s.sup);
  return s;
}
const status = (s, st) => () => s.session()?.status === st;
const closedWith = (b, ms = 10_000) => Promise.race([b.closed, sleep(ms).then(() => 'timeout')]);

test('egg serve: 待ち受けの session.json、NOT_CONNECTED、認証（4401 / 4408）、つなぎ直し・置き換え、ctl の応答、停止の後始末', async () => {
  const s = await serve();
  // 待ち受け中の session.json
  const w = s.session();
  assert.deepEqual(keys(w), ['git', 'id', 'listen', 'listeners', 'mode', 'name', 'pid', 'ports', 'project', 'realtime', 'sock', 'startedAt', 'status']);
  assert.equal(w.mode, 'egg');
  assert.equal(w.status, 'waiting');
  assert.equal(w.realtime, true);
  assert.deepEqual(w.listen, { host: '127.0.0.1', port: s.port });
  assert.equal(w.listeners.length, 1);
  assert.deepEqual([w.listeners[0].host, w.listeners[0].port], ['127.0.0.1', s.port]);
  assert.deepEqual(w.ports, { ws: s.port });
  note('session.json(egg waiting)', w, s.ctx);
  assert.deepEqual(keys(s.info).filter((k) => ['id', 'token', 'url'].includes(k)), ['id', 'token', 'url']);

  // つながっていない
  const nc = failure(await s.ctl('state'), 'NOT_CONNECTED', EXIT.DEAD);
  assert.equal(nc.message, 'Egg が接続していません（待ち受け中）');
  assert.equal(nc.hint, `Egg を開いて、接続先 ws://127.0.0.1:${s.port} とトークンを設定してください。GODRA_KEEP_ALIVE=1 なら、つなぎ直します`);
  note('egg NOT_CONNECTED', nc, s.ctx);
  const h0 = (await s.ctl('health')).result;
  assert.equal(h0.ready, false);
  assert.equal(h0.connected, false);
  assert.equal(h0.frames, -1);
  assert.deepEqual((await s.ctl('ping')).result, { pong: true });
  failure(await s.ctl('shot', { path: '/x.png' }), 'WRONG_MODE', EXIT.WRONG_MODE);
  failure(await s.ctl('userdir_info'), 'WRONG_MODE', EXIT.WRONG_MODE);

  // 認証の失敗: close フレームにコード（4401）を付ける。トークンのヒントは返さない。supervisor.log と前面（IPC）に 1 行
  const bad = fakeEgg(s.url, 'wrong-token-wrong-token');
  assert.equal(await closedWith(bad), 4401);
  await until(() => /auth failed: peer=127\.0\.0\.1 code=4401/.test(fs.readFileSync(path.join(s.sdir, 'supervisor.log'), 'utf8')), { what: 'supervisor.log の認証失敗' });
  const logLine = fs.readFileSync(path.join(s.sdir, 'supervisor.log'), 'utf8').split('\n').find((l) => /auth failed/.test(l));
  assert.match(logLine, /^\d{4}-\d\d-\d\dT[\d:.]+Z auth failed: peer=127\.0\.0\.1 code=4401$/);
  assert.equal(logLine.includes(s.token), false);
  await until(() => s.err.includes(authFailureLine('127.0.0.1')), { what: '前面への知らせ（IPC）' });
  // 同じ相手には、1 分に 1 回まで（2 回目は行を増やさない）
  assert.equal(await closedWith(fakeEgg(s.url, 'x'.repeat(20))), 4401);
  await sleep(300);
  assert.equal(fs.readFileSync(path.join(s.sdir, 'supervisor.log'), 'utf8').split('\n').filter((l) => /auth failed/.test(l)).length, 1);
  // hello の形が不正 / JSON でない / ready を先に送る: どれも 4401
  const raw = (payload) => { const ws = new WebSocket(s.url); const r = { code: null }; r.closed = new Promise((res) => ws.on('close', (c) => { r.code = c; res(c); })); ws.on('error', () => {}); ws.on('open', () => ws.send(payload)); return r; };
  assert.equal(await closedWith(raw('not json')), 4401);
  assert.equal(await closedWith(raw('[1,2]')), 4401);
  assert.equal(await closedWith(raw(JSON.stringify({ ev: 'ready' }))), 4401);
  assert.equal(await closedWith(raw(JSON.stringify({ ev: 'hello', token: 5 }))), 4401);
  // 認証前の大きなメッセージ（4KB 超）は、読まずに切る（コード無し）
  const big = raw(JSON.stringify({ ev: 'hello', token: 'x'.repeat(5000) }));
  assert.notEqual(await closedWith(big), 'timeout');
  assert.notEqual(big.code, 4408);
  // hello が来ない: 5 秒で 4408
  const t0 = Date.now();
  const idle = fakeEgg(s.url, s.token, { send: false });
  assert.equal(await closedWith(idle), 4408);
  assert.ok(Date.now() - t0 >= 4500 && Date.now() - t0 < 9000, `約 5 秒（${Date.now() - t0}ms）`);
  assert.equal(s.session().status, 'waiting');

  // 認証が通る: hello → connecting（via）→ ready
  const calls = [];
  const a = fakeEgg(s.url, s.token, { handler: (m) => { calls.push(m); return m.cmd === 'state' ? fakeStatus : m.cmd === 'exec' ? { value: 42 } : {}; } });
  await until(status(s, 'ready'), { what: 'status: ready' });
  const r1 = s.session();
  assert.deepEqual(keys(r1), ['connectedAt', 'git', 'hello', 'id', 'listen', 'listeners', 'mode', 'name', 'pid', 'ports', 'project', 'realtime', 'scene', 'sock', 'startedAt', 'status', 'via']);
  assert.deepEqual(r1.hello, { godot: '4.7-fake', headless: false, proto: 1 });
  assert.equal(r1.via, '127.0.0.1');
  assert.equal(r1.scene, 'res://egg.tscn');
  assert.match(r1.connectedAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  note('session.json(egg ready)', r1, s.ctx);
  const h1 = (await s.ctl('health')).result;
  assert.equal(h1.ready, true);
  assert.equal(h1.connected, true);

  // ctl: ゲーム（Egg）へ転送する。exec は exec.log に残る。--no-exec は拒否
  assert.deepEqual((await s.ctl('state')).result, fakeStatus);
  assert.deepEqual((await s.ctl('exec', { code: '1+1' })).result, { value: 42 });
  assert.match(fs.readFileSync(path.join(s.sdir, 'exec.log'), 'utf8').trimEnd().split('\n').at(-1), /^\d{4}-\d\d-\d\dT[\d:.]+Z "1\+1"$/);
  failure(await s.ctl('exec', { code: '1' }, { noExec: true }), 'EXEC_DISABLED', EXIT.WRONG_MODE);
  assert.deepEqual(calls.map((m) => m.cmd), ['state', 'exec']);
  assert.deepEqual(keys(calls[0]), ['args', 'cmd', 'id']);
  // ブリッジの応答は信頼しない: エラーのコードは 64 文字まで、不明な id の応答は無視する
  a.ws.removeAllListeners('message');
  a.ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    a.ws.send(JSON.stringify({ id: 99_999, ok: true, result: 'stray' }));
    a.ws.send(JSON.stringify({ id: m.id, ok: false, error: { code: 'C'.repeat(100), message: 'm', hint: 5 } }));
  });
  const ge = failure(await s.ctl('find', {}), 'C'.repeat(64), EXIT.GAME);
  assert.equal(ge.message, 'm');
  assert.equal(ge.hint, undefined);
  // 認証のあとの、オブジェクトでないメッセージは無視する（接続は切れない）
  for (const junk of ['[]', 'null', '"x"', '5', 'not json']) a.ws.send(junk);
  await sleep(200);
  assert.equal(s.session().status, 'ready');

  // 置き換え: 返事を待っている間に、新しい接続が来たら、待っていたコマンドを DEAD で失敗させて、新しいほうを使う
  a.ws.removeAllListeners('message');
  a.ws.on('message', () => {}); // 答えない
  const waiting = s.ctl('find', {}, { timeout: 20_000 });
  await sleep(300);
  const b = fakeEgg(s.url, s.token);
  const sw = failure(await waiting, 'DEAD', EXIT.DEAD);
  assert.equal(sw.message, 'Egg の接続が新しい接続に切り替わりました。もう一度実行してください');
  assert.notEqual(await closedWith(a), 'timeout'); // 古い接続は閉じられる
  await until(status(s, 'ready'), { what: '新しい接続の ready' });
  assert.deepEqual((await s.ctl('state')).result, fakeStatus);

  // 切れたら、終わらずに待ち受けに戻る（status: waiting、via: null）
  b.close();
  await until(status(s, 'waiting'), { what: 'status: waiting' });
  assert.equal(s.session().via, null);
  assert.equal(failure(await s.ctl('state'), 'NOT_CONNECTED', EXIT.DEAD).message, 'Egg が接続していません（待ち受け中）');
  note('session.json(egg waiting again)', s.session(), s.ctx);

  // hello は通ったが ready が来ない間: 「準備中」
  const c = fakeEgg(s.url, s.token, { ready: false });
  await until(status(s, 'connecting'), { what: 'status: connecting' });
  assert.equal(s.session().via, '127.0.0.1');
  const prep = failure(await s.ctl('state'), 'NOT_CONNECTED', EXIT.DEAD);
  assert.equal(prep.message, 'Egg は接続しましたが、まだ準備中です（ready を待っています）');
  assert.equal(prep.hint, 'しばらく待ってからやり直してください');
  c.close();
  await until(status(s, 'waiting'), { what: 'status: waiting' });

  // ping: 応答しない接続は切る。応答する接続は残す（GODRA_EGG_PING_MS=300）
  const mute = fakeEgg(s.url, s.token, { autoPong: false });
  await until(status(s, 'ready'), { what: 'status: ready' });
  assert.notEqual(await closedWith(mute, 5000), 'timeout');
  await until(status(s, 'waiting'), { what: 'ping で切れた接続の後始末' });
  const live = fakeEgg(s.url, s.token);
  await until(status(s, 'ready'), { what: 'status: ready' });
  await sleep(1500);
  assert.equal(s.session().status, 'ready');
  assert.equal(live.ws.readyState, 1);

  // 停止: godra stop → 前面も終わり、接続は閉じられ、ソケットと session.json が消える。Egg の「ゲーム」は終わらせない（quit を送らない）
  const sup = s.sup;
  const stop = await godra(['stop', '-s', s.id, '--json']);
  assert.equal(stop.code, 0, stop.err);
  await Promise.race([s.closed, sleep(15_000)]);
  assert.notEqual(s.exited, null);
  assert.notEqual(await closedWith(live), 'timeout');
  await until(() => !alive(sup), { what: 'supervisor の終了' });
  for (const f of ['session.json', 'lock', 'journal.json']) assert.equal(exists(path.join(s.sdir, f)), false);
  assert.equal(exists(s.sock), false);
  assert.equal(live.got.some((m) => m.cmd === 'quit'), false);
  running.delete(s);
});

test('egg serve: 失敗が続いた相手は 4429 で断る（一時的）。複数のアドレス（127.0.0.1 と ::1）で待ち受ける（相手ごとに数える）', async () => {
  const s = await serve({ host: '127.0.0.1,::1' });
  const w = s.session();
  assert.deepEqual(w.listeners.map((l) => l.host), ['127.0.0.1', '::1']);
  assert.deepEqual(w.listeners.map((l) => l.port), [s.port, s.port]);
  assert.equal(w.listen.host, '127.0.0.1');
  assert.deepEqual(w.ports, { ws: s.port });
  // どちらのアドレスにも来られる。via は、来たほうのアドレス
  const v6 = fakeEgg(`ws://[::1]:${s.port}`, s.token);
  await until(status(s, 'ready'), { what: '::1 での接続' });
  assert.equal(s.session().via, '::1');
  v6.close();
  await until(status(s, 'waiting'), { what: 'status: waiting' });
  const v4 = fakeEgg(s.url, s.token);
  await until(status(s, 'ready'), { what: '127.0.0.1 での接続' });
  assert.equal(s.session().via, '127.0.0.1');
  v4.close();
  await until(status(s, 'waiting'), { what: 'status: waiting' });
  // 失敗の回数は、相手（IP）ごとに数える。10 回で、その相手を拒否（4429）。別の相手（::1）は通る
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push(await closedWith(fakeEgg(s.url, `wrong-${i}`.padEnd(20, 'x'))));
  assert.equal(codes.slice(0, 10).every((c) => c === 4401), true, JSON.stringify(codes));
  assert.equal(codes.slice(10).every((c) => c === 4429), true, JSON.stringify(codes));
  // 拒否中は、正しいトークンでも通らない（理由だけ返す）
  assert.equal(await closedWith(fakeEgg(s.url, s.token)), 4429);
  assert.equal(s.session().status, 'waiting');
  const other = fakeEgg(`ws://[::1]:${s.port}`, s.token);
  await until(status(s, 'ready'), { what: '別の相手（::1）の接続' });
  other.close();
  await s.stop();
});

test('egg serve: 前面（親）が SIGKILL で死んでも supervisor は待ち受けを続け、godra stop で後始末できる / SIGTERM は supervisor に転送される', async () => {
  const a = await serve();
  const supA = a.sup;
  a.child.kill('SIGKILL');
  await Promise.race([a.closed, sleep(5000)]);
  await sleep(1000);
  const aliveAfter = alive(supA);
  note('egg parent killed: supervisor alive', aliveAfter, a.ctx);
  assert.equal(aliveAfter, true, 'supervisor は、親（前面）の死では終わらない');
  assert.deepEqual((await a.ctl('ping')).result, { pong: true });
  const stop = await godra(['stop', '-s', a.id, '--json']);
  assert.equal(stop.code, 0, stop.err);
  await until(() => !alive(supA), { what: 'supervisor の終了' });
  assert.equal(exists(a.sock), false);
  assert.equal(exists(path.join(a.sdir, 'session.json')), false);
  running.delete(a);

  const b = await serve();
  const eg = fakeEgg(b.url, b.token);
  await until(status(b, 'ready'), { what: 'status: ready' });
  b.child.kill('SIGTERM');
  await Promise.race([b.closed, sleep(15_000)]);
  assert.notEqual(b.exited, null);
  await until(() => !alive(b.sup), { what: 'supervisor の終了' });
  assert.notEqual(await closedWith(eg), 'timeout');
  assert.equal(exists(b.sock), false);
  assert.equal(exists(path.join(b.sdir, 'session.json')), false);
  assert.equal(exists(path.join(b.sdir, 'lock')), false);
  running.delete(b);
});
