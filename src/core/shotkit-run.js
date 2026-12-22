// demo / store のための、シナリオの再生。runScenario は step の間に撮れないので、loadScenario で読んで、ここで 1 step ずつ CLI を呼ぶ。
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { packageRoot } from './paths.js';
import { findProject } from './project.js';
import { loadScenario, stepLabel } from './scenario.js';

const fail = (message, hint) => new GodraError('SCENARIO_FAILED', message, { exit: EXIT.GAME, hint });

const runsCode = (argv) => argv[0] === 'exec' || argv.some((a) => /^--(until|report|allow-exec)(=|$)/.test(a));

export function openScenario(file, { noExec }) {
  const sc = loadScenario(file);
  findProject(sc.dir); // プロジェクトが無ければ、始める前に知らせる
  if (noExec) {
    const i = sc.steps.findIndex((s) => runsCode(s.argv));
    if (i >= 0) throw new GodraError('EXEC_DISABLED', `steps[${i}]: 任意のコードを実行する step は、--no-exec の実行では使えません（exec / --until / --report / --allow-exec）`, { exit: EXIT.WRONG_MODE });
    if (sc.start === null) throw new GodraError('EXEC_DISABLED', '--no-exec の実行には、シナリオの start が必要です', { exit: EXIT.WRONG_MODE });
  }
  return sc;
}

export function cli(argv, { cwd, timeoutMs = 300_000 }) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.GODRA_FORMAT;
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn(process.execPath, [path.join(packageRoot(), 'bin', 'godra.js'), ...argv], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 1, out, err: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out: out.trim(), err: err.trim() }); });
  });
}

export function stepError(step, index, r) {
  return fail(`step ${index + 1}（${stepLabel(step)}）が失敗しました（exit ${r.code}）\n  argv: godra ${step.argv.join(' ')}\n  ${r.err || r.out}`);
}

// シナリオの start を（--gui を足して）実行し、body を呼んで、自分で起動したものは止める
export async function withSession(sc, { noExec, keep = false }, body) {
  let started = false;
  if (sc.start !== null) {
    let args = sc.start.includes('--gui') ? sc.start : [...sc.start, '--gui'];
    if (noExec) args = [...args.filter((a) => a !== '--allow-exec' && a !== '--no-exec'), '--no-exec'];
    const r = await cli(['start', ...args], { cwd: sc.dir });
    if (r.code !== 0) throw fail(`start が失敗しました（exit ${r.code}）\n  ${r.err || r.out}`);
    started = true;
  }
  try {
    return await body();
  } finally {
    if (started && sc.stop && !keep) {
      const r = await cli(['stop'], { cwd: sc.dir, timeoutMs: 60_000 });
      if (r.code !== 0 && r.code !== EXIT.NO_SESSION) await cli(['stop', '--force'], { cwd: sc.dir, timeoutMs: 60_000 });
    }
  }
}

const frameCount = (v) => {
  const m = /^(\d+)f?$/.exec(String(v));
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
};

// 時間を進める step を、細かく分ける。`step N` と `input … --then-step N` が対象。
// → { before: 先に実行する argv（無ければ null）, frames: 進めるフレーム数（分けられなければ 0） }
export function splitStep(argv) {
  if (argv[0] === 'step') {
    const rest = argv.slice(1).filter((a) => a !== '--json');
    if (rest.length === 0) return { before: null, frames: 1 };
    if (rest.length === 1 && frameCount(rest[0])) return { before: null, frames: frameCount(rest[0]) };
  }
  if (argv[0] === 'input') {
    const i = argv.findIndex((a) => a === '--then-step' || a.startsWith('--then-step='));
    if (i >= 0) {
      const eq = argv[i].includes('=');
      const n = frameCount(eq ? argv[i].slice(argv[i].indexOf('=') + 1) : argv[i + 1]);
      if (n) return { before: [...argv.slice(0, i), ...argv.slice(i + (eq ? 1 : 2))], frames: n };
    }
  }
  return { before: argv, frames: 0 };
}

// shot の step の -o（--o=）を取り出す
export function shotOutput(argv) {
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '-o' || argv[i] === '--o') return argv[i + 1] ?? null;
    if (argv[i].startsWith('--o=')) return argv[i].slice(4);
    if (argv[i].startsWith('-o') && argv[i].length > 2) return argv[i].slice(2);
  }
  return null;
}
