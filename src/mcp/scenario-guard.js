// MCP の input 以下の権限で走らせるシナリオの step の許可リスト。
// godra_run / godra_demo / godra_store / godra_determinism は、シナリオ（JSON のファイル）の中の step を、godra の CLI として呼ぶ。
// 何も絞らないと、MCP では exec 限定にしているコマンド（worktree rm --force、bundle --include-userdata、data export、egg serve など）を、
// シナリオ経由で呼べてしまう。そこで、MCP から走らせるときだけ（mcp/helpers.js が GODRA_SCENARIO_RESTRICT=1 を渡す）、
// 「MCP の input 以下で、同じ名前の tool として使えるコマンド」に限る。CLI から直接 godra run するときは、制限しない（利用者が自分で動かす）。
// 検査は src/core/scenario.js の loadScenario が、読んだその場で行う（検査と実行の間に、ファイルを差し替えられない）。
// 説明は docs/features/mcp-plus.md §1.5。
import { writeProblem } from './pathguard.js';

// 使えるコマンドと、その中で使えない引数（フラグ名。値は問わない）
const NONE = [];
const SAFE = {
  start: NONE, stop: ['all'], state: NONE, find: NONE, logs: NONE, freeze: NONE, thaw: NONE, step: ['until', 'report', 'allow-exec'],
  input: NONE, shot: NONE, crop: NONE, annotate: NONE, color: NONE, press: NONE, type_into: NONE, wait_for: ['expr'],
  marks: NONE, ps: NONE, ui: NONE, why: NONE, focus: NONE, scenes: NONE, timers: NONE, perf: NONE, physics: NONE, audio: NONE,
  watch: NONE, signals: NONE, loads: NONE, userdir: ['show-secrets'], snapshot: NONE, diff: NONE, rng: NONE, clock: NONE, speed: NONE,
  net: NONE, leaks: NONE, 'hang-check': NONE, 'log-query': NONE, textcheck: NONE, label: NONE, save: NONE, restore: NONE, rewind: NONE,
  film: NONE, matrix: NONE, monkey: NONE, bundle: ['show-secrets', 'include-userdata'], crashes: ['show-secrets'],
  gui: NONE, doctor: NONE, limits: NONE, config: NONE, debug: NONE, break: NONE, continue: NONE, stepover: NONE, stepin: NONE, stepout: NONE, locals: NONE,
  profile: NONE, coverage: NONE, expect: NONE, space: NONE,
};

// サブコマンドを持つコマンドは、使ってよいサブコマンドを明示する（許可リスト）。__ で始まる内部用のサブコマンド
// （coverage __collect / profile __collect / debug __serve / debug __launch）は、任意のフォルダ・id を受け取って書くので、常に断る
const SUBS = { debug: ['start'], profile: ['launch', 'start', 'stop', 'run', 'report'], coverage: ['start', 'report', 'stop'] };
// 残りの引数を godra start に転送するもの（start と同じ --data / --godot の制限をかける）
const FORWARDS_START = new Set(['start', 'debug', 'profile', 'coverage']);

// ファイルを書くフラグ（長い名前と、1 文字の名前）。値のパスは、MCP の tool と同じ検査（pathguard）を通す
const OUT_FLAGS = {
  shot: { long: ['o', 'out', 'diff-out'], short: 'o' }, crop: { long: ['o', 'out'], short: 'o' }, annotate: { long: ['o', 'out', 'wireframe'], short: 'o' },
  film: { long: ['o', 'out'], short: 'o' }, matrix: { long: ['o', 'out'], short: 'o' }, monkey: { long: ['out'] }, bundle: { long: ['o', 'out'], short: 'o' },
};

const ownArgs = (argv) => (argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv);

// フラグの値を集める。--name=値 / --name 値 / -x 値 / -x値
function valuesOf(argv, { long = [], short } = {}) {
  const out = [];
  const args = ownArgs(argv);
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const m = /^--([^=]+)(?:=([\s\S]*))?$/.exec(a);
    if (m && long.includes(m[1])) out.push(m[2] ?? args[i + 1]);
    else if (short && !a.startsWith('--') && a.startsWith(`-${short}`)) out.push(a.length > 2 ? a.slice(2) : args[i + 1]);
  }
  return out.filter((v) => typeof v === 'string');
}

