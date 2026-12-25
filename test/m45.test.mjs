// M45: Mac から Egg を操作するコマンド（godra egg push / play / stop / ls / scenario / pair --file、egg serve --pair-file）。
// ・一時的な HTTP サーバー（egg-http.js）の安全の条件: 乱数のパス以外は 404・1 回ずつ・期限で閉じる・全アドレスに開かない・トラバーサルしない
// ・push の通し（偽の Egg が URL から取りに行き、sha256 を確かめて ready を返す。偽の Godot が pck を作る）。URL・乱数がログ・--json・exec.log に出ない
// ・scenario の往復（1MB 近い JSON）、ok:false の扱い、NOT_CONNECTED のヒント、--no-exec の案内
// ・.godraegg（権限・内容・消去・画面とログに出ない・SIGINT / SIGTERM / godra stop）
// ・実際の Godot: 本物の pck の書き出し（プロジェクトに export_presets.cfg を作らない）と、/root/EggRunner を持つ小さなプロジェクトへの call の経路
// 偽の Egg は、m34〜m37 と同じ ws のクライアント。GODRA_HOME と TMPDIR は一時ディレクトリ（本物の状態フォルダ・/tmp を使わない）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { findGodot, isolatedEnv } from '../src/core/godot.js';
import { inject, retract } from '../src/core/inject.js';
import { isWildcard, serveOnce } from '../src/core/egg-http.js';
import { buildFarm, checkName, exportPack, nameFrom, presetText, sha256File } from '../src/core/egg-pack.js';
import { execLogArgs, pickEggSession } from '../src/core/egg-call.js';
import { MAX_BYTES, createServePairFile, sweepStale, writePairFile } from '../src/core/egg-pairfile.js';
import { pairName, pairUri } from '../src/core/egg-serve.js';
import { displayName } from '../src/core/egg-bonjour.js';
import { ctlRequest } from '../src/core/ctl.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ Godot を使うテストは skip */ }
const skipGodot = godotPath ? false : 'Godot が見つからないため';
const posix = process.platform !== 'win32';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m45-')));
const state = path.join(root, 'state');
const tmp = path.join(root, 'tmp'); // TMPDIR（一時フォルダの掃除を、正確に確かめる）
fs.mkdirSync(tmp, { mode: 0o700 });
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
const mode = (f) => fs.statSync(f).mode & 0o777;
const listTmp = (re) => fs.readdirSync(tmp).filter((n) => re.test(n));

function godra(args, { cwd = root, env = {}, timeout = 90_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8'); // チャンクの切れ目をまたぐ多バイト文字を壊さない
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}
// 長く動くコマンド（push など）。途中で合図を送れる
function godraBg(args, { cwd = root, env = {} } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env } });
  const p = { child, out: '', err: '', exited: null };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { p.out += d; });
  child.stderr.on('data', (d) => { p.err += d; });
  p.closed = new Promise((r) => child.on('close', (code, signal) => { p.exited = code ?? signal; r(p.exited); }));
  running.add({ child, stop: async () => { if (p.exited === null) child.kill('SIGKILL'); } });
  return p;
}
const json = (r) => JSON.parse(r.out).result;
const errJson = (r) => JSON.parse(r.err).error;

const running = new Set();
after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

const resetState = () => { fs.rmSync(state, { recursive: true, force: true }); fs.mkdirSync(state, { recursive: true, mode: 0o700 }); };

// egg serve を前面で起動する（--json の 1 行を読む）。保存済みのトークン（state/egg-token）で、偽の Egg がつながる
async function serve({ args = [], env = {}, host = '127.0.0.1', json: asJson = true } = {}) {
  const argv = ['egg', 'serve', '--port', '0', ...(host ? ['--host', host] : []), ...(asJson ? ['--json'] : []), ...args];
  const child = spawn(process.execPath, [BIN, ...argv], { cwd: root, env: { ...baseEnv, ...env } });
  const s = { child, out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  await until(() => s.exited !== null || (asJson ? s.out.includes('\n') : s.out.includes('停止:')), { what: 'egg serve の起動' });
  if (s.exited !== null) throw new Error(`egg serve が終わりました: ${s.out}${s.err}`);
  if (asJson) {
    s.info = JSON.parse(s.out.split('\n')[0]).result;
    s.id = s.info.id; s.url = s.info.url; s.port = Number(new URL(s.info.url).port);
  } else {
    s.id = /セッション: ([0-9a-f]{8}) /.exec(s.out)?.[1];
    s.url = /接続先: +(ws:\/\/\S+)/.exec(s.out)?.[1];
  }
  s.token = fs.readFileSync(path.join(state, 'egg-token'), 'utf8').trim();
  s.session = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'sessions', s.id, 'session.json'), 'utf8')); } catch { return null; } };
  s.stop = async () => {
    if (s.exited === null) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}

// ---------------------------------------------------------------- 偽の Egg（EggRunner を模して、call に答える ws のクライアント）

function fakeEgg(s, opts = {}) {
  const st = {
    projects: ['alpha', 'beta'], scenarios: new Map(), calls: [], installing: { name: '', state: '', error: '' }, current: '', scene: '', playing: false, replaying: false,
    fetched: null, rawPut: null, ...opts.state,
  };
  const mode = opts.mode ?? 'ok'; // ok | stall（取りに行かない）| error（取り込みが失敗）
  const ws = new WebSocket(s.url);
  const egg = { ws, st, closed: new Promise((res) => ws.on('close', (c) => res(c))) };
  const value = (v) => ({ value: v });
  const get = (url) => new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  const install = async (name, pckUrl, projUrl, sha) => {
    st.installing = { name, state: 'downloading', error: '', bytes: 0 };
    try {
      const a = await get(pckUrl);
      st.installing.bytes = a.body.length;
      const got = crypto.createHash('sha256').update(a.body).digest('hex');
      if (a.status !== 200) throw new Error(`pck の取得に失敗（${a.status}）`);
      if (got !== sha) throw new Error('sha256 が一致しません');
      const b = await get(projUrl);
      if (b.status !== 200) throw new Error(`project.godot の取得に失敗（${b.status}）`);
      st.fetched = { pck: a.body, project: b.body, sha: got };
      if (!st.projects.includes(name)) st.projects.push(name);
      st.installing = { name, state: 'ready', error: '', bytes: a.body.length };
    } catch (e) { st.installing = { name, state: 'error', error: e.message, bytes: 0 }; }
  };
  const handle = (method, args) => {
    switch (method) {
      case 'status': return {
        current: st.current, scene: st.scene, playing: st.playing, recording: !!st.recording, replaying: st.replaying,
        projects: st.projects.map((name) => ({ name })), scenarios: [...st.scenarios.keys()].map((name) => ({ name })), installing: st.installing,
      };
      case 'install_start': {
        const [name, pckUrl, projUrl, sha] = args;
        if (!/^[0-9a-f]{64}$/.test(String(sha))) return { ok: false, error: 'sha256 が不正です' };
        if (opts.allowedHost && new URL(pckUrl).hostname !== opts.allowedHost) return { ok: false, error: '接続先と違うホストの URL は拒否します' };
        if (opts.rejectInstall) return { ok: false, error: opts.rejectInstall };
        st.lastUrls = { pck: pckUrl, project: projUrl };
        st.installing = { name, state: 'queued', error: '', bytes: 0 };
        if (mode === 'stall') st.installing.state = 'downloading';
        else if (mode === 'error') st.installing = { name, state: 'error', error: 'ディスクが足りません', bytes: 0 };
        else install(name, pckUrl, projUrl, sha);
        return { ok: true };
      }
      case 'install_status': return st.installing.name === args[0] ? { state: st.installing.state, bytes: st.installing.bytes ?? 0, error: st.installing.error } : { ok: false, error: `${args[0]} の取り込みはありません` };
      case 'play':
        if (!st.projects.includes(args[0])) return { ok: false, error: `プロジェクト ${args[0]} がありません` };
        st.current = args[0]; st.scene = args[1] ?? ''; st.running = true; return { ok: true }; // 実機の status() と同じ: ゲームの実行中は current に入り、playing は立たない（シナリオの再生中のとき）
      case 'stop_game': st.running = false; st.playing = false; st.replaying = false; st.current = ''; return { ok: true };
      case 'scenario_list': return [...st.scenarios.keys()].map((name) => ({ name }));
      case 'scenario_get': return st.scenarios.has(args[0]) ? st.scenarios.get(args[0]) : { ok: false, error: `シナリオ ${args[0]} がありません` };
      case 'scenario_put': {
        let obj;
        try { obj = JSON.parse(args[1]); } catch (e) { return { ok: false, error: `JSON が不正です: ${e.message}` }; }
        st.rawPut = args[1];
        st.scenarios.set(args[0], `${JSON.stringify(obj, null, 1)}\n`); // 端末が整形して保存する
        return { ok: true, bytes: args[1].length };
      }
      case 'scenario_delete': return st.scenarios.delete(args[0]) ? { ok: true } : { ok: false, error: `シナリオ ${args[0]} がありません` };
      case 'scenario_play': if (st.scenarios.has(args[0])) { st.playing = true; st.replaying = true; } return st.scenarios.has(args[0]) ? { ok: true } : { ok: false, error: `シナリオ ${args[0]} がありません` };
      case 'scenario_record_start': st.recording = true; return { ok: true };
      case 'scenario_record_stop': st.recording = false; return { ok: true };
      default: return { ok: false, error: `不明なメソッド: ${method}` };
    }
  };
  ws.on('open', () => {
    ws.send(JSON.stringify({ ev: 'hello', token: s.token, proto: 1, godot: '4.7-fake', headless: false }));
    ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
  });
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.cmd !== 'call') return ws.send(JSON.stringify({ id: m.id, ok: true, result: {} }));
    st.calls.push({ method: m.args.method, args: m.args.args });
    ws.send(JSON.stringify({ id: m.id, ok: true, result: value(handle(m.args.method, m.args.args)) }));
  });
  ws.on('error', () => {});
  egg.close = () => ws.terminate();
  egg.called = (method) => st.calls.filter((c) => c.method === method);
  return egg;
}
// serve を起動して、偽の Egg をつなぐ
async function connected(serveOpts = {}, eggOpts = {}) {
  resetState();
  const s = await serve(serveOpts);
  const egg = fakeEgg(s, { allowedHost: '127.0.0.1', ...eggOpts });
  await until(() => s.session()?.status === 'ready', { what: '偽の Egg の接続（ready）' });
  const done = async () => { egg.close(); await s.stop(); };
  return { s, egg, done };
}

