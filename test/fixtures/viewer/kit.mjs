// m58 / m59（egg serve の閲覧者 = viewer）の共通の道具。src の関数に頼らず、仕様のラベルと形をここに直接書く（独立した実装）。
// ・makeKit(tag): 一時フォルダ（GODRA_HOME）と、godra の起動・egg serve の起動・後片付け
// ・viewerClient / bridgeClient: 偽の端末（ws）。proof は spec() で計算する
// ・startFakeSession: ほかのセッションの代わり（session.json と、ctl.sock を話す偽の ctl）。受けた要求は requests に残る
// 本物の ~/.local/state/godra は使わない。
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { scaled } from '../../helpers/gate.mjs';
import { socketPath } from '../../../src/core/paths.js';

export const BIN = path.resolve('bin/godra.js');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const hex = (n) => crypto.randomBytes(n).toString('hex');

// 仕様のラベル（docs/features/egg.md）。ブリッジ用（client / server）と、閲覧者用（viewer / viewer-server）
export const LABELS = { client: 'godra-egg/v2 client|', server: 'godra-egg/v2 server|', viewer: 'godra-egg/v2 viewer|', viewerServer: 'godra-egg/v2 viewer-server|' };
export const spec = (token, label, nonce, cnonce) => crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`${label}${nonce}|${cnonce}`).digest('hex');

