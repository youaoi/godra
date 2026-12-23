// `godra test` の実行本体: シナリオの実行（runScenario）、再試行、並列、並列のときのプロジェクトの作業用コピー。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cloneArgs } from './fleet-cache.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GodraError, EXIT } from './errors.js';
import { packageRoot } from './paths.js';
import { clip, failureDetail, failureMessage } from './testreport.js';

// シナリオの実行は src/core/scenario.js（runScenario / loadScenario）。
// 開発中でそれがまだ無いときだけ、GODRA_SCENARIO_MODULE が指す同じ約束の代役を読む。
export async function loadScenarioModule() {
  const real = fileURLToPath(new URL('./scenario.js', import.meta.url));
  if (fs.existsSync(real)) return import(pathToFileURL(real).href);
  const alt = process.env.GODRA_SCENARIO_MODULE;
  if (alt) return import(pathToFileURL(path.resolve(alt)).href);
  throw new GodraError('NO_SCENARIO_MODULE', 'シナリオの実行機能（src/core/scenario.js）が見つかりません', { exit: EXIT.GAME });
}

const posix = (p) => p.split(path.sep).join('/');
const inside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

// ---- 並列のときの作業用コピー ------------------------------------------------

// コピーしないもの: .git（履歴は要らない）、godra が置くリンクと override.cfg（コピー先で置き直す）、成果物のフォルダ。
// .godot は import のキャッシュなので、そのままコピーして使い回す（コピー先で import し直さない）。
function copyFilter(projectDir, skip) {
  return (src) => {
    const name = path.basename(src);
    if (name === '.git' || name === '.godra_bridge') return false;
    if (skip.some((s) => path.resolve(src) === s)) return false;
    if (name === 'override.cfg' && path.dirname(src) === projectDir) {
      try { if (fs.readFileSync(src, 'utf8').startsWith('; godra-managed')) return false; } catch { /* 読めなければコピーする */ }
    }
    return true;
  };
}

const active = new Set(); // 後始末が要る作業場所
let tmpRoot = null;
let handlersOn = false;
const interrupt = new AbortController(); // 中断したら、実行中の step（godra start など）を先に止める

function stopSessionsSync(home, bin) {
  try { spawnSync(process.execPath, [bin, 'stop', '--all', '--force'], { env: { ...process.env, GODRA_HOME: home }, timeout: 30_000, stdio: 'ignore' }); } catch { /* 無ければよい */ }
}

// 止めた Godot やサブプロセスが、消している最中にファイルを作り直すことがある（macOS で見た）ので、消えるまで数回やり直す
function rmRetrySync(dir) {
  for (let i = 0; i < 8; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* やり直す */ }
    if (!fs.existsSync(dir)) return;
    sleepSync(250);
  }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 起動の途中の supervisor と Godot は、session.json がまだ無く、stop では止められない。clone 中の cp も同じ。
// 残すと、消したあとで作業場所を作り直す（プロセスも残る）ので、この作業場所を引数に持つものを止める。
// 親を止める直前に起動された子（supervisor → Godot）もいるので、見つからなくなるまで走査する。
function killInside(dir) {
  if (process.platform === 'win32') return;
  const inDir = `${dir}${path.sep}`;
  const ours = (cmd) => cmd.includes(`__supervise ${inDir}`) || cmd.includes(`--path ${inDir}`) || (/^(\S*\/)?cp -/.test(cmd) && cmd.includes(inDir));
  for (let i = 0; i < 5; i++) {
    const r = spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    let found = 0;
    for (const line of (r.stdout ?? '').split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!m || Number(m[1]) === process.pid || !ours(m[2])) continue;
      found += 1;
      try { process.kill(Number(m[1]), 'SIGKILL'); } catch { /* 既に終わった */ }
    }
    if (!found && i > 0) return;
    sleepSync(50);
  }
}

