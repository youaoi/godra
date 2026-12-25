// シナリオの読み込み（検証つき）と実行。各 step は godra の CLI をサブプロセスで呼ぶ。
// 形式は docs/features/scenario.md。record が書き出すものも、同じ形。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { findProject } from './project.js';
import { packageRoot } from './paths.js';
import { isExpectNode, positionalsOf, restrictedStepProblem } from '../mcp/scenario-guard.js';

export const SCENARIO_VERSION = 1;
const TOP_KEYS = ['godra', 'name', 'description', 'start', 'steps', 'stop'];
const STEP_KEYS = ['name', 'argv', 'allowFail'];
// シナリオの中から呼べないコマンド（入れ子の実行・ブロックし続けるもの）
const FORBIDDEN = new Set(['run', 'mcp', 'record']);
const OUT_LIMIT = 64 * 1024;

const bad = (file, msg) => new GodraError('USAGE', `${file}: ${msg}`, { exit: EXIT.USAGE, hint: '形式は docs/features/scenario.md' });

const isArgv = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');

// 検証つきで読む。不正なら GodraError(USAGE)。steps は { name, argv, allowFail } にそろえて返す。
export function loadScenario(file) {
  const abs = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (e) {
    throw new GodraError('USAGE', `シナリオを読めません: ${abs}（${e.code ?? e.message}）`, { exit: EXIT.USAGE });
  }
  let j;
  try {
    j = JSON.parse(text);
  } catch (e) {
    throw bad(abs, `JSON として読めません（${e.message}）`);
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw bad(abs, '最上位はオブジェクトです');
  for (const k of Object.keys(j)) if (!TOP_KEYS.includes(k)) throw bad(abs, `未知のキー: ${k}（使えるのは ${TOP_KEYS.join(' / ')}）`);
  if (j.godra !== SCENARIO_VERSION) throw bad(abs, `"godra": ${SCENARIO_VERSION} が必要です（いまは ${JSON.stringify(j.godra)}）`);
  if (j.name !== undefined && (typeof j.name !== 'string' || j.name.trim() === '')) throw bad(abs, 'name は空でない文字列です');
  if (j.description !== undefined && typeof j.description !== 'string') throw bad(abs, 'description は文字列です');
  let start = null;
  if (j.start === true) start = [];
  else if (j.start !== undefined && j.start !== false) {
    if (!Array.isArray(j.start) || !j.start.every((x) => typeof x === 'string')) throw bad(abs, 'start は godra start の引数（文字列の配列）か、true / false です');
    start = j.start;
  }
  if (j.stop !== undefined && typeof j.stop !== 'boolean') throw bad(abs, 'stop は true / false です');
  // MCP の input 以下の権限で走らせるときは、step のコマンドを許可リストにする（mcp/helpers.js が環境変数で知らせる）。読むのは 1 回だけなので、検査したあとに差し替えられない
  const restricted = !!process.env.GODRA_SCENARIO_RESTRICT;
  if (restricted && start) {
    const why = restrictedStepProblem(['start', ...start], { dir: path.dirname(abs) });
    if (why) throw bad(abs, `start: ${why}`);
  }
  if (!Array.isArray(j.steps)) throw bad(abs, 'steps は配列です');
  const steps = j.steps.map((s, i) => {
    const at = `steps[${i}]`;
    let step;
    if (Array.isArray(s)) step = { argv: s };
    else if (typeof s === 'object' && s !== null) {
      for (const k of Object.keys(s)) if (!STEP_KEYS.includes(k)) throw bad(abs, `${at} に未知のキー: ${k}（使えるのは ${STEP_KEYS.join(' / ')}）`);
      if (s.name !== undefined && typeof s.name !== 'string') throw bad(abs, `${at}.name は文字列です`);
      if (s.allowFail !== undefined && typeof s.allowFail !== 'boolean') throw bad(abs, `${at}.allowFail は true / false です`);
      step = { name: s.name, argv: s.argv, allowFail: s.allowFail };
    } else throw bad(abs, `${at} は argv の配列か { argv } のオブジェクトです`);
    if (!isArgv(step.argv)) throw bad(abs, `${at} の argv は、空でない文字列の配列です（例: ["input", "key", "jump"]）`);
    if (step.argv[0].startsWith('-')) throw bad(abs, `${at} の argv は、コマンド名から始めてください（${JSON.stringify(step.argv[0])}）`);
    if (FORBIDDEN.has(step.argv[0])) throw bad(abs, `${at}: シナリオの中では ${step.argv[0]} を呼べません`);
    const why = restricted && restrictedStepProblem(step.argv, { dir: path.dirname(abs) });
    if (why) throw bad(abs, `${at}: ${why}`);
    return { name: step.name, argv: step.argv, allowFail: step.allowFail === true };
  });
  // steps の start は、run の「終わりに stop」の対象にならないと思い違いやすいので、知らせる
  const warnings = steps.flatMap((s, i) => (s.argv[0] === 'start' ? [`steps[${i}] の start は、最上位の "start" キーを使ってください（途中の再起動なら、そのままでかまいません。run が起動したセッションは、終わりに止めます）`] : []));
  const base = path.basename(abs).replace(/\.scenario\.json$|\.json$/, '');
  return {
    godra: SCENARIO_VERSION,
    name: j.name ?? base,
    description: j.description,
    file: abs,
    dir: path.dirname(abs),
    start,
    // stop を省くと、start を書いたときだけ、終わりに止める（自分で起動したものだけ片付ける）
    stop: j.stop ?? start !== null,
    keepRunning: j.stop === false, // 利用者が明示して残すとき（steps の start で起動したものにも効く）
    warnings,
    steps,
  };
}

const clip = (s, n = OUT_LIMIT) => (s.length > n ? `${s.slice(0, n / 2)}\n…(${s.length - n} 文字省略)…\n${s.slice(-n / 2)}` : s);

export function stepLabel(step) {
  if (step.name) return step.name;
  const t = step.argv.join(' ').replace(/\s+/g, ' ');
  return t.length > 80 ? `${t.slice(0, 77)}…` : t;
}

// godra の CLI を 1 回呼ぶ。終了コードと出力を返す（失敗しても投げない）
function runCli(argv, { cwd, env, godraBin, timeoutMs, signal }) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let timedOut = false;
    const child = spawn(process.execPath, [godraBin, ...argv], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (code, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, out: clip(out.trim()), err: clip(`${err.trim()}${extra ? `${err.trim() ? '\n' : ''}${extra}` : ''}`), durationMs: Date.now() - t0, timedOut });
    };
    const kill = () => { try { child.kill('SIGKILL'); } catch { /* 既に終わった */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { if (out.length < OUT_LIMIT * 4) out += d; });
    child.stderr.on('data', (d) => { if (err.length < OUT_LIMIT * 4) err += d; });
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code, sig) => finish(code ?? null, timedOut ? `${timeoutMs}ms でタイムアウトしました` : sig ? `signal ${sig}` : ''));
  });
}

