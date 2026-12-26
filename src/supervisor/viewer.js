// 閲覧者（viewer）: Egg の「リモート」タブが、godra egg serve に入って、Mac で動いているほかのセッションを見て操作する。
// ブリッジ（ゲームの接続）とは別の接続で、同じポートとトークンを使う。認証（role:"viewer" の hello）は bridge-link.js が行い、通ったものをここに渡す。
// 受けるコマンドは sessions / shot / input の 3 つだけ（exec・stop・拡張のコマンドは通さない）。ほかのセッションへは、そのセッションの ctl.sock を、つなぎっぱなしの小さなクライアントで呼ぶ。
// 閲覧者に返すのは、決まった形の値と決まった文だけ（プロジェクトの絶対パスや、内部のエラー文字列は、そのまま返さない）。
// 依存: log.js（と core/）。上へは何も呼ばない。
// 状態の持ち主: viewers（ctx。remote.js の setupRemote が作る）。閲覧者の接続の集合・ctl の接続・shot の実行中の印は、ここの中だけ。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { stateDir, socketPath } from '../core/paths.js';
import { isAlive, readSession } from '../core/session.js';
import { gitInfo } from '../core/fleet.js';
import { normalizeEvent } from '../core/input-kinds.js';
import { CLOSE_VIEWER_BUSY, closeWith, raisePayloadLimit, viewerWelcomeMessage } from '../core/egg-serve.js';
import { appendSupervisorLog } from './log.js';

export const FEATURES = ['jpeg']; // 閲覧者の側で使える機能（映像 video.* は、あとで足される）。jpeg は常に入る
export const VIEWER_MAX_PAYLOAD = 64 * 1024; // 認証後の 1 メッセージの上限（認証前は 4KB）。入力は 32 件で数 KB なので、これで足りる
export const MAX_EVENTS = 32; // input の 1 回の events の上限
export const INPUT_KINDS = new Set(['click', 'drag', 'key']); // 閲覧者に許す入力の種類
export const MAX_WHEN_FRAMES = 600; // at / hold の上限（フレームなら 600、時間なら 10 秒）。押しっぱなしにさせない
export const MAX_WHEN_MS = 10_000;
export const SHOT_WIDTH = { def: 640, min: 64, max: 1920 };
export const SHOT_QUALITY = { def: 0.7, min: 0.3, max: 0.95 };
export const MAX_IN_FLIGHT_PER_VIEWER = 4; // 1 人の閲覧者が、同時に待たせられる要求の数
export const MAX_IN_FLIGHT_TOTAL = 8; // ほかのセッションへの要求の同時数（全閲覧者の合計）
export const MAX_LINKS = 16; // つなぎっぱなしの ctl の接続の数の上限
export const SHOT_TIMEOUT_MS = 10_000;
export const INPUT_TIMEOUT_MS = 7000;
const IDLE_LINK_MS = 30_000; // 使われない ctl の接続は閉じる
const MAX_REPLY_BYTES = 16 * 1024 * 1024; // ctl の 1 件の応答の上限（png の画面は、数 MB になりうる）
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024; // 閲覧者への送信が溜まっていたら、画面は渡さない（遅い回線に、積み上げない）
const SESSIONS_CACHE_MS = 500;
const BRANCH_CACHE_MS = 10_000;
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

// 閲覧者に返してよい失敗: コードごとの固定の文。ctl の相手（ゲームを含む）が返した文字列は、パスなどを含みうるので、そのまま返さない
const MESSAGES = {
  USAGE: '要求の形が正しくありません',
  UNKNOWN_CMD: '未対応の要求です（sessions / shot / input だけ受けます）',
  READ_ONLY: '操作は許可されていません（godra egg serve --viewer-control で許可できます）',
  NO_SESSION: 'セッションが見つかりません（終了した可能性があります）',
  BUSY: '前の要求を処理中です。少し待ってからやり直してください',
  TIMEOUT: 'セッションが時間内に応答しませんでした',
  WRONG_MODE: 'このセッションでは使えません（画面を撮れるのは、窓つき（gui）のセッションだけです）',
  HUNG: 'セッションが応答していません',
  SHOT_FAILED: '画面を取得できませんでした',
  ERROR: '要求を処理できませんでした',
};
// ctl の相手が返したコードのうち、そのまま渡してよいもの（ほかは ERROR にする）
const PASS_CODES = new Set(['TIMEOUT', 'WRONG_MODE', 'HUNG', 'NO_SESSION', 'BUSY']);

