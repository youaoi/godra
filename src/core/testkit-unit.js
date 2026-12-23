// godra unit: プロジェクトに入っている GUT / gdUnit4 を headless で動かし、JUnit XML を回収して godra の結果の形にそろえる。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { dataHome, projectId } from './paths.js';
import { findGodot, isolatedEnv, runImport } from './godot.js';
import { junitToResults } from './testkit-junit.js';
import { clip } from './testreport.js';

export const FRAMEWORKS = {
  gut: { title: 'GUT', runner: 'addons/gut/gut_cmdln.gd' },
  gdunit4: { title: 'gdUnit4', runner: 'addons/gdUnit4/bin/GdUnitCmdTool.gd' },
};

const INSTALL_HINT = 'addons/gut/（GUT: https://github.com/bitwes/Gut）か addons/gdUnit4/（gdUnit4: https://github.com/godot-gdunit-labs/gdUnit4）をプロジェクトに入れてください。godra は、ダウンロードも追加もしません';

export function detectFrameworks(projectDir) {
  return Object.keys(FRAMEWORKS).filter((k) => fs.existsSync(path.join(projectDir, FRAMEWORKS[k].runner)));
}

export function chooseFramework(projectDir, want = 'auto') {
  if (want !== 'auto' && !Object.hasOwn(FRAMEWORKS, want)) {
    throw new GodraError('USAGE', '--framework は gut | gdunit4 | auto です', { exit: EXIT.USAGE });
  }
  const found = detectFrameworks(projectDir);
  if (want === 'auto') {
    if (found.length === 1) return found[0];
    if (found.length === 0) throw new GodraError('NO_TEST_FRAMEWORK', 'このプロジェクトに、テストのアドオンがありません', { exit: EXIT.USAGE, hint: INSTALL_HINT });
    throw new GodraError('AMBIGUOUS', 'GUT と gdUnit4 の両方があります', { exit: EXIT.USAGE, hint: '--framework gut か --framework gdunit4 を指定してください' });
  }
  if (!found.includes(want)) {
    throw new GodraError('NO_TEST_FRAMEWORK', `${FRAMEWORKS[want].title} がありません（res://${FRAMEWORKS[want].runner} が見つかりません）`, { exit: EXIT.USAGE, hint: INSTALL_HINT });
  }
  return want;
}

// res:// の下のフォルダ。プロジェクトの外は指せない
export function resDir(dir) {
  const d = String(dir);
  if (!d.startsWith('res://') || d.split('/').includes('..') || /[\0\n\r,]/.test(d)) {
    throw new GodraError('USAGE', '--dir は res:// で始まる、プロジェクトの中のフォルダです（例: res://test）', { exit: EXIT.USAGE });
  }
  return d;
}

export function runnerArgs(framework, { projectDir, dir, reportDir, extra = [] }) {
  const base = ['--headless', '--path', projectDir];
  if (framework === 'gut') {
    // .gutconfig.json があれば、フォルダはそちらに任せる（--dir を指定したときは、指定が勝つ）
    const hasConfig = fs.existsSync(path.join(projectDir, '.gutconfig.json'));
    const dirArgs = dir || !hasConfig ? [`-gdir=${dir ?? 'res://test'}`, '-ginclude_subdirs'] : [];
    return [...base, '-s', `res://${FRAMEWORKS.gut.runner}`, ...dirArgs, '-gexit', `-gjunit_xml_file=${path.join(reportDir, 'results.xml')}`, ...extra];
  }
  // gdUnit4 は、-d（デバッガ）があると失敗の場所が分かる。--ignore-error-breaks で、エラーでは止まらないようにする
  return [...base, '-d', '--ignore-error-breaks', '-s', `res://${FRAMEWORKS.gdunit4.runner}`, '--ignoreHeadlessMode', '--continue', '-a', dir ?? 'res://test', '-rd', reportDir, '-rc', '1', ...extra];
}

