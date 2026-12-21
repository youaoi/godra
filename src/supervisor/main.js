// ワークツリーごとに 1 つ。Godot を子プロセスとして持ち、CLI（UNIX ソケット）と Godot（WebSocket）を仲立ちする。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { EXIT } from '../core/errors.js';
import { dataHome, packageRoot, sessionDir, socketPath } from '../core/paths.js';
import { findGodot, isolatedEnv, runImport } from '../core/godot.js';
import { inject, retract } from '../core/inject.js';
import { isAlive, readSession, writeSession } from '../core/session.js';

export async function supervise(p) {
  const sdir = sessionDir(p.id);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(sdir, 'lock');
  const journalFile = path.join(sdir, 'journal.json');
  const resultFile = path.join(sdir, `result-${p.nonce}.json`);
  const logFile = path.join(sdir, 'godot.log');

  let finished = false;
  const finish = (obj) => {
    if (finished) return;
    finished = true;
    fs.writeFileSync(resultFile, JSON.stringify(obj));
  };
  const fail = (code, message, exit, hint) => finish({ ok: false, error: { code, message, exit, hint } });

  // --- 二重起動の確認（lock）
  if (!acquireLock(lockFile)) {
    fail('ALREADY_RUNNING', `${p.name} は既に起動しています`, EXIT.CONFLICT, '再起動するには godra start --restart');
    process.exit(0);
  }

  let godot = null;
  let bridge = null;
  let ready = false;
  let shuttingDown = false;
  let wss = null;
  let ctl = null;
  let sock = null;
  let nextId = 1;
  const pending = new Map();

  const cleanup = () => {
    try { ctl?.close(); } catch { /* 無視 */ }
    try { wss?.close(); } catch { /* 無視 */ }
    if (sock) fs.rmSync(sock, { force: true });
    retract(journalFile);
    fs.rmSync(path.join(sdir, 'session.json'), { force: true });
    fs.rmSync(lockFile, { force: true });
  };
  const die = (code = 0) => {
    cleanup();
    process.exit(code);
  };

  try {
    const godotPath = findGodot(p.godot);
    const env = p.data === 'shared' ? { ...process.env } : isolatedEnv(p.data === 'isolated' ? dataHome(p.id) : p.data);
    if (p.fresh && p.data === 'isolated') fs.rmSync(dataHome(p.id), { recursive: true, force: true });

    // --- import（注入より前に）
    const needImport = p.importMode === 'always' || (p.importMode === 'auto' && !fs.existsSync(path.join(p.projectDir, '.godot')));
    if (needImport) {
      if (p.data === 'isolated') fs.mkdirSync(dataHome(p.id), { recursive: true });
      await runImport(godotPath, p.projectDir, p.data === 'shared' ? process.env : isolatedEnv(p.data === 'isolated' ? dataHome(p.id) : p.data), path.join(sdir, 'import.log'));
    }

    // --- Godot からの逆接続を受ける WebSocket
    const token = crypto.randomBytes(16).toString('hex');
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => wss.once('listening', r));
    const port = wss.address().port;

    wss.on('connection', (ws) => {
      let authed = false;
      ws.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (!authed) {
          if (msg.ev === 'hello' && msg.token === token) {
            authed = true;
            bridge = ws;
            retract(journalFile); // もう読み込み済み。置いたものはすぐ消す
            writeSession(p.id, { hello: { godot: msg.godot, headless: msg.headless, proto: msg.proto } });
          } else {
            ws.close();
          }
          return;
        }
        if (msg.ev === 'ready') {
          onReady(msg);
        } else if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, reject, timer } = pending.get(msg.id);
          clearTimeout(timer);
          pending.delete(msg.id);
          msg.ok ? resolve(msg.result) : reject(Object.assign(new Error(msg.error?.message), { code: msg.error?.code, hint: msg.error?.hint, exit: EXIT.GAME }));
        }
      });
      ws.on('close', () => { if (ws === bridge) bridge = null; });
    });

    function bridgeRequest(cmd, args = {}, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        if (!bridge) return reject(Object.assign(new Error('ゲームに接続していません'), { code: 'DEAD', exit: EXIT.DEAD }));
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error(`${cmd} が ${timeoutMs}ms 以内に返りませんでした`), { code: 'TIMEOUT', exit: EXIT.TIMEOUT }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        bridge.send(JSON.stringify({ id, cmd, args }));
      });
    }

    // --- 注入して Godot を起動
    inject({ projectDir: p.projectDir, bridgeDir: path.join(packageRoot(), 'bridge'), sessionId: p.id, journalFile });
    const out = fs.openSync(logFile, 'w');
    const args = ['--headless', '--path', p.projectDir, ...(p.scene ? [p.scene] : []), ...(p.userArgs?.length ? ['--', ...p.userArgs] : [])];
    godot = spawn(godotPath, args, {
      env: { ...env, GODRA_URL: `ws://127.0.0.1:${port}`, GODRA_TOKEN: token, GODRA_SESSION: p.id },
      stdio: ['ignore', out, out],
    });
    fs.closeSync(out);

    sock = socketPath(p.id);
    writeSession(p.id, {
      id: p.id, name: p.name, project: p.projectDir, pid: process.pid, godotPid: godot.pid,
      mode: 'headless', status: 'starting', startedAt: new Date().toISOString(), sock, godot: godotPath,
    });

    godot.on('exit', (code, signal) => {
      if (!ready && !finished) {
        fail('DEAD', `Godot が起動中に終了しました（${signal ?? `code=${code}`}）`, EXIT.DEAD, `ログ: ${logFile}\n${tail(logFile, 8)}`);
      }
      if (!shuttingDown) die(0);
    });

    const startTimer = setTimeout(() => {
      if (ready) return;
      fail('TIMEOUT', `${Math.round(p.timeoutMs / 1000)} 秒以内に ready になりませんでした`, EXIT.TIMEOUT, `ログ: ${logFile}\n${tail(logFile, 8)}`);
      shuttingDown = true;
      godot.kill('SIGKILL');
      die(0);
    }, p.timeoutMs);

    async function shutdown() {
      if (shuttingDown) return;
      shuttingDown = true;
      const exited = new Promise((r) => godot.once('exit', r));
      try { await bridgeRequest('quit', {}, 2000); } catch { /* 無視 */ }
      const t1 = setTimeout(() => godot.kill('SIGTERM'), 3000);
      const t2 = setTimeout(() => godot.kill('SIGKILL'), 6000);
      await exited;
      clearTimeout(t1);
      clearTimeout(t2);
    }
    process.on('SIGTERM', () => shutdown().then(() => die(0)));
    process.on('SIGINT', () => shutdown().then(() => die(0)));

    // --- CLI からの要求
    const handlers = {
      ping: async () => ({ pong: true }),
      info: async () => readSession(p.id),
      state: async () => bridgeRequest('state'),
      stop: async () => {
        setImmediate(() => shutdown().then(() => die(0)));
        return { stopping: true };
      },
    };
    ctl = net.createServer((conn) => {
      let buf = '';
      conn.on('data', async (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let req;
          try { req = JSON.parse(line); } catch { continue; }
          try {
            const h = handlers[req.cmd];
            if (!h) throw Object.assign(new Error(`未対応のコマンド: ${req.cmd}`), { code: 'UNKNOWN_CMD', exit: EXIT.USAGE });
            conn.write(`${JSON.stringify({ id: req.id, ok: true, result: await h(req.args ?? {}) })}\n`);
          } catch (e) {
            conn.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: e.code ?? 'ERROR', message: e.message, hint: e.hint, exit: e.exit } })}\n`);
          }
        }
      });
      conn.on('error', () => {});
    });
    fs.rmSync(sock, { force: true });
    const oldMask = process.umask(0o177);
    await new Promise((r) => ctl.listen(sock, r));
    process.umask(oldMask);
    fs.chmodSync(sock, 0o600);

    function onReady(msg) {
      if (ready) return;
      ready = true;
      clearTimeout(startTimer);
      const s = writeSession(p.id, { status: 'ready', scene: msg.scene });
      finish({ ok: true, session: s });
    }
  } catch (e) {
    fail(e.code ?? 'INTERNAL', e.message, e.exit ?? EXIT.GAME, e.hint);
    shuttingDown = true;
    try { godot?.kill('SIGKILL'); } catch { /* 無視 */ }
    die(0);
  }
}

function acquireLock(lockFile) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const held = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (isAlive(held.pid) && held.pid !== process.pid) return false;
      } catch { /* 壊れた lock は残骸とみなす */ }
      fs.rmSync(lockFile, { force: true });
    }
  }
  return false;
}

function tail(file, n) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}