const fail = (code, message) => Object.assign(new Error(message ?? MESSAGES[code] ?? MESSAGES.ERROR), { code, viewerSafe: true });
const clip = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, n) : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

// ---- ほかのセッションの ctl への、つなぎっぱなしのクライアント（NDJSON） ----
// 1 本の接続の中では、相手が届いた順に 1 件ずつ処理する。遅い shot の後ろに input が並ばないよう、接続は種類（lane）ごとに分ける。
// 切れたら、次の要求で張り直す。タイムアウトしたら、その接続は捨てる（相手の処理は止まらないが、次の要求は待たされない）
export function createCtlClients() {
  const links = new Map(); // key → link
  const drop = (key, link, code) => {
    if (link.dead) return;
    link.dead = true;
    link.abort?.(code);
    clearTimeout(link.idle);
    if (links.get(key) === link) links.delete(key);
    link.conn.destroy();
    for (const [, w] of link.pending) { clearTimeout(w.timer); w.reject(fail(code)); }
    link.pending.clear();
  };
  const touch = (key, link) => {
    clearTimeout(link.idle);
    if (link.pending.size > 0) return;
    link.idle = setTimeout(() => drop(key, link, 'NO_SESSION'), IDLE_LINK_MS);
    link.idle.unref?.();
  };
  const open = (key, sock) => {
    const conn = net.createConnection(sock);
    conn.setEncoding('utf8');
    const link = { conn, buf: '', nextId: 1, pending: new Map(), dead: false, idle: null, connected: null, abort: null };
    link.connected = new Promise((resolve, reject) => {
      conn.once('connect', resolve);
      link.abort = (code) => reject(fail(code)); // つながる前に捨てられたとき（close など）も、待っている要求を終わらせる
    });
    link.connected.catch(() => {}); // 待つ側が居なくても、未処理の拒否にしない
    conn.on('error', () => drop(key, link, 'NO_SESSION'));
    conn.on('close', () => drop(key, link, 'NO_SESSION')); // 返事の前に相手が閉じた = セッションが終わった
    conn.on('data', (d) => {
      link.buf += d;
      if (link.buf.length > MAX_REPLY_BYTES) { drop(key, link, 'ERROR'); return; }
      if (!d.includes('\n')) return; // 大きな画像は、何度かに分かれて届く。改行が来るまで、溜まった全体を探し直さない
      let i;
      while ((i = link.buf.indexOf('\n')) >= 0) {
        const line = link.buf.slice(0, i);
        link.buf = link.buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const w = msg && typeof msg === 'object' ? link.pending.get(msg.id) : undefined;
        if (!w) continue; // タイムアウトしたものの、遅れた返事
        link.pending.delete(msg.id);
        clearTimeout(w.timer);
        if (msg.ok) w.resolve(msg.result);
        else {
          const code = typeof msg.error?.code === 'string' && PASS_CODES.has(msg.error.code) ? msg.error.code : 'ERROR';
          w.reject(fail(code));
        }
        touch(key, link);
      }
    });
    links.set(key, link);
    return link;
  };
  return {
    // passive: true は、その要求を「操作」として数えない（--ttl の自動停止を延ばさない。対象の ctl-server が見る）
    async request(key, sock, cmd, args, { timeoutMs, passive = false }) {
      let link = links.get(key);
      if (!link || link.dead) {
        if (links.size >= MAX_LINKS) throw fail('BUSY');
        link = open(key, sock);
      }
      await link.connected;
      if (link.dead) throw fail('NO_SESSION');
      clearTimeout(link.idle);
      return new Promise((resolve, reject) => {
        const id = link.nextId++;
        const timer = setTimeout(() => { link.pending.delete(id); reject(fail('TIMEOUT')); drop(key, link, 'TIMEOUT'); }, timeoutMs);
        link.pending.set(id, { resolve, reject, timer });
        link.conn.write(`${JSON.stringify({ id, cmd, args, ...(passive ? { passive: true } : {}) })}\n`);
      });
    },
    get size() { return links.size; },
    close() { for (const [key, link] of [...links]) drop(key, link, 'NO_SESSION'); },
  };
}

