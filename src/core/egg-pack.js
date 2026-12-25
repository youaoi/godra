// godra egg push が、Godot プロジェクトを pck（Egg が読み込む、ゲームのデータだけのファイル）にする部品。
//
// Godot の --export-pack は、プロジェクトの直下の export_presets.cfg を読む（場所を変える方法が無い）。無いと、
// 「export_presets.cfg が無い」というエラーを出したうえで、終了コード 0 で終わる。
// 利用者のプロジェクトに書き込まないために、プロジェクトの直下のものを 1 つずつ symlink で貼った一時フォルダを作り、
// そこに、一時の export_presets.cfg（iOS 向け、全部の resource を含む）を置いて、そのフォルダを --path にする。
// プロジェクトに残るのは、Godot が普通に作る .godot（取り込みの結果）だけ。--preset を指定したときは、プロジェクトの export_presets.cfg を使う。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { findGodot, isolatedEnv, runImport } from './godot.js';

export const PRESET_NAME = 'godra-egg';
export const DEFAULT_INCLUDE = ['*.json', '*.csv', '*.txt', '*.cfg', '*.ini', '*.xml', '*.yaml', '*.yml', '*.dat', '*.bin'];
export const EXPORT_TIMEOUT_MS = 15 * 60_000;
const SKIP = new Set(['.git', '.godra_bridge', 'export_presets.cfg', '.DS_Store']); // symlink に貼らないもの

// 名前（プロジェクトの名前、シナリオの名前）。端末の保存先（user://projects/<名前>/ など）の一部になるので、パスとして使える形だけ
export function checkName(name, what = '--name') {
  const bad = typeof name !== 'string' || name.length === 0 || name.length > 64 || /[\x00-\x1f\x7f/\\:*?"<>|]/.test(name) || name.startsWith('.') || name !== name.trim();
  if (bad) {
    throw new GodraError('USAGE', `${what} が使えません: ${JSON.stringify(name)}`, {
      exit: EXIT.USAGE, hint: '1〜64 文字。/ \\ : * ? " < > | と制御文字、先頭の . は使えません（日本語は使えます）',
    });
  }
  return name;
}

// ディレクトリの名前から、使える名前を作る（使えない文字は - にする）。作れなければ null
export function nameFrom(base) {
  const n = String(base).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '-').replace(/^\.+/, '').trim().slice(0, 64);
  return n === '' ? null : n;
}

// プロジェクトの場所（ディレクトリか project.godot のパス）から、プロジェクトのディレクトリ（実体のパス）を返す
export function projectDirOf(input) {
  let p = path.resolve(input);
  let st;
  try { st = fs.statSync(p); } catch {
    throw new GodraError('NO_PROJECT', `見つかりません: ${input}`, { exit: EXIT.USAGE, hint: 'Godot プロジェクト（project.godot のあるフォルダ）を指定してください' });
  }
  if (st.isFile()) {
    if (path.basename(p) !== 'project.godot') throw new GodraError('NO_PROJECT', `project.godot ではありません: ${input}`, { exit: EXIT.USAGE });
    p = path.dirname(p);
  }
  p = fs.realpathSync(p);
  if (!fs.existsSync(path.join(p, 'project.godot'))) {
    throw new GodraError('NO_PROJECT', `project.godot がありません: ${p}`, { exit: EXIT.USAGE, hint: 'Godot プロジェクト（project.godot のあるフォルダ）を指定してください' });
  }
  return p;
}

// 一時の export_presets.cfg。iOS 向け（Egg が動く先。テクスチャの形式が端末に合う）、全部の resource と、よく使うデータのファイルを含める。暗号化はしない
export function presetText({ include = DEFAULT_INCLUDE } = {}) {
  // 改行と NUL は、INI の行を増やせてしまう（--include 'x"\nscript=…' で、任意の設定行を足せる）。引用では守れないので、受け付けない
  const quote = (s) => {
    if (/[\r\n\0]/.test(String(s))) throw new GodraError('USAGE', `--include に、改行・NUL は使えません: ${JSON.stringify(String(s))}`, { exit: EXIT.USAGE, hint: '例: --include "*.json,*.csv"（カンマ区切り）' });
    return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  };
  return [
    '[preset.0]', '',
    `name=${quote(PRESET_NAME)}`, 'platform="iOS"', 'runnable=false', 'dedicated_server=false', 'custom_features=""',
    'export_filter="all_resources"', `include_filter=${quote(include.join(','))}`, 'exclude_filter="export_presets.cfg"', 'export_path=""',
    'encryption_include_filters=""', 'encryption_exclude_filters=""', 'encrypt_pck=false', 'encrypt_directory=false', '',
    '[preset.0.options]', '',
  ].join('\n');
}

// プロジェクトの直下を symlink で貼った一時フォルダ（farm）を作る。export_presets.cfg は、--preset のときだけ貼る（それ以外は、一時のものを置く）
export function buildFarm(farm, projectDir, { usePreset = false, include } = {}) {
  fs.mkdirSync(farm, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(projectDir)) {
    if (SKIP.has(name) && !(usePreset && name === 'export_presets.cfg')) continue;
    fs.symlinkSync(path.join(projectDir, name), path.join(farm, name));
  }
  if (!usePreset) fs.writeFileSync(path.join(farm, 'export_presets.cfg'), presetText({ include }), { mode: 0o600 });
}

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
export function tailLines(file, n = 12) {
  try {
    return fs.readFileSync(file, 'utf8').replace(ANSI, '').split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-n).join('\n');
  } catch { return ''; }
}

