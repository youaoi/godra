// GUI の貸出（lease）。同時に GODRA_MAX_GUI 個まで（既定 1）。docs/design.md §6.1
// 貸出は slot ごとに 1 ファイル（slot 0 は lease.json、それ以降は lease-<n>.json）。slot はウィンドウの置き場所も決める。
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { stateDir, sessionDir } from './paths.js';
import { isAlive, readSession, stopSession } from './session.js';
import { parseDuration, sleep, sleepSync } from './time.js';
import { duration } from '../cli/format.js';
import { intOf, setting } from './config.js';
import { linkNoReplace, readJson, writeJsonAtomic, writeTemp } from './fsutil.js';

const dir = () => path.join(stateDir(), 'gui');
const leaseFile = (slot = 0) => path.join(dir(), slot ? `lease-${slot}.json` : 'lease.json');
const LEASE_RE = /^lease(?:-(\d+))?\.json$/;
const queueFile = () => path.join(dir(), 'queue.json');
const scenariosFile = () => path.join(stateDir(), 'scenarios.json');

export function config() {
  const dur = (key) => parseDuration(setting(key), key);
  return {
    defaultExpectMs: dur('gui.defaultExpect'),
    minExpectMs: dur('gui.minExpect'),
    maxExpectMs: dur('gui.maxExpect'),
    grace: Number(setting('gui.grace')),
  };
}

export const maxGui = () => intOf(setting('gui.max'), 'GODRA_MAX_GUI', { min: 1, max: 16 });

export function checkGrace(g) {
  if (!Number.isFinite(g) || g < 1.0 || g > 3.0) {
    throw new GodraError('USAGE', `--grace は 1.0〜3.0 の範囲で指定してください（指定: ${g}）`, { exit: EXIT.USAGE });
  }
  return g;
}

