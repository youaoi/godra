// 閲覧者（viewer）: Egg の「リモート」タブが、godra egg serve に入って、Mac で動いているほかのセッションを見て操作する。
// ブリッジ（ゲームの接続）とは別の接続で、同じポートとトークンを使う。認証（role:"viewer" の hello）は bridge-link.js が行い、通ったものをここに渡す。
// 受けるコマンドは sessions / shot / input / projects / run の 5 つだけ（exec・stop・拡張のコマンドは通さない）。ほかのセッションへは、そのセッションの ctl.sock を、つなぎっぱなしの小さなクライアントで呼ぶ。
// projects / run は、Mac 側で事前に登録した（godra egg serve --viewer-control --viewer-run <名前>=<パス>）プロジェクトだけを、登録した名前で起動する。閲覧者から渡せるのは名前だけ（パス・引数・シーン・フラグは渡せない）。
// 閲覧者に返すのは、決まった形の値と決まった文だけ（プロジェクトの絶対パスや、内部のエラー文字列は、そのまま返さない。登録したパスも返さない）。
// 依存: log.js（と core/）。上へは何も呼ばない。
// 状態の持ち主: ctx.viewers（bridge-link.js の attachBridge が、createViewers で作る）。閲覧者の接続の集合・ctl の接続・shot の実行中の印・登録した名前→パスの表・起動中の godra start の子は、ここの中だけ。
import fs from 'node:fs';
import net from 'node:net';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectId, stateDir, socketPath } from '../core/paths.js';
import { isAlive, readSession } from '../core/session.js';
import { normalizeEvent } from '../core/input-kinds.js';
import { CLOSE_VIEWER_BUSY, closeWith, raisePayloadLimit, viewerWelcomeMessage } from '../core/egg-serve.js';
import { appendSupervisorLog } from './log.js';

