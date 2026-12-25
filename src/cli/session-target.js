// セッションを決める関数。-s が無ければ cwd のプロジェクト、あれば id か名前で起動中のセッションを探す。
// 依存の向き: core/（project・session・paths・errors）だけ。args.js にも依存しない（values.session を読むだけ）。
// 状態は持たない。target() は読み取りだけ、liveSession() は reapStale と last-exit.json の消費（1 回だけ理由を返す）をする。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from '../core/errors.js';
import { findProject } from '../core/project.js';
import { sessionDir } from '../core/paths.js';
import { isAlive, listSessions, reapStale, readSession } from '../core/session.js';

// -s が無ければ cwd から、あれば id か名前で起動中のセッションを探す
export function target(values) {
  if (!values.session) return findProject();
  const live = listSessions().filter((s) => s.id === values.session || s.name === values.session);
  if (live.length === 0 && /^[0-9a-f]{8}$/.test(values.session) && fs.existsSync(sessionDir(values.session))) {
    // 止まったセッション。last-exit.json があれば、その理由を知らせられる
    return { id: values.session, name: values.session, dir: '' };
  }
  if (live.length === 0) throw new GodraError('NO_SESSION', `セッションが見つかりません: ${values.session}`, { exit: EXIT.NO_SESSION, hint: 'godra ps' });
  if (live.length > 1) throw new GodraError('AMBIGUOUS', `名前が重複しています: ${values.session}`, { exit: EXIT.USAGE, hint: 'id で指定してください' });
  return { id: live[0].id, name: live[0].name, dir: live[0].project };
}

// セッションが無いとき、直前に HUNG / CRASHED で終わっていたら、その理由を 1 回だけ返す
export function liveSession(proj) {
  reapStale(proj.id);
  const s = readSession(proj.id);
  if (!s || !isAlive(s.pid)) {
    const tomb = path.join(sessionDir(proj.id), 'last-exit.json');
    let t = null;
    try { t = JSON.parse(fs.readFileSync(tomb, 'utf8')); } catch { /* 無い・読めない */ }
    if (t) {
      fs.rmSync(tomb, { force: true });
      throw new GodraError(t.reason, t.message, { exit: EXIT.DEAD, hint: t.hint });
    }
    throw new GodraError('NO_SESSION', `${proj.name} のセッションがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  }
  return s;
}