// 偽の Godot（シェルスクリプト）: --import は .godot を作り、--export-pack は、渡された farm の中身を記録して乱数の pck を書く
const fakeGodot = path.join(root, 'fake-godot.sh');
const godotLog = path.join(root, 'fake-godot.log');
fs.writeFileSync(fakeGodot, `#!/bin/sh
path=""; mode=""; preset=""; out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --path) path="$2"; shift 2;;
    --import) mode=import; shift;;
    --export-pack) mode=pack; preset="$2"; out="$3"; shift 3;;
    *) shift;;
  esac
done
case "$mode" in
  import) mkdir -p "$path/.godot"; echo "import $path" >> "${godotLog}"; exit 0;;
  pack)
    { echo "preset=$preset"; echo "files:"; ls -A "$path"; echo "cfg:"; cat "$path/export_presets.cfg" 2>/dev/null; echo "home=$HOME"; echo "--end"; } >> "${godotLog}"
    case "$FAKE_GODOT_MODE" in
      silent) exit 0;;
      fail) echo "ERROR: boom" ; exit 1;;
    esac
    head -c "\${FAKE_PCK_BYTES:-300000}" /dev/urandom > "$out"; exit 0;;
esac
exit 0
`, { mode: 0o755 });

let projN = 0;
// 偽の Godot で push するプロジェクト（test/fixtures/egg のコピー）
function newProject({ name = 'mygame', dotGodot = true } = {}) {
  const dir = path.join(root, `proj-${projN++}`, name);
  fs.cpSync(path.resolve('test/fixtures/egg'), dir, { recursive: true });
  if (dotGodot) fs.mkdirSync(path.join(dir, '.godot'));
  return dir;
}
const pushEnv = (extra = {}) => ({ GODRA_GODOT: fakeGodot, ...extra });

// 設定した秘密が、state の下のどのファイルにも・出力にも無いこと
function filesUnder(dir) {
  const out = [];
  for (const n of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, n.name);
    if (n.isDirectory()) out.push(...filesUnder(p));
    else if (n.isFile()) out.push(p);
  }
  return out;
}
const grepState = (needle) => filesUnder(state).filter((f) => { try { return fs.readFileSync(f).includes(needle); } catch { return false; } });

// ================================================================ HTTP サーバー（egg-http.js）の安全の条件

function req(host, port, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve) => {
    const r = http.request({ host, port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers }));
      res.on('error', (e) => resolve({ status: 0, error: e.code }));
    });
    r.on('error', (e) => resolve({ status: 0, error: e.code ?? e.message }));
    r.end();
  });
}
const refused = (host, port) => new Promise((resolve) => {
  const c = net.connect(port, host);
  c.on('connect', () => { c.destroy(); resolve(false); });
  c.on('error', (e) => resolve(e.code === 'ECONNREFUSED'));
});
function makeFiles(n1 = 1000, n2 = 200) {
  const dir = fs.mkdtempSync(path.join(root, 'srv-'));
  const a = path.join(dir, 'a.bin'); const b = path.join(dir, 'b.bin');
  fs.writeFileSync(a, crypto.randomBytes(n1)); fs.writeFileSync(b, crypto.randomBytes(n2));
  return { dir, a, b, files: { 'game.pck': { path: a }, 'project.godot': { path: b } } };
}

test('HTTP: 全アドレス（0.0.0.0 / ::）には開かない。ホスト名の指定も、空も、拒否', async () => {
  const f = makeFiles();
  for (const host of ['0.0.0.0', '::', '[::]', '', '  ']) {
    await assert.rejects(serveOnce({ host, files: f.files, ttlMs: 1000 }), (e) => e.code === 'USAGE', JSON.stringify(host));
  }
  assert.equal(isWildcard('0.0.0.0'), true);
  assert.equal(isWildcard('127.0.0.1'), false);
  // 指定したアドレスだけで待ち受ける（0.0.0.0 ではない）
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: scaled(5000) });
  try {
    const addr = s.close && s.urls['game.pck'];
    assert.match(addr, /^http:\/\/127\.0\.0\.1:\d+\//);
    assert.notEqual(s.port, 0, 'ポートは空きを自動で選ぶ');
  } finally { s.close(); await s.done; }
});

test('HTTP: URL の乱数は 32 バイト以上。毎回違う。パスの形は /<乱数>/<名前>', async () => {
  const f = makeFiles();
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: scaled(5000) });
    const u = new URL(s.urls['game.pck']);
    const [, secret, name] = u.pathname.split('/');
    assert.equal(name, 'game.pck');
    assert.ok(Buffer.from(secret, 'base64url').length >= 32, `乱数は 32 バイト以上（${secret.length} 文字）`);
    assert.match(secret, /^[A-Za-z0-9_-]+$/);
    assert.ok(!seen.has(secret));
    seen.add(secret);
    assert.equal(s.urls['project.godot'].split('/').slice(0, -1).join('/'), s.urls['game.pck'].split('/').slice(0, -1).join('/'), '同じ乱数の下に、2 つ');
    s.close(); await s.done;
  }
});

test('HTTP: 乱数のパス以外は、すべて 404（乱数違い・乱数なし・トラバーサル・クエリ・エンコード・末尾・メソッド違い）。404 は何も消費しない', async () => {
  const f = makeFiles();
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: scaled(10_000) });
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    const wrongSecret = `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`;
    const bad = [
      '/', '/game.pck', '/project.godot', `/${secret}`, `/${secret}/`, `/${wrongSecret}/game.pck`, '/x/game.pck',
      `/${secret}/../${secret}/game.pck`, `/${secret}/../../etc/passwd`, `/${secret}/..%2f..%2fetc%2fpasswd`, `/${secret}/%2e%2e/game.pck`,
      `/${secret}/game.pck?x=1`, `/${secret}/game.pck#x`, `/${secret}/game.pck/`, `/${secret}/%67ame.pck`, `/${secret}//game.pck`, `/${secret}/GAME.PCK`,
      `/${secret}/a.bin`, `/${secret}/game.pck%00`, `/${secret}/export_presets.cfg`, `/${secret}/__proto__`, `/${secret}/constructor`, `/${secret}/toString`,
      `/${secret.toUpperCase()}/game.pck`, `//${secret}/game.pck`,
    ];
    for (const p of bad) {
      const r = await req('127.0.0.1', s.port, p);
      assert.equal(r.status, 404, `GET ${p} → ${r.status} ${r.error ?? ''}`);
      assert.equal(r.body.length, 0, '404 は、中身を返さない');
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
      const r = await req('127.0.0.1', s.port, `/${secret}/game.pck`, { method });
      assert.equal(r.status, 404, method);
    }
    // 上の失敗で、何も消費していない: 正しい URL は、まだ 1 回取れる
    const ok = await req('127.0.0.1', s.port, `/${secret}/game.pck`);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, fs.readFileSync(f.a));
    assert.equal(ok.headers['content-type'], 'application/octet-stream');
    assert.equal(ok.headers['content-length'], String(fs.statSync(f.a).size));
    assert.equal(ok.headers['cache-control'], 'no-store');
  } finally { s.close(); await s.done; }
});

test('HTTP: ヘッダが大きすぎる・遅い接続の下限: 大きなヘッダは 200 にならず、サーバーは使い続けられる', async () => {
  const f = makeFiles();
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: scaled(10_000) });
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    const r = await req('127.0.0.1', s.port, `/${secret}/game.pck`, { headers: { 'X-Big': 'a'.repeat(16 * 1024) } });
    assert.notEqual(r.status, 200, '4KB を超えるヘッダは、通さない');
    const ok = await req('127.0.0.1', s.port, `/${secret}/game.pck`);
    assert.equal(ok.status, 200);
  } finally { s.close(); await s.done; }
});

