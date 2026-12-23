// デバッグの受け側（hub）。Godot の --remote-debug の接続を 1 本受け、CLI からの要求（UNIX ソケット、NDJSON）で動かす。
// 考え方は docs/features/debug.md §1。1 セッションに 1 プロセスで、ゲームとの接続が切れたら終わる。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { EXIT } from './errors.js';
import { sessionDir, socketPath } from './paths.js';
import { isAlive, readSession, writeSession } from './session.js';
import { encodeVariant } from './testkit-debugger.js';
import { TYPE_NAMES, decodePacket, displayValue, objectIds } from './debug-variant.js';
import { lastInputs, logTail, saveDump } from './debug-dump.js';

export const PAUSED = 'paused-at-breakpoint';
export const debugDir = (id) => path.join(sessionDir(id), 'debug');
export const configFile = (id) => path.join(debugDir(id), 'config.json');
export const hubFile = (id) => path.join(debugDir(id), 'hub.json');
export const DEFAULT_CONFIG = { breakpoints: [], onError: false, maxPauseMs: 600_000 };

const MAIN = 1; // メインスレッドの id
const SCOPES = ['local', 'member', 'global'];
const DUMP_FRAMES = 5;
const TREE = { path: '/root', depth: 6, max: 200 };

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// godra 自身のスクリプト（ブリッジ、exec で渡したコード）。ここでは止めない
const isOwn = (file) => !file.startsWith('res://') || file.startsWith('res://.godra_bridge/');
const locationOf = (f) => `${f.file}:${f.line}`;
const fault = (code, message, exit, hint) => Object.assign(new Error(message), { code, exit, hint });
const unreadable = () => ({ name: '?', scope: 'unknown', type: 'unknown', value: '（読めませんでした）' });
const notPaused = () => fault('NOT_PAUSED', '止まっていません', EXIT.CONFLICT, 'godra break <res://x.gd:行> で止める場所を決めます（--wait で待てます）');

