// GUI の貸出（lease）。同時に 1 つだけ。docs/design.md §6.1
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { stateDir, sessionDir } from './paths.js';
import { isAlive, readSession, stopSession } from './session.js';
import { parseDuration, sleep } from './time.js';
import { duration } from '../cli/format.js';

const dir = () => path.join(stateDir(), 'gui');
const leaseFile = () => path.join(dir(), 'lease.json');
const queueFile = () => path.join(dir(), 'queue.json');
const scenariosFile = () => path.join(stateDir(), 'scenarios.json');

export function config() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(stateDir(), 'config.json'), 'utf8')); } catch { /* 無い */ }
  const g = file.gui ?? {};
  const dur = (env, key, fallback) => parseDuration(process.env[env] ?? g[key] ?? fallback, env);
  const grace = Number(process.env.GODRA_GUI_GRACE ?? g.grace ?? 1.2);
  return {
    defaultExpectMs: dur('GODRA_GUI_DEFAULT_EXPECT', 'defaultExpect', '5m'),
    minExpectMs: dur('GODRA_GUI_MIN_EXPECT', 'minExpect', '30s'),
    maxExpectMs: dur('GODRA_GUI_MAX_EXPECT', 'maxExpect', '60m'),
    grace,
  };
}

export function checkGrace(g) {
  if (!Number.isFinite(g) || g < 1.0 || g > 3.0) {
    throw new GodraError('USAGE', `--grace は 1.0〜3.0 の範囲で指定してください（指定: ${g}）`, { exit: EXIT.USAGE });
  }
  return g;
}

// --- ファイルロック（短い読み書きの間だけ）。持ち主の PID を書き、死んでいれば奪う。
const tryCreateLock = (lock) => {
  const tmp = `${lock}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, String(process.pid), { mode: 0o600 });
  try {
    fs.linkSync(tmp, lock); // 中身が入った状態で現れる
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
};

function withLock(fn) {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const lock = path.join(dir(), 'lock');
  const t0 = Date.now();
  while (!tryCreateLock(lock)) {
    let holder = null;
    try { holder = Number(fs.readFileSync(lock, 'utf8')); } catch { /* 消えた */ }
    let age = 0;
    try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { /* 消えた */ }
    if (holder && (!isAlive(holder) || age > 30_000)) { // 持ち主が死んでいる／PID が使い回されて長く残っている
      // 持ち主が死んでいる。取り除くのは、まだ同じ持ち主のときだけ
      try { if (Number(fs.readFileSync(lock, 'utf8')) === holder) fs.rmSync(lock, { force: true }); } catch { /* 競合に負けた */ }
      continue;
    }
    if (Date.now() - t0 > 8000) throw new GodraError('LOCK', 'GUI の貸出ロックを取れませんでした', { exit: EXIT.CONFLICT });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v, null, 2)); fs.renameSync(tmp, f); };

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

const holderAlive = (l) => {
  const s = readSession(l.holder);
  if (s && isAlive(s.pid)) return true;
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
export async function acquire({ proj, scenario, expectMs, grace, waitMs, noSteal = false }) {
  const me = { pid: process.pid, name: proj.name, since: Date.now(), until: Date.now() + waitMs + 5000 };
  const exp = computeExpect({ scenario, declaredMs: expectMs });
  const deadline = Date.now() + waitMs;
  let queued = false;
  try {
    for (;;) {
      const r = withLock(() => {
        const l = readJson(leaseFile(), null);
        let q = liveQueue();
        const free = !l || l.holder === proj.id || !holderAlive(l);
        const stealable = l && !free && Date.now() >= l.stealableAt;
        const myTurn = q.length === 0 || q[0].pid === me.pid;
        if (!(free || stealable) || !myTurn) {
          if (!queued && waitMs > 0) { q.push(me); writeJson(queueFile(), q); queued = true; }
          return { busy: l };
        }
        const startedAt = Date.now();
        const next = {
          holder: proj.id, cliPid: process.pid, name: proj.name, project: proj.dir, scenario: scenario ?? null, startedAt, pending: true,
          ...exp, grace, noSteal, stealableAt: startedAt + (noSteal ? config().maxExpectMs * 3 : exp.expectedMs * grace),
        };
        writeJson(leaseFile(), next);
        writeJson(queueFile(), q.filter((w) => w.pid !== me.pid));
        queued = false;
        return { lease: next, stolen: stealable ? l : null };
      });
      if (r.lease) {
        if (r.stolen) await takeOver(r.stolen, proj);
        return r.lease;
      }
      if (Date.now() >= deadline) throw busyError(r.busy ?? readJson(leaseFile(), null), proj.name);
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
  fs.writeFileSync(path.join(sessionDir(old.holder), 'last-exit.json'), JSON.stringify({
    reason: 'LEASE_TAKEN', message: `GUI の貸出が期限切れで、${taker.name} に引き継がれました`, hint: 'godra gui ls', at: new Date().toISOString(),
  }));
}

export function markReady(id) {
  withLock(() => {
    const l = readJson(leaseFile(), null);
    if (l?.holder === id) writeJson(leaseFile(), { ...l, pending: false });
  });
}

// 返却。正常に終わったときだけ、実行時間を記録する。
export function release(id, { record = false } = {}) {
  withLock(() => {
    const l = readJson(leaseFile(), null);
    if (l?.holder !== id) return;
    if (record) recordScenario(l.scenario, Date.now() - l.startedAt);
    fs.rmSync(leaseFile(), { force: true });
  });
}

export function extend(id, ms) {
  return withLock(() => {
    const l = readJson(leaseFile(), null);
    if (!l || l.holder !== id) throw new GodraError('NO_LEASE', 'このプロジェクトは GUI を借りていません', { exit: EXIT.NO_SESSION, hint: 'godra gui ls' });
    const c = config();
    const declared = (l.declaredMs ?? l.expectedMs) + ms;
    const expectedMs = Math.min(c.maxExpectMs, Math.max(c.minExpectMs, Math.max(declared, l.basisMs ?? 0)));
    const next = { ...l, declaredMs: declared, expectedMs, stealableAt: l.startedAt + (l.noSteal ? config().maxExpectMs * 3 : expectedMs * l.grace) };
    writeJson(leaseFile(), next);
    return next;
  });
}

export function currentLease() {
  const l = readJson(leaseFile(), null);
  return l && holderAlive(l) ? l : null;
}

export function queueList() {
  return liveQueue();
}
