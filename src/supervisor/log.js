// supervisor が書く記録（exec.log / supervisor.log / last-exit.json）と、godot.log の末尾の読み出し、ログのローテーション。依存の一番下。
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../core/session.js';
import { rotateLog } from '../core/ops2-prune.js';

// exec.log は 0600。大きくなりすぎたら 1 世代だけ残して入れ替える
export function execLog(ctx, line) {
  const f = path.join(ctx.sdir, 'exec.log');
  try { if (fs.statSync(f).size > 5 * 1024 * 1024) fs.renameSync(f, `${f}.1`); } catch { /* まだ無い */ }
  fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
}

// 終了の記録（last-exit.json）。CLI が、次に起動する・状態を見るときに読む
export function writeTombstone(ctx, obj) {
  try { writeJsonAtomic(path.join(ctx.sdir, 'last-exit.json'), { ...obj, at: new Date().toISOString() }); } catch { /* 無視 */ }
}

// supervisor.log への追記（書けなくても止めない）
export function appendSupervisorLog(ctx, text) {
  try { fs.appendFileSync(path.join(ctx.sdir, 'supervisor.log'), text, { mode: 0o600 }); } catch { /* 無視 */ }
}

// godot.log のローテーション（追記モードで開いているので、空にしても、先頭から続けて書ける）
export function startLogRotation(ctx) {
  ctx.rotateTimer = setInterval(() => rotateLog(ctx.logFile), 2000);
}

export function tail(file, n) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}