// 中断（Ctrl-C / SIGTERM）や異常終了でも、作業場所を残さない
function cleanupAllSync(bin) {
  if (active.size) interrupt.abort(); // 先に止めないと、消したあとに supervisor を起動する
  for (const wd of [...active]) { stopSessionsSync(wd.home, bin); killInside(wd.dir); rmRetrySync(wd.dir); active.delete(wd); }
  if (tmpRoot) { rmRetrySync(tmpRoot); tmpRoot = null; }
}

function installHandlers(bin) {
  if (handlersOn) return;
  handlersOn = true;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(sig, () => { cleanupAllSync(bin); process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })[sig]); });
  }
  process.on('exit', () => cleanupAllSync(bin));
}

async function makeWorkdir({ projectDir, skip, bin }) {
  installHandlers(bin);
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'godra-test-'));
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'w-'));
  const wd = { dir, project: path.join(dir, 'project'), home: path.join(dir, 'home') };
  active.add(wd);
  fs.mkdirSync(wd.home, { recursive: true, mode: 0o700 });
  // 利用者の config.json（exec.disable などの安全側の設定）は、ジョブの状態ディレクトリにも引き継ぐ
  const conf = path.join(process.env.GODRA_HOME || path.join(os.homedir(), '.local', 'state', 'godra'), 'config.json');
  if (fs.existsSync(conf)) fs.copyFileSync(conf, path.join(wd.home, 'config.json'));
  await copyProject(projectDir, wd.project, skip);
  return wd;
}

const execFileP = promisify(execFile);
const CLONE_BATCH = 500; // 1 回の cp に渡す数（引数の長さの上限を超えないように）

// 除くもの（copyFilter）を含まないフォルダは丸ごと、含むフォルダは中を 1 段ずつ clone する
async function cloneFiltered(src, dst, filter) {
  const dirty = async (dir) => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (!filter(p) || (e.isDirectory() && await dirty(p))) return true;
    }
    return false;
  };
  await fs.promises.mkdir(dst);
  const whole = [];
  for (const e of await fs.promises.readdir(src, { withFileTypes: true })) {
    const p = path.join(src, e.name);
    if (!filter(p)) continue;
    if (e.isDirectory() && await dirty(p)) await cloneFiltered(p, path.join(dst, e.name), filter);
    else whole.push(p);
  }
  for (let i = 0; i < whole.length; i += CLONE_BATCH) await execFileP('cp', cloneArgs(whole.slice(i, i + CLONE_BATCH), `${dst}/`));
}

// --jobs の作業用コピー。macOS は APFS clone（COPYFILE_FICLONE は macOS では clone にならない）。
// clone できないときと、ほかの OS は、通常のコピー（Linux は reflink を試す）。
export async function copyProject(projectDir, dst, skip = []) {
  const filter = copyFilter(projectDir, skip);
  if (process.platform === 'darwin') {
    try {
      await cloneFiltered(projectDir, dst, filter);
      return 'clone';
    } catch {
      await fs.promises.rm(dst, { recursive: true, force: true });
    }
  }
  await fs.promises.cp(projectDir, dst, { recursive: true, filter, mode: fs.constants.COPYFILE_FICLONE, verbatimSymlinks: true });
  return 'copy';
}

function runQuiet(bin, args, env, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { env, cwd, stdio: 'ignore' });
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', () => { clearTimeout(t); resolve(); });
    child.on('close', () => { clearTimeout(t); resolve(); });
  });
}

async function removeWorkdir(wd, bin) {
  // 残っているセッション（失敗して止められなかったもの）を、このジョブの状態ディレクトリの分だけ止めてから消す
  await runQuiet(bin, ['stop', '--all', '--force'], { ...process.env, GODRA_HOME: wd.home }, os.tmpdir(), 30_000);
  killInside(wd.dir); // start が時間切れで打ち切られたときの、起動の途中のもの
  rmRetrySync(wd.dir);
  active.delete(wd);
  if (active.size === 0 && tmpRoot) { try { fs.rmdirSync(tmpRoot); tmpRoot = null; } catch { /* まだ使う */ } }
}

