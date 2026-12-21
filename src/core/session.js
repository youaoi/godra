import fs from 'node:fs';
import path from 'node:path';
import { stateDir, sessionDir } from './paths.js';
import { retract } from './inject.js';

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
    fs.rmSync(path.join(dir, 'lock'), { force: true });
    return false;
  }
  if (isAlive(s.pid)) return false;
  if (isAlive(s.godotPid)) {
    try {
      process.kill(s.godotPid, 'SIGTERM');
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