export const FEATURES = ['jpeg']; // 閲覧者の側で使える機能（映像 video.* は、あとで足される）。jpeg は常に入る。登録したプロジェクトがあれば projects、さらに --viewer-control なら run が足される（featuresOf）
export const featuresOf = ({ runCount = 0, control = false } = {}) => [...FEATURES, ...(runCount > 0 ? ['projects'] : []), ...(runCount > 0 && control ? ['run'] : [])];
export const VIEWER_MAX_PAYLOAD = 64 * 1024; // 認証後の 1 メッセージの上限（認証前は 4KB）。入力は 32 件で数 KB なので、これで足りる
export const MAX_EVENTS = 32; // input の 1 回の events の上限
export const INPUT_KINDS = new Set(['click', 'drag', 'key']); // 閲覧者に許す入力の種類
export const MAX_WHEN_FRAMES = 600; // at / hold の上限（フレームなら 600、時間なら 10 秒）。押しっぱなしにさせない
export const MAX_WHEN_MS = 10_000;
export const MAX_DRAG_STEPS = 60; // drag の steps の上限（normalizeEvent は 1000 まで通すが、閲覧者には 1 本の drag で 60 個の移動イベントまで）
export const MAX_EXPANDED_EVENTS = 256; // 1 回の input が、ブリッジで展開されたあとのイベントの数の上限（events の 32 件を合わせて）
export const MAX_SHOTS_PER_VIEWER = 1; // 1 人の閲覧者が、同時に待たせられる shot の数。送信バッファに積む画像を、1 枚に絞る
export const SHOT_WIDTH = { def: 640, min: 64, max: 1920 };
export const SHOT_QUALITY = { def: 0.7, min: 0.3, max: 0.95 };
export const MAX_IN_FLIGHT_PER_VIEWER = 4; // 1 人の閲覧者が、同時に待たせられる要求の数
export const MAX_IN_FLIGHT_TOTAL = 8; // ほかのセッションへの要求の同時数（全閲覧者の合計）
export const MAX_LINKS = 16; // つなぎっぱなしの ctl の接続の数の上限
export const SHOT_TIMEOUT_MS = 10_000;
export const INPUT_TIMEOUT_MS = 7000;
export const RUN_TIMEOUT_MS = 60_000; // run の期限（godra start が準備完了になるまで）。超えたら START_FAILED
export const RUN_MIN_INTERVAL_MS = 2000; // 同じ閲覧者の run の間隔（連打を BUSY で断る）
export const DEFAULT_MAX_RUN = 2; // viewer から起動したセッションの同時数の既定（GODRA_EGG_VIEWER_MAX_RUN。egg.js が検証して渡す）
const START_ARGS = Object.freeze(['start', '--gui', '--realtime', '--no-exec', '--json', '--timeout', '45s']); // 起動の引数は固定（閲覧者の値は 1 つも入れない）。--timeout は RUN_TIMEOUT_MS より短くして、godra start 自身が先に失敗を返せるようにする
const GODRA_BIN = fileURLToPath(new URL('../../bin/godra.js', import.meta.url)); // いまの godra（PATH 上の godra は探さない）
// 子（godra start）に渡さない環境変数: egg の秘密と、プロジェクトの決め方・起動の挙動を変えるもの（cwd のプロジェクトを起動させる）
const START_ENV_DROP = ['GODRA_TOKEN', 'GODRA_SCENARIO_PROJECT', 'GODRA_BOOT_JOB'];
const IDLE_LINK_MS = 30_000; // 使われない ctl の接続は閉じる
const MAX_REPLY_BYTES = 16 * 1024 * 1024; // ctl の 1 件の応答の上限（png の画面は、数 MB になりうる）
export const MAX_BUFFERED_BYTES = 16 * 1024 * 1024; // 閲覧者への送信が溜まっていたら、新しい要求は BUSY で断る（遅い回線に、積み上げない）
export const HARD_BUFFERED_BYTES = 32 * 1024 * 1024; // これを超えて溜めた閲覧者は、切る。shot は 1 件ずつ（上の上限の内側 + 画像 1 枚 ≒ 28MiB）なので、読んでいる相手は届かない
const SESSIONS_CACHE_MS = 500;
const BRANCH_CACHE_MS = 10_000;
const BRANCH_TIMEOUT_MS = 2000; // git を呼ぶ時間の上限
const BRANCH_WAIT_MS = 500; // sessions がブランチを待つ上限（遅い git で、一覧を止めない）
const BRANCH_MAX_JOBS = 8; // 同時に動かす git の数
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

// 閲覧者に返してよい失敗: コードごとの固定の文。ctl の相手（ゲームを含む）が返した文字列は、パスなどを含みうるので、そのまま返さない
const MESSAGES = {
  USAGE: '要求の形が正しくありません',
  UNKNOWN_CMD: '未対応の要求です（sessions / shot / input / projects / run だけ受けます）',
  READ_ONLY: '操作は許可されていません（godra egg serve --viewer-control で許可できます）',
  NO_PROJECT: '登録されていないプロジェクトです（Mac で godra egg serve --viewer-run <名前>=<パス> と指定して登録します）',
  ALREADY_RUNNING: 'このプロジェクトは、すでに動いています',
  START_FAILED: 'プロジェクトを起動できませんでした（詳しくは Mac の godra で確かめてください）',
  NO_SESSION: 'セッションが見つかりません（終了した可能性があります）',
  BUSY: '前の要求を処理中です。少し待ってからやり直してください',
  TIMEOUT: 'セッションが時間内に応答しませんでした',
  WRONG_MODE: 'このセッションでは使えません（画面を撮れるのは、窓つき（gui）のセッションだけです）',
  HUNG: 'セッションが応答していません',
  SHOT_FAILED: '画面を取得できませんでした',
  TOO_LARGE: '画像が大きすぎます。maxWidth を下げるか format を jpeg にしてください',
  ERROR: '要求を処理できませんでした',
};
// ctl の相手が返したコードのうち、そのまま渡してよいもの（ほかは ERROR にする）
const PASS_CODES = new Set(['TIMEOUT', 'WRONG_MODE', 'HUNG', 'NO_SESSION', 'BUSY', 'TOO_LARGE']);
const CODE_MAP = { ENCODE_FAILED: 'SHOT_FAILED' }; // 別のコードで返す失敗（ブリッジが画像を作れなかったとき）
// 対象のブリッジが返す入力の警告のうち、閲覧者に返してよいもの: パターン → 固定の文（座標・ウィンドウの大きさ・ノードのパスは、返さない）
const WARNING_TEXTS = [
  [/はウィンドウの外です/, '座標がウィンドウの外です'],
];
const WARNING_OTHER = '入力に注意があります（詳しくは Mac の godra で確かめてください）';

