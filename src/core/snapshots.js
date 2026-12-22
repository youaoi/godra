// スナップショットの保管: <state>/snapshots/<セッション id>/<名前>.json（0600、フォルダは 0700）
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './paths.js';
import { GodraError, EXIT } from './errors.js';
import { ctlRequest } from './ctl.js';

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const CURRENT = 'current';

export function checkName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name === CURRENT) {
    throw new GodraError('USAGE', `スナップショットの名前が正しくありません: ${JSON.stringify(name)}`, {
      exit: EXIT.USAGE,
      hint: `英数字で始まり、英数字と . _ - だけ、64 文字まで（${CURRENT} は「いまの状態」を指す予約語です）`,
    });
  }
  return name;
}

export const snapDir = (id) => path.join(stateDir(), 'snapshots', id);

function ensureDir(id) {
  const root = path.join(stateDir(), 'snapshots');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = snapDir(id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

export function savedPath(id, name) {
  return path.join(snapDir(id), `${checkName(name)}.json`);
}

export function exists(id, name) {
  return fs.existsSync(savedPath(id, name));
}

export function save(id, name, snap, { force = false } = {}) {
  const file = savedPath(id, name);
  if (fs.existsSync(file) && !force) {
    throw new GodraError('EXISTS', `スナップショット ${name} は既にあります`, { exit: EXIT.CONFLICT, hint: '--force で上書きします' });
  }
  ensureDir(id);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snap), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

export function read(id, name) {
  const file = savedPath(id, name);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') throw new GodraError('SNAPSHOT_NOT_FOUND', `スナップショットがありません: ${name}`, { exit: EXIT.USAGE, hint: 'godra snapshot ls' });
    throw e;
  }
  try { return JSON.parse(text); } catch {
    throw new GodraError('SNAPSHOT_BROKEN', `スナップショットを読めません: ${file}`, { exit: EXIT.GAME, hint: 'godra snapshot rm で消して、取り直してください' });
  }
}

export function remove(id, name) {
  const file = savedPath(id, name);
  if (!fs.existsSync(file)) throw new GodraError('SNAPSHOT_NOT_FOUND', `スナップショットがありません: ${name}`, { exit: EXIT.USAGE, hint: 'godra snapshot ls' });
  fs.rmSync(file);
}

export function list(id) {
  let files = [];
  try { files = fs.readdirSync(snapDir(id)).filter((f) => f.endsWith('.json')); } catch { /* まだ無い */ }
  const rows = [];
  for (const f of files.sort()) {
    const name = f.slice(0, -5);
    if (!NAME_RE.test(name)) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(snapDir(id), f), 'utf8'));
      rows.push({ name, createdAt: s.createdAt, root: s.root, depth: s.depth, nodes: s.count, truncated: !!s.truncated, bytes: fs.statSync(path.join(snapDir(id), f)).size });
    } catch { rows.push({ name, broken: true }); }
  }
  return rows;
}

const countNodes = (t) => (t ? 1 + (t.children ?? []).reduce((s, c) => s + countNodes(c), 0) : 0);

// 実行中のゲームから、いまのツリーを取る（スナップショットと同じ形）
export async function dumpCurrent(sock, { path: p, depth, max, fields, timeoutMs = 30_000 } = {}) {
  const r = await ctlRequest(sock, 'tree_dump', { path: p, depth, max, fields: fields ?? [], timeoutMs }, timeoutMs + 5000);
  return { godra: 1, kind: 'snapshot', createdAt: new Date().toISOString(), scene: r.scene, frames: r.frames, root: r.root, depth: r.depth, max: r.max ?? max, fields: r.fields, truncated: r.truncated, count: countNodes(r.tree), tree: r.tree };
}
