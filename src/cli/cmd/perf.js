// 観測 2: 性能・物理・オーディオ・user:// の差分・リソース読み込みの記録。ブリッジ側は bridge/ext/perf.gd、説明は docs/features/perf.md。
import { MASK, redactLines } from '../../core/redact.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parse, target, liveSession, parseDuration, clip, short } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';
import { intOf } from '../../core/config.js';
import { stateDir } from '../../core/paths.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { blue, emerald } from '../format.js';

export const help = [
  '  perf [--watch 5s]   FPS・フレーム時間・draw call・ノード数・メモリ・孤立ノード数。--watch は一定時間の最小・平均・最大。取れない項目は「取れません」と理由を出す',
  '  physics [--max N]   衝突している組、RigidBody の速度、Area に重なっているボディ',
  '  audio [--all]       バスの音量・ミュートと、再生中の AudioStreamPlayer（--all で止まっているものも）',
  '  userdir --snapshot | --diff [--all] [--lines N]   user:// の基準を取る / 基準のあとに書かれたファイル（追加・変更・削除・テキストの差分）。--all で logs とキャッシュも',
  '  loads --start | --log | --stop   どの res:// がいつ読み込まれたかを記録する（--start より後の読み込みだけ）',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

async function bridge(values, cmd, args = {}, ms = 10_000) {
  const s = liveSession(target(values));
  return ctlRequest(s.sock, cmd, { ...args, timeoutMs: ms }, ms + 5000);
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)}MB`;
const fmt = (key, v) => (key.endsWith('_bytes') ? mb(v) : String(Math.round(v * 1000) / 1000));

// 取れない項目は、理由ごとにまとめて出す（0 とは書かない）
function unavailableLines(why) {
  const by = new Map();
  for (const [key, reason] of Object.entries(why)) by.set(reason, [...(by.get(reason) ?? []), key]);
  return [...by].map(([reason, keys]) => `取れません: ${keys.join(', ')} — ${reason}`);
}

async function perf(args) {
  const { values } = parse(args, { watch: { type: 'string' } });
  const watchMs = values.watch === undefined ? 0 : parseDuration(values.watch, '--watch');
  if (values.watch !== undefined && !(watchMs > 0 && watchMs <= 600_000)) throw usage('--watch は 0 より大きく 10 分までの時間で指定してください（例: 5s）');
  const r = await bridge(values, 'perf', { watchMs }, watchMs + 10_000);
  const head = `${r.headless ? 'headless' : 'gui'} ${r.frozen ? 'frozen' : 'running'}${r.fixed_fps ? ` fixed-fps=${r.fixed_fps}（実時間の性能は start --realtime）` : ''}`;
  const lines = [watchMs ? `${head} ${(r.watchMs / 1000).toFixed(1)}s ${r.frames}f  min / avg / max` : head];
  for (const [key, v] of Object.entries(watchMs ? r.stats : r.values)) {
    if (v === null) continue;
    const hint = key === 'process_ms' || key === 'physics_ms' ? '（直近 1 秒の最大）' : '';
    lines.push(`${key.padEnd(24)} ${watchMs ? [v.min, v.avg, v.max].map((x) => fmt(key, x)).join(' / ') : fmt(key, v)}${hint}`);
  }
  lines.push(...unavailableLines(r.unavailable));
  return { data: r, text: lines.join('\n') };
}

async function physics(args) {
  const { values } = parse(args, { max: { type: 'string', default: '100' } });
  const r = await bridge(values, 'physics', { max: intOf(values.max, '--max', { min: 1, max: 10_000 }) });
  const lines = [`${blue('pairs')} ${r.totals.pairs}`];
  for (const p of r.pairs) lines.push(`  ${p.a} ↔ ${p.b} (${p.by.join(',')})`);
  lines.push(`${blue('rigid bodies')} ${r.totals.rigid_bodies}`);
  for (const b of r.rigid_bodies) lines.push(`  ${b.path} v=${short(b.linear_velocity)} speed=${b.speed} ω=${short(b.angular_velocity)}${b.sleeping ? ' sleeping' : ''}${b.freeze ? ' freeze' : ''}`);
  lines.push(`${blue('areas')} ${r.totals.areas}`);
  for (const a of r.areas) lines.push(`  ${a.path} ${a.monitoring ? `bodies=[${a.bodies.join(' ')}]${a.areas.length ? ` areas=[${a.areas.join(' ')}]` : ''}` : '取れません（monitoring = false）'}`);
  lines.push(...r.notes.map((n) => `note: ${n}`));
  return { data: r, text: lines.join('\n') };
}

async function audio(args) {
  const { values } = parse(args, { all: { type: 'boolean' } });
  const r = await bridge(values, 'audio', { all: !!values.all });
  const lines = [`${blue('driver')} ${r.driver}`];
  for (const b of r.buses) lines.push(`bus ${b.index} ${emerald(b.name)} ${b.volume_db}dB${b.mute ? ' MUTE' : ''}${b.solo ? ' SOLO' : ''}${b.bypass ? ' BYPASS' : ''}${b.send ? ` → ${b.send}` : ''}${b.effects.length ? ` [${b.effects.map((e) => `${e.type}${e.enabled ? '' : '(off)'}`).join(' ')}]` : ''}`);
  lines.push(`${blue('players')} ${r.players.length}/${r.player_nodes}${values.all ? '' : '（再生中・一時停止中。--all で全部）'}`);
  for (const p of r.players) lines.push(`  ${p.path} ${p.playing ? 'playing' : p.paused ? 'paused' : 'stopped'} ${p.stream ?? '(stream なし)'}${p.position === null ? '' : ` ${p.position}s${p.length ? `/${p.length}s` : ''}`} bus=${p.bus} ${p.volume_db}dB`);
  lines.push(...r.notes.map((n) => `note: ${n}`));
  return { data: r, text: lines.join('\n') };
}

// ---------------------------------------------------------------- userdir

const SKIP_TOP = new Set(['logs', 'shader_cache', 'vulkan']); // 毎回書かれるログとキャッシュ
const TEXT_MAX = 128 * 1024;      // 内容の差分のために覚える、1 ファイルの上限
const TEXT_TOTAL = 8 * 1024 * 1024;
const HASH_MAX = 64 * 1024 * 1024;
const FILES_MAX = 20_000;

function decodeText(buf) {
  if (buf.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return null; }
}

// user:// の中だけを読む。symlink はたどらない（外を読まない）
function scan(root, all) {
  const files = {};
  let kept = 0;
  let count = 0;
  let truncated = false;
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (!all && !rel && SKIP_TOP.has(e.name)) continue;
      if (e.isDirectory()) { walk(full, name); continue; }
      if (count >= FILES_MAX) { truncated = true; return; }
      let entry;
      try {
        if (e.isSymbolicLink()) entry = { link: fs.readlinkSync(full), size: 0 };
        else if (!e.isFile()) continue;
        else {
          const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
          try {
            const st = fs.fstatSync(fd);
            entry = { size: st.size, mtimeMs: st.mtimeMs };
            if (st.size <= HASH_MAX) {
              const buf = fs.readFileSync(fd);
              entry.sha1 = crypto.createHash('sha1').update(buf).digest('hex');
              if (buf.length <= TEXT_MAX && kept + buf.length <= TEXT_TOTAL) {
                const text = decodeText(buf);
                if (text !== null) { entry.text = text; kept += buf.length; }
              }
            }
          } finally { fs.closeSync(fd); }
        }
      } catch { continue; } // 読んでいる間に消えた
      files[name] = entry;
      count += 1;
    }
  };
  walk(root, '');
  return { files, truncated };
}

// JSON は 1 行で書かれることが多いので、整形してから行で比べる
function lines(text) {
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object') return JSON.stringify(v, null, 2).split('\n');
  } catch { /* JSON ではない */ }
  const out = text.split('\n');
  if (out.at(-1) === '') out.pop();
  return out;
}

// 行の差分（前後の同じ部分を除いて、残りを LCS。大きすぎるときは、まるごと置き換えとして扱う）
// showA / showB: 比べるのは a / b で、出力に使う行（秘密を伏せた行。長さは同じ）
export function lineDiff(a, b, showA = a, showB = b) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const sx = showA.slice(head, a.length - tail);
  const sy = showB.slice(head, b.length - tail);
  if (x.length * y.length > 4_000_000) return [...sx.map((l) => `-${l}`), ...sy.map((l) => `+${l}`)];
  const w = y.length + 1;
  const t = new Uint32Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { i += 1; j += 1; } else if (j >= y.length || (i < x.length && t[(i + 1) * w + j] >= t[i * w + j + 1])) out.push(`-${sx[i++]}`);
    else out.push(`+${sy[j++]}`);
  }
  return out;
}

export function diffFiles(before, after, maxLines = 20, { showSecrets = false } = {}) {
  let redacted = false;
  const added = [];
  const changed = [];
  const removed = [];
  const cut = (l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l);
  const content = (entry, a, b) => {
    if (b.text === undefined || a.text === undefined) {
      entry.content = { available: false, reason: `テキストでないか、${TEXT_MAX / 1024}KB より大きいので、内容は比べていません` };
      return;
    }
    const [x, y] = [a.text === '' ? [] : lines(a.text), lines(b.text)];
    const [sx, sy] = showSecrets ? [x, y] : [redactLines(x), redactLines(y)];
    const d = lineDiff(x, y, sx, sy);
    if (d.some((l) => l.includes(MASK))) redacted = true;
    entry.content = { available: true, added: d.filter((l) => l[0] === '+').length, removed: d.filter((l) => l[0] === '-').length, lines: d.slice(0, maxLines).map(cut), more: Math.max(0, d.length - maxLines) };
  };
  for (const [name, b] of Object.entries(after)) {
    const a = Object.hasOwn(before, name) ? before[name] : null;
    if (!a) {
      const entry = { path: `user://${name}`, size: b.size, ...(b.link !== undefined ? { symlink: true } : {}) };
      if (b.text !== undefined) content(entry, { text: '' }, b);
      added.push(entry);
      continue;
    }
    const same = a.link !== undefined || b.link !== undefined ? a.link === b.link : a.sha1 && b.sha1 ? a.sha1 === b.sha1 : a.size === b.size && a.mtimeMs === b.mtimeMs;
    if (same && a.mtimeMs === b.mtimeMs) continue;
    const entry = { path: `user://${name}`, size: b.size, sizeBefore: a.size, ...(same ? { rewritten: true } : {}) };
    if (!same) content(entry, a, b);
    changed.push(entry);
  }
  for (const [name, a] of Object.entries(before)) if (!Object.hasOwn(after, name)) removed.push({ path: `user://${name}`, size: a.size });
  return { added, changed, removed, ...(redacted ? { redacted } : {}) };
}