const fail = (code, message, extra) => Object.assign(new Error(message ?? MESSAGES[code] ?? MESSAGES.ERROR), { code, viewerSafe: true, ...(extra ? { extra } : {}) }); // extra: 応答の error に足す項目（ALREADY_RUNNING の session）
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
    if (link.users > 0) return; // 要求の途中（つなぐ前を含む）の接続は、アイドルとして閉じない
    link.usedAt = Date.now();
    link.idle = setTimeout(() => drop(key, link, 'NO_SESSION'), IDLE_LINK_MS);
    link.idle.unref?.();
  };
  // 使っていない（users が 0 で、待っている要求も無い）接続のうち、最後に使ったのが最も古いものを閉じる
  const evictIdle = () => {
    let oldest = null;
    for (const [key, link] of links) {
      if (link.dead || link.users > 0 || link.pending.size > 0) continue;
      if (oldest === null || link.usedAt < oldest.link.usedAt) oldest = { key, link };
    }
    if (oldest) drop(oldest.key, oldest.link, 'NO_SESSION');
  };
  const open = (key, sock) => {
    const conn = net.createConnection(sock);
    conn.setEncoding('utf8');
    const link = { conn, buf: '', nextId: 1, pending: new Map(), dead: false, idle: null, connected: null, abort: null, users: 0, usedAt: Date.now() };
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
          const c = typeof msg.error?.code === 'string' ? msg.error.code : '';
          w.reject(fail(PASS_CODES.has(c) ? c : (Object.hasOwn(CODE_MAP, c) ? CODE_MAP[c] : 'ERROR')));
        }
        touch(key, link);
      }
    });
    links.set(key, link);
    return link;
  };
  return {
    // passive: true は、その要求を「操作」として数えない（--ttl の自動停止を延ばさない。対象の ctl-server が見る）
    // timeoutMs は、接続の確立から応答までを合わせた期限（相手の accept が止まっていても、居座らない）
    async request(key, sock, cmd, args, { timeoutMs, passive = false }) {
      const deadline = Date.now() + timeoutMs;
      let link = links.get(key);
      if (!link || link.dead) {
        if (links.size >= MAX_LINKS) evictIdle(); // 使っていない最も古い接続を閉じて、枠を空ける
        if (links.size >= MAX_LINKS) throw fail('BUSY'); // 全部が使用中のときだけ
        link = open(key, sock);
      }
      link.users++;
      clearTimeout(link.idle);
      try {
        let connectTimer;
        try {
          await Promise.race([link.connected, new Promise((_, reject) => { connectTimer = setTimeout(() => reject(fail('TIMEOUT')), timeoutMs); })]);
        } catch (e) {
          if (e?.code === 'TIMEOUT') drop(key, link, 'TIMEOUT'); // つながらない接続は捨てる（待っているほかの要求も、TIMEOUT で終わる）
          throw e;
        } finally { clearTimeout(connectTimer); }
        if (link.dead) throw fail('NO_SESSION');
        return await new Promise((resolve, reject) => {
          const id = link.nextId++;
          const timer = setTimeout(() => { link.pending.delete(id); reject(fail('TIMEOUT')); drop(key, link, 'TIMEOUT'); }, Math.max(1, deadline - Date.now()));
          link.pending.set(id, { resolve, reject, timer });
          link.conn.write(`${JSON.stringify({ id, cmd, args, ...(passive ? { passive: true } : {}) })}\n`);
        });
      } finally {
        link.users--;
        if (!link.dead) touch(key, link); // 使い終わった接続は、アイドルのタイマーに戻す（応答が来たときの touch は、users が残っていて動かない）
      }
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
// at / hold をフレームにする（時間は 60fps として数える。MAX_WHEN_MS は MAX_WHEN_FRAMES と同じ長さ）
const framesOf = (when) => (when === undefined ? 0 : (when.f ?? Math.ceil((when.ms ?? 0) * 60 / 1000)));
const DRAG_STEPS_DEFAULT = 5; // ブリッジの drag の steps の既定（input_stage.gd）
function pickEvents(args) {
  const { events } = args;
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS) throw fail('USAGE', `events は 1〜${MAX_EVENTS} 件の配列で指定してください`);
  let expanded = 0; // ブリッジが積むイベントの数の見積もり（多めに数える）
  const picked = events.map((e, i) => {
    if (typeof e !== 'object' || e === null || !INPUT_KINDS.has(e.kind)) throw fail('USAGE', `events[${i}] の kind は click / drag / key のどれかです`);
    let n;
    try { n = normalizeEvent(e, 'events'); } catch { throw fail('USAGE', `events[${i}] の値が不正です`); }
    checkWhen(n.at, `events[${i}] の at`);
    checkWhen(n.hold, `events[${i}] の hold`);
    const steps = n.kind === 'drag' ? (n.steps ?? DRAG_STEPS_DEFAULT) : 0;
    if (steps > MAX_DRAG_STEPS) throw fail('USAGE', `events[${i}] の steps が大きすぎます（${MAX_DRAG_STEPS} まで）`);
    // at + steps + hold が、押しっぱなし（と、開始の遅れ）の長さ。個別の上限を足し合わせても、MAX_WHEN_FRAMES に収める
    if (framesOf(n.at) + steps + framesOf(n.hold) > MAX_WHEN_FRAMES) throw fail('USAGE', `events[${i}] の at・steps・hold の合計が長すぎます（${MAX_WHEN_FRAMES} フレームまで）`);
    expanded += n.kind === 'drag' ? steps + 3 : 4;
    return n;
  });
  if (expanded > MAX_EXPANDED_EVENTS) throw fail('USAGE', `1 回の input で積めるイベントが多すぎます（展開後で ${MAX_EXPANDED_EVENTS} 個まで）`);
  return picked;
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
// 対象のブリッジが返した警告は、そのまま返さない（ノードのパス・座標・ウィンドウの大きさが入る）。既知の型に当たるものだけ固定の文にして、重複は 1 つにまとめる
function warningTexts(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const w of list.slice(0, 32)) {
    const text = typeof w === 'string' ? w : '';
    out.add(WARNING_TEXTS.find(([re]) => re.test(text))?.[1] ?? WARNING_OTHER);
  }
  return [...out].slice(0, 8);
}
function inputResult(r) {
  const out = { queued: num(r?.queued) ?? 0, frozen: r?.frozen === true };
  if (num(r?.span) !== undefined) out.span = r.span;
  out.warnings = warningTexts(r?.warnings);
  return out;
}

// ---- 登録したプロジェクトの起動 ----

// godra start --gui --realtime --no-exec --json を、子プロセス（execFile。シェルなし）で 1 回呼ぶ。cwd は登録したパス（realpath）。成功したら、セッションの id を返す。
// 失敗（終了コードが 0 でない・期限・出力が読めない・起動できない）は、どれも固定の START_FAILED（Godot の出力・パス・内部のエラー文字列は、返さない・残さない）。
// 期限を過ぎたら、子を SIGKILL する（execFile の timeout）。track(child) は、実行中の子を呼び出し元に知らせる（supervisor の終了で回収する）。終わったら track(null)。
export function launchProject(dir, { timeoutMs = RUN_TIMEOUT_MS, track } = {}) {
  const env = { ...process.env };
  for (const k of START_ENV_DROP) delete env[k];
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = execFile(process.execPath, [GODRA_BIN, ...START_ARGS], { cwd: dir, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true }, (err, stdout) => {
        track?.(null);
        if (err) { reject(fail('START_FAILED')); return; }
        let id;
        try {
          const msg = JSON.parse(String(stdout).trim().split('\n').at(-1));
          id = msg?.ok === true ? msg.result?.id : undefined;
        } catch { /* 読めない */ }
        if (typeof id !== 'string' || !ID_RE.test(id)) { reject(fail('START_FAILED')); return; }
        resolve(id);
      });
    } catch { reject(fail('START_FAILED')); return; }
    child.stdin?.end();
    track?.(child);
  });
}

