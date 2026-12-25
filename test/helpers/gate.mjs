// テストの安全弁（機械全体で共有する同時実行の枠・負荷待ち・待ち時間の自動調整）。
//
// テストは GODRA_HOME を一時フォルダにするので、担当やプロジェクトどうしで同時実行数を調整できない（製品側の上限 GODRA_MAX_SESSIONS は、
// 同じ GODRA_HOME の中だけ）。負荷平均が 100 を超えると、時間に依存する待ち（起動待ち・凍結中のタイマー・sample によるスタック取得）が落ちる。
// そこで、テストファイルの先頭で `await acquireGate()` を呼び、次の 2 つを通ってから始める。
//
//  1. 枠: os.tmpdir() 配下の固定フォルダ（godra-test-gate-<uid>、0700）に、枠ファイル（slot-N）を置く。link / wx で原子的に取る。
//     持ち主の pid が死んでいる枠（SIGKILL など）は回収する。pid の使い回しに備えて、持ち主の開始時刻（ps の lstart）も記録して見比べる。
//  2. 負荷: 1 分の負荷平均がしきい値を超えている間、または空きメモリが少ない間は、期限つきで待つ。
//
// どちらも期限つきで、超えたら警告して進む（永久に待たない）。解放は、after・process の exit・SIGINT/SIGTERM/SIGHUP で必ず行う。
//
// 環境変数（期間は parseDuration の書式。数字だけなら秒）:
//   GODRA_TEST_GATE=0            枠・負荷待ち・scaled() をすべて無効にする
//   GODRA_TEST_SLOTS=N           枠の数（既定: CPU 数の半分、最低 1）
//   GODRA_TEST_GATE_WAIT=20m     枠を待つ期限（既定 20 分）
//   GODRA_TEST_MAX_LOAD=N        1 分の負荷平均のしきい値（既定: CPU 数 × 1.5）
//   GODRA_TEST_LOAD_WAIT=10m     負荷・メモリを待つ期限（既定 10 分）
//   GODRA_TEST_MIN_FREE_MEM=10%  空きメモリの下限（`10%` は総量に対する割合、`2G` などはバイト数。`0` で見ない。既定 10%）
//   GODRA_TEST_SCALE=N           scaled() の係数を固定する（1 なら何も延ばさない）
//   GODRA_TEST_GATE_DIR=path     枠のフォルダ（既定: <tmpdir>/godra-test-gate-<uid>。テスト用）
//   GODRA_TEST_GATE_STATS=file   待った回数・時間を 1 行ずつ追記するファイル（scripts/test.mjs が集計する）
//   GODRA_TEST_GATE_LINGER=5s    after のあと、枠を放すまでの猶予（ほかの after の後始末が終わるのを待つ。既定 5 秒）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { after } from 'node:test';
import { parseDuration } from '../../src/core/time.js';
import { parseByteSize } from '../../src/core/bytes.js';
import { linkNoReplace, readJson, writeFileExclusive, writeTemp } from '../../src/core/fsutil.js';

const MIN = 60_000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cpuCount = () => Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : 'u');
const warn = (msg) => { try { process.stderr.write(`[godra-test-gate] ${msg}\n`); } catch { /* 出せなければ黙る */ } };

// ---- 設定 ----

const dur = (v, fallback, name) => {
  if (v === undefined || v === '') return fallback;
  try { return parseDuration(v, name); } catch { warn(`${name}=${v} が読めないので、既定を使います`); return fallback; }
};
const numOf = (v, fallback) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : fallback; };

// 空きメモリの下限の書き方。'10%' → { ratio: 0.1 }、'2G' → { bytes }、'0' → null（見ない）。読めなければ既定
export function parseMinFree(v, fallback = { ratio: 0.1 }) {
  if (v === undefined || v === '') return fallback;
  const s = String(v).trim();
  if (s === '0') return null;
  const pct = /^(\d+(?:\.\d+)?)%$/.exec(s);
  if (pct) return Number(pct[1]) > 0 ? { ratio: Number(pct[1]) / 100 } : null;
  const bytes = parseByteSize(s);
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) { warn(`GODRA_TEST_MIN_FREE_MEM=${v} が読めないので、既定を使います`); return fallback; }
  return bytes > 0 ? { bytes } : null;
}