// ---- 結果の整え方 --------------------------------------------------------------

const slugOf = (rel, used) => {
  let s = rel.replace(/\.scenario\.json$|\.json$/, '').replace(/[^\w.-]+/g, '__').replace(/^[._]+/, '') || 'scenario';
  let n = s;
  for (let i = 2; used.has(n); i++) n = `${s}-${i}`;
  used.add(n);
  return n;
};

function stepsOf(raw) {
  return (Array.isArray(raw) ? raw : []).map((st, i) => ({
    position: i + 1,
    name: st.name ?? null,
    argv: st.argv ?? [],
    ok: !!st.ok,
    allowFail: !!st.allowFail,
    code: st.code ?? null,
    durationMs: st.durationMs ?? 0,
    out: clip(st.out ?? '', 2000),
    err: clip(st.err ?? '', 2000),
  }));
}

// runScenario の戻り値 → 1 回の試行の結果
function attemptOf(raw, ms) {
  const steps = stepsOf(raw?.steps);
  const ok = !!raw?.ok;
  const failed = ok ? null : [...steps].reverse().find((s) => !s.ok && !s.allowFail) ?? [...steps].reverse().find((s) => !s.ok) ?? null;
  return { ok, steps, failedStep: failed, error: raw?.error ? String(raw.error) : undefined, artifacts: Array.isArray(raw?.artifacts) ? raw.artifacts.map(String) : [], durationMs: raw?.durationMs ?? ms };
}

// 成果物は、アーティファクトのフォルダの外（作業用コピーの中など、あとで消えるところ）にあれば、中へ移す
function gather(artifacts, dir) {
  const kept = [];
  for (const p of artifacts) {
    if (!fs.existsSync(p)) continue;
    if (inside(path.resolve(p), dir)) { kept.push(path.resolve(p)); continue; }
    try {
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, path.basename(p));
      fs.cpSync(p, dest, { recursive: true });
      kept.push(dest);
    } catch { /* 集められないものは諦める */ }
  }
  return kept;
}

const isEmptyDir = (d) => { try { return fs.readdirSync(d).length === 0; } catch { return false; } };

// ---- 1 シナリオ ----------------------------------------------------------------