// ---- --no-exec -------------------------------------------------------------
// --no-exec は、シナリオの中身がどう書かれていても効くようにする。3 段で守る:
//   1. 始める前に、任意コードになる step と、別の実行ファイル（--godot）を拒否する（noExecProblem）
//   2. step には GODRA_NO_EXEC を渡し、シナリオ内の start（入れ子の test なども含む）を --no-exec にする
//   3. step の要求には「式を評価しない」の印が付き、どのセッションに送っても supervisor が拒否する（ctl.js）

export const noExecEnv = (env) => ({ ...env, GODRA_NO_EXEC: '1', GODRA_REQUIRE_NO_EXEC: '1' });

// '--' より前が godra start のオプション。後ろはゲームへの引数
const ownArgs = (argv) => (argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv);

export function noExecStartArgs(args) {
  const own = ownArgs(args);
  return [...own.filter((a) => a !== '--allow-exec' && a !== '--no-exec'), '--no-exec', ...args.slice(own.length)];
}

// supervisor が exec: true（--no-exec で EXEC_DISABLED）として断るコマンド（bridge/ext/*.json）と、同じ範囲を、始める前に見つける。
// Godot を起動して途中まで進めてから断られる、ということがないようにする（第 3 層は、これで漏れたときのための備え）
const flagOn = (argv, name) => ownArgs(argv).some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
export function execStep(argv) {
  const [cmd] = argv;
  if (['exec', 'unit', 'call', 'emit', 'reload'].includes(cmd)) return true;
  if (cmd === 'hook') return positionalsOf(argv).length > 0; // 名前なしは一覧（実行しない）
  if (cmd === 'plugin') return positionalsOf(argv)[0] === 'call';
  if (cmd === 'expect') return !isExpectNode(argv); // expect node <path> は、式を評価しない（MCP が記録したものは、フラグが先で、位置引数が -- の後ろ）
  if (cmd === 'wait_for') return flagOn(argv, 'expr');
  return false;
}

