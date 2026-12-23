// godra unit / flaky / coverage / crashes / minimize（docs/features/testkit.md）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parse, target, parseDuration } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { intOf, setting } from '../../core/config.js';
import { packageRoot, sessionDir, stateDir } from '../../core/paths.js';
import { findProject } from '../../core/project.js';
import { findGodot } from '../../core/godot.js';
import { isAlive, readSession, reapStale } from '../../core/session.js';
import { discover, applyFilter } from '../../core/testfiles.js';
import { runSuite } from '../../core/testrunner.js';
import { runScenario, loadScenario } from '../../core/scenario.js';
import { consoleText, resultLine, summarize, toTap } from '../../core/testreport.js';
import { toJunit } from '../../core/junit.js';
import { runUnit, FRAMEWORKS } from '../../core/testkit-unit.js';
import { analyze, flakyText } from '../../core/testkit-flaky.js';
import { buildReport, reportText, DEFAULT_EXCLUDE } from '../../core/testkit-coverage.js';
import { collectorMain, coverageDir, readJson, startCollector, writeAtomic, writeWrapper } from '../../core/testkit-covrun.js';
import { collectFile, collectSession, crashesText, logFiles, splitExitWarnings } from '../../core/testkit-crashes.js';
import { redactEntries } from '../../core/redact.js';
import { minimize } from '../../core/testkit-minimize.js';
import { amber, emerald } from '../format.js';

export const help = [
  '  unit [--framework gut|gdunit4|auto] [--dir res://test] [--junit out.xml] [--tap] [--timeout 10m] [--artifacts <dir>] [--godot <path>] [--import auto|always|never] [-- ランナーへの引数]',
  '        プロジェクトに入っている GUT / gdUnit4 を headless で動かし、結果を godra の形にそろえる。全部成功で 0、失敗で 1（アドオンは入れない）',
  '  flaky <シナリオ…> [--runs 10] [--jobs M] [--filter <グロブ>] [--timeout 10m] [--artifacts <dir>] [--no-exec] [--exit-zero]',
  '        同じシナリオを何度も流し、失敗率・失敗した step・所要時間のばらつきを出す。1 回でも失敗すれば 1',
  '  coverage start [start の引数…] | report [--all] [--exclude <グロブ>]... [--no-default-exclude] | stop | run <シナリオ…>',
  '        通ったシーン・スクリプト・関数（呼び出し回数）を記録する。行単位は未対応。関数の回数は、coverage で起動したときだけ取れる',
  '  crashes [ログやフォルダ…] [--limit 10] [--fail] [--show-secrets]   スクリプトエラー・クラッシュ・ハングを、直前の入力つきで集める',
  '        （--fail は 1 件でもあれば exit 1。終了時の定型の警告は別に出し、対象外。key / token などの値は伏せる）',
  '  minimize <シナリオ> [-o out.scenario.json] [--runs N] [--max-tests 200] [--match <正規表現>] [--script-error] [--timeout 5m] [--no-exec] [--force]',
  '        落ちるシナリオの steps を、同じ落ち方をする範囲でできるだけ短くする（ddmin）',
];

// ゲーム側の拡張（testkit_events）が、セッションのフォルダを知るため。supervisor と Godot に引き継がれる
process.env.GODRA_TESTKIT_STATE = path.resolve(stateDir());

const BIN = () => path.join(packageRoot(), 'bin', 'godra.js');
const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });
const wantJsonOf = (values) => !!values.json || process.env.GODRA_FORMAT === 'json';

function writeJunit(file, name, results, durationMs) {
  const f = path.resolve(file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, toJunit({ name, results, durationMs, timestamp: new Date().toISOString(), hostname: os.hostname() }));
}

// ------------------------------------------------------------ unit

