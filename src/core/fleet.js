// 複数のセッションをまとめて扱うときの道具: ps の行（ブランチ・CPU・メモリ）と、ラベル・名前。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { sessionDir } from './paths.js';

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

// ---- git ----
const git = (dir, args) => {
  try { return execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim() || null; } catch { return null; }
};

// ブランチは detached HEAD なら null、git の外やコミットが無いときは commit も null
export function gitInfo(dir) {
  if (!fs.existsSync(dir)) return { branch: null, commit: null };
  return { branch: git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']), commit: git(dir, ['rev-parse', '--short', 'HEAD']) };
}

// ---- プロセスの CPU とメモリ ----
// cpu は ps の %cpu（macOS は直近の減衰平均、Linux は起動からの平均）。mem は常駐メモリ（バイト）。
export function procStats(pids) {
  const out = new Map();
  const list = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (!list.length) return out;
  const r = spawnSync('ps', ['-o', 'pid=,%cpu=,rss=', '-p', list.join(',')], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  for (const line of (r.stdout ?? '').split('\n')) {
    const [pid, cpu, rss] = line.trim().split(/\s+/);
    if (pid && rss !== undefined) out.set(Number(pid), { cpu: Number(cpu), memBytes: Number(rss) * 1024 });
  }
  return out;
}

// ---- ラベル ----
// 置き場は <session dir>/labels.json。stop や再起動をまたいで残り、clean --all と worktree rm で消える。
const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const VALUE_RE = /^[^\x00-\x1f\x7f]{0,128}$/;
const NAME_RE = /^[^\x00-\x1f\x7f/\\-][^\x00-\x1f\x7f/\\]{0,63}$/;

export function checkName(name) {
  if (name !== undefined && !NAME_RE.test(name)) throw usage(`--name が使えません: ${JSON.stringify(name)}`, '64 文字まで。/ と \\ と制御文字は使えず、先頭に - は使えません');
}

export function checkKey(key) {
  if (!KEY_RE.test(key)) throw usage(`ラベルのキーが使えません: ${JSON.stringify(key)}`, '英数字と _ . - の 64 文字まで（先頭は英数字か _）');
}

export function parseLabel(text) {
  const i = text.indexOf('=');
  if (i < 0) throw usage(`ラベルは キー=値 で指定してください: ${JSON.stringify(text)}`, '例: godra label owner=alice');
  const key = text.slice(0, i);
  const value = text.slice(i + 1);
  checkKey(key);
  if (!VALUE_RE.test(value)) throw usage(`ラベルの値が使えません: ${JSON.stringify(value)}`, '128 文字まで。制御文字は使えません');
  return [key, value];
}

const labelsFile = (id) => path.join(sessionDir(id), 'labels.json');

export function readLabels(id) {
  try {
    const v = JSON.parse(fs.readFileSync(labelsFile(id), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function updateLabels(id, set = [], remove = []) {
  const next = new Map(Object.entries(readLabels(id)));
  for (const k of remove) next.delete(k);
  for (const [k, v] of set) next.set(k, v);
  const labels = Object.fromEntries(next);
  fs.mkdirSync(sessionDir(id), { recursive: true, mode: 0o700 });
  const tmp = `${labelsFile(id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(labels), { mode: 0o600 });
  fs.renameSync(tmp, labelsFile(id));
  return labels;
}

export const dropLabels = (id) => fs.rmSync(labelsFile(id), { force: true });

// "k=v"（値が一致）か "k"（キーがある）。複数はすべて満たすもの
export function labelMatcher(filters) {
  const want = filters.map((f) => (f.includes('=') ? parseLabel(f) : (checkKey(f), [f, null])));
  return (labels) => want.every(([k, v]) => Object.hasOwn(labels, k) && (v === null || labels[k] === v));
}

export const labelText = (labels) => Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(' ');

export const bytesText = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)}G` : `${Math.round(n / 1024 ** 2)}M`);

// ps の 1 行ぶん。既存の項目は変えず、足すだけ。
export function psRows(sessions, filters = []) {
  const match = labelMatcher(filters);
  const rows = sessions.map((s) => ({ s, labels: readLabels(s.id) })).filter((r) => match(r.labels));
  const stats = procStats(rows.map((r) => r.s.godotPid));
  return rows.map(({ s, labels }) => {
    const now = gitInfo(s.project);
    const st = stats.get(s.godotPid);
    return {
      id: s.id, name: s.name, mode: s.mode, status: s.status, startedAt: s.startedAt, project: s.project, pid: s.pid, godotPid: s.godotPid,
      branch: now.branch, commit: now.commit, startCommit: s.git?.commit ?? null,
      uptimeMs: Math.max(0, Date.now() - Date.parse(s.startedAt)),
      cpu: st?.cpu ?? null, memBytes: st?.memBytes ?? null, labels,
      scene: s.scene ?? null,
    };
  });
}