test('HTTP: 各ファイルは 1 回だけ。2 回目は 404。2 つとも取られたら閉じる（reason: served）', async () => {
  const f = makeFiles();
  const served = [];
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: scaled(10_000), onServe: (n) => served.push(n) });
  const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
  const a1 = await req('127.0.0.1', s.port, `/${secret}/game.pck`);
  assert.equal(a1.status, 200);
  assert.deepEqual(a1.body, fs.readFileSync(f.a));
  const a2 = await req('127.0.0.1', s.port, `/${secret}/game.pck`);
  assert.equal(a2.status, 404, '2 回目は拒否');
  assert.equal(s.closed, false, 'もう 1 つが残っているので、まだ開いている');
  const b1 = await req('127.0.0.1', s.port, `/${secret}/project.godot`);
  assert.equal(b1.status, 200);
  assert.deepEqual(b1.body, fs.readFileSync(f.b));
  const r = await s.done;
  assert.equal(r.reason, 'served');
  assert.deepEqual(r.served.sort(), ['game.pck', 'project.godot']);
  assert.deepEqual(served.sort(), ['game.pck', 'project.godot']);
  assert.equal(await until(() => refused('127.0.0.1', s.port), { what: '接続を拒否する' }), true, '閉じたあとは、接続できない');
});

test('HTTP: 取得の最中の 2 本目は 404。途中で切れたときだけ、期限の中でやり直せる', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(root, 'big-'));
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(48 * 1024 * 1024));
  const small = path.join(dir, 'small.bin');
  fs.writeFileSync(small, 'x');
  const s = await serveOnce({ host: '127.0.0.1', files: { 'game.pck': { path: big }, 'project.godot': { path: small } }, ttlMs: 30_000 });
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    // 1 本目: 読まずに止めておく（サーバーは、送信の途中のまま）
    const first = await new Promise((resolve) => {
      const r = http.get({ host: '127.0.0.1', port: s.port, path: `/${secret}/game.pck` }, (res) => { res.pause(); resolve({ res, r }); });
    });
    assert.equal(first.res.statusCode, 200);
    await sleep(200);
    const second = await req('127.0.0.1', s.port, `/${secret}/game.pck`);
    assert.equal(second.status, 404, '送信の途中は、同時の 2 本目を通さない');
    // 途中で切る → 取得は完了していないので、やり直せる
    first.res.destroy(); first.r.destroy();
    await sleep(300);
    const again = await until(async () => { const r = await req('127.0.0.1', s.port, `/${secret}/game.pck`); return r.status === 200 ? r : null; }, { what: '切れたあとの再取得', ms: 15_000, step: 200 });
    assert.equal(again.body.length, 48 * 1024 * 1024);
    // 完了したあとは、もう取れない
    assert.equal((await req('127.0.0.1', s.port, `/${secret}/game.pck`)).status, 404);
  } finally { s.close(); await s.done; }
});

test('HTTP: 期限が来たら閉じる（reason: timeout）。取られなかった分は served に入らない。close() は何度呼んでもよい', async () => {
  const f = makeFiles();
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: scaled(2500) });
  const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
  assert.equal((await req('127.0.0.1', s.port, `/${secret}/project.godot`)).status, 200);
  const r = await s.done;
  assert.equal(r.reason, 'timeout');
  assert.deepEqual(r.served, ['project.godot']);
  assert.equal(await until(() => refused('127.0.0.1', s.port), { what: '接続を拒否する' }), true);
  s.close(); s.close();
  const s2 = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: 60_000 });
  s2.close('finished');
  assert.equal((await s2.done).reason, 'finished', '期限が長くても、close() ですぐ閉じて、タイマーも残さない');
});

test('HTTP: 配るのは、渡された 2 つのファイルだけ（名前の検査）。ファイルが消えたら 404', async () => {
  const f = makeFiles();
  for (const bad of ['../x', 'a/b', '.hidden', '', 'a b']) {
    await assert.rejects(serveOnce({ host: '127.0.0.1', files: { [bad]: { path: f.a } }, ttlMs: 1000 }), /名前が不正/, JSON.stringify(bad));
  }
  const s = await serveOnce({ host: '127.0.0.1', files: f.files, ttlMs: scaled(5000) });
  try {
    const secret = new URL(s.urls['game.pck']).pathname.split('/')[1];
    fs.rmSync(f.a);
    assert.equal((await req('127.0.0.1', s.port, `/${secret}/game.pck`)).status, 404);
  } finally { s.close(); await s.done; }
});

test('sha256: ファイルの sha256 が crypto の値と一致する（push が install_start に渡す値）', async () => {
  const f = makeFiles(70_000, 10);
  assert.equal(await sha256File(f.a), crypto.createHash('sha256').update(fs.readFileSync(f.a)).digest('hex'));
  assert.match(await sha256File(f.a), /^[0-9a-f]{64}$/);
});

// ================================================================ pck の書き出し（egg-pack.js、単体）

test('名前: 使えない文字は USAGE。日本語は使える。ディレクトリ名から名前を作れる', () => {
  for (const bad of ['', 'a/b', 'a\\b', '..', '.hidden', 'a:b', 'a*b', 'x'.repeat(65), ' a', 'a\nb', 'a\x00b']) {
    assert.throws(() => checkName(bad), (e) => e.code === 'USAGE', JSON.stringify(bad));
  }
  for (const ok of ['alpha', 'my-game_1.2', 'ゲーム', 'a b']) assert.equal(checkName(ok), ok);
  assert.equal(nameFrom('my/game'), 'my-game');
  assert.equal(nameFrom('...'), null);
  assert.equal(nameFrom('.dot'), 'dot');
});

test('farm: プロジェクトの直下を symlink で貼る。export_presets.cfg・.git・.godra_bridge は貼らない。一時のプリセットは iOS 向け', () => {
  const dir = newProject();
  fs.writeFileSync(path.join(dir, 'export_presets.cfg'), '[preset.0]\nname="mine"\n');
  fs.mkdirSync(path.join(dir, '.git')); fs.symlinkSync(path.resolve('bridge'), path.join(dir, '.godra_bridge'));
  const farm = path.join(root, 'farm-a');
  buildFarm(farm, dir, {});
  const names = fs.readdirSync(farm).sort();
  assert.ok(names.includes('project.godot') && names.includes('main.tscn') && names.includes('.godot') && names.includes('data.json'));
  assert.ok(!names.includes('.git') && !names.includes('.godra_bridge'));
  assert.ok(fs.lstatSync(path.join(farm, 'main.tscn')).isSymbolicLink());
  const cfg = fs.readFileSync(path.join(farm, 'export_presets.cfg'), 'utf8');
  assert.equal(cfg, presetText());
  assert.ok(!fs.lstatSync(path.join(farm, 'export_presets.cfg')).isSymbolicLink(), '一時のプリセットは、プロジェクトのものではない');
  assert.match(cfg, /platform="iOS"/);
  assert.match(cfg, /name="godra-egg"/);
  assert.match(cfg, /include_filter="[^"]*\*\.json/);
  assert.equal(fs.readFileSync(path.join(dir, 'export_presets.cfg'), 'utf8'), '[preset.0]\nname="mine"\n', 'プロジェクトの export_presets.cfg には触らない');
  // --preset のときは、プロジェクトのものを貼る
  const farm2 = path.join(root, 'farm-b');
  buildFarm(farm2, dir, { usePreset: true });
  assert.ok(fs.lstatSync(path.join(farm2, 'export_presets.cfg')).isSymbolicLink());
  assert.match(presetText({ include: ['*.foo'] }), /include_filter="\*\.foo"/);
});

// ================================================================ push の通し（偽の Egg ＋ 偽の Godot）

