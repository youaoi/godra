// bridge/ext/*.json の manifest: { "commands": { "<コマンド>": { "exec": true|false } } }。依存の一番下（状態を持たない）。
import fs from 'node:fs';
import path from 'node:path';
import { packageRoot } from '../core/paths.js';

// 登録されたコマンドの表（{ <コマンド>: { exec } }）。読めなければ（ext が無ければ）空
export function loadExtMeta() {
  const extMeta = {};
  try {
    const extDir = path.join(packageRoot(), 'bridge', 'ext');
    for (const file of fs.readdirSync(extDir).filter((x) => x.endsWith('.json'))) {
      Object.assign(extMeta, JSON.parse(fs.readFileSync(path.join(extDir, file), 'utf8')).commands ?? {});
    }
  } catch { /* ext なし */ }
  return extMeta;
}