export async function serveHub(id) {
  const dir = debugDir(id);
  const cfg = { ...DEFAULT_CONFIG, ...readJson(configFile(id)) };
  const saveConfig = () => { try { writeJson(configFile(id), cfg); } catch { /* フォルダが消された */ } };

  let game = null; // ゲームとのソケット
  let closing = false; // ゲームが終わる途中。もう止めない
  let quiet = false; // reload の途中。文法エラーで止めない
  let stops = []; // 止まっているスレッド（先頭が、いま見ているもの）
  let stopCount = 0;
  let stepping = false;
  let ticker = null;
  let note = null; // 上限で自動的に再開した、などの知らせ
  let waiters = []; // 次の停止（または、止まらずに終わったこと）を待つ人
  const walks = new Map(); // "out" が無い版で、関数を抜けるまで "next" を繰り返しているスレッド
  const asks = new Map(); // `${スレッド}:${名前}` → 返事の待ち
  let askId = 0;

  const send = (name, data = [], thread = MAIN) => {
    if (!game) return;
    const body = encodeVariant([name, thread, data]);
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    game.write(Buffer.concat([head, body]));
  };

  // ---------------------------------------------------------------- ゲームへの問い合わせ

  const ask = (key, go, extra = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const a = asks.get(key);
      asks.delete(key);
      // メイン以外のスレッドで止まっているときは、値を送る間にも中身が変わり、届かないものがある。届いた分は返す
      if (a?.items?.length) resolve([...a.items, ...Array.from({ length: a.left }, unreadable)]);
      else reject(fault('TIMEOUT', 'ゲームから返事がありません', EXIT.TIMEOUT));
    }, extra.items ? 3000 : 5000);
    asks.set(key, { ...extra, resolve: (v) => { clearTimeout(timer); asks.delete(key); resolve(v); }, reject: (e) => { clearTimeout(timer); asks.delete(key); reject(e); } });
    go();
  });
  // 1 つのスレッドへの問い合わせは、名前だけで返事を見分けるので、1 件ずつ行う
  let chain = Promise.resolve();
  const inOrder = (fn) => { const r = chain.then(fn); chain = r.catch(() => {}); return r; };

  const stackOf = (thread) => inOrder(() => ask(`${thread}:stack_dump`, () => send('get_stack_dump', [], thread)));
  const varsOf = (thread, level) => inOrder(() => ask(`${thread}:vars`, () => send('get_stack_frame_vars', [level], thread), { left: null, items: [] }));
  // ブリッジ（bridge/ext/debug.gd）への問い合わせ
  const bridge = (name, ...args) => { const n = ++askId; return ask(`godra:${n}`, () => send(`godra:${name}`, [n, ...args])); };

  // 変数の値の中のオブジェクトを、名前（ノードのパスなど）に直す
  async function frameVars(stop, level, globals) {
    const raw = await varsOf(stop.thread, level);
    const picked = raw.filter((v) => globals || v.scope !== 'global');
    const ids = new Set();
    for (const v of picked) objectIds(v.value, ids);
    let names = {};
    if (ids.size) names = await bridge('describe', [...ids].slice(0, 500)).catch(() => ({}));
    const map = new Map(Object.entries(names));
    return picked.map((v) => ({ ...v, value: displayValue(v.value, map) }));
  }

  // ---------------------------------------------------------------- 停止と再開

  const setStatus = (paused) => {
    const s = readSession(id);
    const want = paused ? PAUSED : 'ready';
    if (!s || !isAlive(s.pid) || ![PAUSED, 'ready'].includes(s.status) || s.status === want) return;
    try { writeSession(id, { status: want }); } catch { /* 片付けの途中 */ }
  };

  const publicStop = (s) => s && { seq: s.seq, reason: s.reason, message: s.message, location: locationOf(s.stack[0]), func: s.stack[0].func, thread: s.thread, stack: s.stack, since: new Date(s.at).toISOString(), dump: s.dump ?? null };
  const settle = (value) => { const w = waiters; waiters = []; for (const x of w) x(value); };

  // "out"（関数を抜けるまで実行）があるのは Godot 4.6 から。4.5 系は、知らないコマンドを黙って無視して、止まったままになる
  const hasStepOut = () => {
    const [, major, minor] = /^(\d+)\.(\d+)/.exec(readSession(id)?.hello?.godot ?? '') ?? [];
    return Number(major) > 4 || Number(minor) >= 6; // 版が分からなければ、どの版でも動く "next" を使う
  };
  // いちばん上の関数を抜けるまで実行する。stack は、godra の段も含む全部
  function leave(thread, stack) {
    if (hasStepOut()) return send('out', [], thread);
    walks.set(thread, { depth: stack.length, file: stack[0].file, func: stack[0].func });
    return send('next', [], thread);
  }

  async function onEnter(thread, message) {
    const release = () => send('continue', [], thread);
    if (closing || quiet) return release();
    let stack;
    try { stack = await stackOf(thread); } catch { return release(); }
    const isError = !message.startsWith('Breakpoint');
    if (!stack.length) return release();
    const hit = cfg.breakpoints.some((b) => b.file === stack[0].file && b.line === stack[0].line);
    const walk = walks.get(thread);
    if (walk) {
      const outer = stack[stack.length - walk.depth]; // 抜ける関数が、まだ同じ深さに残っているか
      if (stepping && !isError && !hit && outer?.file === walk.file && outer.func === walk.func) {
        if (thread === MAIN) send('godra:poll'); // 固まりと間違われないように、進んでいることを知らせる
        return send('next', [], thread);
      }
      walks.delete(thread);
    }
    if (isOwn(stack[0].file)) {
      if (isError || !stepping) return release();
      // ステップ実行で godra のスクリプトに入った。ゲームの関数へ戻るか、次のフレームで続ける
      if (stack.some((f) => !isOwn(f.file))) return leave(thread, stack);
      if (thread === MAIN) send('godra:rearm');
      return release();
    }
    if (!isError && message === 'Breakpoint' && !hit && !stepping) return release(); // 前のステップの残り
    const stop = { seq: ++stopCount, thread, at: Date.now(), stack: stack.filter((f, i) => i === 0 || !isOwn(f.file)), raw: stack, levels: [], message: isError ? message : null, reason: isError ? 'error' : hit || message !== 'Breakpoint' ? 'breakpoint' : 'step' };
    stop.levels = stack.map((f, i) => i).filter((i) => i === 0 || !isOwn(stack[i].file));
    stops.push(stop);
    if (thread === MAIN) {
      // 停止中にブリッジが動かす getter などで、二重に止まらないようにする
      send('set_skip_breakpoints', [true]);
      send('set_ignore_error_breaks', [true]);
      send('godra:paused', [`${locationOf(stack[0])}（${stack[0].func}）`]);
      ticker ??= setInterval(() => { send('godra:poll'); setStatus(true); }, 50);
    }
    if (isError) await dump(stop).catch((e) => { note = `状態を保存できませんでした: ${e.message}`; });
    if (!stops.includes(stop)) return undefined; // 保存の間に終わった
    stepping = false;
    stop.shown = true;
    stop.timer = setTimeout(() => {
      note = `${Math.round(cfg.maxPauseMs / 1000)} 秒止まったままだったので、ブレークポイントとエラー時の停止を外して再開しました（${locationOf(stack[0])}）`;
      releaseAll();
    }, cfg.maxPauseMs);
    setStatus(true);
    settle({ stopped: publicStop(current()) });
    return undefined;
  }

  const current = () => stops.find((s) => s.shown);

  // kind: continue | next（1 行。関数には入らない）| step（1 行。関数に入る）| out（関数を抜けるまで）
  function resume(stop, kind = 'continue') {
    clearTimeout(stop.timer);
    stops = stops.filter((s) => s !== stop);
    if (stop.thread === MAIN) {
      clearInterval(ticker);
      ticker = null;
      send('set_skip_breakpoints', [false]);
      send('set_ignore_error_breaks', [!cfg.onError]);
      send('godra:resumed');
    }
    walks.delete(stop.thread);
    if (kind === 'out') leave(stop.thread, stop.raw);
    else send(kind, [], stop.thread);
    if (!current()) setStatus(false);
  }

  function setBreakpoint(b, on) {
    cfg.breakpoints = cfg.breakpoints.filter((x) => x.file !== b.file || x.line !== b.line);
    if (on) cfg.breakpoints.push({ file: b.file, line: b.line });
    send('breakpoint', [b.file, b.line, on]);
  }
  function setOnError(on) {
    cfg.onError = on;
    if (!stops.some((s) => s.thread === MAIN)) send('set_ignore_error_breaks', [!on]); // 止まっているなら、再開のときに効かせる
  }
  function releaseAll() {
    for (const b of [...cfg.breakpoints]) setBreakpoint(b, false);
    setOnError(false);
    saveConfig();
    stepping = false;
    for (const s of [...stops]) resume(s);
  }

  // エラーで止まった時点の状態を、ファイルに残す
  async function dump(stop) {
    const frames = [];
    for (let i = 0; i < Math.min(DUMP_FRAMES, stop.stack.length); i++) frames.push({ frame: i, vars: await frameVars(stop, stop.levels[i], false) });
    const tree = await bridge('tree', TREE.path, TREE.depth, TREE.max).catch(() => null);
    const sdir = sessionDir(id);
    const { name, file } = saveDump(sdir, {
      at: new Date(stop.at).toISOString(), reason: 'error', message: stop.message, location: locationOf(stop.stack[0]), func: stop.stack[0].func,
      thread: stop.thread, stack: stop.stack, frames, tree, inputs: lastInputs(sdir), log: logTail(sdir),
    });
    stop.dump = file;
    send('godra:note', [`godra-break: ${name}`]); // どの起動で保存したものかが、ログから分かるように
  }

  // ---------------------------------------------------------------- ゲームからの知らせ

  function onPacket(body) {
    const m = decodePacket(body);
    if (!m) {
      // 読めない変数が 1 つあっても、数は合わせる
      for (const a of asks.values()) if (a.left > 0) { a.items.push(unreadable()); if (--a.left === 0) a.resolve(a.items); }
      return;
    }
    const { name, thread, data } = m;
    if (name === 'debug_enter') { onEnter(data[3] ?? thread, String(data[1])).catch(() => send('continue', [], data[3] ?? thread)); return; }
    if (name === 'stack_dump') {
      const frames = [];
      for (let i = 1; i + 2 < data.length; i += 3) frames.push({ file: data[i], line: data[i + 1], func: data[i + 2] });
      asks.get(`${thread}:stack_dump`)?.resolve(frames);
      return;
    }
    if (name === 'stack_frame_vars') {
      const a = asks.get(`${thread}:vars`);
      if (a) { a.left = data[0]; if (a.left === 0) a.resolve([]); }
      return;
    }
    if (name === 'stack_frame_var') {
      const a = asks.get(`${thread}:vars`);
      if (!a) return;
      a.items.push({ name: data[0], scope: SCOPES[data[1]] ?? 'unknown', type: TYPE_NAMES[data[2]] ?? String(data[2]), value: data[3] });
      if (--a.left === 0) a.resolve(a.items);
      return;
    }
    if (name === 'godra:reply') {
      const a = asks.get(`godra:${data[0]}`);
      if (a) { try { a.resolve(JSON.parse(data[1])); } catch (e) { a.reject(e); } }
      return;
    }
    if (name === 'godra:quit') { closing = true; for (const s of [...stops]) resume(s); return; }
    if (name === 'godra:quiet') { quiet = !!data[0]; return; }
    if (name === 'godra:idle' && stepping) { stepping = false; settle({ frozen: true }); }
  }

  const gameServer = net.createServer((sock) => {
    if (game) { sock.destroy(); return; }
    game = sock;
    gameServer.close(); // 受けるのは 1 本だけ
    for (const b of cfg.breakpoints) send('breakpoint', [b.file, b.line, true]);
    send('set_ignore_error_breaks', [!cfg.onError]);
    let chunks = Buffer.alloc(0);
    sock.on('data', (d) => {
      chunks = chunks.length ? Buffer.concat([chunks, d]) : d;
      while (chunks.length >= 4) {
        const n = chunks.readUInt32LE(0);
        if (n > 64 * 1024 * 1024) { sock.destroy(); return; }
        if (chunks.length < 4 + n) break;
        const body = chunks.subarray(4, 4 + n);
        chunks = chunks.subarray(4 + n);
        onPacket(body);
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      game = null;
      clearInterval(ticker);
      settle({ closed: true });
      for (const a of [...asks.values()]) a.reject(fault('DEAD', 'ゲームとの接続が切れました', EXIT.DEAD));
      setTimeout(quit, 200);
    });
  });

  // ---------------------------------------------------------------- CLI からの要求

  // 次に止まるまで待つ。止まらなければ null
  const waitStop = (ms) => new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); waiters = waiters.filter((x) => x !== done); resolve(v); };
    const timer = setTimeout(() => done(null), ms);
    waiters.push(done);
  });
  const outcome = (r) => {
    if (r?.closed) throw fault('DEAD', 'ゲームが終了しました', EXIT.DEAD, 'godra logs / godra crashes');
    return r?.stopped ? { paused: true, stop: r.stopped } : { paused: false, frozen: !!r?.frozen };
  };
  const need = () => { const s = current(); if (!s) throw notPaused(); return s; };
  const status = () => ({ connected: !!game, paused: !!current(), stop: publicStop(current()) ?? null, waiting: stops.length, breakpoints: cfg.breakpoints, onError: cfg.onError, maxPauseMs: cfg.maxPauseMs, note });

  const handlers = {
    status: async () => status(),
    set: async ({ add = [], remove = [], clear, onError, maxPauseMs }) => {
      for (const b of clear ? [...cfg.breakpoints] : remove) setBreakpoint(b, false);
      for (const b of add) setBreakpoint(b, true);
      if (onError !== undefined) setOnError(onError);
      if (maxPauseMs !== undefined) cfg.maxPauseMs = maxPauseMs;
      note = null;
      saveConfig();
      return status();
    },
    wait: async ({ waitMs }) => (current() ? { paused: true, stop: publicStop(current()) } : outcome(await waitStop(waitMs))),
    continue: async ({ all, waitMs }) => {
      const s = current();
      if (all) { const n = stops.length; releaseAll(); return { paused: false, released: n }; }
      if (!s) throw notPaused();
      const next = waitMs ? waitStop(waitMs) : null;
      resume(s);
      if (current()) return { paused: true, stop: publicStop(current()) }; // 別のスレッドも止まっている
      return next ? outcome(await next) : { paused: false };
    },
    step: async ({ kind, waitMs }) => {
      const s = need();
      // いちばん外側の関数から抜ける先は、エンジンの中。out のままだと二度と止まらないので、ただ再開する
      if (kind === 'out' && s.stack.length === 1) { resume(s); return { paused: false, finished: true }; }
      stepping = true;
      const next = waitStop(waitMs);
      resume(s, kind);
      const r = await next;
      if (!r) stepping = false;
      return outcome(r);
    },
    locals: async ({ frame = 0, globals = false }) => {
      const s = need();
      if (frame >= s.stack.length) throw fault('BAD_ARGS', `--frame は 0〜${s.stack.length - 1} です`, EXIT.USAGE);
      return { stop: publicStop(s), frame, vars: await frameVars(s, s.levels[frame], globals) };
    },
  };

  const ctl = net.createServer((conn) => {
    let buf = '';
    conn.on('error', () => {});
    conn.on('data', async (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let req;
      try {
        req = JSON.parse(line);
        if (!Object.hasOwn(handlers, req.cmd)) throw fault('UNKNOWN_CMD', `未対応のコマンド: ${req.cmd}`, EXIT.USAGE);
        conn.write(`${JSON.stringify({ id: req.id, ok: true, result: await handlers[req.cmd](req.args ?? {}) })}\n`);
      } catch (e) {
        conn.write(`${JSON.stringify({ id: req?.id, ok: false, error: { code: e.code ?? 'ERROR', message: e.message, hint: e.hint, exit: e.exit } })}\n`);
      }
    });
  });

  const sock = path.join(path.dirname(socketPath(id)), `d${process.pid}.sock`);
  function quit() {
    fs.rmSync(sock, { force: true });
    if (readJson(hubFile(id))?.pid === process.pid) fs.rmSync(hubFile(id), { force: true });
    process.exit(0);
  }
  process.on('SIGTERM', quit);
  process.on('uncaughtException', (e) => {
    try { fs.appendFileSync(path.join(dir, 'hub.log'), `${new Date().toISOString()} ${e?.stack ?? e}\n`, { mode: 0o600 }); } catch { /* 無視 */ }
    quit(); // 接続が切れれば、ゲームは止まったままにならない
  });
  await new Promise((r, j) => { gameServer.once('error', j); gameServer.listen(0, '127.0.0.1', r); });
  fs.rmSync(sock, { force: true });
  const mask = process.umask(0o177);
  try { await new Promise((r, j) => { ctl.once('error', j); ctl.listen(sock, r); }); } finally { process.umask(mask); }
  writeJson(hubFile(id), { pid: process.pid, port: gameServer.address().port, sock });
  setTimeout(() => { if (!game) quit(); }, 60_000); // ゲームが来なかった
}