test('push: 偽の Egg が URL から pck と project.godot を取り、sha256 を確かめて ready。--json に URL・乱数は出ない', { timeout: 120_000 }, async () => {
  const { s, egg, done } = await connected();
  try {
    fs.writeFileSync(godotLog, '');
    const dir = newProject({ dotGodot: false });
    const r = await godra(['egg', 'push', dir, '--name', 'mygame', '--json'], { env: pushEnv() });
    assert.equal(r.code, 0, r.err);
    const d = json(r);
    assert.equal(d.name, 'mygame');
    assert.equal(d.state, 'ready');
    assert.equal(d.played, false);
    assert.equal(d.bytes, 300000);
    assert.match(d.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(d.served.sort(), ['game.pck', 'project.godot']);
    // 偽の Egg が取ったものと、sha256 が一致している
    const fetched = egg.st.fetched;
    assert.equal(crypto.createHash('sha256').update(fetched.pck).digest('hex'), d.sha256);
    assert.equal(fetched.pck.length, 300000);
    assert.deepEqual(fetched.project, fs.readFileSync(path.join(dir, 'project.godot')), 'project.godot は、そのまま');
    assert.deepEqual(egg.called('install_start').map((c) => c.args[0]), ['mygame']);
    assert.equal(egg.called('install_start')[0].args[3], d.sha256);
    assert.deepEqual(egg.called('play'), [], '--play なしでは再生しない');
    assert.ok(egg.st.projects.includes('mygame'));
    // URL と乱数は、出力にも state の下のファイルにも残らない
    const secret = new URL(egg.st.lastUrls.pck).pathname.split('/')[1];
    for (const text of [r.out, r.err]) { assert.ok(!text.includes(secret)); assert.ok(!text.includes('http://')); }
    assert.deepEqual(grepState(secret), [], `乱数がどのファイルにも無い: ${grepState(secret)}`);
    assert.deepEqual(grepState('http://127.0.0.1'), []);
    assert.ok(!('urls' in d));
    // exec.log には、呼んだことだけが残る（URL は <url> に置き換わる）
    const execLog = fs.readFileSync(path.join(state, 'sessions', s.id, 'exec.log'), 'utf8');
    assert.match(execLog, /call \{[^\n]*"method":"install_start"[^\n]*"<url>","<url>"/);
    assert.ok(execLog.includes(d.sha256), 'sha256 は残ってよい（秘密ではない）');
    // 配信は閉じている。一時フォルダも残らない
    assert.equal(await refused('127.0.0.1', Number(new URL(egg.st.lastUrls.pck).port)), true);
    assert.deepEqual(listTmp(/^godra-egg-push-/), []);
    // 偽の Godot に渡したものの確認: 初回は import、一時のプリセット（iOS）、プロジェクトに export_presets.cfg を作らない
    const log = fs.readFileSync(godotLog, 'utf8');
    assert.match(log, /^import /m);
    assert.match(log, /preset=godra-egg/);
    assert.match(log, /platform="iOS"/);
    assert.ok(!fs.existsSync(path.join(dir, 'export_presets.cfg')), 'プロジェクトには書かない');
    assert.match(log, /home=.*godra-egg-push-.*\/home/, 'Godot の HOME は、一時フォルダの中（利用者のエディタ設定を使わない）');
  } finally { await done(); }
});

test('push: 名前の既定はディレクトリ名。--play --scene で play を呼ぶ。text の画面に URL は出ない。--show-url のときだけ出る', { timeout: 120_000 }, async () => {
  const { egg, done } = await connected();
  try {
    const dir = newProject({ name: 'cool game' });
    const r = await godra(['egg', 'push', dir, '--play', '--scene', 'res://main.tscn'], { env: pushEnv() });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /pushed cool game/);
    assert.match(r.out, /再生しました/);
    assert.deepEqual(egg.called('play').map((c) => c.args), [['cool game', 'res://main.tscn']]);
    assert.equal(egg.st.running, true);
    const secret = new URL(egg.st.lastUrls.pck).pathname.split('/')[1];
    assert.ok(!(r.out + r.err).includes(secret), '画面にも乱数は出ない');
    assert.match(r.err, /書き出し/);
    assert.match(r.err, /端末に入りました/);
    // --show-url
    const r2 = await godra(['egg', 'push', dir, '--show-url'], { env: pushEnv() });
    assert.equal(r2.code, 0, r2.err);
    const secret2 = new URL(egg.st.lastUrls.pck).pathname.split('/')[1];
    assert.ok((r2.out + r2.err).includes(secret2), '--show-url では URL を出す');
    assert.match(r2.err, /url: http:\/\/127\.0\.0\.1:\d+\/\S+\/game\.pck/);
    // --show-url と --json: urls に入る
    const r3 = await godra(['egg', 'push', dir, '--show-url', '--json'], { env: pushEnv() });
    assert.equal(r3.code, 0, r3.err);
    assert.match(json(r3).urls['game.pck'], /^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/game\.pck$/);
    // 引数の検査
    assert.equal((await godra(['egg', 'push', dir, '--scene', 'res://main.tscn'], { env: pushEnv() })).code, 2, '--scene は --play といっしょに');
    assert.equal((await godra(['egg', 'push', dir, '--play', '--scene', 'main'], { env: pushEnv() })).code, 2);
    assert.equal((await godra(['egg', 'push', dir, '--name', 'a/b'], { env: pushEnv() })).code, 2);
    assert.equal((await godra(['egg', 'push', path.join(root, 'nothing-here')], { env: pushEnv() })).code, 2);
    assert.equal((await godra(['egg', 'push', dir, '--name', 'x', '--out', 'y'], { env: pushEnv() })).code, 2, 'push で使えないオプション');
  } finally { await done(); }
});

test('push: プロジェクトの中で引数なしなら、そのプロジェクト。--preset はプロジェクトの export_presets.cfg を使う（無ければ NO_PRESET）', { timeout: 120_000 }, async () => {
  const { egg, done } = await connected();
  try {
    const dir = newProject({ name: 'cwdgame' });
    const sub = path.join(dir, 'sub'); fs.mkdirSync(sub);
    const r = await godra(['egg', 'push', '--json'], { cwd: sub, env: pushEnv() });
    assert.equal(r.code, 0, r.err);
    assert.equal(json(r).name, 'cwdgame');
    const none = await godra(['egg', 'push', dir, '--preset', 'mine', '--json'], { env: pushEnv() });
    assert.equal(none.code, 2);
    assert.equal(errJson(none).code, 'NO_PRESET');
    fs.writeFileSync(path.join(dir, 'export_presets.cfg'), '[preset.0]\nname="mine"\nplatform="iOS"\n');
    fs.writeFileSync(godotLog, '');
    const ok = await godra(['egg', 'push', dir, '--preset', 'mine', '--json'], { env: pushEnv() });
    assert.equal(ok.code, 0, ok.err);
    assert.equal(json(ok).preset, 'mine');
    assert.match(fs.readFileSync(godotLog, 'utf8'), /preset=mine[\s\S]*name="mine"/, 'プロジェクトの設定を使う');
    assert.equal(egg.called('install_start').length, 2);
  } finally { await done(); }
});

test('push: Godot が pck を作れなかった（終了コード 0 でも、ファイルが無い）・失敗した → EXPORT_FAILED とログの末尾。一時フォルダは残らない', { timeout: 120_000 }, async () => {
  const { egg, done } = await connected();
  try {
    const dir = newProject();
    const silent = await godra(['egg', 'push', dir, '--json'], { env: pushEnv({ FAKE_GODOT_MODE: 'silent' }) });
    assert.equal(silent.code, 1);
    assert.equal(errJson(silent).code, 'EXPORT_FAILED');
    const fail = await godra(['egg', 'push', dir, '--json'], { env: pushEnv({ FAKE_GODOT_MODE: 'fail' }) });
    assert.equal(fail.code, 1);
    assert.match(errJson(fail).hint, /boom/, 'ログの末尾を添える');
    assert.deepEqual(egg.called('install_start'), [], '書き出せなければ、端末には何も頼まない');
    assert.deepEqual(listTmp(/^godra-egg-push-/), []);
    const nogodot = await godra(['egg', 'push', dir, '--godot', path.join(root, 'no-such-godot'), '--json']);
    assert.equal(nogodot.code, 2, 'Godot が無い → USAGE');
    assert.equal(errJson(nogodot).code, 'NO_GODOT');
  } finally { await done(); }
});

test('push: 端末の取り込みが error → INSTALL_FAILED（終了コード 1）。install_start が ok:false → その error をそのまま表示（終了コード 1）', { timeout: 120_000 }, async () => {
  const a = await connected({}, { mode: 'error' });
  try {
    const r = await godra(['egg', 'push', newProject(), '--json'], { env: pushEnv() });
    assert.equal(r.code, 1);
    assert.equal(errJson(r).code, 'INSTALL_FAILED');
    assert.match(errJson(r).message, /ディスクが足りません/);
  } finally { await a.done(); }
  const b = await connected({}, { rejectInstall: '同じ名前のプロジェクトは入れ替えられません' });
  try {
    const r = await godra(['egg', 'push', newProject()], { env: pushEnv() });
    assert.equal(r.code, 1);
    assert.match(r.err, /EGG_FAILED/);
    assert.match(r.err, /install_start: 同じ名前のプロジェクトは入れ替えられません/);
    assert.deepEqual(listTmp(/^godra-egg-push-/), []);
  } finally { await b.done(); }
});

test('push: 端末が取りに来ない → --timeout で TIMEOUT（終了コード 5）。配信は閉じ、一時フォルダは消える', { timeout: 120_000 }, async () => {
  const { egg, done } = await connected({}, { mode: 'stall' });
  try {
    const r = await godra(['egg', 'push', newProject(), '--timeout', '2s', '--json'], { env: pushEnv() });
    assert.equal(r.code, 5, r.err);
    assert.equal(errJson(r).code, 'TIMEOUT');
    assert.match(errJson(r).hint, /前面/);
    assert.equal(await refused('127.0.0.1', Number(new URL(egg.st.lastUrls.pck).port)), true);
    assert.deepEqual(listTmp(/^godra-egg-push-/), []);
    assert.equal((await godra(['egg', 'push', newProject(), '--timeout', 'abc'], { env: pushEnv() })).code, 2);
  } finally { await done(); }
});

test('push: 待っている最中に SIGINT → 130 で終わり、配信を閉じ、一時フォルダを消す。SIGTERM も同じ', { timeout: 120_000, skip: !posix && 'POSIX のシグナル' }, async () => {
  const { egg, done } = await connected({}, { mode: 'stall' });
  try {
    for (const sig of ['SIGINT', 'SIGTERM']) {
      const p = godraBg(['egg', 'push', newProject(), '--timeout', '60s'], { env: pushEnv() });
      const calls = egg.called('install_start').length;
      await until(() => egg.called('install_start').length > calls, { ms: 60_000, what: 'install_start' });
      const port = Number(new URL(egg.st.lastUrls.pck).port);
      assert.equal(await refused('127.0.0.1', port), false, '待っている間は、開いている');
      p.child.kill(sig);
      assert.equal(await Promise.race([p.closed, sleep(15_000).then(() => 'hang')]), sig === 'SIGINT' ? 130 : 143);
      assert.equal(await until(() => refused('127.0.0.1', port), { what: `${sig} のあとに配信が閉じる` }), true);
      assert.deepEqual(listTmp(/^godra-egg-push-/), [], `${sig} のあとに一時フォルダが残らない`);
    }
  } finally { await done(); }
});

test('push: 端末がつながっていない → 書き出す前に NOT_CONNECTED（exit 6）。ヒントは「Egg を前面にして、待機の画面に」', { timeout: 60_000 }, async () => {
  resetState();
  const s = await serve();
  try {
    fs.writeFileSync(godotLog, '');
    const r = await godra(['egg', 'push', newProject(), '--json'], { env: pushEnv() });
    assert.equal(r.code, 6);
    assert.equal(errJson(r).code, 'NOT_CONNECTED');
    assert.match(errJson(r).hint, /Egg を前面にして、待機の画面にしてください/);
    assert.equal(fs.readFileSync(godotLog, 'utf8'), '', '先に確かめるので、Godot は動かさない');
    for (const argv of [['ls'], ['play', 'alpha'], ['stop'], ['scenario', 'ls']]) {
      const x = await godra(['egg', ...argv, '--json']);
      assert.equal(x.code, 6, argv.join(' '));
      assert.match(errJson(x).hint, /Egg を前面にして、待機の画面にしてください/);
    }
  } finally { await s.stop(); }
});

test('--no-exec の egg serve: push / play / stop / ls / scenario は EXEC_DISABLED（exit 4）で、分かりやすい案内。--allow-exec の案内を含む', { timeout: 90_000 }, async () => {
  const { egg, done } = await connected({ args: ['--no-exec'] });
  try {
    for (const argv of [['ls'], ['play', 'alpha'], ['stop'], ['scenario', 'ls'], ['scenario', 'rm', 'x'], ['push', newProject()]]) {
      const r = await godra(['egg', ...argv, '--json'], { env: pushEnv() });
      assert.equal(r.code, 4, `${argv[0]}: ${r.err}`);
      const e = errJson(r);
      assert.equal(e.code, 'EXEC_DISABLED');
      assert.match(e.message, /--no-exec/);
      assert.match(e.hint, /--allow-exec/);
    }
    assert.deepEqual(egg.st.calls, [], '端末のメソッドは、1 つも呼ばれない');
  } finally { await done(); }
});

test('セッションの選び方: egg serve が無い → NO_SESSION（先に egg serve）。2 つ動いていて決められない → AMBIGUOUS。egg でないセッションは WRONG_MODE（単体）', () => {
  const egg = (id, name) => ({ id, name, mode: 'egg', sock: `/x/${id}.sock`, listen: { host: '127.0.0.1', port: 1 } });
  assert.throws(() => pickEggSession(undefined, { sessions: [] }), (e) => e.code === 'NO_SESSION' && /egg serve/.test(e.hint));
  assert.equal(pickEggSession(undefined, { sessions: [egg('aaaaaaaa', 'one')] }).id, 'aaaaaaaa');
  assert.throws(() => pickEggSession(undefined, { sessions: [egg('aaaaaaaa', 'one'), egg('bbbbbbbb', 'two')] }), (e) => e.code === 'AMBIGUOUS' && /--session/.test(e.hint));
  assert.equal(pickEggSession(undefined, { sessions: [egg('aaaaaaaa', 'one'), egg('bbbbbbbb', 'two')], project: { id: 'bbbbbbbb' } }).name, 'two', 'cwd のプロジェクトのセッションを優先');
  assert.equal(pickEggSession('two', { sessions: [egg('aaaaaaaa', 'one'), egg('bbbbbbbb', 'two')] }).id, 'bbbbbbbb');
  assert.throws(() => pickEggSession('nope', { sessions: [egg('aaaaaaaa', 'one')] }), (e) => e.code === 'NO_SESSION');
  assert.throws(() => pickEggSession('plain', { sessions: [{ id: 'cccccccc', name: 'plain', mode: 'headless', sock: '/x' }] }), (e) => e.code === 'WRONG_MODE' && e.exit === 4);
});

test('push: egg serve が全アドレス（0.0.0.0）で待ち受けているときは、--host なしでは配信先を決められない（USAGE）。--host で指定すると通る', { timeout: 90_000 }, async () => {
  const { egg, done } = await connected({ host: '0.0.0.0', args: ['--legacy-auth'] }); // 全アドレスでは、proto 1 の偽の Egg を受けるために --legacy-auth
  try {
    const dir = newProject();
    const r = await godra(['egg', 'push', dir, '--json'], { env: pushEnv() });
    assert.equal(r.code, 2, r.err);
    assert.equal(errJson(r).code, 'USAGE');
    assert.match(errJson(r).message, /全アドレス/);
    assert.deepEqual(egg.called('install_start'), []);
    assert.equal((await godra(['egg', 'push', dir, '--host', '0.0.0.0'], { env: pushEnv() })).code, 2, '--host に全アドレスは指定できない');
    const ok = await godra(['egg', 'push', dir, '--host', '127.0.0.1', '--json'], { env: pushEnv() });
    assert.equal(ok.code, 0, ok.err);
    assert.equal(new URL(egg.st.lastUrls.pck).hostname, '127.0.0.1');
  } finally { await done(); }
});

test('execLogArgs: call の EggRunner の install_start の URL と scenario_put の JSON を伏せる。ほかのコマンド・ほかの call は JSON のまま', () => {
  const a = { path: '/root/EggRunner', method: 'install_start', args: ['g', 'http://h/SECRET/game.pck', 'http://h/SECRET/project.godot', 'ab'.repeat(32)], timeoutMs: 1 };
  const t = execLogArgs('call', a);
  assert.ok(!t.includes('SECRET'));
  assert.ok(t.includes('"g"') && t.includes('ab'.repeat(32)));
  const put = execLogArgs('call', { path: '/root/EggRunner', method: 'scenario_put', args: ['n', 'x'.repeat(5000)] });
  assert.match(put, /<json 5000 bytes>/);
  assert.ok(put.length < 200);
  const other = { path: '/root/Main', method: 'install_start', args: ['a', 'http://h/SECRET', 'c'] };
  assert.equal(execLogArgs('call', other), JSON.stringify(other));
  const emit = { path: '/root/Main', signal: 'x', args: [1] };
  assert.equal(execLogArgs('emit', emit), JSON.stringify(emit));
});

// ================================================================ ctl の応答（多バイト文字が、チャンクの切れ目で壊れない）

test('ctl: 応答の 1 行が、日本語の途中で切れたチャンクで届いても壊れない（以前は U+FFFD が混ざった）', async () => {
  const sock = path.join(fs.mkdtempSync(path.join('/tmp', 'g45-')), 'c.sock');
  const body = JSON.stringify({ id: 1, ok: true, result: { value: 'あ'.repeat(5000) } });
  const bytes = Buffer.from(`${body}\n`);
  const server = net.createServer((c) => {
    c.on('data', async () => {
      // 1 文字（3 バイト）の途中で切る
      for (let i = 0; i < bytes.length; i += 1001) { c.write(bytes.subarray(i, Math.min(bytes.length, i + 1001))); await sleep(2); }
    });
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    const r = await ctlRequest(sock, 'x', {}, 5000);
    assert.equal(r.value, 'あ'.repeat(5000));
  } finally { server.close(); fs.rmSync(path.dirname(sock), { recursive: true, force: true }); }
});

// ================================================================ play / stop / ls / scenario

test('play / stop / ls: 端末のメソッドへ渡る。ls は status を人が読む形で出す。ok:false は error をそのまま出して終了コード 1', { timeout: 90_000 }, async () => {
  const { egg, done } = await connected();
  try {
    const ls = await godra(['egg', 'ls']);
    assert.equal(ls.code, 0, ls.err);
    assert.match(ls.out, /実行中: \(なし\)/);
    assert.match(ls.out, /プロジェクト（2）: alpha, beta/);
    assert.match(ls.out, /シナリオ（0）/);
    const lj = await godra(['egg', 'ls', '--json']);
    assert.deepEqual(json(lj).projects, [{ name: 'alpha' }, { name: 'beta' }]);
    assert.equal(json(lj).playing, false);
    assert.equal(json(lj).replaying, false);

    const p = await godra(['egg', 'play', 'alpha', '--scene', 'res://x.tscn']);
    assert.equal(p.code, 0, p.err);
    assert.match(p.out, /playing alpha res:\/\/x\.tscn/);
    assert.deepEqual(egg.called('play').at(-1).args, ['alpha', 'res://x.tscn']);
    const lsOut = (await godra(['egg', 'ls'])).out;
    assert.match(lsOut, /実行中: alpha res:\/\/x\.tscn/, 'playing が false でも、current があれば実行中');
    assert.doesNotMatch(lsOut, /シナリオ再生中/);
    await godra(['egg', 'play', 'beta']);
    assert.deepEqual(egg.called('play').at(-1).args, ['beta'], 'scene なしなら、引数に scene を入れない');

    const bad = await godra(['egg', 'play', 'nothere', '--json']);
    assert.equal(bad.code, 1);
    assert.equal(errJson(bad).code, 'EGG_FAILED');
    assert.match(errJson(bad).message, /プロジェクト nothere がありません/, 'error をそのまま表示する');
    const bad2 = await godra(['egg', 'play', 'nothere']);
    assert.match(bad2.err, /プロジェクト nothere がありません/);

    assert.equal((await godra(['egg', 'stop'])).out, 'stopped');
    assert.equal(egg.st.running, false);
    assert.equal((await godra(['egg', 'play', 'a/b'])).code, 2);
    assert.equal((await godra(['egg', 'play', 'alpha', '--scene', 'x'])).code, 2);
    assert.equal((await godra(['egg', 'play'])).code, 2);
    assert.equal((await godra(['egg', 'stop', 'extra'])).code, 2);
  } finally { await done(); }
});

test('scenario: 1MB 近いシナリオの往復（push は --arg を使わず、そのまま届く。pull は端末の返した文字列をそのままファイルに）', { timeout: 120_000 }, async () => {
  const { s, egg, done } = await connected();
  try {
    const events = [];
    for (let i = 0; i < 17_500; i++) events.push({ f: i, type: 'touch', x: i % 640, y: i % 360, note: 'あ'.repeat(3) });
    const scenario = { egg: 1, name: 'big', project: 'alpha', scene: 'res://main.tscn', seed: 123, events };
    const file = path.join(root, 'big.egg.json');
    fs.writeFileSync(file, JSON.stringify(scenario));
    const size = fs.statSync(file).size;
    assert.ok(size > 900_000 && size < 1_100_000, `約 1MB（${size}）`);

    const push = await godra(['egg', 'scenario', 'push', file, '--json']);
    assert.equal(push.code, 0, push.err);
    assert.equal(json(push).name, 'big', '名前は、JSON の name');
    assert.equal(json(push).bytes, size);
    assert.equal(egg.st.rawPut, fs.readFileSync(file, 'utf8'), '端末には、ファイルの文字列がそのまま届く');
    // exec.log には、大きな JSON は入らない
    const execLog = fs.readFileSync(path.join(state, 'sessions', s.id, 'exec.log'), 'utf8');
    assert.ok(execLog.length < 2000, `exec.log は小さい（${execLog.length}）`);
    assert.match(execLog, /scenario_put/);
    assert.match(execLog, /<json \d+ bytes>/);

    const ls = await godra(['egg', 'scenario', 'ls']);
    assert.equal(ls.out, 'big');
    const out = path.join(root, 'pulled.json');
    const pull = await godra(['egg', 'scenario', 'pull', 'big', '--out', out]);
    assert.equal(pull.code, 0, pull.err);
    assert.equal(fs.readFileSync(out, 'utf8'), egg.st.scenarios.get('big'), '端末の返した文字列と同じ');
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), scenario, '内容は同じ');
    // 既存のファイルは --force なしで上書きしない
    fs.writeFileSync(out, 'keep');
    const again = await godra(['egg', 'scenario', 'pull', 'big', '--out', out, '--json']);
    assert.equal(again.code, 7);
    assert.equal(errJson(again).code, 'EXISTS');
    assert.equal(fs.readFileSync(out, 'utf8'), 'keep');
    assert.equal((await godra(['egg', 'scenario', 'pull', 'big', '--out', out, '--force'])).code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), scenario);
    // --out なしは標準出力（text）。--json は parse した形
    const stdout = await godra(['egg', 'scenario', 'pull', 'big']);
    assert.deepEqual(JSON.parse(stdout.out), scenario);
    assert.equal(json(await godra(['egg', 'scenario', 'pull', 'big', '--json'])).scenario.events.length, 17_500);
  } finally { await done(); }
});