// --- ファイルロック（短い読み書きの間だけ）。先頭に持ち主の PID を書き（"<pid>:<乱数>"）、死んでいれば奪う。
// 手放すとき・奪うときは、中身が自分の（見た）ものと同じときだけ消す（他のプロセスが奪って取り直したロックを消さない。session.js の withFileLock と同じ流儀）
const tryCreateLock = (lock, mine) => {
  const tmp = writeTemp(lock, mine, { mode: 0o600 });
  try {
    const res = linkNoReplace(tmp, lock); // 中身が入った状態で現れる
    if (res === 'linked') return true;
    if (res === 'exists') return false;
    // ハードリンクが使えないファイルシステム: wx で作る（書き終えるまでは、空のロックに見える。読む側は 2 秒まで待つ）
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
    try { fs.writeSync(fd, mine); } finally { fs.closeSync(fd); }
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
};

// 中身が expected のときだけ消す
const removeLockIf = (lock, expected) => {
  try { if (fs.readFileSync(lock, 'utf8') === expected) fs.rmSync(lock, { force: true }); } catch { /* 消えた・奪われた */ }
};

export function withLock(fn) {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const lock = path.join(dir(), 'lock');
  const mine = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  const t0 = Date.now();
  while (!tryCreateLock(lock, mine)) {
    let text = null;
    try { text = fs.readFileSync(lock, 'utf8'); } catch { /* 消えた */ }
    const holder = Number.parseInt(text ?? '', 10) || null;
    let age = 0;
    try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { /* 消えた */ }
    // 持ち主が分からない（空・壊れた）ロックは 2 秒で、PID が使い回されて長く残るものは 30 秒で、取り直す
    if ((holder && (!isAlive(holder) || age > 30_000)) || (!holder && age > 2000)) {
      removeLockIf(lock, text ?? ''); // 消す直前にもう一度読み、見たときと同じ中身のときだけ消す
      continue;
    }
    if (Date.now() - t0 > 8000) throw new GodraError('LOCK', 'GUI の貸出ロックを取れませんでした', { exit: EXIT.CONFLICT });
    sleepSync(25);
  }
  try {
    return fn();
  } finally {
    removeLockIf(lock, mine); // 取り直された（奪われた）ロックは消さない
  }
}

const writeJson = (f, v) => writeJsonAtomic(f, v); // 権限は既定のまま（貸出の状態だけ）

export const SCENARIO_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;
export function checkScenario(name) {
  if (name !== undefined && !SCENARIO_RE.test(name)) {
    throw new GodraError('USAGE', `--scenario の名前が使えません: ${JSON.stringify(name)}`, { exit: EXIT.USAGE, hint: '英数字で始まり、英数字と . _ - 空白だけ、64 文字まで' });
  }
}
export const scenarios = () => Object.assign(Object.create(null), readJson(scenariosFile(), {}));

export function recordScenario(name, ms) {
  if (!name || !(ms > 0)) return;
  const all = scenarios();
  all[name] = { last_ms: Math.round(ms), runs: (all[name]?.runs ?? 0) + 1, updated: new Date().toISOString() };
  writeJson(scenariosFile(), { ...all });
}

// 想定時間 = 申告と実績の大きいほう（どちらも無ければ既定値）。下限・上限で丸める。
export function computeExpect({ scenario, declaredMs }) {
  const c = config();
  const basis = scenario ? scenarios()[scenario]?.last_ms ?? null : null;
  const raw = Math.max(declaredMs ?? 0, basis ?? 0) || c.defaultExpectMs;
  return { declaredMs: declaredMs ?? null, basisMs: basis, expectedMs: Math.min(c.maxExpectMs, Math.max(c.minExpectMs, raw)) };
}

// すべての貸出（死んだ持ち主のものも含む）を slot の順で返す
function readLeases() {
  let names = [];
  try { names = fs.readdirSync(dir()); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = LEASE_RE.exec(n);
    if (!m) continue;
    const l = readJson(path.join(dir(), n), null);
    if (l) out.push({ ...l, slot: Number(m[1] ?? 0) });
  }
  return out.sort((a, b) => a.slot - b.slot);
}

const soonest = (ls) => [...ls].sort((a, b) => a.stealableAt - b.stealableAt)[0];
const leaseOf = (id) => readLeases().find((l) => l.holder === id);

const holderAlive = (l) => {
  const s = readSession(l.holder);
  if (s && isAlive(s.pid) && s.mode === 'gui') return true; // headless に作り直された貸出は、居座らせない
  // 起動の途中は、借りた CLI が生きている間だけ有効（CLI が死んだら即座に空く）
  return !!(l.pending && l.cliPid && isAlive(l.cliPid) && Date.now() - l.startedAt < 8 * 60_000);
};

function liveQueue() {
  return readJson(queueFile(), []).filter((w) => isAlive(w.pid) && (!w.until || w.until > Date.now())).sort((a, b) => a.since - b.since);
}

function busyError(l, name) {
  if (!l) {
    // 空いた直後だが、先に待っている人がいる
    return new GodraError('GUI_BUSY', '先に GUI を待っているプロセスがいます', { exit: EXIT.CONFLICT, hint: 'godra gui ls／--wait で待てます' });
  }
  const elapsed = Date.now() - l.startedAt;
  const wait = Math.max(0, l.stealableAt - Date.now());
  const basis = `申告 ${l.declaredMs != null ? duration(l.declaredMs) : '—'}・実績 ${l.basisMs != null ? duration(l.basisMs) : '—'}`;
  return new GodraError('GUI_BUSY', `${l.name} が ${l.scenario ? `'${l.scenario}'` : '(シナリオ名なし)'} で GUI を使用中です`, {
    exit: EXIT.CONFLICT,
    hint: `経過 ${duration(elapsed)}／想定 ${duration(l.expectedMs)}（${basis}）／奪えるのは ${duration(l.stealableAt - l.startedAt)} 以降（あと ${duration(wait)}）\n  待つ: godra start --gui${l.scenario ? ' --scenario <名前>' : ''} --wait ${Math.ceil(wait / 1000) + 5}s`,
  });
}

// GUI を借りる。想定時間 × 倍率を過ぎていれば奪える。奪うときは、相手のゲームを止めてから返る。
// takeover: false なら、期限切れの貸出も奪わない（空きが無ければ待つか GUI_BUSY）。viewer からの起動（start --no-takeover）が使う
export async function acquire({ proj, scenario, expectMs, grace, waitMs, noSteal = false, takeover = true }) {
  const me = { pid: process.pid, name: proj.name, since: Date.now(), until: Date.now() + waitMs + 5000 };
  const exp = computeExpect({ scenario, declaredMs: expectMs });
  const max = maxGui();
  const deadline = Date.now() + waitMs;
  let queued = false;
  try {
    for (;;) {
      const r = withLock(() => {
        const all = readLeases();
        const live = all.filter((l) => l.holder !== proj.id && holderAlive(l));
        let q = liveQueue();
        let slot = null;
        let stolen = null;
        if (live.length < max) {
          const used = new Set(live.map((l) => l.slot));
          const own = all.find((l) => l.holder === proj.id && l.slot < max && !used.has(l.slot));
          slot = own ? own.slot : 0;
          while (used.has(slot)) slot += 1;
        } else if (live.length >= max) {
          const old = takeover ? soonest(live.filter((l) => Date.now() >= l.stealableAt)) : undefined;
          if (old) { stolen = old; slot = old.slot; }
        }
        const myTurn = q.length === 0 || q[0].pid === me.pid;
        if (slot === null || !myTurn) {
          if (!queued && waitMs > 0) { q.push(me); writeJson(queueFile(), q); queued = true; }
          return { busy: soonest(live) };
        }
        const startedAt = Date.now();
        const next = {
          holder: proj.id, cliPid: process.pid, name: proj.name, project: proj.dir, scenario: scenario ?? null, startedAt, pending: true,
          ...exp, grace, noSteal, stealableAt: startedAt + (noSteal ? config().maxExpectMs * 3 : exp.expectedMs * grace), slot,
        };
        for (const l of all) if (l.holder === proj.id && l.slot !== slot) fs.rmSync(leaseFile(l.slot), { force: true });
        writeJson(leaseFile(slot), next);
        writeJson(queueFile(), q.filter((w) => w.pid !== me.pid));
        queued = false;
        return { lease: next, stolen };
      });
      if (r.lease) {
        if (r.stolen) await takeOver(r.stolen, proj);
        return r.lease;
      }
      if (Date.now() >= deadline) throw busyError(r.busy ?? currentLease(), proj.name);
      await sleep(300);
    }
  } finally {
    if (queued) withLock(() => writeJson(queueFile(), liveQueue().filter((w) => w.pid !== me.pid)));
  }
}

// 奪った側が、相手の実行時間を記録し、相手を止めて、相手に理由を残す。
async function takeOver(old, taker) {
  const s = readSession(old.holder);
  const elapsed = Date.now() - old.startedAt;
  withLock(() => recordScenario(old.scenario, elapsed));
  if (s && isAlive(s.pid)) {
    // 実行中のコマンドが終わるのを待つ（上限 10 秒）。超えたら強制的に閉じる
    try { await stopSession({ id: old.holder }, s, false, 10_000); } catch { /* 強制終了にフォールバック済み */ }
  }
  fs.mkdirSync(sessionDir(old.holder), { recursive: true, mode: 0o700 });
  writeJson(path.join(sessionDir(old.holder), 'last-exit.json'), {
    reason: 'LEASE_TAKEN', message: `GUI の貸出が期限切れで、${taker.name} に引き継がれました`, hint: 'godra gui ls', at: new Date().toISOString(),
  });
}

export function markReady(id) {
  withLock(() => {
    const l = leaseOf(id);
    if (l) writeJson(leaseFile(l.slot), { ...l, pending: false });
  });
}

// 返却。正常に終わったときだけ、実行時間を記録する。
export function release(id, { record = false } = {}) {
  withLock(() => {
    const l = leaseOf(id);
    if (!l) return;
    if (record) recordScenario(l.scenario, Date.now() - l.startedAt);
    fs.rmSync(leaseFile(l.slot), { force: true });
  });
}

export function extend(id, ms) {
  return withLock(() => {
    const l = leaseOf(id);
    if (!l) throw new GodraError('NO_LEASE', 'このプロジェクトは GUI を借りていません', { exit: EXIT.NO_SESSION, hint: 'godra gui ls' });
    const c = config();
    const declared = (l.declaredMs ?? l.expectedMs) + ms;
    const expectedMs = Math.min(c.maxExpectMs, Math.max(c.minExpectMs, Math.max(declared, l.basisMs ?? 0)));
    const next = { ...l, declaredMs: declared, expectedMs, stealableAt: l.startedAt + (l.noSteal ? config().maxExpectMs * 3 : expectedMs * l.grace) };
    writeJson(leaseFile(l.slot), next);
    return next;
  });
}

export const currentLeases = () => readLeases().filter(holderAlive);

export const currentLease = () => currentLeases()[0] ?? null;

export function queueList() {
  return liveQueue();
}
