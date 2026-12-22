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

export function readSession(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(sessionDir(id), 'session.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function writeSession(id, patch) {
  const file = path.join(sessionDir(id), 'session.json');
  const next = { ...(readSession(id) ?? {}), ...patch };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return next;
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
  if (force) {
    for (const pid of [s.godotPid, s.pid]) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 既に終わった */ }
    }
  }
  let deadline = Date.now() + 15_000;
  while (isAlive(s.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(s.pid) && !force) {
    // 穏やかに止まらなかった。強制終了に切り替える
    for (const pid of [s.godotPid, s.pid]) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 既に終わった */ }
    }
    deadline = Date.now() + 5_000;
    while (isAlive(s.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  }
  if (isAlive(s.pid)) throw new GodraError('TIMEOUT', 'セッションが 15 秒以内に終わりませんでした', { exit: EXIT.TIMEOUT, hint: 'godra stop --force' });
  reapStale(proj.id);
}

