// godra userdir（--snapshot / --diff）が走査する場所の検証。
// userdir_info の応答（dir）は、ゲーム（ブリッジ）が返す値で、信頼できない。そのまま走査すると、ブリッジを装った相手が、
// Mac の任意のディレクトリ（例: ~/.ssh）を、基準（baseline.json）に吸い出せてしまう。supervisor が、期待する場所の中かを確かめる。
//
// 期待する場所:
//   --data isolated（既定）: そのセッションの隔離データ dataHome(id)（Godot の user:// は、この下の Application Support / .local/share にできる）
//   --data <パス>:          そのパス（isolatedEnv(パス) と同じ）
//   --data shared:          実際の Godot の user:// の置き場だけ（OS のアプリデータ全体ではない）
//                             macOS:   ~/Library/Application Support/Godot/app_userdata
//                             Linux:   $XDG_DATA_HOME（無ければ ~/.local/share）/godot/app_userdata
//                             Windows: %APPDATA%/Godot/app_userdata
//                           project.godot が application/config/use_custom_user_dir=true と custom_user_dir_name を持つときは、
//                           その 1 フォルダ（上の OS のデータ置き場の下）だけを足す
// 置き場を変えている人（GODRA_USERDIR_ALLOW に、`:` 区切りで絶対パス）は、追加で許せる。
// どの場合でも、状態フォルダ（GODRA_HOME）の中と、その親は断る（自セッションの dataHome(id) だけは例外）。
// egg-token・config.json・exec.log などが、ここにあるため。GODRA_USERDIR_ALLOW でも、これは外せない。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataHome, stateDir } from './paths.js';

export const USERDIR_ALLOW_ENV = 'GODRA_USERDIR_ALLOW';

// 実体（symlink をたどった先）。まだ無いパスは、あるところまでの実体に、残りをつなぐ
function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* 上へ */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.push(path.basename(cur));
    cur = up;
  }
}

const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// project.godot の [application] から、user:// の置き場を変える設定（use_custom_user_dir / custom_user_dir_name）を読む。
// 使わない・名前が不正（空・絶対パス・.. を含む）なら null。無い・読めないときも null
export function customUserDirName(projectDir) {
  if (typeof projectDir !== 'string' || projectDir === '') return null;
  let text;
  try { text = fs.readFileSync(path.join(projectDir, 'project.godot'), 'utf8'); } catch { return null; }
  let section = '';
  let use = false;
  let name = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) { section = sec[1]; continue; }
    if (section !== 'application') continue;
    const kv = /^([A-Za-z0-9_/]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    if (kv[1] === 'config/use_custom_user_dir') use = kv[2].trim() === 'true';
    else if (kv[1] === 'config/custom_user_dir_name') { const m = /^"((?:[^"\\]|\\.)*)"$/.exec(kv[2].trim()); name = m ? m[1].replace(/\\(.)/g, '$1') : null; }
  }
  if (!use || !name) return null;
  const parts = name.split(/[\\/]+/).filter((x) => x !== '');
  if (parts.length === 0 || parts.some((x) => x === '.' || x === '..') || path.isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.includes('\0')) return null;
  return parts.join('/');
}

// OS ごとの、Godot のデータ置き場（get_data_path）と、既定の user:// の置き場（<データ置き場>/Godot/app_userdata）
function godotDataBase({ env, home, platform }) {
  if (platform === 'darwin') return { base: path.join(home, 'Library', 'Application Support'), godotDir: 'Godot' };
  if (platform === 'win32') return env.APPDATA ? { base: env.APPDATA, godotDir: 'Godot' } : null;
  return { base: env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share'), godotDir: 'godot' };
}

export function allowedRoots({ data, id, env = process.env, home = os.homedir(), projectDir, platform = process.platform }) {
  const roots = [];
  if (data === 'shared') {
    const b = godotDataBase({ env, home, platform });
    if (b) {
      roots.push(path.join(b.base, b.godotDir, 'app_userdata'));
      const custom = customUserDirName(projectDir);
      if (custom) roots.push(path.join(b.base, custom));
    }
  } else if (data === 'isolated' || data === undefined || data === null) {
    roots.push(dataHome(id));
  } else {
    roots.push(path.resolve(String(data)));
  }
  for (const extra of String(env[USERDIR_ALLOW_ENV] ?? '').split(':')) if (extra && path.isAbsolute(extra)) roots.push(extra);
  return roots.map(realish);
}

// 通れば、検証した実体のパス。外なら null
export function checkUserDir(dir, opts) {
  if (typeof dir !== 'string' || dir === '' || dir.includes('\0') || !path.isAbsolute(dir)) return null;
  const real = realish(dir);
  // 状態フォルダ（の中と、その親）は、許可の設定にかかわらず断る。自セッションの隔離データだけは通す
  const state = realish(stateDir());
  if (inside(state, real)) return null;
  if (inside(real, state) && !inside(real, realish(dataHome(opts.id)))) return null;
  return allowedRoots(opts).some((root) => inside(real, root)) ? real : null;
}
