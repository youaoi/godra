// 引数の解析と、出力の整形に使う小さな道具。副作用は、takeProfile が process.env.GODRA_PROFILE を立てることだけ。
// 依存の向き: core/errors.js・core/time.js・node:util だけを見る（セッションにも、ほかの cli/*.js にも依存しない）。
// 拡張コマンド（cmd/*.js）は、これを main.js の再エクスポート経由で使う（docs/dev/parallel-brief.md「拡張の入口」）。
import { parseArgs } from 'node:util';
import { EXIT, GodraError } from '../core/errors.js';
import { parseDuration as parseDur } from '../core/time.js';

// --profile <名前> は、どのコマンドにも付けられる。環境変数にして、サブプロセス（シナリオの step など）にも引き継ぐ
export function takeProfile(argv) {
  const end = argv.includes('--') ? argv.indexOf('--') : argv.length;
  const out = [];
  for (let i = 0; i < end; i++) {
    const m = /^--profile(?:=(.*))?$/.exec(argv[i]);
    if (!m || argv[0] === '__complete') { out.push(argv[i]); continue; }
    const name = m[1] ?? argv[++i];
    if (!name || name.startsWith('-') || i >= end) throw new GodraError('USAGE', '--profile には名前が必要です（strict | dev | ci | godra.toml の [profile.<名前>]）', { exit: EXIT.USAGE });
    process.env.GODRA_PROFILE = name;
  }
  return [...out, ...argv.slice(end)];
}

export function parse(args, options, allowPositionals = false) {
  try {
    return parseArgs({ args, options: { json: { type: 'boolean' }, session: { type: 'string', short: 's' }, ...options }, allowPositionals, strict: true });
  } catch (e) {
    throw new GodraError('USAGE', e.message, { exit: EXIT.USAGE, hint: 'godra --help' });
  }
}

export const parseDuration = (s, flag) => parseDur(s, flag);

// --wait は値を省略できる（省略時は 10 秒）。parseArgs は省略可能な値を持てないので、先に補う。
export function fillWait(args) {
  const end = args.includes('--') ? args.indexOf('--') : args.length; // -- の後ろ（ゲームへの引数）は触らない
  const out = [];
  for (let i = 0; i < end; i++) {
    out.push(args[i]);
    if (args[i] === '--wait' && (i + 1 >= end || args[i + 1].startsWith('-'))) out.push('10s');
  }
  return [...out, ...args.slice(end)];
}

// "3f"・"200ms"・"1s"・数字だけ（フレーム）→ {f} か {ms}
export function parseWhen(s, flag, plainIsFrames = true) {
  const m = /^(\d+(?:\.\d+)?)(f|ms|s|m)?$/.exec(String(s));
  if (!m) throw new GodraError('USAGE', `${flag} の値が読めません: ${s}`, { exit: EXIT.USAGE, hint: '例: 3f, 200ms, 1s' });
  const unit = m[2] ?? (plainIsFrames ? 'f' : 'ms');
  if (unit === 'f') return { f: Math.round(Number(m[1])) };
  return { ms: Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[unit]) };
}

// 長い出力を MAX_LINES 行で切る／値を 1 行の文字列にする／step の結果の 1 行
const MAX_LINES = 20;
export const clip = (lines, flag = '--max') => (lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `…+${lines.length - MAX_LINES} more (${flag})`] : lines);
export const short = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

export function stepText(r) {
  let line = `+${r.frames}f t=${r.time.toFixed(2)}s`;
  if (r.met !== undefined) line += ` met=${r.met}`;
  const reps = r.reports.map((x) => `${x.expr}: ${short(x.before)}→${short(x.after)}`);
  return reps.length ? `${line}\n${reps.map((x) => `report: ${x}`).join('\n')}` : line;
}