export function gateConfig(env = process.env, cpus = cpuCount()) {
  return {
    enabled: env.GODRA_TEST_GATE !== '0',
    dir: env.GODRA_TEST_GATE_DIR || path.join(os.tmpdir(), `godra-test-gate-${uid()}`),
    slots: Math.max(1, Math.floor(numOf(env.GODRA_TEST_SLOTS, Math.max(1, Math.floor(cpus / 2))))),
    waitMs: dur(env.GODRA_TEST_GATE_WAIT, 20 * MIN, 'GODRA_TEST_GATE_WAIT'),
    maxLoad: numOf(env.GODRA_TEST_MAX_LOAD, cpus * 1.5),
    loadWaitMs: dur(env.GODRA_TEST_LOAD_WAIT, 10 * MIN, 'GODRA_TEST_LOAD_WAIT'),
    minFree: parseMinFree(env.GODRA_TEST_MIN_FREE_MEM),
    lingerMs: dur(env.GODRA_TEST_GATE_LINGER, 5000, 'GODRA_TEST_GATE_LINGER'),
    statsFile: env.GODRA_TEST_GATE_STATS || null,
    pollMs: 500,
    loadPollMs: 5000,
  };
}

// ---- 負荷・メモリ ----

export const loadNow = () => os.loadavg()[0];

// 空きメモリ { free, total }（バイト）。分からなければ null（その場合は、メモリでは待たない）。
// macOS の os.freemem() は、キャッシュに使われているページを「使用中」に数えて、実態より少なく出る。vm_stat の free + inactive + speculative で見る
export function freeMemory() {
  const total = os.totalmem();
  try {
    if (process.platform === 'darwin') {
      const text = execFileSync('vm_stat', { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
      const size = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
      const pages = (name) => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(text)?.[1]);
      const n = pages('free') + pages('inactive') + pages('speculative');
      if (!Number.isFinite(size) || !Number.isFinite(n) || size <= 0) return null;
      return { free: Math.min(total, n * size), total };
    }
    if (process.platform === 'linux') {
      const kb = Number(/^MemAvailable:\s+(\d+)\s*kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'))?.[1]);
      if (!Number.isFinite(kb)) return null;
      return { free: Math.min(total, kb * 1024), total };
    }
    return { free: os.freemem(), total };
  } catch {
    return null; // 読めないときに、誤って待ち続けない
  }
}

// 待ち時間にかける負荷係数: max(1, 1 分の負荷平均 / CPU 数)、上限 4
export function loadFactor({ load = loadNow(), cpus = cpuCount(), max = 4 } = {}) {
  return Math.min(max, Math.max(1, load / cpus));
}

// テストの待ち（固定の ms）に負荷係数を掛ける。平常時は 1 倍。GODRA_TEST_GATE=0 では何もしない。GODRA_TEST_SCALE=N で固定できる
export function scaled(ms, env = process.env) {
  if (!Number.isFinite(ms) || ms <= 0 || env.GODRA_TEST_GATE === '0') return ms;
  const fixed = Number(env.GODRA_TEST_SCALE);
  const factor = env.GODRA_TEST_SCALE !== undefined && env.GODRA_TEST_SCALE !== '' && Number.isFinite(fixed) && fixed > 0 ? fixed : loadFactor();
  return Math.round(ms * factor);
}

const pct = (r) => `${Math.round(r * 100)}%`;

// 負荷平均が maxLoad を超えている間、または空きメモリが minFree を下回る間、期限（waitMs）まで待つ。超えたら警告して返る（timedOut: true）。
// load / free / sleep / now は、テストのために差し替えられる。
export async function waitForLoad({
  maxLoad, minFree = null, waitMs, pollMs = 5000,
  load = loadNow, free = freeMemory, sleep = defaultSleep, now = Date.now, log = warn,
} = {}) {
  const t0 = now();
  let waited = false;
  for (;;) {
    const reasons = [];
    const l = load();
    if (Number.isFinite(maxLoad) && l > maxLoad) reasons.push(`負荷平均 ${l.toFixed(1)} が上限 ${maxLoad.toFixed(1)} を超えています`);
    if (minFree) {
      const m = free();
      if (m && m.total > 0) {
        const need = minFree.ratio !== undefined ? m.total * minFree.ratio : minFree.bytes;
        if (m.free < need) reasons.push(`空きメモリ ${pct(m.free / m.total)} が下限 ${minFree.ratio !== undefined ? pct(minFree.ratio) : `${Math.round(minFree.bytes / 2 ** 20)}MiB`} を下回っています`);
      }
    }
    if (!reasons.length) return { waited, waitedMs: now() - t0, timedOut: false };
    const spent = now() - t0;
    if (!waited) log(`${reasons.join('、')}。下がるまで待ちます（最長 ${Math.round(waitMs / 1000)} 秒）`);
    waited = true;
    if (spent >= waitMs) {
      log(`${Math.round(spent / 1000)} 秒待っても下がらないので、そのまま進みます（${reasons.join('、')}）`);
      return { waited, waitedMs: spent, timedOut: true };
    }
    await sleep(Math.min(pollMs, waitMs - spent));
  }
}

// ---- 枠 ----

const LOCK_STALE_MS = 15_000; // 回収のロックを持ったまま死んだ者の残したロックは、これを過ぎたら外す
const BROKEN_STALE_MS = 10_000; // 中身が読めない枠（作っている途中・壊れ）は、これを過ぎたら死んだものとみなす
const TMP_STALE_MS = 3_600_000;
const ALIVE_CACHE_MS = 30_000;

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// プロセスの開始時刻（ps の lstart）。pid の使い回しの見分けに使う。取れなければ null（その場合は pid の生死だけで見る）
export function procStart(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch { return null; }
}

function ensureGateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} はフォルダではありません`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} は別のユーザーのものです`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

const slotFile = (dir, i) => path.join(dir, `slot-${i}`);

// 持ち主が死んでいるか。alive / startOf は差し替えられる。生きている持ち主の確認は、一定時間キャッシュする（ps を打ち続けない）
function makeDeadCheck({ alive = pidAlive, startOf = procStart, now = Date.now }) {
  const okUntil = new Map();
  return (owner, file) => {
    if (!owner || typeof owner.pid !== 'number') {
      // 中身が読めない。作っている途中かもしれないので、古くなってから回収する
      try { return now() - fs.statSync(file).mtimeMs > BROKEN_STALE_MS; } catch { return false; }
    }
    if (!alive(owner.pid)) return true;
    if (!owner.start) return false;
    const key = `${owner.pid}:${owner.token}`;
    if ((okUntil.get(key) ?? 0) > now()) return false;
    const cur = startOf(owner.pid);
    if (cur !== null && cur !== owner.start) return true; // pid が使い回されている
    okUntil.set(key, now() + ALIVE_CACHE_MS);
    return false;
  };
}

// 死んだ持ち主の枠を回収する。回収どうしは mkdir のロックで直列にして、ロックの中で読み直す
// （読み直してから消すまでの間に、その枠を誰かが新しく取ることはない: 枠は消えるまで link できず、消せるのはロックを持つ回収者だけ）。
// 戻り値: 回収したら true
function reap(dir, i, seen, isDead) {
  const lock = path.join(dir, 'reap.lock');
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmdirSync(lock); } catch { /* 消えていれば、それでよい */ }
    return false; // 今回は譲る。次のポーリングでやり直す
  }
  try {
    const file = slotFile(dir, i);
    const cur = readJson(file);
    const same = (cur?.token ?? null) === (seen?.token ?? null);
    if (!fs.existsSync(file) || !same || !isDead(cur, file)) return false;
    fs.rmSync(file, { force: true });
    return true;
  } finally {
    try { fs.rmdirSync(lock); } catch { /* 無ければよい */ }
  }
}