test('scenario: --name、名前の決め方、godra のシナリオや壊れた JSON は送る前に USAGE。ok:false（無い名前）は error をそのまま出して終了コード 1', { timeout: 90_000 }, async () => {
  const { egg, done } = await connected();
  try {
    const f = path.join(root, 'run1.egg.json');
    fs.writeFileSync(f, JSON.stringify({ egg: 1, events: [] }));
    assert.equal(json(await godra(['egg', 'scenario', 'push', f, '--json'])).name, 'run1', 'name が無ければファイル名から');
    assert.equal(json(await godra(['egg', 'scenario', 'push', f, '--name', 'renamed', '--json'])).name, 'renamed');
    const g = path.join(root, 'godra.scenario.json');
    fs.writeFileSync(g, JSON.stringify({ godra: 1, name: 'x', steps: [] }));
    const r = await godra(['egg', 'scenario', 'push', g, '--json']);
    assert.equal(r.code, 2);
    assert.match(errJson(r).message, /godra のシナリオ/);
    const broken = path.join(root, 'broken.json');
    fs.writeFileSync(broken, '{"egg": 1,');
    assert.equal((await godra(['egg', 'scenario', 'push', broken])).code, 2);
    fs.writeFileSync(broken, '[1,2]');
    assert.equal((await godra(['egg', 'scenario', 'push', broken])).code, 2);
    assert.equal((await godra(['egg', 'scenario', 'push', path.join(root, 'none.json')])).code, 2);
    assert.equal((await godra(['egg', 'scenario', 'push', f, '--name', 'a/b'])).code, 2);
    assert.deepEqual(egg.called('scenario_put').map((c) => c.args[0]), ['run1', 'renamed'], '壊れたものは送らない');

    const miss = await godra(['egg', 'scenario', 'pull', 'ghost', '--json']);
    assert.equal(miss.code, 1);
    assert.match(errJson(miss).message, /scenario_get: シナリオ ghost がありません/);
    const miss2 = await godra(['egg', 'scenario', 'rm', 'ghost']);
    assert.equal(miss2.code, 1);
    assert.match(miss2.err, /シナリオ ghost がありません/);

    assert.equal((await godra(['egg', 'scenario', 'rm', 'renamed'])).out, 'removed renamed');
    assert.equal(egg.st.scenarios.has('renamed'), false);
    const play = await godra(['egg', 'scenario', 'play', 'run1', '--speed', '0.5']);
    assert.equal(play.code, 0, play.err);
    assert.deepEqual(egg.called('scenario_play').at(-1).args, ['run1', 0.5]);
    assert.match((await godra(['egg', 'ls'])).out, /シナリオ再生中/, 'playing / replaying はシナリオの再生中');
    await godra(['egg', 'scenario', 'play', 'run1']);
    assert.deepEqual(egg.called('scenario_play').at(-1).args, ['run1', 1]);
    for (const s of ['0', '-1', 'abc', '1000']) assert.equal((await godra(['egg', 'scenario', 'play', 'run1', '--speed', s])).code, 2, `--speed ${s}`);

    const rec = await godra(['egg', 'scenario', 'record', 'start', 'rec1', '--project', 'alpha', '--scene', 'res://main.tscn']);
    assert.equal(rec.code, 0, rec.err);
    assert.deepEqual(egg.called('scenario_record_start').at(-1).args, ['rec1', 'alpha', 'res://main.tscn']);
    assert.match((await godra(['egg', 'ls'])).out, /録画中/);
    assert.equal((await godra(['egg', 'scenario', 'record', 'stop'])).out, 'record stopped');
    assert.equal(egg.st.recording, false);
    assert.equal((await godra(['egg', 'scenario', 'record', 'start', 'rec1', '--project', 'alpha'])).code, 2, '--scene が要る');
    assert.equal((await godra(['egg', 'scenario', 'record', 'nope'])).code, 2);
    assert.equal((await godra(['egg', 'scenario', 'nope'])).code, 2);
    assert.equal((await godra(['egg', 'scenario'])).code, 2);
    assert.equal((await godra(['egg', 'scenario', 'ls', '--speed', '2'])).code, 2, '使えないオプションは断る');
  } finally { await done(); }
});

