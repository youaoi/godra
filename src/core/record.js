// 操作の記録。record start の間、そのセッションで成功した「状態を変える・検証する」コマンドの argv を、
// <セッションのフォルダ>/record.jsonl に 1 行ずつ足す。record stop が、シナリオ JSON にして書き出す。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { findProject } from './project.js';
import { sessionDir } from './paths.js';
import { listSessions } from './session.js';
import { SCENARIO_VERSION } from './scenario.js';

// 記録するコマンド（読み取りだけの state / find / logs / ps / data / gui / config / doctor / clean は記録しない）。
// start は、最初の step の前なら、シナリオの start になる。stop は記録しない（シナリオが終わりに止める）。
export const RECORDED = new Set(['input', 'step', 'freeze', 'thaw', 'exec', 'expect', 'shot', 'wait_for', 'emit', 'call', 'type_into', 'press', 'monkey', 'hook', 'rng', 'clock', 'speed', 'net']);

const metaFile = (id) => path.join(sessionDir(id), 'record.json');
const linesFile = (id) => path.join(sessionDir(id), 'record.jsonl');
export const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,59}$/u;

export function readMeta(id) {
  try {
    return JSON.parse(fs.readFileSync(metaFile(id), 'utf8'));
  } catch {
    return null;
  }
}