// コマンドの位置引数（フラグと、その値を除く。'--' の後ろは、すべて位置引数）。MCP が記録したシナリオは、フラグを先に、位置引数を '--' の後ろに置く
const VALUE_FLAGS = {
  expect: ['timeout', 'frames', 'message', 'prop', 'eq', 'approx', 'text', 'count', 'group'],
  hook: ['arg', 'timeout'], plugin: ['arg', 'timeout'], profile: ['top', 'sort'],
};
export function positionalsOf(argv) {
  const values = new Set([...(VALUE_FLAGS[argv[0]] ?? []), 'session', 's', 'profile']);
  const out = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('-') && a.length > 1) {
      const m = /^--?([^=]+)/.exec(a);
      if (!a.includes('=') && m && values.has(m[1])) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}
// 式を評価しない expect node か（CLI の判定と同じ。位置引数の先頭が node で、パスがある）。それ以外は、GDScript の式
export const isExpectNode = (argv) => { const p = positionalsOf(argv); return p[0] === 'node' && p.length >= 2; };

const hasFlag = (argv, name) => ownArgs(argv).slice(1).some((a) => a === `--${name}` || a.startsWith(`--${name}=`));

const HINT = 'exec の権限（GODRA_MCP_PERMISSION=exec）なら通ります。CLI から godra run で直接動かす場合も、この制限はありません';

// MCP の input 以下で、この step を動かしてよいか。だめなら理由、よければ null
export function restrictedStepProblem(argv, { dir } = {}) {
  const [cmd] = argv;
  if (!Object.hasOwn(SAFE, cmd)) {
    return `${cmd} は、MCP の input 以下の権限で走らせるシナリオの中では使えません（破壊的、または任意の処理を実行しうるため）。${HINT}`;
  }
  if (cmd === 'expect' && !isExpectNode(argv)) return `expect <式> は GDScript の式を評価するので、MCP の input 以下の権限で走らせるシナリオの中では使えません（expect node は使えます）。${HINT}`;
  if (cmd === 'coverage' && positionalsOf(argv)[0] === 'run') return `coverage run は、MCP の input 以下の権限で走らせるシナリオの中では使えません。${HINT}`;
  if (Object.hasOwn(SUBS, cmd)) {
    const internal = ownArgs(argv).slice(1).find((a) => a.startsWith('__'));
    if (internal) return `${cmd} ${internal} は内部用のサブコマンドなので、MCP の input 以下の権限で走らせるシナリオの中では使えません。${HINT}`;
    const [sub] = positionalsOf(argv);
    if (!SUBS[cmd].includes(sub)) return `${cmd}${sub === undefined ? '' : ` ${sub}`} は、MCP の input 以下の権限で走らせるシナリオの中では使えません（使えるのは ${SUBS[cmd].map((s) => `${cmd} ${s}`).join(' / ')} だけです）。${HINT}`;
  }
  for (const flag of SAFE[cmd]) {
    if (hasFlag(argv, flag)) return `${cmd} --${flag} は、MCP の input 以下の権限で走らせるシナリオの中では使えません。${HINT}`;
  }
  if (FORWARDS_START.has(cmd)) {
    // --data <dir> は、ゲームのユーザーデータの置き場所を、任意のフォルダにする。MCP の godra_start には無い指定。
    // debug start / profile launch / coverage start も、残りの引数を start にそのまま渡すので、同じ制限をかける
    const data = valuesOf(argv, { long: ['data'] });
    if (data.some((v) => v !== 'isolated')) return `${cmd} --data は isolated のときだけ使えます（MCP の input 以下の権限で走らせるシナリオの中）。${HINT}`;
    // --godot は、Godot の代わりに動かす実行ファイル。MCP の godra_start には無い指定で、任意のコードの実行にあたる
    if (hasFlag(argv, 'godot')) return `${cmd} --godot は、MCP の input 以下の権限で走らせるシナリオの中では使えません（任意の実行ファイルを動かせるため）。${HINT}`;
  }
  const spec = Object.hasOwn(OUT_FLAGS, cmd) ? OUT_FLAGS[cmd] : null;
  if (spec) {
    const files = valuesOf(argv, spec);
    // shot --compare <基準> --update は、基準画像を書く
    if (cmd === 'shot' && hasFlag(argv, 'update')) files.push(...valuesOf(argv, { long: ['compare'] }));
    for (const file of files) {
      const bad = writeProblem(file, { dir, label: `${cmd} の出力先` });
      if (bad) return bad;
    }
  }
  return null;
}