test('使い方: egg の不明なコマンド・serve に位置引数・サブコマンドに合わないオプションは USAGE。--help に新しいコマンドが出る（ios は出ない）', async () => {
  for (const argv of [['egg'], ['egg', 'start'], ['egg', 'serve', 'extra'], ['egg', 'ls', '--port', '1'], ['egg', 'serve', '--out', 'x'], ['egg', 'pair']]) {
    const r = await godra(argv);
    assert.equal(r.code, 2, argv.join(' '));
  }
  const h = await godra(['egg', '--help']);
  assert.equal(h.code, 0);
  for (const re of [/egg push /, /egg play /, /egg stop/, /egg ls/, /egg scenario /, /egg pair --file/, /--pair-file/, /--show-url/]) assert.match(h.out, re);
  assert.doesNotMatch(h.out, /ios/);
  assert.match((await godra(['--help'])).out, /^ {2}egg push /m);
});

test('補完: egg のサブコマンド、egg scenario の下、record の下', async () => {
  const cands = async (words) => (await godra(['__complete', '--', ...words])).out.split('\n').filter(Boolean);
  assert.deepEqual((await cands(['egg', ''])).sort(), ['ls', 'pair', 'play', 'push', 'scenario', 'serve', 'stop']);
  assert.deepEqual((await cands(['egg', 'p'])).sort(), ['pair', 'play', 'push']);
  assert.deepEqual((await cands(['egg', 'scenario', ''])).sort(), ['ls', 'play', 'pull', 'push', 'record', 'rm']);
  assert.deepEqual((await cands(['egg', 'scenario', 'record', ''])).sort(), ['start', 'stop']);
  const opts = await cands(['egg', 'push', '--']);
  for (const o of ['--name', '--play', '--scene', '--timeout', '--show-url', '--preset', '--include', '--godot']) assert.ok(opts.includes(o), o);
  assert.ok((await cands(['egg', 'serve', '--'])).includes('--pair-file'));
  assert.ok((await cands(['egg', 'pair', '--'])).includes('--file'));
});

// ================================================================ .godraegg

// トークンを保存済みにしておく（初めての起動は、生成したトークンを画面に出すので、--pair-file の漏れの確認に紛れる）
async function primeToken() {
  resetState();
  const s = await serve();
  await s.stop();
  assert.ok(fs.existsSync(path.join(state, 'egg-token')));
}

const PAIR_RE = /^godra-egg:\/\/pair\?host=[^&\s]+&token=[0-9a-f]{64}(&name=[^&\s]+)?(&id=[0-9a-f]{32})?$/;
// egg serve / egg pair が URI に載せる name と id（M50 が詳しく確かめる）
const extras = () => ({ name: pairName(displayName()), id: fs.readFileSync(path.join(state, 'egg-id'), 'utf8').trim() });

