// godra crashes: ログと出来事の記録から、スクリプトエラー・クラッシュ・ハングを集めて、直前の入力と一緒に出す（純粋な解析とファイルの読み取り）。
import fs from 'node:fs';
import path from 'node:path';
import { attachDumps, readDumps, stateText } from './debug-dump.js';

const AT = /^\s*at:\s*(.*?)\s*\((res:\/\/[^():]+|[^()]+):(\d+)\)\s*$/;
const FRAME = /^\s*\[\d+\]\s*(.+)$/;
const IN_GODRA = /res:\/\/\.godra_bridge\//;

// godra のブリッジ自身の段は、利用者のコードの手がかりにならないので外す。
// 場所がエンジンの中のファイル（OS.crash や push_error）なら、呼んだ GDScript の行にする
function tidy(e) {
  e.backtrace = e.backtrace.filter((f) => !IN_GODRA.test(f));
  if (e.file && !e.file.startsWith('res://')) {
    const m = /^(.*?)\s*\((res:\/\/[^():]+):(\d+)\)/.exec(e.backtrace[0] ?? '');
    if (m) { e.func = m[1]; e.file = m[2]; e.line = Number(m[3]); }
  }
  return e;
}

// エンジンが終了時に出す、定型の後片付けの警告
const EXIT_NOISE = /(still in use|exist) at exit|\bleaked at exit|(were|was) leaked|never freed/i;
// ゲームの push_error などと区別する（GDScript の場所が無いものだけ）
const isExitWarning = (e) => e.kind === 'error' && EXIT_NOISE.test(e.message)
  && !(e.location ?? '').startsWith('res://') && !e.backtrace.length && !/^push_(error|warning)$/.test(e.func ?? '');

export function splitExitWarnings(list) {
  return { entries: list.filter((e) => !isExitWarning(e)), exitWarnings: list.filter(isExitWarning) };
}

// godot.log（の形のテキスト）→ 出来事の配列 { kind, message, file, line, func, backtrace }
export function parseLog(text) {
  const lines = text.split('\n');
  const out = [];
  const backtraceFrom = (i) => {
    const frames = [];
    for (let k = i; k < lines.length; k++) {
      const m = FRAME.exec(lines[k]);
      if (m) frames.push(m[1].trim());
      else if (frames.length || k > i + 1) break;
    }
    return frames;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // 終了時の警告（ObjectDB の leak など）は WARNING で出るので、それだけ拾う
    const warn = /^WARNING:\s*(.*)$/.exec(l);
    if (warn && EXIT_NOISE.test(warn[1])) {
      const at = AT.exec(lines[i + 1] ?? '');
      if (at && (at[1] === 'push_warning' || at[2].startsWith('res://'))) continue; // ゲームが出した警告
      out.push({ kind: 'error', message: warn[1], file: at?.[2] ?? null, line: at ? Number(at[3]) : null, func: at?.[1] ?? null, backtrace: [] });
      continue;
    }
    const head = /^(SCRIPT ERROR|USER SCRIPT ERROR|USER ERROR|ERROR):\s*(.*)$/.exec(l);
    if (head) {
      const e = { kind: head[1].includes('SCRIPT') ? 'script_error' : 'error', message: head[2], file: null, line: null, func: null, backtrace: [] };
      const at = AT.exec(lines[i + 1] ?? '');
      if (at) { e.func = at[1]; e.file = at[2]; e.line = Number(at[3]); }
      let k = i + (at ? 2 : 1);
      if (/backtrace/.test(lines[k] ?? '')) e.backtrace = backtraceFrom(k + 1);
      out.push(tidy(e));
      continue;
    }
    const crash = /handle_crash: Program crashed with signal (\d+)/.exec(l);
    if (crash) {
      // クラッシュダンプの中の GDScript のバックトレース（あれば、場所が分かる）
      let backtrace = [];
      for (let k = i + 1; k < lines.length; k++) {
        if (/GDScript backtrace/.test(lines[k])) { backtrace = backtraceFrom(k + 1); break; }
      }
      backtrace = backtrace.filter((f) => !IN_GODRA.test(f));
      const loc = /\((res:\/\/[^():]+):(\d+)\)/.exec(backtrace[0] ?? '');
      out.push({ kind: 'crash', message: `signal ${crash[1]} で終了しました`, file: loc?.[1] ?? null, line: loc ? Number(loc[2]) : null, func: backtrace[0]?.replace(/\s*\(.*$/, '') ?? null, backtrace });
    }
  }
  return out;
}

// 出来事の記録（bridge/ext/testkit_events.gd が書く NDJSON）。壊れた行（書きかけ）は飛ばす
export function parseEvents(text) {
  const out = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    try { out.push(JSON.parse(l)); } catch { /* 書きかけの行 */ }
  }
  return out;
}

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

