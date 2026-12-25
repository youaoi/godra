// 画面とログを読む: shot・logs。
// 依存の向き: ../args.js・../session-target.js・core/（ctl・shotcompare・config・session）。
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { EXIT, GodraError } from '../../core/errors.js';
import { sessionDir } from '../../core/paths.js';
import { isAlive, readSession } from '../../core/session.js';
import { ctlRequest } from '../../core/ctl.js';
import { setting, intOf } from '../../core/config.js';
import { readCompareOptions, finishCompare } from '../../core/shotcompare.js';
import { parse, parseDuration } from '../args.js';
import { liveSession, target } from '../session-target.js';

export async function shot(args) {
  const { values } = parse(args, {
    o: { type: 'string', short: 'o' }, mkdir: { type: 'boolean' }, 'no-mkdir': { type: 'boolean' }, 'max-width': { type: 'string' }, node: { type: 'string' }, timeout: { type: 'string', default: '15s' },
    compare: { type: 'string' }, tolerance: { type: 'string' }, 'pixel-tolerance': { type: 'string' }, mask: { type: 'string', multiple: true }, update: { type: 'boolean' }, 'diff-out': { type: 'string' },
  });
  const cmp = readCompareOptions(values); // 撮る前に、フラグのおかしさを知らせる
  const proj = target(values);
  const s = liveSession(proj);
  const out = path.resolve(values.o ?? path.join(sessionDir(proj.id), 'shots', `${new Date().toISOString().replace(/[:.]/g, '-')}.png`));
  if (values.o && !(values.mkdir || (setting('shot.mkdir') && !values['no-mkdir']))) {
    if (!fs.existsSync(path.dirname(out))) throw new GodraError('USAGE', `${path.dirname(out)} がありません`, { exit: EXIT.USAGE, hint: '--mkdir（または GODRA_SHOT_MKDIR=1）で作れます' });
  } else {
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  }
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'shot', { path: out, maxWidth: values['max-width'] ? intOf(values['max-width'], '--max-width', { min: 1, max: 16384 }) : 0, node: values.node, timeoutMs: ms }, ms + 5000);
  // 画像は、こちらが指定した out に保存される。ブリッジの応答の path は信頼しない（読むのも、表示するのも out）
  if (!cmp) return { data: { ...r, path: out }, text: out };
  const c = finishCompare(cmp, out);
  return { data: { ...r, path: out, ...c.data }, text: `${out}\n${c.text}` };
}

// ログは godot.log を直接読む。セッションが終わったあとも読める。
function readFrom(file, start) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const from = Math.min(start, size);
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    return { buf, size };
  } finally {
    fs.closeSync(fd);
  }
}

// エラー行（と、その直後の at: 行）だけを取り出す。状態を持つので、-f で読む塊をまたいでも続きが拾える。
const errorFilter = () => {
  let on = false;
  return (lines) => {
    const out = [];
    for (const l of lines) {
      if (/^(ERROR|SCRIPT ERROR|WARNING|USER ERROR|USER WARNING)/.test(l)) { on = true; out.push(l); }
      else if (on && /^\s+at:/.test(l)) out.push(l);
      else on = false;
    }
    return out;
  };
};

export async function logs(args) {
  const { values } = parse(args, {
    n: { type: 'string', short: 'n', default: '50' }, since: { type: 'string' }, errors: { type: 'boolean' }, follow: { type: 'boolean', short: 'f' },
    all: { type: 'boolean' }, 'max-bytes': { type: 'string' },
  });
  const proj = target(values);
  const file = path.join(sessionDir(proj.id), 'godot.log');
  if (!fs.existsSync(file)) throw new GodraError('NO_SESSION', `${proj.name} のログがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  const n = intOf(values.n, '-n', { min: 0 });
  const window = values.all ? Infinity : intOf(values['max-bytes'] ?? setting('logs.window'), '--max-bytes', { min: 1 });
  const size0 = fs.statSync(file).size;
  // --since があっても、読む量は window までに抑える（古い所は切り捨て。全部読むには --all）
  const since = values.since !== undefined ? intOf(values.since, '--since', { min: 0 }) : 0;
  const start = Math.max(since, Number.isFinite(window) ? size0 - window : 0, 0);
  const { buf, size } = readFrom(file, start);
  let lines = buf.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const filter = errorFilter();
  // 末尾の窓の途中から読み始めたときは、先頭の行が欠けている（文字の途中かもしれない）ので捨てる
  if (start > 0 && values.since === undefined && lines.length > 1) lines.shift();
  if (values.errors) lines = filter(lines);
  const cut = n === 0 ? [] : lines.length > n ? lines.slice(-n) : lines;
  if (!values.follow) return { data: { lines: cut, mark: size }, text: `${cut.join('\n')}${cut.length ? '\n' : ''}# mark=${size}` };

  if (process.argv.includes('--json') || process.env.GODRA_FORMAT === 'json') throw new GodraError('USAGE', '-f は --json と一緒に使えません', { exit: EXIT.USAGE });
  let closed = false; // 読み手がパイプを閉じた（`| head` など）
  process.stdout.once('error', () => { closed = true; });
  if (cut.length) process.stdout.write(`${cut.join('\n')}\n`);
  let mark = size;
  let carry = '';
  let decoder = new StringDecoder('utf8'); // 文字の途中で切れても壊さない
  const emit = (text) => {
    carry += text;
    const parts = carry.split('\n');
    carry = parts.pop();
    const out = values.errors ? filter(parts) : parts;
    if (out.length) process.stdout.write(`${out.join('\n')}\n`);
  };
  while (!closed) {
    await new Promise((r) => setTimeout(r, 200));
    let r;
    try { r = readFrom(file, mark); } catch { break; }
    if (r.size < mark) { mark = 0; carry = ''; decoder = new StringDecoder('utf8'); continue; } // --restart などで作り直された
    mark += r.buf.length;
    emit(decoder.write(r.buf));
    const live = readSession(proj.id);
    if (r.buf.length === 0 && !(live && isAlive(live.pid))) break; // セッションが終わり、読み切った
  }
  if (closed) return {};
  emit(decoder.end());
  if (carry) process.stdout.write(`${values.errors ? '' : carry}\n`);
  return {};
}