test('.godraegg（単体）: 1 行・改行なし・4096 バイト以内・0600 / 0700。既存は --force なしで上書きしない。長すぎ・改行つきは断る。残骸の掃除', { skip: !posix && 'POSIX の権限' }, () => {
  const uri = pairUri({ host: '127.0.0.1', port: 47600, token: 'a'.repeat(64) });
  assert.match(uri, PAIR_RE);
  const f = createServePairFile(uri, { tmp });
  try {
    assert.ok(f.file.endsWith('.godraegg'));
    assert.equal(fs.readFileSync(f.file, 'utf8'), uri);
    assert.ok(!fs.readFileSync(f.file, 'utf8').includes('\n'));
    assert.equal(mode(f.file), 0o600);
    assert.equal(mode(f.dir), 0o700);
    assert.ok(f.bytes <= MAX_BYTES);
    assert.match(path.basename(f.dir), new RegExp(`^godra-egg-pair-${process.pid}-`));
    assert.throws(() => writePairFile(f.dir, uri), (e) => e.code === 'EXISTS' && e.exit === 7);
    writePairFile(f.dir, `${uri}x`, { force: true });
    assert.equal(fs.readFileSync(f.file, 'utf8'), `${uri}x`);
    assert.equal(mode(f.file), 0o600);
  } finally { f.remove(); f.remove(); }
  assert.deepEqual(listTmp(/^godra-egg-pair-/), []);
  const d = path.join(root, 'w'); fs.mkdirSync(d);
  assert.throws(() => writePairFile(d, 'a'.repeat(MAX_BYTES + 1)), (e) => e.code === 'PAIR_FILE_TOO_LONG');
  assert.throws(() => writePairFile(d, 'a\nb'), (e) => e.code === 'PAIR_FILE_TOO_LONG');
  assert.throws(() => writePairFile(d, ''), (e) => e.code === 'PAIR_FILE_TOO_LONG');
  assert.equal(writePairFile(d, 'a'.repeat(MAX_BYTES)).bytes, MAX_BYTES);
  // 持ち主の pid が居ない残骸は、掃除される。生きているもの・別の名前のものは消さない
  const dead = path.join(tmp, 'godra-egg-pair-999999999-abc'); fs.mkdirSync(dead);
  fs.writeFileSync(path.join(dead, 'godra-egg.godraegg'), 'x');
  const live = path.join(tmp, `godra-egg-pair-${process.pid}-live`); fs.mkdirSync(live);
  const other = path.join(tmp, 'godra-egg-pairfile-keep'); fs.mkdirSync(other);
  assert.equal(sweepStale(tmp), 1);
  assert.ok(!fs.existsSync(dead));
  assert.ok(fs.existsSync(live) && fs.existsSync(other));
  fs.rmSync(live, { recursive: true }); fs.rmSync(other, { recursive: true });
});

test('egg serve: --pair-file を付けなければ、ファイルを作らない', { timeout: 60_000 }, async () => {
  resetState();
  const s = await serve();
  try {
    assert.deepEqual(listTmp(/godra-egg-pair/), []);
    assert.ok(!('pairFile' in s.info));
  } finally { await s.stop(); }
});

test('egg serve --pair-file: 一時フォルダに 0600 で作る。中身は QR と同じ URI の 1 行。--json と画面にはパスだけ（中身・トークンは出ない）。godra stop で消える', { timeout: 60_000, skip: !posix && 'POSIX の権限' }, async () => {
  await primeToken();
  const s = await serve({ args: ['--pair-file', '--no-qr'] });
  try {
    const file = s.info.pairFile;
    assert.ok(file.endsWith('.godraegg'));
    assert.ok(file.startsWith(`${tmp}${path.sep}godra-egg-pair-`));
    const body = fs.readFileSync(file, 'utf8');
    assert.match(body, PAIR_RE);
    assert.equal(body, pairUri({ host: '127.0.0.1', port: s.port, token: s.token, ...extras() }), 'QR と同じ組み立て（pairUri）');
    assert.ok(!body.includes('\n'));
    assert.ok(Buffer.byteLength(body) <= 4096);
    assert.equal(mode(file), 0o600);
    assert.equal(mode(path.dirname(file)), 0o700);
    // --json には、パスだけ。中身（URI）もトークンも出ない
    assert.ok(!s.out.includes(s.token) && !s.out.includes('godra-egg://'));
    assert.ok(!s.err.includes(s.token));
    // supervisor / セッションのファイルにも、パスや中身は書かない
    assert.deepEqual(grepState(s.token).filter((f) => !f.endsWith('egg-token')), [], 'トークンは egg-token にだけ');
    assert.deepEqual(grepState('godra-egg://'), []);
    await godra(['stop', '-s', s.id]);
    await Promise.race([s.closed, sleep(10_000)]);
    assert.equal(s.exited, 0);
    assert.ok(!fs.existsSync(file) && !fs.existsSync(path.dirname(file)), 'godra stop で、ファイルとフォルダが消える');
  } finally { await s.stop(); }
});

test('egg serve --pair-file（text）: 画面にパスが出る。トークンは出ない。SIGINT / SIGTERM で終わったときも消える', { timeout: 90_000, skip: !posix && 'POSIX のシグナル' }, async () => {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    await primeToken();
    const s = await serve({ args: ['--pair-file', '--no-qr'], json: false });
    try {
      const m = /AirDrop 用のファイル: (\S+\.godraegg)/.exec(s.out);
      assert.ok(m, s.out);
      const file = m[1];
      assert.match(fs.readFileSync(file, 'utf8'), PAIR_RE);
      assert.ok(!s.out.includes(fs.readFileSync(file, 'utf8')), '画面に中身は出ない');
      assert.ok(!s.out.includes(s.token), '画面にトークンは出ない');
      s.child.kill(sig);
      await Promise.race([s.closed, sleep(15_000)]);
      assert.ok(s.exited !== null, `${sig} で終わる`);
      assert.ok(!fs.existsSync(file) && !fs.existsSync(path.dirname(file)), `${sig} のあとにファイルが残らない`);
      assert.deepEqual(listTmp(/godra-egg-pair/), []);
    } finally { await s.stop(); }
  }
});

test('egg serve --pair-file: 前の起動が残した残骸（持ち主が居ない godra-egg-pair-*）を掃除する', { timeout: 60_000 }, async () => {
  resetState();
  const dead = path.join(tmp, 'godra-egg-pair-999999999-zzz'); fs.mkdirSync(dead, { mode: 0o700 });
  fs.writeFileSync(path.join(dead, 'godra-egg.godraegg'), 'godra-egg://pair?host=x&token=y');
  const s = await serve({ args: ['--pair-file', '--no-qr'] });
  try {
    assert.ok(!fs.existsSync(dead), '残骸が消える');
    assert.ok(fs.existsSync(s.info.pairFile), '今回のファイルは残る');
  } finally { await s.stop(); }
});

test('egg pair --file: 保存済みのトークンが無ければ「先に egg serve」（exit 2）。作らない', { timeout: 60_000 }, async () => {
  resetState();
  const r = await godra(['egg', 'pair', '--file', '--json']);
  assert.equal(r.code, 2);
  assert.equal(errJson(r).code, 'NO_TOKEN');
  assert.match(errJson(r).hint, /先に godra egg serve/);
  assert.ok(!fs.existsSync(path.join(state, 'egg-token')), 'トークンを作らない');
  assert.deepEqual(listTmp(/godra-egg-pair/), []);
});

test('egg pair --file: 保存済みのトークンで、新しい一時フォルダ（0700）に 0600 のファイル。パスと消し方を出し、中身は出さない。--out と --force', { timeout: 90_000, skip: !posix && 'POSIX の権限' }, async () => {
  resetState();
  const s = await serve();
  try {
    // 動いている egg serve の接続先（ホストとポート）が入る
    const r = await godra(['egg', 'pair', '--file']);
    assert.equal(r.code, 0, r.err);
    const m = /作りました: (\S+\.godraegg)/.exec(r.out);
    assert.ok(m, r.out);
    const file = m[1];
    assert.ok(path.basename(path.dirname(file)).startsWith('godra-egg-pairfile-'));
    assert.equal(fs.readFileSync(file, 'utf8'), pairUri({ host: '127.0.0.1', port: s.port, token: s.token, ...extras() }));
    assert.equal(mode(file), 0o600);
    assert.equal(mode(path.dirname(file)), 0o700);
    assert.ok(!(r.out + r.err).includes(s.token) && !(r.out + r.err).includes('godra-egg://'), '画面に中身は出ない');
    assert.match(r.out, /rm -r '[^']+godra-egg-pairfile-[^']*'/, '消し方を出す');
    const rj = json(await godra(['egg', 'pair', '--file', '--json']));
    assert.equal(rj.temporary, true);
    assert.equal(rj.port, s.port);
    assert.ok(!JSON.stringify(rj).includes(s.token));
    assert.ok(Object.keys(rj).sort().join() === 'bytes,dir,file,host,port,temporary');
    // --out
    const out = path.join(root, 'airdrop');
    const o1 = await godra(['egg', 'pair', '--file', '--out', out, '--json']);
    assert.equal(o1.code, 0, o1.err);
    assert.equal(json(o1).file, path.join(out, 'godra-egg.godraegg'));
    assert.equal(json(o1).temporary, false);
    assert.equal(mode(path.join(out, 'godra-egg.godraegg')), 0o600);
    assert.equal(mode(out), 0o700);
    const o2 = await godra(['egg', 'pair', '--file', '--out', out, '--json']);
    assert.equal(o2.code, 7);
    assert.equal(errJson(o2).code, 'EXISTS');
    fs.chmodSync(path.join(out, 'godra-egg.godraegg'), 0o644);
    assert.equal((await godra(['egg', 'pair', '--file', '--out', out, '--force'])).code, 0);
    assert.equal(mode(path.join(out, 'godra-egg.godraegg')), 0o600, '--force のあとも 0600');
    // serve を止めたあとでも、保存済みのトークンで作れる（接続先は既定の決め方。注意を出す）
    await s.stop();
    const after = await godra(['egg', 'pair', '--file', '--host', '127.0.0.1', '--port', '47601', '--out', path.join(root, 'airdrop2')]);
    assert.equal(after.code, 0, after.err);
    assert.match(after.out, /egg serve が動いていない/);
    assert.equal(fs.readFileSync(path.join(root, 'airdrop2', 'godra-egg.godraegg'), 'utf8'), pairUri({ host: '127.0.0.1', port: 47601, token: s.token, ...extras() }));
    assert.equal((await godra(['egg', 'pair', '--file', '--host', '0.0.0.0', '--out', path.join(root, 'airdrop3')])).code, 2, '全アドレスは接続先にならない');
  } finally { await s.stop(); }
  for (const d of listTmp(/^godra-egg-pairfile-/)) fs.rmSync(path.join(tmp, d), { recursive: true, force: true });
});