async function unit(args) {
  const sep = args.indexOf('--');
  const extra = sep >= 0 ? args.slice(sep + 1) : [];
  const { values } = parse(sep >= 0 ? args.slice(0, sep) : args, {
    framework: { type: 'string', default: 'auto' }, dir: { type: 'string' }, junit: { type: 'string' }, tap: { type: 'boolean' },
    timeout: { type: 'string', default: '10m' }, artifacts: { type: 'string' }, godot: { type: 'string' },
    import: { type: 'string', default: 'auto' }, 'exit-zero': { type: 'boolean' },
  });
  if (!['auto', 'always', 'never'].includes(values.import)) throw usage('--import は auto|always|never');
  const proj = target(values);
  if (!proj.dir) throw usage('プロジェクトのフォルダが分かりません', 'Godot プロジェクトの中で実行してください');
  const r = await runUnit({
    projectDir: proj.dir, framework: values.framework, dir: values.dir, extra, godot: values.godot, importMode: values.import,
    timeoutMs: parseDuration(values.timeout, '--timeout'),
    artifactsDir: path.resolve(values.artifacts ?? path.join(sessionDir(proj.id), 'unit')),
  });
  const results = r.results;
  if (!results.length && !r.parseErrors.length) {
    throw new GodraError('NO_TESTS', 'テストが 1 件も実行されませんでした', { exit: EXIT.USAGE, hint: `--dir を確認してください。ログ: ${r.log}` });
  }
  const extraFail = (name, error) => results.push({ name, file: 'godra-unit', ok: false, skipped: false, flaky: false, attempts: 1, durationMs: 0, steps: [], artifacts: [], retriedFailures: [], failedStep: null, error });
  // 読めないテストファイルは数から消えるので、失敗として見せる
  for (const e of r.parseErrors) extraFail('読み込みエラー', e);
  // gdUnit4 の 101 は警告（残ったノードなど）。それ以外の異常な終了は、結果が全部成功でも失敗にする
  const okCodes = r.framework === 'gdunit4' ? [0, 101] : [0];
  if (results.every((x) => x.ok) && !okCodes.includes(r.exitCode)) extraFail('ランナーの終了', `${FRAMEWORKS[r.framework].title} が ${r.signal ?? `code=${r.exitCode}`} で終了しました（ログ: ${r.log}）`);
  const summary = summarize(results, r.durationMs);
  if (values.junit) writeJunit(values.junit, `godra-unit-${r.framework}`, results, r.durationMs);
  if (!summary.ok && !values['exit-zero']) process.exitCode = EXIT.GAME;
  const data = { framework: r.framework, ...summary, exitCode: r.exitCode, parseErrors: r.parseErrors, log: r.log, results };
  if (values.tap && !wantJsonOf(values)) return { data, text: toTap(results).trimEnd() };
  const lines = results.map((x) => resultLine(x, { ok: emerald, warn: amber }));
  return { data, text: `${FRAMEWORKS[r.framework].title}\n${lines.join('\n')}\n${consoleText(results, summary)}` };
}

// ------------------------------------------------------------ flaky

async function flaky(args) {
  const { values, positionals } = parse(args, {
    runs: { type: 'string', default: '10' }, jobs: { type: 'string', default: '1' }, filter: { type: 'string', multiple: true },
    timeout: { type: 'string', default: '10m' }, artifacts: { type: 'string', default: './godra-artifacts' },
    'no-exec': { type: 'boolean' }, 'exit-zero': { type: 'boolean' },
  }, true);
  const runs = intOf(values.runs, '--runs', { min: 2, max: 1000 });
  const jobs = intOf(values.jobs, '--jobs', { min: 1, max: 32 });
  const timeoutMs = parseDuration(values.timeout, '--timeout');
  if (!positionals.length) throw usage('godra flaky <シナリオ…> [--runs N] [--jobs M]');
  const cwd = process.cwd();
  const artifactsDir = path.resolve(cwd, values.artifacts);
  const list = applyFilter(discover(positionals, { cwd, skip: [artifactsDir] }), values.filter);
  if (!list.length) throw new GodraError('NO_SCENARIOS', '実行できるシナリオがありません', { exit: EXIT.USAGE });
  const proj = target(values);
  if (!proj.dir) throw usage('プロジェクトのフォルダが分かりません', 'Godot プロジェクトの中で実行してください');
  const all = Array.from({ length: runs }, () => list).flat();
  let done = 0;
  const stream = !wantJsonOf(values);
  const { results, durationMs } = await runSuite(all, {
    projectDir: proj.dir, jobs, retries: 0, bail: false, timeoutMs, artifactsDir, originCwd: cwd,
    noExec: !!values['no-exec'] || setting('exec.disable'),
    onResult: stream ? (r) => process.stdout.write(`[${++done}/${all.length}] ${resultLine(r, { ok: emerald, warn: amber })}\n`) : undefined,
  });
  const scenarios = list.map((sc, i) => analyze(sc.name, sc.rel, Array.from({ length: runs }, (_, k) => results[k * list.length + i])));
  const ok = scenarios.every((s) => s.verdict === 'stable');
  if (!ok && !values['exit-zero']) process.exitCode = EXIT.GAME;
  // 失敗の成果物の場所は、実行ごとに違う
  const artifacts = results.flatMap((r) => r.artifacts);
  return { data: { ok, runs, durationMs, scenarios, artifacts }, text: flakyText(scenarios) };
}

