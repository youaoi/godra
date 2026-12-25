// 二重起動の確認（セッションごとの lock ファイル）。依存の一番下。
import fs from 'node:fs';
import { isAlive } from '../core/session.js';
import { linkNoReplace, writeTemp } from '../core/fsutil.js';

// link が使えない FS では、wx で作った直後の一瞬、lock の中身が空に見える。これより新しい壊れた lock は、消さない
const RECENT_MS = 3000;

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
      if (res === 'unsupported') {
        // ハードリンクが使えないファイルシステム: wx で排他的に作る。書き終えるまでの一瞬は、中身が空に見える（読む側が待つ）
        const fd = fs.openSync(lockFile, 'wx', 0o600); // 既にあれば EEXIST
        try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { fs.closeSync(fd); }
        return true;
      }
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
      } catch {
        // 読めない・壊れた lock は残骸とみなす。ただし、できたばかり（書き込み中かもしれない）なら、相手が持ち主
        try { if (Date.now() - fs.statSync(lockFile).mtimeMs < RECENT_MS) return false; } catch { /* 消えた */ }
      }
      fs.rmSync(lockFile, { force: true });
    }
  }
  return false;
}
