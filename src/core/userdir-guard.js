// godra userdir（--snapshot / --diff）が走査する場所の検証。
// userdir_info の応答（dir）は、ゲーム（ブリッジ）が返す値で、信頼できない。そのまま走査すると、ブリッジを装った相手が、
// Mac の任意のディレクトリ（例: ~/.ssh）を、基準（baseline.json）に吸い出せてしまう。supervisor が、期待する場所の中かを確かめる。
//
// 期待する場所:
//   --data isolated（既定）: そのセッションの隔離データ dataHome(id)（Godot の user:// は、この下の Application Support / .local/share にできる）
//   --data <パス>:          そのパス（isolatedEnv(パス) と同じ）
//   --data shared:          実際の Godot のユーザーデータの置き場（macOS: ~/Library/Application Support、Linux: $XDG_DATA_HOME か ~/.local/share、Windows: %APPDATA%）
// 置き場を変えている人（GODRA_USERDIR_ALLOW に、`:` 区切りで絶対パス）は、追加で許せる。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataHome } from './paths.js';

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

export function allowedRoots({ data, id, env = process.env, home = os.homedir() }) {
  const roots = [];
  if (data === 'shared') {
    roots.push(path.join(home, 'Library', 'Application Support'), path.join(home, '.local', 'share'));
    if (env.XDG_DATA_HOME) roots.push(env.XDG_DATA_HOME);
    if (env.APPDATA) roots.push(env.APPDATA);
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
  return allowedRoots(opts).some((root) => inside(real, root)) ? real : null;
}
