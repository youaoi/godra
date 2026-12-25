// ハング検知: 別スレッドの心拍（UDP）・止まりの長さ・固まりの確定（SIGSEGV で GDScript のバックトレースを出させ、レポートを書く）。
// 依存: godot-proc.js（godotExited）・log.js（と core/）。上へは、ctx.die（lifecycle.js が差し込む）を呼ぶだけ。remote（egg serve）には心拍が無いので、使わない。
// 状態の持ち主: udp hbPort hb hung hangPromise hangTimer stacks（ctx）。
import fs from 'node:fs';
import dgram from 'node:dgram';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EXIT } from '../core/errors.js';
import { writeAtomic } from '../core/fsutil.js';
import { godotExited } from './godot-proc.js';
import { tail, writeTombstone } from './log.js';

// --- 生存・フレーム数の知らせ（別スレッドから UDP で届く）。iPhone には、別スレッドの心拍（UDP）は無い。固まりの判定もしない
export async function startHeartbeat(ctx) {
  const { token } = ctx;
  ctx.hbPort = null;
  ctx.udp = dgram.createSocket('udp4');
  ctx.udp.on('message', (buf) => {
    let m;
    try { m = JSON.parse(buf.toString()); } catch { return; }
    if (typeof m !== 'object' || m === null || m.t !== token || !Number.isFinite(m.f)) return; // 認証前に届くので、形を確かめる
    if (Date.now() - ctx.hb.beatAt > 3000) ctx.hb.changedAt = Date.now(); // 心拍が途切れていた（スリープ復帰など）。止まっていた時間は数えない
    const now = Date.now();
    if (m.f !== ctx.hb.frames || m.p !== ctx.hb.beats) ctx.hb = { frames: m.f, beats: m.p, changedAt: now, beatAt: now };
    else ctx.hb.beatAt = now;
  });
  ctx.udp.on('error', () => { /* 心拍が届かないだけ。止めない */ });
  await new Promise((r) => ctx.udp.bind(0, '127.0.0.1', r));
  ctx.hbPort = ctx.udp.address().port;
}

// 心拍が届いているのに、フレームが進まない時間（ms）
export const stalledMs = (ctx) => (ctx.hb.beatAt && Date.now() - ctx.hb.beatAt < 3000 ? Date.now() - ctx.hb.changedAt : 0);

export const hungError = (ctx) => Object.assign(new Error(ctx.hung.message), { code: 'HUNG', exit: EXIT.DEAD, hint: `レポート: ${path.join(ctx.sdir, 'hang-report.txt')}` });

// 判定の周期（500ms）。ready になったときに始める
export function startHangWatch(ctx) {
  const { p } = ctx;
  if (p.hangAfterMs > 0) {
    ctx.hangTimer = setInterval(() => {
      // 判定の半分まで止まったら、生きているうちにネイティブのスタックを取っておく（判定そのものは遅らせない）
      if (!ctx.hung && p.hangAfterMs >= 4000 && stalledMs(ctx) >= p.hangAfterMs / 2) ctx.stacks.start(ctx.hb.changedAt);
      if (!ctx.hung && stalledMs(ctx) >= p.hangAfterMs) declareHung(ctx);
    }, 500);
  }
}

// 固まりの確定: SIGSEGV で GDScript のバックトレースをログに出させ、3 秒待って終わっていなければ SIGKILL
export function declareHung(ctx) {
  ctx.hangPromise ??= doDeclareHung(ctx);
  return ctx.hangPromise;
}
async function doDeclareHung(ctx) {
  const { sdir, logFile, godot, pending, stacks } = ctx;
  const stall = ctx.hb.changedAt; // 今回の固まり
  const stalled = Math.round(stalledMs(ctx) / 1000);
  let cpu = '?';
  try { cpu = execFileSync('ps', ['-o', '%cpu=', '-p', String(godot.pid)]).toString().trim(); } catch { /* 無視 */ }
  ctx.hung = { message: '判定中' };
  ctx.shuttingDown = true;
  const exited = godotExited(ctx);
  try { process.kill(godot.pid, 'SIGSEGV'); } catch { /* 無視 */ }
  // クラッシュダンプは、macOS では記号解決（atos）で数秒かかる。GDScript のバックトレースは最後に出るので、十分待つ
  const killer = setTimeout(() => { try { godot.kill('SIGKILL'); } catch { /* 無視 */ } }, 15_000);
  await exited;
  clearTimeout(killer);
  const log = tail(logFile, 400);
  // クラッシュダンプの GDScript backtrace（最後のもの）の先頭の行が、固まっている場所
  const all = [...log.matchAll(/GDScript backtrace[^\n]*\n\s*\[0\]\s*(.+)/g)];
  let where = all.length ? all[all.length - 1][1] : null;
  // exec で渡したコードの中なら、生成スクリプトの行（ヘッダが 6 行）を、書いた行に直す
  const ex = where && /^run \(gdscript:\/\/[^:]+:(\d+)\)/.exec(where);
  if (ex && Number(ex[1]) > 6) where += ` = exec の ${Number(ex[1]) - 6} 行目`;
  ctx.hung = {
    message: `メインスレッドが ${stalled} 秒以上止まっています（CPU ${cpu}%）${where ? ` at ${where}` : ''}`,
    where, stalled, cpu,
  };
  // 固まりの途中で取っておいた、全スレッドのネイティブのスタック（macOS の sample など）
  const sampled = stacks.read(stall);
  const native = sampled ? `\n--- native stack（固まっている間に取得）\n${sampled}\n` : '';
  writeAtomic(path.join(sdir, 'hang-report.txt'), `HUNG: ${ctx.hung.message}\nlast command: ${JSON.stringify(ctx.lastCmd)}\nframes: ${ctx.hb.frames}\n\n--- godot.log (末尾)\n${log}\n${native}`, { mode: 0o600 });
  writeTombstone(ctx, { reason: 'HUNG', message: ctx.hung.message, hint: `レポート: ${path.join(sdir, 'hang-report.txt')}` });
  for (const [, w] of pending) { clearTimeout(w.timer); w.reject(hungError(ctx)); }
  pending.clear();
  setTimeout(() => ctx.die(0), 500);
  return ctx.hung;
}