// ---- 値の取り出し（閲覧者の入力は信頼しない） ----

function pickWidth(v) {
  if (v === undefined) return SHOT_WIDTH.def;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw fail('USAGE', 'maxWidth は数値で指定してください');
  return Math.min(Math.max(Math.round(v), SHOT_WIDTH.min), SHOT_WIDTH.max);
}
function pickQuality(v) {
  if (v === undefined) return SHOT_QUALITY.def;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw fail('USAGE', 'quality は数値で指定してください');
  return Math.min(Math.max(v, SHOT_QUALITY.min), SHOT_QUALITY.max);
}
function pickFormat(v) {
  if (v === undefined) return 'png';
  if (v !== 'png' && v !== 'jpeg') throw fail('USAGE', 'format は png か jpeg です');
  return v;
}
// at / hold: フレームか時間の上限を超えるものは断る
function checkWhen(when, label) {
  if (when === undefined) return;
  if ((when.f !== undefined && when.f > MAX_WHEN_FRAMES) || (when.ms !== undefined && when.ms > MAX_WHEN_MS)) {
    throw fail('USAGE', `${label} が長すぎます（${MAX_WHEN_FRAMES} フレーム、または ${MAX_WHEN_MS / 1000} 秒まで）`);
  }
}
function pickEvents(args) {
  const { events } = args;
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS) throw fail('USAGE', `events は 1〜${MAX_EVENTS} 件の配列で指定してください`);
  return events.map((e, i) => {
    if (typeof e !== 'object' || e === null || !INPUT_KINDS.has(e.kind)) throw fail('USAGE', `events[${i}] の kind は click / drag / key のどれかです`);
    let n;
    try { n = normalizeEvent(e, 'events'); } catch { throw fail('USAGE', `events[${i}] の値が不正です`); }
    checkWhen(n.at, `events[${i}] の at`);
    checkWhen(n.hold, `events[${i}] の hold`);
    return n;
  });
}

// ctl の相手が返した結果から、返してよい項目だけを取り出す（path などの、ほかの項目は返さない）
function shotResult(r) {
  if (typeof r !== 'object' || r === null || typeof r.data !== 'string' || r.data === '') throw fail('SHOT_FAILED');
  const v = r.view;
  const view = v && typeof v === 'object' ? { x: num(v.x), y: num(v.y), width: num(v.width), height: num(v.height) } : undefined;
  const out = { format: r.format === 'jpeg' ? 'jpeg' : 'png', data: r.data };
  if (num(r.width) !== undefined) out.width = r.width;
  if (num(r.height) !== undefined) out.height = r.height;
  if (view && Object.values(view).every((x) => x !== undefined)) out.view = view;
  if (Number.isSafeInteger(r.drawn) && r.drawn >= 0) out.drawn = r.drawn; // 描画の通し番号（Engine.get_frames_drawn()）
  if (typeof r.frozen === 'boolean') out.frozen = r.frozen;
  return out;
}
function inputResult(r) {
  const out = { queued: num(r?.queued) ?? 0, frozen: r?.frozen === true };
  if (num(r?.span) !== undefined) out.span = r.span;
  out.warnings = Array.isArray(r?.warnings) ? r.warnings.slice(0, 8).map((w) => clip(String(w), 200)) : [];
  return out;
}