// ファイルの sha256（小文字の hex、64 桁）。ストリームで読む
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

// 一時フォルダ（0700）。終了時（SIGINT などを含む）に、呼ぶ側が消す
export function makeWorkDir(prefix = 'godra-egg-push-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix)); // mkdtemp は 0700
}

// Godot を動かして、ログを file に書く。running.child に、動いている子を入れる（呼ぶ側が、中断のときに止める）
function runGodot(godot, args, { env, logFile, timeoutMs, running }) {
  return new Promise((resolve) => {
    const out = fs.openSync(logFile, 'a', 0o600);
    let closedFd = false;
    const closeOut = () => { if (!closedFd) { closedFd = true; try { fs.closeSync(out); } catch { /* 閉じている */ } } }; // error と exit の両方で呼ばれても、1 回だけ
    let child;
    try { child = spawn(godot, args, { env, stdio: ['ignore', out, out] }); } catch (e) { closeOut(); resolve({ code: null, signal: null, error: e }); return; }
    closeOut(); // 子は fd を引き継いだので、こちらの分は、起動した直後に閉じてよい
    if (running) running.child = child;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 終わっている */ } }, timeoutMs);
    const release = () => { if (running?.child === child) running.child = null; };
    child.on('error', (e) => { clearTimeout(timer); release(); resolve({ code: null, signal: null, error: e }); });
    child.on('exit', (code, signal) => { clearTimeout(timer); release(); resolve({ code, signal }); });
  });
}

// pck を作る。戻り値: { pck, projectGodot, bytes, sha256, preset, log }（どれも workDir の中）
export async function exportPack({ projectDir, workDir, godot, usePresetName = null, include, timeoutMs = EXPORT_TIMEOUT_MS, running, onStatus = () => {} }) {
  const bin = findGodot(godot);
  const env = isolatedEnv(path.join(workDir, 'home')); // 利用者の Godot のエディタ設定を使わない・書き換えない
  const logFile = path.join(workDir, 'godot.log');
  const pck = path.join(workDir, 'game.pck');

  // 取り込み（.godot）がまだ無いときだけ、先に行う（初めてのプロジェクトで、取り込み前の資源を出さないため）
  if (!fs.existsSync(path.join(projectDir, '.godot'))) {
    onStatus('プロジェクトをはじめて取り込みます（時間がかかることがあります）');
    try { await runImport(bin, projectDir, env, path.join(workDir, 'import.log'), undefined, running); } catch (e) {
      throw new GodraError('IMPORT_FAILED', e.message, { exit: e.exit ?? EXIT.DEAD, hint: `ログ: ${path.join(workDir, 'import.log')}\n${tailLines(path.join(workDir, 'import.log'), 6)}` });
    }
  }

  const farm = path.join(workDir, 'farm');
  if (usePresetName && !fs.existsSync(path.join(projectDir, 'export_presets.cfg'))) {
    throw new GodraError('NO_PRESET', `--preset ${usePresetName}: このプロジェクトには export_presets.cfg がありません`, { exit: EXIT.USAGE, hint: '--preset を外すと、一時のプリセット（iOS 向け）で書き出します' });
  }
  buildFarm(farm, projectDir, { usePreset: !!usePresetName, include });

  const preset = usePresetName ?? PRESET_NAME;
  onStatus('pck を書き出しています');
  const r = await runGodot(bin, ['--headless', '--path', farm, '--export-pack', preset, pck], { env, logFile, timeoutMs, running });
  const size = (() => { try { return fs.statSync(pck).size; } catch { return 0; } })();
  if (r.error) throw new GodraError('NO_GODOT', `Godot を起動できませんでした（${r.error.code ?? r.error.message}）`, { exit: EXIT.USAGE, hint: '--godot <path> か環境変数 GODRA_GODOT で指定してください' });
  if (r.signal === 'SIGKILL' && size === 0) throw new GodraError('EXPORT_TIMEOUT', `pck の書き出しが ${Math.round(timeoutMs / 60_000)} 分で終わりませんでした`, { exit: EXIT.TIMEOUT, hint: `ログ: ${logFile}` });
  // Godot は、プリセットが無いなどのときも、終了コード 0 で終わる。ファイルができたかで判断する
  if (r.code !== 0 || size === 0) {
    const tail = tailLines(logFile, 8);
    const noPreset = /preset/i.test(tail) && size === 0;
    throw new GodraError('EXPORT_FAILED', `pck を書き出せませんでした（Godot: ${r.code ?? r.signal}）`, {
      exit: EXIT.GAME, hint: `${noPreset && usePresetName ? `プリセット ${usePresetName} が export_presets.cfg にあるか確かめてください。` : ''}ログ（末尾）:\n${tail}`,
    });
  }
  const projectGodot = path.join(workDir, 'project.godot');
  fs.copyFileSync(path.join(projectDir, 'project.godot'), projectGodot);
  fs.chmodSync(projectGodot, 0o600);
  return { pck, projectGodot, bytes: size, sha256: await sha256File(pck), preset, log: logFile };
}