const baselinePath = (id) => path.join(stateDir(), 'userdir', id, 'baseline.json');

// 起動中なら、ゲームに user:// の場所を聞く。止まっていれば null
async function userDirOf(values) {
  try {
    return { dir: (await bridge(values, 'userdir_info')).dir };
  } catch (e) {
    if (e.exit !== EXIT.NO_SESSION && e.exit !== EXIT.DEAD) throw e;
    return { dir: null, error: e };
  }
}

async function userdir(args) {
  const { values } = parse(args, { snapshot: { type: 'boolean' }, diff: { type: 'boolean' }, all: { type: 'boolean' }, lines: { type: 'string', default: '20' }, 'show-secrets': { type: 'boolean' } });
  if (!!values.snapshot === !!values.diff) throw usage('--snapshot か --diff のどちらかを指定してください', 'godra userdir --snapshot → 操作 → godra userdir --diff');
  const maxLines = intOf(values.lines, '--lines', { min: 0, max: 10_000 });
  const proj = target(values);
  const file = baselinePath(proj.id);
  const live = await userDirOf(values);

  if (values.snapshot) {
    if (!live.dir) throw live.error;
    const snap = scan(live.dir, !!values.all);
    const baseline = { dir: live.dir, takenAt: new Date().toISOString(), all: !!values.all, ...snap };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(baseline), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    const n = Object.keys(snap.files).length;
    return { data: { dir: live.dir, takenAt: baseline.takenAt, files: n, truncated: snap.truncated }, text: `基準を取りました: ${n} ファイル（${live.dir}）${snap.truncated ? `\nnote: ${FILES_MAX} ファイルを超えた分は見ていません` : ''}` };
  }

  let baseline;
  try { baseline = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    throw new GodraError('NO_BASELINE', 'user:// の基準がありません', { exit: EXIT.USAGE, hint: 'godra userdir --snapshot' });
  }
  // 止まったあとでも、基準を取った場所で比べられる（終了時の保存も見える）
  const dir = live.dir ?? baseline.dir;
  if (dir !== baseline.dir) throw new GodraError('USERDIR_CHANGED', `user:// の場所が、基準を取ったときと違います（${baseline.dir} → ${dir}）`, { exit: EXIT.CONFLICT, hint: 'godra userdir --snapshot で取り直してください' });
  const now = scan(dir, baseline.all); // 範囲は基準に合わせる（違うと、すべて追加に見える）
  const d = diffFiles(baseline.files, now.files, maxLines, { showSecrets: !!values['show-secrets'] });
  const notes = [];
  if (d.redacted) notes.push('秘密らしい名前（key / token / password など）の値は伏せています（--show-secrets で表示）');
  if (!live.dir) notes.push(`セッションは動いていません（${live.error.code}: ${live.error.message}）。ディスクの内容を比べました`);
  if (!!values.all !== baseline.all) notes.push(`範囲は基準に合わせています（--all ${baseline.all ? 'あり' : 'なし'}）`);
  if (now.truncated || baseline.truncated) notes.push(`${FILES_MAX} ファイルを超えた分は見ていません`);
  const out = [`${d.added.length} 追加 / ${d.changed.length} 変更 / ${d.removed.length} 削除（基準: ${baseline.takenAt}）`];
  const show = (mark, e, extra) => {
    out.push(`${mark} ${e.path} ${extra}`);
    if (e.content?.available) {
      out.push(...e.content.lines.map((l) => `    ${l}`));
      if (e.content.more) out.push(`    …+${e.content.more} more (--lines)`);
    }
  };
  for (const e of d.added) show('+', e, `${e.size}B${e.symlink ? ' symlink（たどりません）' : ''}`);
  for (const e of d.changed) show('~', e, `${e.sizeBefore}B→${e.size}B${e.rewritten ? '（内容は同じ。書き直し）' : ''}`);
  for (const e of d.removed) show('-', e, `${e.size}B`);
  out.push(...notes.map((n) => `note: ${n}`));
  return { data: { dir, takenAt: baseline.takenAt, ...d, notes }, text: out.join('\n') };
}