// ---- 閲覧者の管理 ----

export function createViewers(ctx) {
  const { p, remote } = ctx;
  const control = !!remote.viewer?.control;
  const max = remote.viewer?.max ?? 2;
  const viewers = new Set(); // 認証が通って、受け入れた接続
  const ctl = createCtlClients();
  const shotBusy = new Set(); // shot の実行中のセッション（同じセッションへの shot は 1 件ずつ。積まない）
  let inFlight = 0;
  let listCache = { at: 0, rows: [] };
  const branches = new Map(); // プロジェクトのパス → { at, branch }

  const branchOf = (dir) => {
    if (typeof dir !== 'string' || dir === '') return null;
    const hit = branches.get(dir);
    if (hit && Date.now() - hit.at < BRANCH_CACHE_MS) return hit.branch;
    if (branches.size >= 64) branches.clear();
    const branch = clip(gitInfo(dir).branch, 128);
    branches.set(dir, { at: Date.now(), branch });
    return branch;
  };

  // いま動いているセッション（egg serve 自身と、ほかの egg serve は含めない）。読むだけで、掃除（reapStale）はしない
  const liveSessions = () => {
    const root = path.join(stateDir(), 'sessions');
    let ids = [];
    try { ids = fs.readdirSync(root); } catch { return []; }
    const out = [];
    for (const id of ids) {
      if (!ID_RE.test(id) || id === p.id) continue;
      const s = readSession(id);
      if (s && s.id === id && (s.mode === 'gui' || s.mode === 'headless') && isAlive(s.pid)) out.push(s);
    }
    return out;
  };
  const sessionRows = () => {
    if (Date.now() - listCache.at < SESSIONS_CACHE_MS) return listCache.rows;
    // プロジェクトの絶対パス（ユーザー名が入る）は返さない
    const rows = liveSessions().map((s) => ({
      id: s.id, name: clip(s.name, 64) ?? s.id, mode: s.mode, status: clip(s.status, 32) ?? 'unknown', startedAt: clip(s.startedAt, 40),
      branch: branchOf(s.project),
      shot: s.mode === 'gui',
      input: control && s.status === 'ready',
    }));
    listCache = { at: Date.now(), rows };
    return rows;
  };

  // 要求の対象のセッション。無い・終わっている・egg serve は NO_SESSION
  const targetOf = (id) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw fail('USAGE', 'session が不正です');
    if (id === p.id) throw fail('NO_SESSION');
    const s = readSession(id);
    if (!s || s.id !== id || (s.mode !== 'gui' && s.mode !== 'headless') || !isAlive(s.pid)) throw fail('NO_SESSION');
    let sock;
    try { sock = socketPath(id); } catch { throw fail('NO_SESSION'); }
    return { s, sock };
  };

  // ほかのセッションへの要求の同時数を絞る（全閲覧者の合計）
  const call = async (key, sock, cmd, args, opts) => {
    if (inFlight >= MAX_IN_FLIGHT_TOTAL) throw fail('BUSY');
    inFlight++;
    try { return await ctl.request(key, sock, cmd, args, opts); } finally { inFlight--; }
  };

  const commands = {
    async sessions() {
      return { sessions: sessionRows() };
    },
    async shot(args, ws) {
      const { s, sock } = targetOf(args.session);
      if (s.mode !== 'gui') throw fail('WRONG_MODE');
      const maxWidth = pickWidth(args.maxWidth);
      const format = pickFormat(args.format);
      const quality = pickQuality(args.quality);
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) throw fail('BUSY');
      if (shotBusy.has(s.id)) throw fail('BUSY'); // 実行中は、積まずに断る
      shotBusy.add(s.id);
      try {
        // 画像は保存せず、応答で受ける（inline）。閲覧は「操作」ではないので、対象の --ttl の自動停止を延ばさない（passive）
        const r = await call(`${s.id}:shot`, sock, 'shot', { inline: true, format, quality, maxWidth, timeoutMs: SHOT_TIMEOUT_MS - 1500 }, { timeoutMs: SHOT_TIMEOUT_MS, passive: true });
        return shotResult(r);
      } finally {
        shotBusy.delete(s.id);
      }
    },
    async input(args) {
      if (!control) throw fail('READ_ONLY');
      const events = pickEvents(args);
      const { sock, s } = targetOf(args.session);
      // input は操作なので、対象の --ttl を延ばす（passive にしない）
      const r = await call(`${s.id}:input`, sock, 'input', { events, timeoutMs: INPUT_TIMEOUT_MS - 1500 }, { timeoutMs: INPUT_TIMEOUT_MS });
      return inputResult(r);
    },
  };

  const send = (ws, obj) => { if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch { /* 閉じかけ */ } } };

  const onMessage = async (ws, data, isBinary) => {
    let m;
    try { m = isBinary ? null : JSON.parse(data.toString()); } catch { m = null; }
    if (typeof m !== 'object' || m === null || Array.isArray(m)) { send(ws, { id: null, ok: false, error: { code: 'USAGE', message: MESSAGES.USAGE } }); return; }
    const id = (Number.isSafeInteger(m.id)) || (typeof m.id === 'string' && m.id.length <= 64) ? m.id : null;
    const reply = (error) => send(ws, { id, ok: false, error: { code: error.code, message: error.message } });
    if (ws.godraInFlight >= MAX_IN_FLIGHT_PER_VIEWER) { reply(fail('BUSY')); return; }
    ws.godraInFlight++;
    try {
      if (typeof m.cmd !== 'string' || !Object.hasOwn(commands, m.cmd)) throw fail('UNKNOWN_CMD');
      const args = typeof m.args === 'object' && m.args !== null && !Array.isArray(m.args) ? m.args : {};
      const result = await commands[m.cmd](args, ws);
      send(ws, { id, ok: true, result });
    } catch (e) {
      if (e?.viewerSafe) reply(e);
      else {
        appendSupervisorLog(ctx, `${new Date().toISOString()} viewer: ${typeof m.cmd === 'string' ? m.cmd.slice(0, 16) : '?'} が失敗しました（${typeof e?.code === 'string' ? e.code.slice(0, 40) : 'ERROR'}）\n`);
        reply(fail('ERROR'));
      }
    } finally {
      ws.godraInFlight--;
    }
  };

  return {
    get count() { return viewers.size; },
    get max() { return max; },
    control,
    features: FEATURES,
    // 認証が通った接続を受け入れる（welcome を返す）。上限なら、welcome のあとに viewer_busy で閉じる
    accept(ws, welcomeProof) {
      ws.send(viewerWelcomeMessage(welcomeProof, FEATURES), () => {});
      if (viewers.size >= max) { closeWith(ws, CLOSE_VIEWER_BUSY); return false; }
      viewers.add(ws);
      ws.alive = true;
      ws.godraInFlight = 0;
      if (!raisePayloadLimit(ws, VIEWER_MAX_PAYLOAD)) appendSupervisorLog(ctx, `${new Date().toISOString()} warning: 閲覧者の ws の maxPayload を広げられませんでした（4KB を超える要求は受けられません）\n`);
      ws.on('message', (data, isBinary) => { onMessage(ws, data, isBinary); });
      ws.on('close', () => { viewers.delete(ws); });
      return true;
    },
    // 切れたことに気づけない接続を、ping で見つけて閉じる（remote.js の startPing が、周期で呼ぶ）
    ping() {
      for (const ws of viewers) {
        if (ws.alive === false) { ws.terminate(); continue; } // 前の ping に pong が返らなかった
        ws.alive = false;
        try { ws.ping(); } catch { /* 閉じかけ */ }
      }
    },
    close() {
      ctl.close();
      for (const ws of viewers) { try { ws.terminate(); } catch { /* 無視 */ } }
      viewers.clear();
    },
    // テストと診断のために、ほかのセッションへ張っている ctl の接続の数
    get links() { return ctl.size; },
  };
}
