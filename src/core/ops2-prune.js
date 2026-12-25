// 状態ディレクトリの自動掃除と、godot.log のローテーション。
// 消すのは、止まっているセッションの、作り直せるものと古い記録だけ。監査の記録（exec.log）、
// セーブステート（saves/）、隔離したユーザーデータ（data/<id>/home）、journal は消さない。
import fs from 'node:fs';
import path from 'node:path';
import { stateDir, sessionDir } from './paths.js';
import { isActive } from './session.js';
import { fileConfig } from './config.js';

const DAY = 24 * 60 * 60 * 1000;

function option(env, key, fallback) {
  let v = process.env[env];
  if (v === undefined || v === '') {
    try { v = key.split('.').reduce((o, k) => o?.[k], fileConfig()); } catch { return fallback; } // 読めない config.json は、ほかのコマンドが知らせる
  }
  return v === undefined || v === '' ? fallback : v;
}

// "20M" / "1G" / 数値 → バイト。0 は「制限しない」。読めなければ既定
export function bytesOf(v, fallback) {
  const m = /^(\d+(?:\.\d+)?)\s*([kKmMgG])?[bB]?$/.exec(String(v).trim());
  if (!m) return fallback;
  return Math.round(Number(m[1]) * { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]?.toLowerCase()] || Number(m[1]));
}

const number = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fallback);

export function limits() {
  return {
    auto: /^(1|true|yes|on)$/i.test(String(option('GODRA_AUTO_CLEAN', 'cleanup.auto', '0'))), // 既定は無効（消すのは明示したときだけ。手動は godra prune）
    days: number(option('GODRA_KEEP_DAYS', 'cleanup.days', 30), 30),
    snapshotDays: number(option('GODRA_SNAPSHOT_KEEP_DAYS', 'cleanup.snapshotDays', 90), 90),
    maxShots: number(option('GODRA_KEEP_SHOTS', 'cleanup.maxShots', 500), 500),
    maxBytes: bytesOf(option('GODRA_KEEP_BYTES', 'cleanup.maxBytes', '1G'), 1024 ** 3),
  };
}

export const logMax = () => bytesOf(option('GODRA_LOG_MAX', 'logs.max', '20M'), 20 * 1024 ** 2);

// 上限を超えたら、直前のぶんを godot.log.1 に残して、godot.log を空にする（copy + truncate）。
// Godot は追記モードで書いているので、空にしたあとは先頭から続く。コピーと切り詰めの間の数行は失われうる。
export function rotateLog(file, max = logMax()) {
  if (!max) return false;
  try {
    if (fs.statSync(file).size <= max) return false;
    fs.copyFileSync(file, `${file}.1`);
    fs.chmodSync(`${file}.1`, 0o600);
    fs.truncateSync(file, 0);
    return true;
  } catch {
    return false;
  }
}

const entries = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
};

// symlink はたどらない
function filesUnder(dir, out = []) {
  for (const e of entries(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) filesUnder(p, out);
    else if (e.isFile()) {
      try { const st = fs.lstatSync(p); out.push({ path: p, size: st.size, mtime: st.mtimeMs }); } catch { /* 消えた */ }
    }
  }
  return out;
}

const LOG_FILES = /^(godot\.log(\.1)?|log\.jsonl(\.1)?|supervisor\.log|import\.log|hang-report\.txt|native-stack\.txt|hang-check-stack\.txt|events\.jsonl)$/;
const OUTPUT_DIRS = ['shots', 'monkey', 'unit', 'leaks', 'profile'];

export function prune({ dryRun = false, now = Date.now(), ...over } = {}) {
  const lim = { ...limits(), ...Object.fromEntries(Object.entries(over).filter(([, v]) => v !== undefined)) };
  const removed = [];
  const drop = (f, reason) => {
    removed.push({ path: f.path, bytes: f.size, reason });
    if (!dryRun) fs.rmSync(f.path, { force: true });
  };
  const old = (f, days) => now - f.mtime > days * DAY;
  const root = stateDir();
  const kept = [];
  for (const e of entries(path.join(root, 'sessions'))) {
    if (!e.isDirectory() || isActive(e.name)) continue;
    const dir = sessionDir(e.name);
    const files = [];
    for (const x of entries(dir)) {
      if (x.isFile() && LOG_FILES.test(x.name)) {
        const p = path.join(dir, x.name);
        try { const st = fs.lstatSync(p); files.push({ path: p, size: st.size, mtime: st.mtimeMs }); } catch { /* 消えた */ }
      }
      if (x.isDirectory() && OUTPUT_DIRS.includes(x.name)) files.push(...filesUnder(path.join(dir, x.name)));
    }
    const shots = files.filter((f) => path.dirname(f.path) === path.join(dir, 'shots')).sort((a, b) => b.mtime - a.mtime);
    const over_ = new Set(shots.slice(lim.maxShots).map((f) => f.path));
    for (const f of files) {
      if (old(f, lim.days)) drop(f, `${lim.days} 日より古い`);
      else if (over_.has(f.path)) drop(f, `スクリーンショットが ${lim.maxShots} 枚を超えた`);
      else kept.push(f);
    }
  }
  for (const e of entries(path.join(root, 'snapshots'))) {
    if (!e.isDirectory() || isActive(e.name)) continue;
    for (const f of filesUnder(path.join(root, 'snapshots', e.name))) {
      if (old(f, lim.snapshotDays)) drop(f, `スナップショットが ${lim.snapshotDays} 日より古い`);
    }
  }
  // 再生用に取ってある起動時のユーザーデータのコピー。次の start で作り直される
  for (const e of entries(path.join(root, 'data'))) {
    if (!e.isDirectory() || isActive(e.name)) continue;
    const boot = path.join(root, 'data', e.name, 'boot');
    const files = filesUnder(boot);
    if (files.length && files.every((f) => old(f, lim.days))) {
      for (const f of files) drop(f, `起動時のコピーが ${lim.days} 日より古い`);
      if (!dryRun) fs.rmSync(boot, { recursive: true, force: true });
    }
  }
  // 合計の上限。古いものから
  if (lim.maxBytes) {
    let total = kept.reduce((a, f) => a + f.size, 0);
    for (const f of kept.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= lim.maxBytes) break;
      drop(f, '記録の合計が上限を超えた');
      total -= f.size;
    }
  }
  return { dryRun, limits: lim, removed, bytes: removed.reduce((a, r) => a + r.bytes, 0) };
}

// supervisor が起動のあとに呼ぶ。1 日に 1 回まで
export function autoPrune(now = Date.now()) {
  if (!limits().auto) return null;
  const stamp = path.join(stateDir(), 'auto-clean.json');
  try { if (now - JSON.parse(fs.readFileSync(stamp, 'utf8')).at < DAY) return null; } catch { /* 初回 */ }
  fs.writeFileSync(stamp, JSON.stringify({ at: now }), { mode: 0o600 });
  return prune({ now });
}
