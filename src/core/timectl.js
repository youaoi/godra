// 乱数の種と時計の指定を読み、起動へ渡す。起動時のユーザーデータと引数の控え（save / rewind 用）も、ここで残す。
// ブリッジへは環境変数で渡す: GODRA_RNG_SEED / GODRA_RNG_SRC / GODRA_CLOCK_AT / GODRA_BOOT_JOB（bridge/ext/time.gd）、GODRA_NET（net.gd）
import fs from 'node:fs';
import path from 'node:path';
import { dataHome, sessionDir, stateDir } from './paths.js';
import { EXIT, GodraError } from './errors.js';

const usage = (m, hint) => new GodraError('USAGE', m, { exit: EXIT.USAGE, hint });

// ISO 8601 の日時（日付だけも可）か now → { unix, bias }。タイムゾーンが無ければ、このマシンのローカル時刻とみなす。
// bias は、その日付のローカル時刻のずれ（分）。夏時間のある地域でも、偽装した日付のものになる
export function parseClock(s, flag = '日時') {
  const text = String(s).trim();
  let ms;
  if (text === 'now') ms = Date.now();
  else {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
    if (!m) throw usage(`${flag} が読めません: ${JSON.stringify(s)}`, '例: 2026-12-31T23:59:00、2027-01-01、2026-12-31T23:59:00+09:00、now');
    const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4] ?? 0, m[5] ?? 0, m[6] ?? 0].map(Number);
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    if (mo < 1 || mo > 12 || d < 1 || d > last || h > 23 || mi > 59 || se > 59) throw usage(`${flag} がありえない日時です: ${text}`);
    if (m[7]) {
      const z = m[7] === 'Z' ? 0 : (m[7][0] === '-' ? -1 : 1) * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(-2)));
      ms = Date.UTC(y, mo - 1, d, h, mi, se) - z * 60_000;
    } else ms = new Date(y, mo - 1, d, h, mi, se).getTime();
  }
  return clockAt(ms / 1000);
}

export const clockAt = (unix) => ({ unix, bias: -new Date(unix * 1000).getTimezoneOffset() });

// "1d" "1d12h" "90m" "-2h" → 秒
export function parseSpan(s, flag = '時間') {
  const text = String(s).trim();
  const m = /^(-)?((?:\d+(?:\.\d+)?(?:ms|w|d|h|m|s))+)$/.exec(text);
  if (!m) throw usage(`${flag} が読めません: ${JSON.stringify(s)}`, '例: 1d、12h、1d12h、90m');
  const unit = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 };
  let sum = 0;
  for (const [, n, u] of m[2].matchAll(/(\d+(?:\.\d+)?)(ms|w|d|h|m|s)/g)) sum += Number(n) * unit[u];
  return m[1] ? -sum : sum;
}

export function parseSeed(s, flag = '--rng-seed') {
  if (!/^\d+$/.test(String(s)) || !Number.isSafeInteger(Number(s))) throw usage(`${flag} は 0 以上の整数です（指定: ${JSON.stringify(s)}）`, 'ユーザーデータのひな形（フォルダ）は --seed です');
  return String(Number(s));
}

// start のフラグ（無ければ環境変数 GODRA_RNG_SEED / GODRA_CLOCK）を検証し、Godot まで引き継がれる環境変数にする
export function applyStartFlags(values, env = process.env) {
  const internal = !!env.GODRA_BOOT_JOB; // restore / rewind / determinism からの起動
  const seed = values['rng-seed'] ?? (env.GODRA_RNG_SEED || undefined);
  if (seed !== undefined) env.GODRA_RNG_SEED = parseSeed(seed, values['rng-seed'] !== undefined ? '--rng-seed' : 'GODRA_RNG_SEED');
  if (values.net) env.GODRA_NET = '1';
  if (!internal || values['rng-seed'] !== undefined) delete env.GODRA_RNG_SRC;
  const clock = values.clock ?? (env.GODRA_CLOCK || undefined);
  if (clock !== undefined) env.GODRA_CLOCK_AT = JSON.stringify(parseClock(clock, values.clock !== undefined ? '--clock' : 'GODRA_CLOCK'));
  else if (!internal) delete env.GODRA_CLOCK_AT;
}

// ---------------------------------------------------------------- 起動時の控え

// 作り直せるもの（キャッシュとログ）は控えない
const SKIP = new Set(['shader_cache', 'vulkan', 'logs', 'Caches', '.cache']);
const BOOT_LIMIT = 200 * 1024 * 1024;
export const bootDir = (id) => path.join(stateDir(), 'data', id, 'boot');
const paramsFile = (id) => path.join(sessionDir(id), 'start-params.json');

const wanted = (src) => !SKIP.has(path.basename(src)) && !fs.lstatSync(src).isSymbolicLink();

function sizeOf(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (!wanted(p)) continue;
    n += e.isDirectory() ? sizeOf(p) : e.isFile() ? fs.statSync(p).size : 0;
    if (n > BOOT_LIMIT) return n;
  }
  return n;
}

export function copyTree(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  if (from && fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, filter: (s) => s === from || wanted(s) });
  fs.chmodSync(to, 0o700);
}

// 起動の直前に、これから使われるユーザーデータの控えを取る。控えられなくても、起動は止めない（restore が知らせる）
export function keepBootData(id, params) {
  fs.rmSync(paramsFile(id), { force: true });
  fs.rmSync(bootDir(id), { recursive: true, force: true });
  if (params.data !== 'isolated' || params.realtime) return 'none';
  const src = params.seed ?? (params.fresh ? null : dataHome(id));
  try {
    if (src && fs.existsSync(src) && sizeOf(src) > BOOT_LIMIT) return 'too-large';
    copyTree(src, bootDir(id));
    return 'kept';
  } catch {
    fs.rmSync(bootDir(id), { recursive: true, force: true });
    return 'failed';
  }
}

export function keepStartParams(id, params, bootData, godotPid) {
  const { nonce, seed, fresh, projectDir, ...keep } = params;
  // 相対パスは、起動したときのフォルダが基準。あとで別の場所から起動し直せるように、絶対パスで残す
  if (!['isolated', 'shared'].includes(keep.data)) keep.data = path.resolve(keep.data);
  if (keep.godot) keep.godot = path.resolve(keep.godot);
  fs.writeFileSync(paramsFile(id), JSON.stringify({ ...keep, bootData, godotPid }), { mode: 0o600 });
}

export function readStartParams(id) {
  try { return JSON.parse(fs.readFileSync(paramsFile(id), 'utf8')); } catch { return null; }
}