// --no-exec で実行できないシナリオなら、理由を返す
export function noExecProblem(sc, { needStart = true } = {}) {
  const usesGodot = (argv) => ownArgs(argv).some((a) => a === '--godot' || a.startsWith('--godot='));
  const godot = '別の実行ファイルの指定（--godot）は、--no-exec の実行では使えません';
  for (const [i, { argv }] of sc.steps.entries()) {
    // unit は、セッションを使わずにプロジェクトの GDScript を直接動かす
    if (execStep(argv) || argv.some((a) => /^--(until|report|allow-exec)(=|$)/.test(a))) {
      return `steps[${i}]: 任意のコードを実行する step は、--no-exec の実行では使えません（exec / unit / call / emit / reload / hook / plugin call / expect <式> / wait_for --expr / --until / --report / --allow-exec）`;
    }
    if (usesGodot(argv)) return `steps[${i}]: ${godot}`;
  }
  if (sc.start && usesGodot(sc.start)) return `start: ${godot}`;
  if (needStart && sc.start === null) return '--no-exec の実行には、シナリオの start が必要です（既に動いているセッションが --no-exec で起動されたか、確かめられないため）';
  return null;
}

// 失敗した step の説明（エラーメッセージ・表示に使う）
export function failureText(s) {
  const lines = [`argv: godra ${s.argv.join(' ')}`, `exit: ${s.code ?? '(なし)'}`];
  if (s.out) lines.push(`out: ${s.out}`);
  if (s.err) lines.push(`err: ${s.err}`);
  return lines.join('\n');
}

// シナリオを実行する。
// cwd: file が相対パスのときの基準（既定は process.cwd()）。step は、シナリオのあるフォルダで動く（相対パスの基準になる）。
// keep: true なら、終わりに stop しない。noExec: 任意コードの実行と --godot を許さない（上の「--no-exec」）。
// sessionNoExec: 呼び出し側が --no-exec で起動済みなので、start の無いシナリオも受ける。
// projectDir: シナリオの置き場所ではなく、このプロジェクトのセッションに向けて流す（determinism）。
export async function runScenario(file, { cwd = process.cwd(), env = process.env, godraBin, artifactsDir, timeoutMs = 300_000, keep = false, noExec = false, sessionNoExec = false, signal, projectDir } = {}) {
  const sc = loadScenario(path.resolve(cwd, file));
  const bin = godraBin ?? path.join(packageRoot(), 'bin', 'godra.js');
  const merged = { ...process.env, ...env, NO_COLOR: '1' };
  const stepEnv = noExec ? noExecEnv(merged) : merged;
  delete stepEnv.GODRA_FORMAT; // 出力は人間向けの形で受ける
  if (projectDir) stepEnv.GODRA_SCENARIO_PROJECT = projectDir; // step の findProject が、cwd より優先する
  const ctx = { cwd: sc.dir, env: stepEnv, godraBin: bin, timeoutMs, signal };
  const result = { name: sc.name, file: sc.file, ok: false, durationMs: 0, start: null, steps: [], stop: null, artifacts: [], warnings: sc.warnings };
  const t0 = Date.now();
  const finishResult = () => { result.durationMs = Date.now() - t0; return result; };

  // シナリオを置いたフォルダから、プロジェクトが見つからないときは、始める前に知らせる
  try { findProject(projectDir ?? sc.dir); } catch (e) {
    result.error = e.message;
    return finishResult();
  }
  const problem = noExec ? noExecProblem(sc, { needStart: !sessionNoExec }) : null;
  if (problem) {
    result.error = problem;
    return finishResult();
  }

  let started = false;
  let startedInSteps = false;
  try {
    if (sc.start !== null) {
      const startArgs = noExec ? noExecStartArgs(sc.start) : sc.start;
      const r = await runCli(['start', ...startArgs], ctx);
      result.start = { index: -1, name: 'start', argv: ['start', ...startArgs], ok: r.code === 0, ...r };
      // 既に動いているセッション（CONFLICT）は、自分のものではないので、止めない
      started = r.code === 0;
      if (!result.start.ok) {
        result.error = `start が失敗しました（exit ${r.code}）`;
        await collectArtifacts(result, artifactsDir, ctx);
        return finishResult();
      }
    }
    for (let i = 0; i < sc.steps.length; i++) {
      const st = sc.steps[i];
      if (signal?.aborted) { result.error = '中断されました'; break; }
      const argv = noExec && st.argv[0] === 'start' ? ['start', ...noExecStartArgs(st.argv.slice(1))] : st.argv;
      const r = await runCli(argv, ctx);
      const rec = { index: i, name: stepLabel(st), argv, ok: r.code === 0, ...(st.allowFail ? { allowFail: true } : {}), ...r };
      result.steps.push(rec);
      // steps の start で起動できたら、自分のセッションとして、終わりに片付ける（既に動いていたものは失敗するので、含まれない）
      if (rec.ok && argv[0] === 'start') startedInSteps = true;
      if (!rec.ok && !st.allowFail) {
        result.error = `step ${i + 1}（${rec.name}）が失敗しました`;
        break;
      }
    }
    if (!result.error) result.ok = true;
    else if (!signal?.aborted) await collectArtifacts(result, artifactsDir, ctx);
  } finally {
    if (!keep && ((sc.start !== null && started && sc.stop) || (startedInSteps && !sc.keepRunning))) {
      // 途中で失敗しても、自分で起動したものは必ず止める。普通の stop で止まらなければ強制で止める
      let r = await runCli(['stop'], { ...ctx, signal: undefined });
      if (r.code !== 0 && r.code !== EXIT.NO_SESSION) r = await runCli(['stop', '--force'], { ...ctx, signal: undefined });
      result.stop = { index: -2, name: 'stop', argv: ['stop'], ok: r.code === 0 || r.code === EXIT.NO_SESSION, ...r };
      if (!result.stop.ok) { result.ok = false; result.error ??= `stop が失敗しました（exit ${r.code}）`; }
    }
  }
  return finishResult();
}