export async function until(fn, { ms = 20_000, step = 50, what = '条件' } = {}) {
  const end = Date.now() + scaled(ms); // 負荷が高いときは、期限を延ばす（test/helpers/gate.mjs）
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした（${last instanceof Error ? last.message : JSON.stringify(last)}）`);
    await sleep(step);
  }
}
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function makeKit(tag) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `godra-${tag}-`)));
  const state = path.join(root, 'state');
  const tmp = path.join(root, 'tmp'); // ソケットが長くなるときの逃げ場
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const socks = path.join(tmp, 's'); // ctl.sock の置き場（UNIX ソケットのパスは 104 バイトまで。長くなるときだけ使われる）
  fs.mkdirSync(socks, { recursive: true, mode: 0o700 });
  process.env.GODRA_HOME = state; // テストの中で src を直接 import しても、同じ場所を使う
  process.env.GODRA_SOCK_DIR = socks;
  process.env.TMPDIR = tmp;
  const baseEnv = { ...process.env, GODRA_HOME: state, TMPDIR: tmp, NO_COLOR: '1' };
  for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k]; // 親の GODRA_* を持ち込まない
  baseEnv.GODRA_SOCK_DIR = socks;
  const running = new Set();
  const fakes = new Set();
  const pids = new Set();

  function godra(args, { cwd = root, env = {}, timeout = 60_000 } = {}) {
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

  // egg serve を前面で起動する（--json）。トークンは、24 文字以上の既知の値（GODRA_TOKEN）
  async function serve({ args = [], env = {}, host = '127.0.0.1', cwd = root, token = `viewer-token-${hex(12)}`, json = true } = {}) {
    const child = spawn(process.execPath, [BIN, 'egg', 'serve', '--port', '0', '--host', host, '--no-bonjour', ...(json ? ['--json'] : []), ...args], { cwd, env: { ...baseEnv, GODRA_TOKEN: token, ...env } });
    const s = { child, out: '', err: '', exited: null, token };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { s.out += d; });
    child.stderr.on('data', (d) => { s.err += d; });
    s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
    running.add(s);
    if (json) {
      const first = await Promise.race([until(() => s.out.includes('\n') && s.out.split('\n')[0], { what: 'egg serve の起動' }), s.closed.then(() => null)]);
      if (!first) { running.delete(s); throw Object.assign(new Error(`egg serve が起動しませんでした: ${s.err}`), { s }); }
      s.info = JSON.parse(first).result;
      s.id = s.info.id;
      s.port = Number(new URL(s.info.url).port);
      s.url = `ws://127.0.0.1:${s.port}`;
      s.sdir = path.join(state, 'sessions', s.id);
    }
    if (!json) {
      // 通常の表示（--json なし）: バナーが出るまで待って、セッションの id を読む
      await Promise.race([until(() => s.out.includes('停止:'), { what: 'egg serve のバナー' }), s.closed]);
      s.id = /セッション: (\S+) /.exec(s.out)?.[1];
      s.sdir = s.id ? path.join(state, 'sessions', s.id) : null;
    }
    s.session = () => { try { return JSON.parse(fs.readFileSync(path.join(s.sdir, 'session.json'), 'utf8')); } catch { return null; } };
    s.log = () => { try { return fs.readFileSync(path.join(s.sdir, 'supervisor.log'), 'utf8'); } catch { return ''; } };
    s.stop = async () => {
      if (s.exited === null && s.id) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
      if (s.exited === null) child.kill('SIGKILL');
      running.delete(s);
    };
    return s;
  }

  // 起動に失敗するはずの egg serve（終了コードと出力を返す）
  async function serveFails(args, { env = {}, cwd = root } = {}) {
    return godra(['egg', 'serve', '--port', '0', '--host', '127.0.0.1', '--no-bonjour', '--json', ...args], { cwd, env: { GODRA_TOKEN: `viewer-token-${hex(12)}`, ...env }, timeout: 30_000 });
  }

  // ---- 偽の端末（ws） ----

  // 閲覧者（role:"viewer"）。challenge に応じて hello（proof は viewer 用のラベル）を返し、welcome を確かめる。
  // mutate(hello, c) で hello を細工できる。send:false なら hello を送らない
  function viewerClient(url, token, { mutate, send = true, ws: wsOpts } = {}) {
    const ws = new WebSocket(url, wsOpts);
    const c = { ws, msgs: [], code: null, reason: null, nonce: null, cnonce: null, hello: null, welcome: null, welcomeOk: null, challenge: null, replies: new Map(), others: [], pings: 0 };
    c.closed = new Promise((res) => ws.on('close', (code, reason) => { c.code = code; c.reason = String(reason); res(code); }));
    c.ready = new Promise((res) => { c.onWelcome = res; });
    c.ready.catch(() => {});
    ws.on('error', () => {});
    ws.on('ping', () => { c.pings++; });
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      c.msgs.push(m);
      if (m.ev === 'challenge' && !c.hello) {
        c.challenge = m;
        c.nonce = m.nonce;
        c.cnonce = hex(16);
        let hello = { ev: 'hello', proto: 2, role: 'viewer', cnonce: c.cnonce, proof: spec(token, LABELS.viewer, m.nonce, c.cnonce) };
        if (mutate) hello = mutate(hello, c) ?? hello;
        c.hello = hello;
        if (send) ws.send(JSON.stringify(hello));
      } else if (m.ev === 'welcome') {
        c.welcome = m;
        c.welcomeOk = typeof m.proof === 'string' && m.proof === spec(token, LABELS.viewerServer, c.nonce, c.cnonce);
        c.onWelcome(c.welcomeOk);
      } else if (Object.hasOwn(m, 'id') && m.ev === undefined) {
        const w = c.replies.get(m.id);
        if (w) { c.replies.delete(m.id); w(m); } else c.others.push(m);
      } else c.others.push(m);
    });
    let nextId = 1000; // 偽の応答（id を細工したもの）と、ぶつからない番号
    // 要求を送って、同じ id の応答を待つ。id は指定もできる
    c.request = (cmd, args, { id = nextId++, timeout = 15_000 } = {}) => new Promise((resolve, reject) => {
      const t = setTimeout(() => { c.replies.delete(id); reject(new Error(`${cmd} の応答を待ちきれませんでした`)); }, scaled(timeout));
      c.replies.set(id, (m) => { clearTimeout(t); resolve(m); });
      ws.send(JSON.stringify({ id, cmd, ...(args === undefined ? {} : { args }) }));
    });
    c.sendRaw = (data) => ws.send(data);
    c.close = () => ws.terminate();
    running.add({ stop: async () => c.close() });
    return c;
  }
  const authed = async (url, token, opts) => {
    const c = viewerClient(url, token, opts);
    const ok = await Promise.race([c.ready, c.closed.then(() => false)]);
    if (ok !== true) throw new Error(`閲覧者の認証が通りませんでした（close ${c.code}）`);
    return c;
  };

  // 偽のブリッジ（proto 2。ゲームの接続）。ready まで進める。handler(m) が undefined を返すと、応答しない（hold）
  const FAKE_STATE = { scene: 'res://fake.tscn', frames: 1, time: 0.5, paused: false, nodes: 3 };
  function bridgeClient(url, token, { handler, ready = true, mutate } = {}) {
    const ws = new WebSocket(url);
    const c = { ws, msgs: [], code: null, nonce: null, cnonce: null, welcomeOk: null, cmds: [], pings: 0 };
    c.closed = new Promise((res) => ws.on('close', (code) => { c.code = code; res(code); }));
    ws.on('error', () => {});
    ws.on('ping', () => { c.pings++; });
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      c.msgs.push(m);
      if (m.ev === 'challenge' && !c.cnonce) {
        c.nonce = m.nonce;
        c.cnonce = hex(16);
        let hello = { ev: 'hello', proto: 2, cnonce: c.cnonce, proof: spec(token, LABELS.client, m.nonce, c.cnonce), godot: '4.7-fake', headless: false };
        if (mutate) hello = mutate(hello, c) ?? hello;
        ws.send(JSON.stringify(hello));
      } else if (m.ev === 'welcome') {
        c.welcomeOk = m.proof === spec(token, LABELS.server, c.nonce, c.cnonce);
        if (ready) ws.send(JSON.stringify({ ev: 'ready', scene: 'res://fake.tscn' }));
      } else if (m.id !== undefined) {
        c.cmds.push(m);
        const r = handler ? handler(m, c) : (m.cmd === 'state' ? FAKE_STATE : m.cmd === 'exec' ? { value: 2 } : {});
        if (r !== undefined) ws.send(JSON.stringify({ id: m.id, ok: true, result: r }));
      }
    });
    c.reply = (id, result) => ws.send(JSON.stringify({ id, ok: true, result }));
    c.close = () => ws.terminate();
    running.add({ stop: async () => c.close() });
    return c;
  }

  // ---- ほかのセッションの代わり ----
  // session.json（pid はテストのプロセス = 生きている）と、ctl.sock を話す偽の ctl。受けた要求は requests に { cmd, args, passive } で残る。
  // respond(req) が、応答（result）か、{ error: { code, message } }、または undefined（応答しない）を返す。hold(n) は、n 件めまでの応答を、release() まで止める
  function git(dir, ...args) { return execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' }); }
  let seq = 0;
  async function startFakeSession({ id = hex(4), name = `game-${++seq}`, mode = 'gui', status = 'ready', branch = 'feature/viewer', pid = process.pid, respond, startedAt = new Date().toISOString() } = {}) {
    const project = path.join(root, `project-${id}`);
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'project.godot'), 'config_version=5\n');
    if (branch) { git(project, 'init', '-q', '-b', branch); }
    const sdir = path.join(state, 'sessions', id);
    fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
    const sock = socketPath(id); // 本物と同じ決め方（長いときは GODRA_SOCK_DIR）
    const f = { id, name, project, sdir, sock, mode, requests: [], held: [], holding: false, closeOnRequest: false, conns: 0 };
    f.session = { id, name, project, pid, mode, status, startedAt, sock, git: { branch, commit: null } };
    fs.writeFileSync(path.join(sdir, 'session.json'), JSON.stringify(f.session), { mode: 0o600 });
    f.setStatus = (v) => { f.session = { ...f.session, status: v }; fs.writeFileSync(path.join(sdir, 'session.json'), JSON.stringify(f.session)); };
    f.sockets = new Set();
    f.dropAll = () => { for (const c of f.sockets) c.destroy(); }; // つながっている接続を、すべて切る（セッションが落ちたときのように）
    f.server = net.createServer((conn) => {
      f.conns += 1;
      f.sockets.add(conn);
      conn.on('close', () => f.sockets.delete(conn));
      let buf = '';
      conn.setEncoding('utf8');
      conn.on('error', () => {});
      conn.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const req = JSON.parse(line);
          f.requests.push({ cmd: req.cmd, args: req.args, passive: req.passive === true, raw: req });
          if (f.closeOnRequest) { conn.destroy(); continue; }
          const answer = () => {
            const r = respond ? respond(req, f) : (req.cmd === 'ping' ? { pong: true } : {});
            if (r === undefined) return;
            conn.write(`${JSON.stringify(r && r.error ? { id: req.id, ok: false, error: r.error } : { id: req.id, ok: true, result: r })}\n`);
          };
          if (f.holding) f.held.push(answer); else answer();
        }
      });
    });
    await new Promise((r, j) => { f.server.once('error', j); f.server.listen(sock, r); });
    f.release = () => { f.holding = false; for (const a of f.held.splice(0)) a(); };
    f.cmds = (cmd) => f.requests.filter((r) => r.cmd === cmd);
    f.stop = async () => { f.server.close(); f.held.splice(0); fs.rmSync(sdir, { recursive: true, force: true }); fs.rmSync(sock, { force: true }); fakes.delete(f); };
    f.die = () => { f.server.close(); fs.rmSync(path.join(sdir, 'session.json'), { force: true }); fs.rmSync(sock, { force: true }); }; // 終わった（session.json が消える）
    f.markDead = () => { f.session = { ...f.session, pid: 2_147_000_000 }; fs.writeFileSync(path.join(sdir, 'session.json'), JSON.stringify(f.session)); }; // supervisor が死んだ（pid が居ない）
    fakes.add(f);
    return f;
  }

  // ctl.sock に、1 件送って、1 件の応答を読む（本物の supervisor 向け。extra で passive などを足せる）
  const ctlCall = (sock, cmd, args = {}, extra = {}, timeout = 15_000) => new Promise((resolve, reject) => {
    const conn = net.createConnection(sock);
    let buf = '';
    const t = setTimeout(() => { conn.destroy(); reject(new Error(`${cmd} の応答を待ちきれませんでした`)); }, scaled(timeout));
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: 1, cmd, args, ...extra })}\n`));
    conn.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { clearTimeout(t); conn.end(); resolve(JSON.parse(buf.slice(0, i))); } });
    conn.on('error', (e) => { clearTimeout(t); reject(e); });
    conn.on('close', () => { clearTimeout(t); reject(new Error(`${cmd} の応答が来る前に、接続が閉じられました`)); }); // 応答済みなら reject は無視される。終わりかけの supervisor に当たっても、止まらない
  });

  const cleanup = async () => {
    for (const s of [...running]) { try { s.child?.kill('SIGKILL'); await s.stop?.(); } catch { /* 無視 */ } }
    // 偽のセッションの pid は、テスト自身。godra stop --all --force が、テストを殺さないよう、先に session.json ごと消す
    for (const f of [...fakes]) { try { f.server.close(); fs.rmSync(f.sdir, { recursive: true, force: true }); } catch { /* 無視 */ } }
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* 無視 */ } }
    await godra(['stop', '--all', '--force']);
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, state, tmp, baseEnv, godra, serve, serveFails, viewerClient, authed, bridgeClient, startFakeSession, ctlCall, cleanup, pids, FAKE_STATE };
}