const MAX_LOG = 8 * 1024 * 1024;
const readTail = (f) => {
  try {
    const size = fs.statSync(f).size;
    const fd = fs.openSync(f, 'r');
    const buf = Buffer.alloc(Math.min(size, MAX_LOG));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch {
    return null;
  }
};

const keyOf = (e) => `${e.kind}|${e.message}|${e.file}|${e.line}`;
const location = (file, line) => (file ? `${file}:${line}` : null);

// 1 つの場所（セッションのフォルダ、ログのファイル）の出来事をまとめる。同じ内容は 1 件にして数える
// events: parseEvents の結果。あれば、エラーごとに「直前の入力」が分かる
export function collect({ source, log = '', events = [], tombstone = null, hangReport = null, limit = 10 }) {
  const found = new Map();
  const add = (e, inputs) => {
    if (e.file?.startsWith('gdscript://')) return {}; // exec で渡したコードの失敗は、呼んだ側に返っている
    const k = keyOf(e);
    const hit = found.get(k);
    if (hit) { hit.count += 1; if (!hit.inputs.length) hit.inputs = inputs ?? []; if (!hit.backtrace.length) hit.backtrace = e.backtrace ?? []; return hit; }
    const rec = { kind: e.kind, message: e.message, location: location(e.file, e.line), func: e.func || null, backtrace: e.backtrace ?? [], count: 1, inputs: inputs ?? [], source };
    found.set(k, rec);
    return rec;
  };
  const recent = [];
  const fromEvents = new Set();
  for (const ev of events) {
    if (ev.in !== undefined) { recent.push({ frame: ev.f, input: ev.in }); if (recent.length > limit) recent.shift(); continue; }
    if (ev.err) {
      const e = tidy({ kind: ev.err.script ? 'script_error' : 'error', message: ev.err.message, file: ev.err.file, line: ev.err.line, func: ev.err.func, backtrace: ev.err.backtrace ?? [] });
      add(e, [...recent]);
      fromEvents.add(`${e.message}|${e.file}|${e.line}`);
    }
  }
  const lastInputs = [...recent];
  // ログにしか無いもの（ブリッジより前の読み込みエラー、クラッシュダンプ）を足す。出来事の記録にあるものは数えない
  for (const e of parseLog(log)) {
    if (e.kind !== 'crash' && fromEvents.has(`${e.message}|${e.file}|${e.line}`)) continue;
    add(e, e.kind === 'crash' ? lastInputs : []);
  }
  const hung = tombstone?.reason === 'HUNG' || hangReport;
  if (hung) {
    const msg = tombstone?.reason === 'HUNG' ? tombstone.message : (/^HUNG: (.*)$/m.exec(hangReport)?.[1] ?? 'メインスレッドが止まりました');
    const loc = /\((res:\/\/[^():]+):(\d+)\)/.exec(msg);
    // ハングの判定は SIGSEGV で止めるので、ログに残るクラッシュは、ハングと同じもの
    for (const [k, v] of found) if (v.kind === 'crash') found.delete(k);
    add({ kind: 'hang', message: msg, file: loc?.[1] ?? null, line: loc ? Number(loc[2]) : null }, lastInputs);
  } else if (tombstone?.reason === 'CRASHED' && ![...found.values()].some((v) => v.kind === 'crash')) {
    add({ kind: 'crash', message: tombstone.message, file: null, line: null }, lastInputs);
  }
  return [...found.values()];
}

export function collectSession(dir, opts = {}) {
  // 大きくなって切り替わった分（godot.log.1）も、続けて読む。行の途中で切り替わるので、間には何も足さない
  const parts = ['godot.log.1', 'godot.log'].map((f) => readTail(path.join(dir, f))).filter((x) => x !== null);
  const log = parts.length ? parts.join('') : null;
  const events = read(path.join(dir, 'events.jsonl'));
  if (log === null && events === null) return null;
  let tombstone = null;
  try { tombstone = JSON.parse(read(path.join(dir, 'last-exit.json'))); } catch { /* 無い */ }
  // hang-report は、起動し直しても残るので、いまのログより新しいものだけ使う
  let hang = null;
  try {
    const h = path.join(dir, 'hang-report.txt');
    if (fs.statSync(h).mtimeMs >= fs.statSync(path.join(dir, 'godot.log')).mtimeMs - 1000) hang = read(h);
  } catch { /* 無い */ }
  return {
    entries: attachDumps(collect({ source: dir, log: log ?? '', events: parseEvents(events ?? ''), tombstone, hangReport: hang, ...opts }), readDumps(dir, log), dir),
    inputsRecorded: events !== null,
  };
}

export function collectFile(file, opts = {}) {
  const log = readTail(file);
  return log === null ? [] : collect({ source: file, log, ...opts });
}

// フォルダの中の、ログらしいファイル（godra-artifacts の logs-*.txt、godot.log、*.log）
export function logFiles(target) {
  const st = fs.statSync(target);
  if (st.isFile()) return [target];
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile() && /(\.log|^logs-[\w-]+\.txt)$/.test(e.name)) out.push(f);
    }
  };
  walk(target);
  return out.sort();
}

const KIND = { crash: 'クラッシュ', hang: 'ハング', script_error: 'スクリプトエラー', error: 'エラー' };

export function crashesText(entries, exitWarnings = []) {
  const tail = exitWarnings.length ? ['終了時の警告（エラーには数えません）:', ...exitWarnings.map((e) => `  ${e.count > 1 ? `×${e.count} ` : ''}${e.message}`)] : [];
  if (!entries.length) return ['（エラー・クラッシュ・ハングはありません）', ...tail].join('\n');
  const out = [];
  for (const e of entries) {
    out.push(`${KIND[e.kind]}${e.count > 1 ? ` ×${e.count}` : ''}: ${e.message}${e.location && !e.message.includes(e.location) ? `  (${e.location})` : ''}`);
    for (const f of e.backtrace.slice(0, 5)) out.push(`    ${f}`);
    if (e.inputs.length) out.push('  直前の入力:', ...e.inputs.slice(-5).map((i) => `    f=${i.frame} ${i.input}`));
    if (e.state) out.push(...stateText(e.state));
  }
  return [...out, ...tail].join('\n');
}