function writeMeta(id, meta) {
  const f = metaFile(id);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

export function readLines(id) {
  let text = '';
  try { text = fs.readFileSync(linesFile(id), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export function startRecording(id, name) {
  if (readMeta(id)) throw new GodraError('RECORDING', '既に記録中です', { exit: EXIT.CONFLICT, hint: 'godra record stop で書き出します' });
  if (!NAME_RE.test(name)) throw new GodraError('USAGE', `--name は、英数字・日本語・. _ - の 60 文字までです（先頭は文字か数字）: ${JSON.stringify(name)}`, { exit: EXIT.USAGE });
  fs.mkdirSync(sessionDir(id), { recursive: true, mode: 0o700 });
  fs.writeFileSync(linesFile(id), '', { mode: 0o600 });
  fs.chmodSync(linesFile(id), 0o600);
  const meta = { name, startedAt: new Date().toISOString(), start: null };
  writeMeta(id, meta);
  return { ...meta, file: linesFile(id) };
}

export function recordingStatus(id) {
  const meta = readMeta(id);
  if (!meta) return { recording: false };
  return { recording: true, name: meta.name, startedAt: meta.startedAt, steps: readLines(id).length, start: meta.start, file: linesFile(id) };
}

// argv から、シナリオに入れない印（--json、-s <id>）を取り除く。-- の後ろは、そのまま。
export function cleanArgv(args) {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const out = [];
  for (let i = 0; i < end; i++) {
    const a = args[i];
    if (a === '--json') continue;
    if (a === '-s' || a === '--session') { i++; continue; }
    if (a.startsWith('--session=')) continue;
    out.push(a);
  }
  return [...out, ...args.slice(end)];
}

// コマンドが成功したあとに main() から呼ぶ。記録中でなければ何もしない。失敗しても、コマンドの結果には影響させない。
export function recordAfter(cmd, args) {
  if (cmd !== 'start' && !RECORDED.has(cmd)) return;
  try {
    const id = sessionIdOf(args);
    if (!id || !readMeta(id)) return;
    const argv = cleanArgv([cmd, ...args]);
    if (cmd === 'start') {
      const meta = readMeta(id);
      if (meta.start === null && readLines(id).length === 0) {
        writeMeta(id, { ...meta, start: argv.slice(1) }); // 最初の start は、シナリオの start になる
        return;
      }
    }
    const fixed = fixStdin(argv);
    if (!fixed) return;
    fs.appendFileSync(linesFile(id), `${JSON.stringify({ argv: fixed, cwd: process.cwd(), at: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch (e) {
    process.stderr.write(`godra: 記録に失敗しました（コマンドは成功しています）: ${e.message}\n`);
  }
}

// stdin から読むものは、あとで再生できない。exec -f <file> は、本文を取り込む。
function fixStdin(argv) {
  const warn = (m) => { process.stderr.write(`godra: record: ${m}\n`); return null; };
  const sep = argv.includes('--') ? argv.indexOf('--') : argv.length;
  if (argv[0] === 'exec') {
    const out = [];
    let code = null;
    for (let i = 0; i < sep; i++) {
      const a = argv[i];
      if (a === '-f' || a === '--file') { code = argv[++i]; continue; }
      if (a.startsWith('--file=')) { code = a.slice(7); continue; }
      out.push(a);
    }
    if (code !== null) {
      if (code === '-') return warn('標準入力から読んだ exec は記録できません（式を引数で渡してください）');
      const body = fs.readFileSync(code, 'utf8');
      return [...out, ...(body.startsWith('-') ? ['--'] : []), body, ...argv.slice(sep)];
    }
    if (argv.slice(1, sep).includes('-')) return warn('標準入力から読んだ exec は記録できません（式を引数で渡してください）');
  }
  if (argv[0] === 'input' && argv[1] === 'seq' && (argv[2] === '-' || argv[2] === undefined)) return warn('標準入力から読んだ input seq は記録できません（ファイルを渡してください）');
  return argv;
}

// -s があればその id か名前のセッション、無ければ cwd のプロジェクトの id
function sessionIdOf(args) {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const i = args.findIndex((a, k) => k < end && (a === '-s' || a === '--session' || a.startsWith('--session=')));
  let want;
  if (i >= 0) want = args[i].startsWith('--session=') ? args[i].slice(10) : args[i + 1];
  if (!want) {
    try { return findProject().id; } catch { return null; }
  }
  const live = listSessions().filter((s) => s.id === want || s.name === want);
  if (live.length === 1) return live[0].id;
  return /^[0-9a-f]{8}$/.test(want) ? want : null;
}

// 記録を、シナリオ JSON の形にして書き出す。out は絶対パス。
export function stopRecording(id, out, { force = false } = {}) {
  const meta = readMeta(id);
  if (!meta) throw new GodraError('NOT_RECORDING', '記録中ではありません', { exit: EXIT.CONFLICT, hint: 'godra record start' });
  if (fs.existsSync(out) && !force) throw new GodraError('EXISTS', `既にあります: ${out}`, { exit: EXIT.CONFLICT, hint: '--force で上書きします（記録はそのまま残るので、出力先を変えてやり直せます）' });
  const lines = readLines(id);
  // 最後の stop は、シナリオが終わりに行う。ここまでで stop を記録していないので、何もしない
  const scenario = {
    godra: SCENARIO_VERSION,
    name: meta.name,
    ...(meta.start ? { start: meta.start } : {}),
    steps: lines.map((l) => l.argv),
    ...(meta.start ? { stop: true } : {}),
  };
  const warnings = [];
  const here = path.dirname(out);
  if (lines.some((l) => path.resolve(l.cwd) !== here)) warnings.push('記録したときの cwd と出力先のフォルダが違います。相対パスを使う step（shot -o、--seed など）は、シナリオのあるフォルダが基準になるので、確かめてください');
  if (!meta.start) warnings.push('start は記録していません（record start の前に、既に起動していたため）。再生するときは、先に godra start するか、シナリオに "start" を足してください');
  if (lines.some((l) => l.argv[0] === 'exec')) warnings.push('exec の本文が、そのまま入っています。秘密の値を書いていないか確かめてください');
  fs.mkdirSync(here, { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(scenario, null, 2)}\n`, { mode: 0o600 });
  fs.rmSync(linesFile(id), { force: true });
  fs.rmSync(metaFile(id), { force: true });
  return { out, steps: lines.length, scenario, warnings };
}