// ------------------------------------------------------------ coverage

const covPaths = (id) => {
  const dir = coverageDir(id);
  return { dir, data: path.join(dir, 'data.json'), meta: path.join(dir, 'meta.json'), collector: path.join(dir, 'collector.json') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const liveOf = (id) => { reapStale(id); const s = readSession(id); return s && isAlive(s.pid) ? s : null; };

function killCollector(p) {
  const c = readJson(p.collector);
  if (c?.pid && isAlive(c.pid)) { try { process.kill(c.pid, 'SIGTERM'); } catch { /* 終わった */ } }
  fs.rmSync(p.collector, { force: true });
}

function prepare(proj) {
  const p = covPaths(proj.id);
  killCollector(p);
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  fs.rmSync(p.data, { force: true });
  writeAtomic(p.meta, JSON.stringify({ projectDir: proj.dir, startedAt: new Date().toISOString() }));
  return p;
}

const REPORT_OPTIONS = { all: { type: 'boolean' }, exclude: { type: 'string', multiple: true }, 'no-default-exclude': { type: 'boolean' } };

function reportOf(p, values) {
  const meta = readJson(p.meta);
  const data = readJson(p.data);
  if (!meta || !data) throw new GodraError('NO_COVERAGE', 'coverage の記録がありません', { exit: EXIT.NO_SESSION, hint: 'godra coverage start か godra coverage run <シナリオ>' });
  if (!data.connections) throw new GodraError('NO_COVERAGE', 'ゲームが coverage の受け側につながりませんでした', { exit: EXIT.GAME, hint: 'godra coverage start --restart' });
  const exclude = [...(values['no-default-exclude'] ? [] : DEFAULT_EXCLUDE), ...(values.exclude ?? [])];
  const report = buildReport(meta.projectDir, data, { exclude });
  const warnings = data.dropped ? [`デバッガの知らせを ${data.dropped} 件取りこぼしました（関数の回数が少なく出ている可能性があります）`] : [];
  return { data: { ...report, startedAt: meta.startedAt, warnings }, text: [reportText(report, { all: !!values.all }), ...warnings.map((w) => `warning: ${w}`)].join('\n') };
}

const runGodra = (argv, env) => new Promise((resolve) => {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [BIN(), ...argv], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => resolve({ code: 1, out, err: e.message }));
  child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
});

async function coverageStart(args) {
  // --godot は差し替えるので抜き出し、ほかは godra start にそのまま渡す
  const sep = args.indexOf('--');
  const own = sep >= 0 ? args.slice(0, sep) : args;
  const rest = [];
  let godot;
  for (let i = 0; i < own.length; i++) {
    if (own[i] === '--godot') godot = own[++i];
    else if (own[i].startsWith('--godot=')) godot = own[i].slice(8);
    else if (own[i] !== '--json') rest.push(own[i]);
  }
  const proj = findProject();
  if (liveOf(proj.id) && !rest.includes('--restart')) {
    throw new GodraError('ALREADY_RUNNING', `${proj.name} は既に起動しています`, { exit: EXIT.CONFLICT, hint: 'godra coverage start --restart（動いているゲームには、あとから関数の計測を足せません）' });
  }
  const real = findGodot(godot);
  // 動いているものは、受け側を入れ替える前に止める（前の coverage は、終わりの集計を受け側に送る）
  if (liveOf(proj.id)) await runGodra(['stop', '-s', proj.id], process.env);
  const p = prepare(proj);
  const collector = spawn(process.execPath, [BIN(), 'coverage', '__collect', p.dir], { detached: true, stdio: 'ignore' });
  collector.unref();
  const deadline = Date.now() + 10_000;
  while (!readJson(p.collector)) {
    if (Date.now() > deadline) throw new GodraError('TIMEOUT', 'coverage の受け側が起動しませんでした', { exit: EXIT.TIMEOUT });
    await sleep(50);
  }
  const wrapper = writeWrapper(p.dir, { godot: real, port: readJson(p.collector).port });
  const r = await runGodra(['start', ...rest, '--godot', wrapper, '--json', ...(sep >= 0 ? args.slice(sep) : [])], { ...process.env, GODRA_COVERAGE: '1' });
  if (r.code !== 0) {
    killCollector(p);
    let e = null;
    try { e = JSON.parse(r.err.split('\n').pop()).error; } catch { /* そのまま */ }
    throw new GodraError(e?.code ?? 'ERROR', e?.message ?? r.err, { exit: r.code ?? EXIT.GAME, hint: e?.hint });
  }
  const session = JSON.parse(r.out).result;
  return { data: { coverage: true, session }, text: `coverage started ${session.name}（${session.mode}）\n  操作のあと godra coverage report、終わりは godra coverage stop` };
}

async function coverageRun(args) {
  const { values, positionals } = parse(args, { ...REPORT_OPTIONS, timeout: { type: 'string', default: '10m' }, 'no-exec': { type: 'boolean' } }, true);
  if (!positionals.length) throw usage('godra coverage run <シナリオ…>');
  const timeoutMs = parseDuration(values.timeout, '--timeout');
  const list = discover(positionals, { cwd: process.cwd() });
  if (!list.length) throw new GodraError('NO_SCENARIOS', '実行できるシナリオがありません', { exit: EXIT.USAGE });
  const projects = new Map();
  for (const sc of list) {
    if (loadScenario(sc.file).start === null) throw usage(`${sc.rel}: coverage run には、シナリオの start が必要です（計測つきで起動するため）`);
    const proj = findProject(path.dirname(sc.file));
    projects.set(proj.id, proj);
  }
  if (projects.size > 1) throw usage('coverage run は、1 つのプロジェクトのシナリオだけをまとめて実行できます');
  const [proj] = projects.values();
  if (liveOf(proj.id)) throw new GodraError('ALREADY_RUNNING', `${proj.name} は既に起動しています`, { exit: EXIT.CONFLICT, hint: 'godra stop（coverage start 中なら、godra coverage stop してから）' });
  const p = prepare(proj);
  const c = await startCollector(p.dir);
  const scenarios = [];
  try {
    const wrapper = writeWrapper(p.dir, { godot: findGodot(), port: c.port });
    const env = { ...process.env, GODRA_GODOT: wrapper, GODRA_COVERAGE: '1' };
    const noExec = !!values['no-exec'] || setting('exec.disable');
    for (const sc of list) {
      const r = await runScenario(sc.file, { env, timeoutMs, noExec });
      scenarios.push({ name: r.name, file: sc.rel, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
      for (let i = 0; i < 100 && c.collector.state.active > 0; i++) await sleep(100);
    }
  } finally {
    c.close();
  }
  if (scenarios.some((s) => !s.ok)) process.exitCode = EXIT.GAME;
  const r = reportOf(p, values);
  return { data: { ...r.data, scenarios }, text: `${scenarios.map((s) => `${s.ok ? '✓' : '✗'} ${s.name}${s.error ? `  ${s.error}` : ''}`).join('\n')}\n\n${r.text}` };
}

async function coverage(args) {
  const [sub, ...rest] = args;
  if (sub === '__collect') { await collectorMain(rest[0]); return {}; }
  if (sub === 'start') return coverageStart(rest);
  if (sub === 'run') return coverageRun(rest);
  if (sub === 'report' || sub === 'stop') {
    const { values } = parse(rest, REPORT_OPTIONS);
    const proj = target(values);
    const p = covPaths(proj.id);
    if (sub === 'stop') {
      const live = liveOf(proj.id);
      if (live) {
        const r = await runGodra(['stop', '-s', proj.id], process.env);
        if (r.code !== 0 && r.code !== EXIT.NO_SESSION) throw new GodraError('ERROR', r.err, { exit: r.code ?? EXIT.GAME });
      }
      for (let i = 0; i < 100 && (readJson(p.data)?.active ?? 0) > 0; i++) await sleep(100);
      killCollector(p);
    } else if (readJson(p.collector)) {
      await sleep(500); // 直前のフレームの分が届くのを待つ
    }
    return reportOf(p, values);
  }
  throw usage('godra coverage start [start の引数…] | report | stop | run <シナリオ…>');
}

// ------------------------------------------------------------ crashes

async function crashes(args) {
  const { values, positionals } = parse(args, { limit: { type: 'string', default: '10' }, fail: { type: 'boolean' }, 'show-secrets': { type: 'boolean' } }, true);
  const limit = intOf(values.limit, '--limit', { min: 0, max: 500 });
  let entries;
  let inputsRecorded = false;
  if (positionals.length) {
    entries = positionals.flatMap((t) => {
      if (!fs.existsSync(t)) throw usage(`${t} が見つかりません`);
      return logFiles(path.resolve(t)).flatMap((f) => collectFile(f, { limit }));
    });
  } else {
    const proj = target(values);
    const r = collectSession(sessionDir(proj.id), { limit });
    if (!r) throw new GodraError('NO_SESSION', `${proj.name} のログがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
    entries = r.entries;
    inputsRecorded = r.inputsRecorded;
  }
  const split = splitExitWarnings(values['show-secrets'] ? entries : redactEntries(entries));
  entries = split.entries;
  const byKind = {};
  for (const e of entries) byKind[e.kind] = (byKind[e.kind] ?? 0) + e.count;
  if (values.fail && entries.length) process.exitCode = EXIT.GAME;
  return { data: { ok: entries.length === 0, total: entries.length, byKind, inputsRecorded, entries, exitWarnings: split.exitWarnings }, text: crashesText(entries, split.exitWarnings) };
}

// ------------------------------------------------------------ minimize

async function minimizeCmd(args) {
  const { values, positionals } = parse(args, {
    o: { type: 'string', short: 'o' }, runs: { type: 'string', default: '1' }, 'max-tests': { type: 'string', default: '200' },
    match: { type: 'string' }, 'script-error': { type: 'boolean' }, timeout: { type: 'string', default: '5m' }, 'no-exec': { type: 'boolean' }, force: { type: 'boolean' },
  }, true);
  if (positionals.length !== 1) throw usage('godra minimize <シナリオ> [-o out.scenario.json] [--runs N]');
  if (values.match !== undefined) {
    try { new RegExp(values.match); } catch { throw usage(`--match が正規表現として読めません: ${values.match}`); }
  }
  const stream = !wantJsonOf(values);
  const r = await minimize(positionals[0], {
    out: values.o, runs: intOf(values.runs, '--runs', { min: 1, max: 100 }), maxTests: intOf(values['max-tests'], '--max-tests', { min: 2, max: 10_000 }),
    match: values.match, scriptError: !!values['script-error'], noExec: !!values['no-exec'] || setting('exec.disable'),
    timeoutMs: parseDuration(values.timeout, '--timeout'), force: !!values.force,
    onTest: stream ? (t) => process.stdout.write(`  試行 ${t.tests}: ${t.steps} step → ${t.hit ? '再現' : '再現せず'}\n`) : undefined,
  });
  const text = [
    `${r.before} step → ${r.after} step（${r.tests} 回の実行、条件: ${r.target.description}）${r.complete ? '' : ' ※ --max-tests に達したので、まだ縮む可能性があります'}`,
    ...r.steps.map((s) => `  [${s.index}] ${JSON.stringify(s.argv)}`),
    `wrote ${r.out}`,
  ].join('\n');
  return { data: r, text };
}

export const commands = { unit, flaky, coverage, crashes, minimize: minimizeCmd };