// gdUnit4 は <reportDir>/report_<n>/results.xml に書く。
// GUT は、junit_xml_timestamp（.gutconfig.json など）が有効だと results_<unix 時刻>.xml にする
export function findReport(reportDir) {
  const out = [];
  const walk = (d, depth) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && depth < 2) walk(f, depth + 1);
      else if (e.isFile() && /^results(_\d+(\.\d+)?)?\.xml$/.test(e.name)) out.push(f);
    }
  };
  walk(reportDir, 0);
  return out.map((f) => [f, fs.statSync(f).mtimeMs]).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// テストファイルが読めないと、そのファイルは黙って数から消える。成功にしないために拾う
export function parseErrors(log) {
  const out = [];
  const lines = log.split('\n');
  lines.forEach((l, i) => {
    if (/SCRIPT ERROR: (Parse|Compile) Error/.test(l)) out.push(`${l.trim()} ${(lines[i + 1] ?? '').trim()}`);
  });
  return [...new Set(out)];
}

function run(godot, args, env, logFile, timeoutMs) {
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(logFile, 'w', 0o600);
    // プロセスグループごと止める（テストが子プロセスを作っても残さない）
    const child = spawn(godot, args, { env, stdio: ['ignore', fd, fd], detached: process.platform !== 'win32' });
    fs.closeSync(fd);
    let timedOut = false;
    const kill = () => { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* 既に終わった */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onSig = () => { kill(); process.exit(130); };
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);
    const off = () => { clearTimeout(timer); process.off('SIGINT', onSig); process.off('SIGTERM', onSig); };
    child.on('error', (e) => { off(); reject(new GodraError('DEAD', `Godot を起動できません: ${e.message}`, { exit: EXIT.DEAD })); });
    child.on('close', (code, signal) => { off(); resolve({ code, signal, timedOut }); });
  });
}

const tail = (s, n) => s.trimEnd().split('\n').slice(-n).join('\n');

// 戻り値: { framework, results, exitCode, signal, parseErrors, log, durationMs }
export async function runUnit({ projectDir, framework = 'auto', dir, extra = [], godot: explicit, timeoutMs, importMode = 'auto', artifactsDir }) {
  const fw = chooseFramework(projectDir, framework);
  const d = dir === undefined ? undefined : resDir(dir);
  const godot = findGodot(explicit);
  const id = projectId(projectDir);
  // テストが user:// を書いても、実データには触れない（godra start の既定と同じ、隔離した HOME）
  const home = dataHome(id);
  const env = isolatedEnv(home);
  delete env.GODRA_URL;
  delete env.GODRA_TOKEN;
  // 消すのは、前回の結果の report/ だけ（利用者が指定したフォルダの、ほかの中身には触れない）
  const reportDir = path.join(artifactsDir, 'report');
  fs.rmSync(reportDir, { recursive: true, force: true });
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(artifactsDir, 'unit.log');
  const t0 = Date.now();
  if (importMode === 'always' || (importMode === 'auto' && !fs.existsSync(path.join(projectDir, '.godot')))) {
    await runImport(godot, projectDir, env, path.join(artifactsDir, 'import.log'), timeoutMs);
  }
  const r = await run(godot, runnerArgs(fw, { projectDir, dir: d, reportDir, extra }), env, logFile, timeoutMs);
  const log = fs.readFileSync(logFile, 'utf8');
  if (r.timedOut) throw new GodraError('TIMEOUT', `テストが ${Math.round(timeoutMs / 1000)} 秒以内に終わりませんでした`, { exit: EXIT.TIMEOUT, hint: `ログ: ${logFile}\n${tail(log, 10)}` });
  const report = findReport(reportDir);
  if (!report) {
    throw new GodraError('UNIT_NO_REPORT', `${FRAMEWORKS[fw].title} が結果を残さずに終了しました（${r.signal ?? `code=${r.code}`}）`, { exit: EXIT.GAME, hint: `ログ: ${logFile}\n${clip(tail(log, 20), 2000)}` });
  }
  const results = junitToResults(fs.readFileSync(report, 'utf8'));
  return { framework: fw, results, exitCode: r.code, signal: r.signal, parseErrors: parseErrors(log), log: logFile, durationMs: Date.now() - t0 };
}
