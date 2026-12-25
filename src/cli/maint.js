import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findGodot } from '../core/godot.js';
import { findProject } from '../core/project.js';
import { packageRoot, stateDir, sessionDir } from '../core/paths.js';
import { isActive, listSessions, reapStale, isAlive, readSession } from '../core/session.js';
import { retract } from '../core/inject.js';
import { GodraError } from '../core/errors.js';
import { fileConfig } from '../core/config.js';
import { amber, emerald } from './format.js';

const MARKER = '; godra-managed';

// このプロジェクトに godra の残骸があるか。生きているセッションがあるときは残骸とは言わない。
export function residue(proj) {
  const s = readSession(proj.id);
  if (s && isAlive(s.pid)) return [];
  try {
    // 起動の途中（session.json の前）でも、lock の持ち主が生きていれば残骸ではない
    const holder = JSON.parse(fs.readFileSync(path.join(sessionDir(proj.id), 'lock'), 'utf8')).pid;
    if (holder && isAlive(holder)) return [];
  } catch { /* lock なし */ }
  const found = [];
  const ov = path.join(proj.dir, 'override.cfg');
  try {
    if (fs.lstatSync(ov).isFile() && fs.readFileSync(ov, 'utf8').startsWith(MARKER)) found.push(ov);
  } catch { /* 無い */ }
  const link = path.join(proj.dir, '.godra_bridge');
  try {
    // godra の bridge ディレクトリを指す symlink だけ（他人のものは残骸と呼ばない）
    if (fs.lstatSync(link).isSymbolicLink() && path.basename(fs.readlinkSync(link)) === 'bridge') found.push(link);
  } catch { /* 無い */ }
  return found;
}

// 状態フォルダの権限と所有者。問題が無ければ null、あれば、その説明
export function stateDirLoose(dir) {
  if (process.platform === 'win32') return null;
  let st;
  try { st = fs.statSync(dir); } catch { return null; }
  const problems = [];
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) problems.push(`他のユーザー（uid ${st.uid}）の所有です`);
  if ((st.mode & 0o077) !== 0) problems.push(`権限が緩いです（${(st.mode & 0o777).toString(8).padStart(3, '0')}。グループや他のユーザーが読める可能性があります）`);
  return problems.length ? `${dir}: ${problems.join('、')}` : null;
}

export function doctor() {
  const checks = [];
  const add = (name, ok, detail, hint, warn = false) => checks.push({ name, ok, detail, ...(warn ? { warn: true } : {}), ...(hint && (!ok || warn) ? { hint } : {}) });
  add('godra', true, JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version);
  add('node', Number(process.versions.node.split('.')[0]) >= 20, process.version, 'Node 20 以上が必要です');
  try {
    const g = findGodot();
    let ver = '?';
    try { ver = execFileSync(g, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).toString().trim(); } catch { /* 版が読めない */ }
    const m = /^(\d+)\.(\d+)/.exec(ver);
    const okVer = !!m && (Number(m[1]) > 4 || (Number(m[1]) === 4 && Number(m[2]) >= 5));
    add('godot', okVer, `${g} (${ver})`, 'Godot 4.5 以上が必要です（Logger を使うため。--godot / GODRA_GODOT で指定）');
  } catch (e) {
    add('godot', false, e.message, e.hint);
  }
  try { fileConfig(); add('config.json', true, '読めます（無い場合も正常）'); } catch (e) { add('config.json', false, e.message, e.hint); }
  const sd = stateDir();
  let writable = true;
  try { fs.mkdirSync(sd, { recursive: true, mode: 0o700 }); fs.accessSync(sd, fs.constants.W_OK); } catch { writable = false; }
  add('state dir', writable, sd, '書き込めません（GODRA_HOME で変更できます）');
  // 状態フォルダに、トークン・exec.log・ログがある。他人が読める権限や、他人の所有は、警告する（止めはしない。doctor の成否にも影響しない）
  const loose = stateDirLoose(sd);
  if (loose) add('state perms', true, loose, `chmod 700 ${sd}（他のユーザーが使うフォルダを GODRA_HOME にしていないか、確かめてください）`, true);
  const live = listSessions();
  add('sessions', true, `${live.length} 件起動中`);
  let proj = null;
  try { proj = findProject(); } catch { /* プロジェクトの外 */ }
  if (proj) {
    const left = residue(proj);
    add('project residue', left.length === 0, left.length ? left.join(', ') : `${proj.name}: 残骸なし`, 'godra clean で戻せます');
    const ov = path.join(proj.dir, 'override.cfg');
    let foreign = false;
    try { const st = fs.lstatSync(ov); foreign = !left.includes(ov) && (!st.isFile() || !fs.readFileSync(ov, 'utf8').startsWith(MARKER)); } catch { /* 無い */ }
    add('override.cfg', true, foreign ? 'あなたの override.cfg があります（start には --merge-override が必要）' : '競合なし');
  }
  const ok = checks.every((c) => c.ok);
  const text = checks.map((c) => `${c.warn ? amber('WARN ') : c.ok ? emerald('ok  ') : amber('NG  ')}${c.name.padEnd(16)}${c.detail}${c.hint ? `\n    hint: ${c.hint}` : ''}`).join('\n');
  return { data: { ok, checks }, text, ok };
}

// 止まったセッションの残骸を、journal に従って元に戻す。--all で止まったセッションのログなども消す。
export function clean({ all = false } = {}) {
  const removed = [];
  const root = path.join(stateDir(), 'sessions');
  let ids = [];
  try { ids = fs.readdirSync(root); } catch { /* まだ無い */ }
  for (const id of ids) {
    if (isActive(id)) continue; // 起動中・起動の途中のものには触らない
    reapStale(id);
    const journal = path.join(sessionDir(id), 'journal.json');
    if (fs.existsSync(journal)) {
      retract(journal);
      removed.push(`journal ${id}`);
    }
    if (all) {
      fs.rmSync(sessionDir(id), { recursive: true, force: true });
      removed.push(`session ${id}`);
    }
  }
  try {
    const proj = findProject();
    for (const f of residue(proj)) {
      if (f.endsWith('override.cfg')) fs.rmSync(f);
      else fs.rmSync(f, { force: true });
      removed.push(f);
    }
  } catch (e) {
    if (!(e instanceof GodraError)) throw e;
  }
  return { data: { removed }, text: removed.length ? removed.map((r) => `removed ${r}`).join('\n') : '(戻すものはありません)' };
}