function sweepTmp(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.tmp')) continue;
      const f = path.join(dir, name);
      try { if (Date.now() - fs.statSync(f).mtimeMs > TMP_STALE_MS) fs.rmSync(f, { force: true }); } catch { /* 他の者が消した */ }
    }
  } catch { /* 読めなければ、掃除しない */ }
}

// 枠を 1 つ取る。waitMs を超えたら、警告して枠なしで返る（timedOut: true、release は何もしない）。
// 戻り値: { slot, release(), waited, waitedMs, timedOut }
export async function acquireSlot({
  dir, slots = 1, waitMs = 20 * MIN, pollMs = 500, noticeMs = 5000, onWait = null,
  sleep = defaultSleep, now = Date.now, alive = pidAlive, startOf = procStart, log = warn, random = Math.random,
} = {}) {
  const t0 = now();
  const none = (extra = {}) => ({ slot: null, release() {}, waited: false, waitedMs: 0, timedOut: false, ...extra });
  try { ensureGateDir(dir); } catch (e) {
    log(`枠のフォルダが使えないので、枠なしで進みます（${e.message}）`);
    return none({ error: e.message });
  }
  sweepTmp(dir);
  const token = crypto.randomBytes(8).toString('hex');
  const me = { v: 1, pid: process.pid, start: startOf(process.pid), token, argv1: process.argv[1] ?? null, since: new Date().toISOString() };
  const body = JSON.stringify(me);
  const isDead = makeDeadCheck({ alive, startOf, now });
  let waited = false;
  let noticed = false;

  const take = (i, tmp) => {
    const file = slotFile(dir, i);
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = linkNoReplace(tmp, file);
      if (r === 'linked') return true;
      if (r === 'unsupported') {
        try { writeFileExclusive(file, body, { mode: 0o600 }); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      // 先に取られている。持ち主が死んでいれば回収して、もう一度（1 回だけ）
      const owner = readJson(file);
      if (attempt === 0 && isDead(owner, file) && reap(dir, i, owner, isDead)) continue;
      return false;
    }
    return false;
  };

  const handle = (i) => {
    let released = false;
    return {
      slot: i, waited, waitedMs: now() - t0, timedOut: false, token,
      release() {
        if (released) return;
        released = true;
        const f = slotFile(dir, i);
        try { if (readJson(f)?.token === token) fs.rmSync(f, { force: true }); } catch { /* 無ければよい */ }
      },
    };
  };

  for (;;) {
    const tmp = writeTemp(path.join(dir, 'claim'), body, { mode: 0o600, tag: 'g-' });
    try {
      for (let i = 0; i < slots; i++) if (take(i, tmp)) return handle(i);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    const spent = now() - t0;
    if (spent >= waitMs) {
      log(`枠（${slots} 個）が ${Math.round(spent / 1000)} 秒空かなかったので、枠なしで進みます`);
      return none({ waited: true, waitedMs: spent, timedOut: true });
    }
    waited = true;
    if (onWait) onWait(spent); // 取れなかった回ごとに呼ぶ（テストが、待ち始めを知るため）
    if (!noticed && spent >= noticeMs) { noticed = true; log(`枠（${slots} 個）が空くのを待っています（最長 ${Math.round(waitMs / 1000)} 秒）: ${process.argv[1] ?? ''}`); }
    await sleep(Math.min(Math.round(pollMs * (1 + random() * 0.5)), waitMs - spent));
  }
}

// ---- 解放（exit・シグナル）と、各テストファイルの入口 ----

const held = new Set();
const releaseAll = () => { for (const h of [...held]) { h.release(); held.delete(h); } };
let installed = false;
function installExitHooks() {
  if (installed) return;
  installed = true;
  process.on('exit', releaseAll);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const onSignal = () => {
      releaseAll();
      if (process.listenerCount(sig) > 1) return; // ほかに受ける者がいれば、その者に任せる
      process.removeListener(sig, onSignal);
      process.kill(process.pid, sig); // 既定の動作（終了）に戻す
    };
    process.on(sig, onSignal);
  }
}

// 枠を取り、負荷・メモリが落ち着くまで待つ。テストファイルの先頭で `await acquireGate();`。
// after と process の exit で枠を放す（after は FIFO なので、ほかの after の後始末が終わるのを猶予のぶん待ってから放す）。
// opts は gateConfig() の値を上書きできる。opts.hooks === false なら after を登録しない（テストの中から呼ぶとき）
export async function acquireGate(opts = {}) {
  const cfg = { ...gateConfig(), ...opts };
  const stats = { file: process.argv[1] ?? null, gateWaited: false, gateWaitMs: 0, gateTimedOut: false, loadWaited: false, loadWaitMs: 0, loadTimedOut: false };
  if (!cfg.enabled) return { release() {}, stats, enabled: false };
  installExitHooks();
  const slot = await acquireSlot({ dir: cfg.dir, slots: cfg.slots, waitMs: cfg.waitMs, pollMs: cfg.pollMs, ...(opts.slotOpts ?? {}) });
  held.add(slot);
  Object.assign(stats, { gateWaited: slot.waited, gateWaitMs: slot.waitedMs, gateTimedOut: slot.timedOut });
  const load = await waitForLoad({ maxLoad: cfg.maxLoad, minFree: cfg.minFree, waitMs: cfg.loadWaitMs, pollMs: cfg.loadPollMs, ...(opts.loadOpts ?? {}) });
  Object.assign(stats, { loadWaited: load.waited, loadWaitMs: load.waitedMs, loadTimedOut: load.timedOut });
  if (cfg.statsFile) { try { fs.appendFileSync(cfg.statsFile, `${JSON.stringify(stats)}\n`); } catch { /* 集計できなくても、テストは進める */ } }
  const release = () => { slot.release(); held.delete(slot); };
  if (opts.hooks !== false) {
    after(() => { setTimeout(release, cfg.lingerMs).unref(); }); // プロセスが先に終われば、exit で放される
  }
  return { release, stats, enabled: true, slot: slot.slot };
}