// ---- 閲覧者の管理 ----

export function createViewers(ctx) {
  const { p, remote } = ctx;
  const control = !!remote.viewer?.control;
  const max = remote.viewer?.max ?? 2;
  // 登録したプロジェクト（名前 → realpath）。Map で引く（__proto__ や constructor を名前に渡されても、プロトタイプには届かない）。パスは、ここから外へ出さない
  const runs = new Map();
  for (const r of Array.isArray(remote.viewer?.run) ? remote.viewer.run : []) {
    if (r && typeof r.name === 'string' && typeof r.dir === 'string' && runs.size < 16) runs.set(r.name, r.dir);
  }
  const maxRun = remote.viewer?.maxRun ?? DEFAULT_MAX_RUN;
  const features = featuresOf({ runCount: runs.size, control });
  const started = new Set(); // viewer から起動したセッションの id（動いている間だけ数える）
  let launching = false; // godra start の実行中（同時に走る起動は 1 件）
  let launchChild = null; // 実行中の godra start（supervisor の終了で回収する）
  let closed = false;
  const viewers = new Set(); // 認証が通って、受け入れた接続
  const ctl = createCtlClients();
  const shotBusy = new Set(); // shot の実行中のセッション（同じセッションへの shot は 1 件ずつ。積まない）
  let inFlight = 0;
  let listCache = { at: 0, rows: [] };
  const branches = new Map(); // プロジェクトのパス → { at, branch }
  const branchJobs = new Map(); // プロジェクトのパス → 実行中の git（同じものは重ねない）
  let listJob = null; // 実行中の一覧づくり（同時に来た sessions は、同じものを待つ）

  // ブランチ名だけを、git の非同期の呼び出しで取る（イベントループを止めない）。detached HEAD・git の外・失敗・時間切れは null
  const fetchBranch = (dir) => {
    const hit = branchJobs.get(dir);
    if (hit) return hit;
    if (branchJobs.size >= BRANCH_MAX_JOBS) return null;
    const job = new Promise((resolve) => {
      execFile('git', ['-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD'], { timeout: BRANCH_TIMEOUT_MS, maxBuffer: 4096, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout) => {
        const branch = err ? null : clip(String(stdout).trim(), 128) || null;
        if (branches.size >= 64) branches.clear();
        branches.set(dir, { at: Date.now(), branch });
        branchJobs.delete(dir);
        resolve();
      });
    });
    branchJobs.set(dir, job);
    return job;
  };
  // 手元の値（古くてもよい。無ければ null）。10 秒より古い・無いときは、取り直しを始める。始めた git の Promise があれば、2 つめに返す
  const branchOf = (dir) => {
    if (typeof dir !== 'string' || dir === '') return { branch: null, job: null };
    const hit = branches.get(dir);
    if (hit && Date.now() - hit.at < BRANCH_CACHE_MS) return { branch: hit.branch, job: null };
    return { branch: hit?.branch ?? null, job: fetchBranch(dir), known: !!hit };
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
  const buildRows = async () => {
    const live = liveSessions();
    // ブランチは、初めて取るものだけ、短い間（BRANCH_WAIT_MS）待つ。古い値があるものは、その値を返して、裏で取り直す（遅い git で、一覧を止めない）
    const jobs = live.map((s) => branchOf(s.project)).filter((b) => b.job && !b.known).map((b) => b.job);
    if (jobs.length > 0) {
      let timer;
      await Promise.race([Promise.all(jobs), new Promise((r) => { timer = setTimeout(r, BRANCH_WAIT_MS); })]);
      clearTimeout(timer);
    }
    // プロジェクトの絶対パス（ユーザー名が入る）は返さない
    return live.map((s) => ({
      id: s.id, name: clip(s.name, 64) ?? s.id, mode: s.mode, status: clip(s.status, 32) ?? 'unknown', startedAt: clip(s.startedAt, 40),
      branch: branches.get(s.project)?.branch ?? null,
      shot: s.mode === 'gui',
      input: control && s.status === 'ready',
    }));
  };
  const sessionRows = async () => {
    if (Date.now() - listCache.at < SESSIONS_CACHE_MS) return listCache.rows;
    listJob ??= buildRows().then((rows) => { listCache = { at: Date.now(), rows }; return rows; }).finally(() => { listJob = null; });
    return listJob;
  };

  // 登録したプロジェクトで動いているセッション（無ければ null）。パスの一致と、godra start の重複判定と同じ id の一致の、どちらかで見る
  const runningOf = (dir, live) => {
    let pid = null;
    try { pid = projectId(dir); } catch { /* フォルダが消えた */ }
    return live.find((s) => s.project === dir || s.id === pid) ?? null;
  };
  const pruneStarted = () => {
    for (const id of [...started]) {
      const s = readSession(id);
      if (!s || s.id !== id || !isAlive(s.pid)) started.delete(id);
    }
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
      return { sessions: await sessionRows() };
    },
    async shot(args, ws) {
      const { s, sock } = targetOf(args.session);
      if (s.mode !== 'gui') throw fail('WRONG_MODE');
      const maxWidth = pickWidth(args.maxWidth);
      const format = pickFormat(args.format);
      const quality = pickQuality(args.quality);
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) throw fail('BUSY');
      if ((ws.godraShots ?? 0) >= MAX_SHOTS_PER_VIEWER) throw fail('BUSY'); // 1 人が並列に撮らせて、送信バッファに画像を積み上げない
      if (shotBusy.has(s.id)) throw fail('BUSY'); // 実行中は、積まずに断る
      shotBusy.add(s.id);
      ws.godraShots = (ws.godraShots ?? 0) + 1;
      try {
        // 画像は保存せず、応答で受ける（inline）。閲覧は「操作」ではないので、対象の --ttl の自動停止を延ばさない（passive）
        const r = await call(`${s.id}:shot`, sock, 'shot', { inline: true, format, quality, maxWidth, timeoutMs: SHOT_TIMEOUT_MS - 1500 }, { timeoutMs: SHOT_TIMEOUT_MS, passive: true });
        return shotResult(r);
      } finally {
        shotBusy.delete(s.id);
        ws.godraShots--;
      }
    },
    // 登録したプロジェクトの一覧と、動いているか。登録が無ければ空（run は、起動できるサーバーかどうか）
    async projects() {
      const live = runs.size > 0 ? liveSessions() : [];
      return {
        projects: [...runs].map(([name, dir]) => { const s = runningOf(dir, live); return { name, running: s !== null, session: s ? s.id : null }; }),
        run: control && runs.size > 0,
      };
    },
    async run(args, ws) {
      if (!control) throw fail('READ_ONLY');
      const keys = Object.keys(args);
      if (keys.length !== 1 || keys[0] !== 'project') throw fail('USAGE', '引数は project（登録した名前）だけです');
      const name = args.project;
      if (typeof name !== 'string' || name.length < 1 || name.length > 64) throw fail('USAGE', 'project は、登録した名前（文字列）で指定してください');
      const dir = runs.get(name);
      if (dir === undefined) throw fail('NO_PROJECT');
      if (closed || launching) throw fail('BUSY');
      const now = Date.now();
      if (ws.godraLastRun !== undefined && now - ws.godraLastRun < RUN_MIN_INTERVAL_MS) throw fail('BUSY'); // 連打
      ws.godraLastRun = now;
      const running = runningOf(dir, liveSessions());
      if (running) throw fail('ALREADY_RUNNING', undefined, { session: running.id });
      pruneStarted();
      if (started.size >= maxRun) throw fail('BUSY');
      launching = true;
      try {
        const id = await launchProject(dir, { track: (c) => { launchChild = c; } });
        started.add(id);
        appendSupervisorLog(ctx, `${new Date().toISOString()} viewer: run ${name} を起動しました（${id}）\n`); // 名前と id だけ（パスは残さない）
        return { session: id, name };
      } catch (e) {
        appendSupervisorLog(ctx, `${new Date().toISOString()} viewer: run ${name} の起動に失敗しました\n`);
        throw e;
      } finally {
        launching = false;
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

  // 送る。送ったあと、読まない相手の送信バッファが、ハード上限を超えていたら切る（応答は、小さくても、積み上がる）
  const send = (ws, obj) => {
    if (ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(obj)); } catch { /* 閉じかけ */ }
    if (ws.bufferedAmount > HARD_BUFFERED_BYTES) ws.terminate();
  };

  const onMessage = async (ws, data, isBinary) => {
    if (ws.bufferedAmount > HARD_BUFFERED_BYTES) { ws.terminate(); return; } // 読まないまま要求だけ送ってくる相手。切る
    let m;
    try { m = isBinary ? null : JSON.parse(data.toString()); } catch { m = null; }
    if (typeof m !== 'object' || m === null || Array.isArray(m)) { send(ws, { id: null, ok: false, error: { code: 'USAGE', message: MESSAGES.USAGE } }); return; }
    const id = (Number.isSafeInteger(m.id)) || (typeof m.id === 'string' && m.id.length <= 64) ? m.id : null;
    const reply = (error) => send(ws, { id, ok: false, error: { code: error.code, message: error.message, ...(error.extra ?? {}) } });
    // 送信が溜まっているあいだは、新しい要求は（sessions も input も）断る。BUSY の応答は小さいので、送る
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES || ws.godraInFlight >= MAX_IN_FLIGHT_PER_VIEWER) { reply(fail('BUSY')); return; }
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
    features,
    get runCount() { return runs.size; },
    // 認証が通った接続を受け入れる（welcome を返す）。上限なら、welcome のあとに viewer_busy で閉じる
    accept(ws, welcomeProof) {
      ws.send(viewerWelcomeMessage(welcomeProof, features), () => {});
      if (viewers.size >= max) { closeWith(ws, CLOSE_VIEWER_BUSY); return false; }
      viewers.add(ws);
      ws.alive = true;
      ws.godraInFlight = 0;
      ws.godraShots = 0;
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
      closed = true;
      try { launchChild?.kill('SIGKILL'); } catch { /* 既に終わった */ } // 起動の途中の godra start を残さない（起動済みのセッションは、独立なので残す）
      ctl.close();
      for (const ws of viewers) { try { ws.terminate(); } catch { /* 無視 */ } }
      viewers.clear();
    },
    // テストと診断のために、ほかのセッションへ張っている ctl の接続の数
    get links() { return ctl.size; },
  };
}