async function runOne(sc, ctx) {
  const { mod, opts } = ctx;
  const base = { name: sc.name, file: sc.rel, skipped: false, flaky: false, attempts: 0, retriedFailures: [] };
  // 先に検証する。不正なシナリオは、実行せず失敗として見せる（再試行もしない）
  try {
    const warnings = mod.loadScenario(sc.file)?.warnings ?? [];
    if (warnings.length) base.warnings = warnings;
  } catch (e) {
    return { ...base, ok: false, attempts: 1, durationMs: 0, error: e.message, steps: [], artifacts: [], failedStep: null };
  }
  const slug = slugOf(sc.rel, ctx.slugs);
  const started = Date.now();
  let last;
  const total = opts.retries + 1;
  for (let n = 1; n <= total; n++) {
    const adir = path.join(opts.artifactsDir, slug, total > 1 ? `attempt-${n}` : '');
    const t0 = Date.now();
    let wd = null;
    let raw;
    try {
      let cwd = opts.projectDir;
      let file = sc.file;
      let env = { ...process.env };
      if (opts.jobs > 1) {
        wd = await makeWorkdir({ projectDir: opts.projectDir, skip: [opts.artifactsDir], bin: opts.godraBin });
        cwd = wd.project;
        env = { ...process.env, GODRA_HOME: wd.home };
        if (inside(sc.file, opts.projectDir)) file = path.join(wd.project, path.relative(opts.projectDir, sc.file));
      }
      const limit = opts.timeoutMs + 15_000; // runScenario 自身の期限より少し遅い、最後の砦
      let timer;
      const guard = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: `タイムアウトしました（${Math.round(opts.timeoutMs / 1000)}s）`, steps: [] }), limit); });
      try {
        raw = await Promise.race([mod.runScenario(file, { cwd, env, godraBin: opts.godraBin, artifactsDir: adir, timeoutMs: opts.timeoutMs, noExec: !!opts.noExec, signal: interrupt.signal }), guard]);
      } finally {
        clearTimeout(timer);
      }
      raw.artifacts = gather(raw?.artifacts ?? [], adir);
    } catch (e) {
      raw = { ok: false, error: e.message, steps: [], artifacts: [] };
    } finally {
      if (wd) await removeWorkdir(wd, opts.godraBin);
    }
    last = attemptOf(raw, Date.now() - t0);
    if (last.ok) {
      // 成功した試行の成果物は要らない（失敗のときのためのもの）
      fs.rmSync(adir, { recursive: true, force: true });
      last.artifacts = [];
      break;
    }
    if (isEmptyDir(adir)) fs.rmdirSync(adir);
    if (n === total || opts.bailRequested?.()) break;
    const failedTry = { ...base, failedStep: last.failedStep, error: last.error, artifacts: last.artifacts };
    base.retriedFailures.push({ message: failureMessage(failedTry), type: last.failedStep ? 'StepFailed' : 'ScenarioError', detail: failureDetail(failedTry) });
  }
  const sdir = path.join(opts.artifactsDir, slug);
  if (isEmptyDir(sdir)) fs.rmdirSync(sdir);
  const attempts = base.retriedFailures.length + 1;
  const r = { ...base, ok: last.ok, attempts, flaky: last.ok && attempts > 1, durationMs: Date.now() - started, error: last.error, steps: last.steps, failedStep: last.failedStep, artifacts: last.artifacts };
  if (!r.ok) writeFailureFiles(r, path.join(opts.artifactsDir, slug));
  // 失敗の成果物のパスは、cwd からの相対にする（読みやすさのため。外にあれば絶対のまま）
  r.artifacts = r.artifacts.map((p) => (inside(p, ctx.originCwd) ? posix(path.relative(ctx.originCwd, p)) : p));
  return r;
}

// 失敗したシナリオのフォルダに、結果（JSON と、読める形の詳細）を残す
function writeFailureFiles(r, dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'result.json'), `${JSON.stringify(r, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, 'failure.txt'), `${r.name}  (${r.file})\n\n${failureDetail(r)}\n`);
  } catch { /* 成果物が書けなくても、テスト結果は返す */ }
}

// ---- 全体 ----------------------------------------------------------------------

// scenarios: discover() の結果。opts: { projectDir, jobs, retries, bail, timeoutMs, artifactsDir, originCwd, onResult, noExec }
export async function runSuite(scenarios, opts) {
  const mod = await loadScenarioModule();
  const godraBin = path.join(packageRoot(), 'bin', 'godra.js');
  let bailed = false;
  const full = { ...opts, godraBin, bailRequested: () => opts.bail && bailed };
  const ctx = { mod, opts: full, slugs: new Set(), originCwd: opts.originCwd ?? process.cwd() };
  const results = new Array(scenarios.length);
  const started = Date.now();
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (opts.bail && bailed) return;
      const i = next++;
      if (i >= scenarios.length) return;
      const r = await runOne(scenarios[i], ctx);
      results[i] = r;
      if (!r.ok) bailed = true;
      opts.onResult?.(r);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.jobs, scenarios.length)) }, worker));
  } finally {
    // 作業場所は、各試行が自分で消す。ここは取りこぼし（例外の途中など）の最後の確認
    for (const wd of [...active]) await removeWorkdir(wd, godraBin);
  }
  // bail で実行しなかったものは、スキップとして残す
  scenarios.forEach((sc, i) => {
    if (!results[i]) {
      results[i] = { name: sc.name, file: sc.rel, ok: false, skipped: true, skipReason: '--bail のため実行していません', flaky: false, attempts: 0, durationMs: 0, steps: [], artifacts: [], retriedFailures: [], failedStep: null };
    }
  });
  return { results, durationMs: Date.now() - started };
}
