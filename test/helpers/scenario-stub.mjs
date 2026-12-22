// src/core/scenario.js（担当 A）が出来るまでの代役。契約（docs/dev/parallel-brief.md）と同じ形の
//   runScenario(file, { cwd, env, godraBin, artifactsDir, timeoutMs }) と loadScenario(file)
// を、steps を godra の CLI のサブプロセスで実行するだけの簡易版で用意する。
// 使い方: GODRA_SCENARIO_MODULE=<このファイル> （src/core/scenario.js が無いときだけ読まれる）
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { GodraError, EXIT } from '../../src/core/errors.js';

const bad = (message) => new GodraError('USAGE', message, { exit: EXIT.USAGE });

export function loadScenario(file) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw bad(`シナリオを読めません: ${file}（${e.message}）`); }
  if (!j || j.godra !== 1) throw bad(`"godra": 1 がありません: ${file}`);
  if (!Array.isArray(j.steps)) throw bad(`steps は配列です: ${file}`);
  j.steps.forEach((s, i) => {
    const argv = Array.isArray(s) ? s : s?.argv;
    if (!Array.isArray(argv) || !argv.every((x) => typeof x === 'string')) throw bad(`steps[${i}] は argv の配列か { argv } です: ${file}`);
  });
  return j;
}

const RELATIVE_PATH_FLAGS = new Set(['--seed', '-o', '--compare', '--diff-out']);

function exec(godraBin, argv, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [godraBin, ...argv], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 1, out, err: e.message, durationMs: Date.now() - t0 }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out: out.trim(), err: err.trim(), durationMs: Date.now() - t0 }); });
  });
}

export async function runScenario(file, { cwd = process.cwd(), env = process.env, godraBin, artifactsDir, timeoutMs = 600_000 } = {}) {
  const t0 = Date.now();
  const sc = loadScenario(file);
  const dir = path.dirname(path.resolve(file));
  const resolveArgv = (argv) => argv.map((a, i) => (RELATIVE_PATH_FLAGS.has(argv[i - 1]) && !path.isAbsolute(a) ? path.resolve(dir, a) : a));
  const deadline = t0 + timeoutMs;
  const steps = [];
  const artifacts = [];
  const record = async (name, argv, allowFail = false) => {
    const r = await exec(godraBin, argv, { cwd, env, timeoutMs: Math.max(1000, deadline - Date.now()) });
    const step = { index: steps.length, name, argv, ok: r.code === 0, allowFail, code: r.code, out: r.out, err: r.err, durationMs: r.durationMs };
    steps.push(step);
    return step;
  };
  let ok = true;
  let error;
  if (sc.start !== false) {
    const s = await record('start', ['start', ...(Array.isArray(sc.start) ? resolveArgv(sc.start) : [])]);
    ok = s.ok;
  }
  for (const raw of sc.steps) {
    if (!ok) break;
    const argv = resolveArgv(Array.isArray(raw) ? raw : raw.argv);
    const s = await record(Array.isArray(raw) ? null : raw.name ?? null, argv, !Array.isArray(raw) && !!raw.allowFail);
    if (!s.ok && !s.allowFail) ok = false;
    if (Date.now() > deadline) { ok = false; error = 'タイムアウトしました'; }
  }
  if (!ok && artifactsDir) {
    fs.mkdirSync(artifactsDir, { recursive: true });
    for (const [name, argv] of [['logs.txt', ['logs', '-n', '200']], ['ps.txt', ['ps']]]) {
      const r = await exec(godraBin, argv, { cwd, env, timeoutMs: 20_000 });
      const p = path.join(artifactsDir, name);
      fs.writeFileSync(p, `${r.out}\n${r.err}\n`);
      artifacts.push(p);
    }
  }
  if (sc.stop !== false) await record('stop', ['stop'], true);
  return { name: sc.name ?? path.basename(file).replace(/\.json$/, ''), file, ok, durationMs: Date.now() - t0, steps, artifacts, ...(error ? { error } : {}) };
}
