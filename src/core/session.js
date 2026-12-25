import fs from 'node:fs';
import path from 'node:path';
import { stateDir, sessionDir } from './paths.js';
import { retract } from './inject.js';
import { ctlRequest } from './ctl.js';
import { GodraError, EXIT } from './errors.js';
import { startTimeOf } from './godot.js';

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// このセッションが、いま使われているか（起動の途中も含む）。session.json・lock・journal の持ち主のどれかが生きていれば true。
export function isActive(id) {
  const dir = sessionDir(id);
  const pidOf = (file, key) => { try { return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))[key]; } catch { return null; } };
  return [pidOf('session.json', 'pid'), pidOf('lock', 'pid'), pidOf('journal.json', 'pid')].some((p) => p && isAlive(p));
}

export function readSession(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(sessionDir(id), 'session.json'), 'utf8'));
  } catch {
    return null;
  }
}

// 読む側に、書き込みの途中（空・半端な JSON）を見せないように、一時ファイルに書いて rename する
export function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 読む → 合わせる → 書く、を、複数のプロセスが同時に行っても更新が消えないようにする、排他ロック（<file>.lock を wx で作る）。
// 持ち主が死んでいる・古すぎるロックは、掃除して奪う。待ちは短く区切り、上限（waitMs）を超えたら奪う（壊れたロックで永久に待たない）
export function withFileLock(file, fn, { waitMs = 5000, staleMs = 10_000 } = {}) {
  const lock = `${file}.lock`;
  const mine = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + waitMs;
  let held = false;
  for (;;) {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 });
      held = true;
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') break; // フォルダが無いなど。ロックなしで進み、書く側のエラーに任せる
    }
    let text = null;
    let age = Infinity;
    try { text = fs.readFileSync(lock, 'utf8'); age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; } // 消えた。作り直す
    const holder = Number.parseInt(text, 10);
    const stale = (Number.isInteger(holder) && !isAlive(holder)) || age > staleMs || Date.now() > deadline;
    if (stale) {
      // 掃除の直前に、同じロックのままか確かめる（別のプロセスが奪って作り直したものを消さないため）
      try { if (fs.readFileSync(lock, 'utf8') === text) fs.rmSync(lock, { force: true }); } catch { /* 消えた */ }
      continue;
    }
    sleepSync(5 + Math.floor(Math.random() * 10));
  }
  try {
    return fn();
  } finally {
    if (held) {
      try { if (fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock, { force: true }); } catch { /* 奪われた・消えた */ }
    }
  }
}

export function writeSession(id, patch) {
  const file = path.join(sessionDir(id), 'session.json');
  return withFileLock(file, () => {
    const next = { ...(readSession(id) ?? {}), ...patch };
    writeJsonAtomic(file, next);
    return next;
  });
}

// supervisor が死んでいるセッションの後片付け。journal が一致するときだけ置いたものを消す。
export function reapStale(id) {
  const dir = sessionDir(id);
  const s = readSession(id);
  if (!s) {
    // session.json の前に supervisor が死んだとき。lock の持ち主が生きていなければ、注入したものを戻す
    let holder = null;
    try { holder = JSON.parse(fs.readFileSync(path.join(dir, 'lock'), 'utf8')).pid; } catch { /* 無い・壊れている */ }
    if (holder && isAlive(holder)) return false;
    // 注入した本人（journal の pid）が生きているなら、起動の途中なので触らない
    try {
      const jp = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8')).pid;
      if (jp && isAlive(jp)) return false;
    } catch { /* journal なし */ }
    retract(path.join(dir, 'journal.json'));
    fs.rmSync(path.join(dir, 'lock'), { force: true });
    return false;
  }
  if (isAlive(s.pid)) return false;
  // PID が別のプロセスに使い回されていたら殺さない（開始時刻が一致するときだけ）
  if (isAlive(s.godotPid) && (!s.godotStart || startTimeOf(s.godotPid) === s.godotStart)) {
    try {
      process.kill(s.godotPid, 'SIGKILL'); // supervisor がいないので、保存すべき状態は無い
    } catch {
      // 既に終わった
    }
  }
  retract(path.join(dir, 'journal.json'));
  try { for (const f of fs.readdirSync(dir)) if (/^(start|result)-[0-9a-f]+\.json$/.test(f)) fs.rmSync(path.join(dir, f), { force: true }); } catch { /* 無視 */ }
  for (const f of ['lock', 'session.json']) fs.rmSync(path.join(dir, f), { force: true });
  if (s.sock) fs.rmSync(s.sock, { force: true });
  return true;
}

export function listSessions() {
  const root = path.join(stateDir(), 'sessions');
  let ids = [];
  try {
    ids = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const id of ids) {
    reapStale(id);
    const s = readSession(id);
    if (s && isAlive(s.pid)) out.push(s);
  }
  return out;
}

export async function stopSession(proj, s, force, gracefulMs = 5000) {
  if (!force) {
    try {
      await ctlRequest(s.sock, 'stop', {}, gracefulMs);
    } catch {
      force = true;
    }
  }
  const killBoth = () => {
    // PID が使い回されていたら、Godot は殺さない
    const godotOk = s.godotPid && (!s.godotStart || startTimeOf(s.godotPid) === s.godotStart);
    for (const pid of [godotOk ? s.godotPid : null, s.pid]) {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* 既に終わった */ } }
    }
  };
  if (force) killBoth();
  let deadline = Date.now() + 15_000;
  while (isAlive(s.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(s.pid) && !force) {
    // 穏やかに止まらなかった。強制終了に切り替える
    killBoth();
    deadline = Date.now() + 5_000;
    while (isAlive(s.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  }
  if (isAlive(s.pid)) throw new GodraError('TIMEOUT', 'セッションが 15 秒以内に終わりませんでした', { exit: EXIT.TIMEOUT, hint: 'godra stop --force' });
  reapStale(proj.id);
}