// 失敗したときの手がかりを artifactsDir に残す。セッションが生きているうちに呼ぶ（stop の前）。
async function collectArtifacts(result, dir, ctx) {
  if (!dir) return;
  const abs = path.resolve(dir);
  try { fs.mkdirSync(abs, { recursive: true, mode: 0o700 }); } catch { return; }
  const save = (name, text) => {
    const f = path.join(abs, name);
    fs.writeFileSync(f, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600 });
    result.artifacts.push(f);
  };
  // 手がかりを集める呼び出しは短く切る（待たせない）
  const c = { ...ctx, timeoutMs: Math.min(ctx.timeoutMs, 30_000), signal: undefined };
  for (const [name, argv] of [['logs-errors.txt', ['logs', '--errors', '-n', '200']], ['logs-tail.txt', ['logs', '-n', '200']], ['ps.txt', ['ps']], ['state.txt', ['state', '/', '--depth', '1']]]) {
    const r = await runCli(argv, c);
    if (r.code === 0 || r.out) save(name, r.out || '(なし)');
  }
  // 画面は GUI のセッションだけ（headless では exit 4 で失敗するので、残らない）
  const png = path.join(abs, 'screen.png');
  const shot = await runCli(['shot', '-o', png], c);
  if (shot.code === 0 && fs.existsSync(png)) result.artifacts.push(png);
}

// 結果を人間向けの文にする
export function resultText(r) {
  const mark = (s) => (s.ok ? '✓' : '✗');
  const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const lines = [`scenario ${r.name}（${r.file}）`];
  const row = (s, label) => {
    lines.push(`  ${mark(s)} ${label} ${s.allowFail && !s.ok ? '(allowFail) ' : ''}(${secs(s.durationMs)})`);
    if (!s.ok && !s.allowFail) lines.push(...failureText(s).split('\n').map((l) => `      ${l}`));
  };
  if (r.start) row(r.start, `start ${r.start.argv.slice(1).join(' ')}`.trim());
  for (const s of r.steps) row(s, `[${s.index}] ${s.name}`);
  if (r.stop) row(r.stop, 'stop');
  if (r.error && !r.start && !r.steps.length) lines.push(`  ✗ ${r.error}`);
  lines.push(...(r.warnings ?? []).map((w) => `warning: ${w}`));
  const failed = r.steps.filter((s) => !s.ok && !s.allowFail).length;
  lines.push(r.ok ? `OK: ${r.steps.length} step（${secs(r.durationMs)}）` : `FAILED: ${r.error ?? '失敗'}（${r.steps.length} step を実行、失敗 ${failed}、${secs(r.durationMs)}）`);
  if (r.artifacts.length) lines.push(`artifacts: ${path.dirname(r.artifacts[0])}（${r.artifacts.map((a) => path.basename(a)).join(', ')}）`);
  return lines.join('\n');
}