// ================================================================ 実際の Godot

test('実 Godot: 本物の pck を書き出す（プロジェクトに export_presets.cfg を作らない。data.json など include したデータが入る。取り込み前でも動く）', { skip: skipGodot, timeout: 300_000 }, async () => {
  const dir = newProject({ dotGodot: false });
  const work = fs.mkdtempSync(path.join(tmp, 'pack-'));
  try {
    const before = fs.readdirSync(dir).sort();
    const r = await exportPack({ projectDir: dir, workDir: work, godot: godotPath });
    assert.ok(r.bytes > 500);
    assert.equal(r.sha256, crypto.createHash('sha256').update(fs.readFileSync(r.pck)).digest('hex'));
    assert.deepEqual(fs.readFileSync(r.projectGodot), fs.readFileSync(path.join(dir, 'project.godot')));
    const pck = fs.readFileSync(r.pck);
    assert.equal(pck.subarray(0, 4).toString('latin1'), 'GDPC', 'Godot の pck');
    for (const needle of ['main.tscn', 'egg_runner.gd', 'data.json']) assert.ok(pck.includes(needle), `pck に ${needle}`);
    assert.ok(!pck.includes('export_presets'), 'プリセットは入らない');
    // プロジェクトに増えたのは、取り込みの結果（.godot と .uid）だけ。export_presets.cfg は作らない
    const added = fs.readdirSync(dir).filter((n) => !before.includes(n));
    assert.ok(!added.includes('export_presets.cfg'));
    assert.ok(added.includes('.godot'));
    assert.deepEqual(added.filter((n) => n !== '.godot' && !n.endsWith('.uid')), []);
    // 2 回目（取り込み済み）も通る
    const r2 = await exportPack({ projectDir: dir, workDir: fs.mkdtempSync(path.join(tmp, 'pack-')), godot: godotPath });
    assert.ok(r2.bytes > 500);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});

test('実 Godot: 本物の pck の push の通し（偽の Egg が取る）', { skip: skipGodot, timeout: 300_000 }, async () => {
  const { egg, done } = await connected();
  try {
    const dir = newProject({ name: 'real', dotGodot: false });
    const r = await godra(['egg', 'push', dir, '--json'], { env: { GODRA_GODOT: godotPath }, timeout: 240_000 });
    assert.equal(r.code, 0, r.err);
    assert.equal(egg.st.fetched.pck.subarray(0, 4).toString('latin1'), 'GDPC');
    assert.equal(crypto.createHash('sha256').update(egg.st.fetched.pck).digest('hex'), json(r).sha256);
    assert.ok(!fs.existsSync(path.join(dir, 'export_presets.cfg')));
  } finally { await done(); }
});

let clientN = 0;
async function startClient({ url, token }) {
  const dir = path.join(root, `client-${clientN++}`);
  fs.cpSync(path.resolve('test/fixtures/egg'), dir, { recursive: true });
  const journalFile = path.join(root, `journal-${clientN}.json`);
  inject({ projectDir: dir, bridgeDir: path.resolve('bridge'), sessionId: 'm45client', journalFile });
  const logFile = path.join(root, `client-${clientN}.log`);
  const out = fs.openSync(logFile, 'a');
  const child = spawn(godotPath, ['--headless', '--fixed-fps', '60', '--path', dir], {
    env: { ...isolatedEnv(path.join(root, 'client-home')), GODRA_URL: url, GODRA_TOKEN: token, GODRA_KEEP_ALIVE: '1', GODRA_SESSION: 'm45client', GODRA_FIXED_FPS: '60', GODRA_FROZEN: '0' },
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
  const c = { child, dir, exited: null, log: () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } } };
  child.on('exit', (code, signal) => { c.exited = code ?? signal; });
  c.stop = () => { if (c.exited === null) child.kill('SIGKILL'); retract(journalFile); };
  running.add({ child, stop: async () => c.stop() });
  return c;
}

test('実 Godot: /root/EggRunner を持つプロジェクトへの call の経路（大きな文字列・50 件を超える配列・失敗の辞書・egg ls・シナリオ 1MB）', { skip: skipGodot, timeout: 300_000 }, async () => {
  resetState();
  const s = await serve();
  let client;
  try {
    client = await startClient({ url: s.url, token: s.token });
    await until(() => s.session()?.status === 'ready', { ms: 90_000, what: 'Godot の接続（ready）' });
    const call = (...a) => godra(['call', '/root/EggRunner', ...a, '-s', s.id, '--timeout', '30s', '--json']);

    // 文字列は切れない（2MB）
    const big = await call('big_string', '--arg', '2000000');
    assert.equal(big.code, 0, big.err);
    assert.equal(json(big).value.length, 2_000_000);
    // 配列は先頭 50 件まで
    const many = await call('many', '--arg', '120');
    assert.equal(json(many).value.length, 50);
    assert.deepEqual(json(many).value.slice(0, 3), [0, 1, 2]);
    // 失敗の辞書は、そのまま返る
    const fail = await call('fail', '--arg', '"boom"');
    assert.deepEqual(json(fail).value, { ok: false, error: 'boom' });
    // 引数の大きな文字列（1MB）も、そのまま届く
    const sent = await godra(['call', '/root/EggRunner', 'echo_len', '--arg', JSON.stringify('あ'.repeat(30_000)), '-s', s.id, '--json']);
    assert.equal(json(sent).value.len, 30_000);
    assert.equal(json(sent).value.bytes, 90_000);

    // egg ls: 実際の status()（projects は辞書の配列）
    const ls = await godra(['egg', 'ls', '-s', s.id]);
    assert.equal(ls.code, 0, ls.err);
    assert.match(ls.out, /プロジェクト（2）: alpha, beta/);
    // 失敗の辞書 → error をそのまま、終了コード 1（scenario_get の無い名前）
    const miss = await godra(['egg', 'scenario', 'pull', 'ghost', '-s', s.id, '--json']);
    assert.equal(miss.code, 1);
    assert.match(errJson(miss).message, /シナリオ ghost がありません/);
    // メソッドが無い（EggRunner が実装していない）ときは、call の失敗がそのまま出る
    const noMethod = await godra(['egg', 'stop', '-s', s.id, '--json']);
    assert.equal(noMethod.code, 1);
    assert.equal(errJson(noMethod).code, 'METHOD_NOT_FOUND');

    // 1MB 近いシナリオの往復（実際の bridge の call 経路）
    const events = [];
    for (let i = 0; i < 17_500; i++) events.push({ f: i, type: 'touch', x: i % 640, y: i % 360, n: 'あ'.repeat(3) });
    const file = path.join(root, 'real-big.json');
    const text = JSON.stringify({ egg: 1, name: 'rb', project: 'alpha', events });
    fs.writeFileSync(file, text);
    assert.ok(fs.statSync(file).size > 900_000);
    const push = await godra(['egg', 'scenario', 'push', file, '-s', s.id, '--timeout', '30s', '--json']);
    assert.equal(push.code, 0, push.err);
    const out = path.join(root, 'real-big.out.json');
    const pull = await godra(['egg', 'scenario', 'pull', 'rb', '--out', out, '-s', s.id, '--timeout', '30s']);
    assert.equal(pull.code, 0, pull.err);
    assert.equal(fs.readFileSync(out, 'utf8'), `${text}\n`, '文字列は切れない（改行を 1 つ足して書く）');

    // 端末（Godot）のウィンドウが外れたのと同じ: クライアントを止めると、NOT_CONNECTED + 前面のヒント
    client.stop();
    await until(() => s.session()?.status === 'waiting', { ms: 30_000, what: '切断' });
    const gone = await godra(['egg', 'ls', '-s', s.id, '--json']);
    assert.equal(gone.code, 6);
    assert.match(errJson(gone).hint, /前面/);
  } finally { client?.stop(); await s.stop(); }
});