// ---------------------------------------------------------------- loads

const LOAD_LIMITS = [
  '--start より前に読み込んでキャッシュにあるもの（起動時のシーンなど）と、キャッシュの再利用は、出ません',
  'cached=false は、すぐ解放されたか、読み込みに失敗したか、存在の確認（ResourceLoader.exists など）だけのものです',
  'ResourceLoader を通らない読み込み（FileAccess、Image.load_from_file など）は、取れません',
];

async function loads(args) {
  const { values } = parse(args, { start: { type: 'boolean' }, log: { type: 'boolean' }, stop: { type: 'boolean' } });
  const actions = ['start', 'log', 'stop'].filter((k) => values[k]);
  if (actions.length !== 1) throw usage('--start / --log / --stop のどれか 1 つを指定してください');
  const action = actions[0];
  const r = await bridge(values, 'loads', { action });
  if (action === 'start') return { data: { ...r, limits: LOAD_LIMITS }, text: ['記録を始めました（godra loads --log で見る）', ...LOAD_LIMITS.map((n) => `note: ${n}`)].join('\n') };
  const rows = r.loads.map((l) => ({ ...l, after_ms: l.t_ms - r.since.t_ms, after_frames: l.frame - r.since.frame }));
  // 同じ時刻の同じリソースは、1 行にまとめる（--json は、まとめない）
  const counts = new Map();
  for (const l of rows) {
    const line = `+${l.after_frames}f ${(l.after_ms / 1000).toFixed(2)}s ${l.path}${l.cached === false ? ' cached=false' : ''}${l.thread ? ' thread' : ''}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const text = clip([...counts].map(([line, n]) => (n > 1 ? `${line} ×${n}` : line)), '--json で全部');
  return {
    data: { recording: r.recording, since: r.since, loads: rows, dropped: r.dropped, limits: LOAD_LIMITS },
    text: [`${rows.length} 件${r.recording ? '（記録中）' : '（停止）'}${r.dropped ? ` 上限を超えて ${r.dropped} 件を捨てました` : ''}`, ...text, ...LOAD_LIMITS.map((n) => `note: ${n}`)].join('\n'),
  };
}

export const commands = { perf, physics, audio, userdir, loads };
