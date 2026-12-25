// 二重起動の確認（セッションごとの lock ファイル）。依存の一番下。
import fs from 'node:fs';
import { isAlive } from '../core/session.js';
import { linkNoReplace, writeTemp } from '../core/fsutil.js';

export function acquireLock(lockFile) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // 中身を書いた一時ファイルを link で置く（空の lock を他のプロセスに見せない）
      const tmp = writeTemp(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
      let res;
      try {
        res = linkNoReplace(tmp, lockFile);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      if (res === 'unsupported') throw Object.assign(new Error('link が使えないファイルシステムです'), { code: 'ENOTSUP' });
      if (res === 'exists') throw Object.assign(new Error('lock が既にあります'), { code: 'EEXIST' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const held = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (isAlive(held.pid) && held.pid !== process.pid) return false;
        // 消す直前にもう一度読み、同じ（死んだ）持ち主のときだけ消す
        const again = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (again.pid !== held.pid || again.at !== held.at) continue;
      } catch { /* 壊れた lock は残骸とみなす */ }
      fs.rmSync(lockFile, { force: true });
    }
  }
  return false;
}
