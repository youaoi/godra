// ローカルの Godot（子プロセス）: 場所の特定・データの用意・import・版の確認・ブリッジの注入と起動・終了の見張り。
// 依存: log.js（と core/）。上へは、ctx.die（lifecycle.js が差し込む）/ ctx.crashed（main.js が差し込む）を呼ぶだけ。remote（egg serve）では、どれも使わない。
// 状態の持ち主: godotPath env godot startTimer（ctx）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { EXIT } from '../core/errors.js';
import { dataHome, packageRoot } from '../core/paths.js';
import { findGodot, isolatedEnv, runImport, startTimeOf } from '../core/godot.js';
import { inject } from '../core/inject.js';
import { writeSession } from '../core/session.js';
import { tail, writeTombstone } from './log.js';

// Godot の場所・隔離データ・import（注入より前に）
export async function prepareGodot(ctx) {
  const { p, sdir } = ctx;
  ctx.godotPath = findGodot(p.godot);
  if ((p.fresh || p.seed) && p.data === 'isolated') fs.rmSync(dataHome(p.id), { recursive: true, force: true });
  if (p.seed && p.data === 'isolated') {
    // seed は読み取りだけ。毎回きれいなコピーから始める（シンボリックリンクは持ち込まない）
    fs.mkdirSync(path.dirname(dataHome(p.id)), { recursive: true, mode: 0o700 });
    fs.cpSync(p.seed, dataHome(p.id), { recursive: true, filter: (src) => !fs.lstatSync(src).isSymbolicLink() });
    fs.chmodSync(dataHome(p.id), 0o700);
  }
  ctx.env = p.data === 'shared' ? { ...process.env } : isolatedEnv(p.data === 'isolated' ? dataHome(p.id) : path.resolve(p.data));

  // --- import（注入より前に）
  const needImport = p.importMode === 'always' || (p.importMode === 'auto' && !fs.existsSync(path.join(p.projectDir, '.godot')));
  if (needImport) {
    if (p.data === 'isolated') fs.mkdirSync(dataHome(p.id), { recursive: true, mode: 0o700 });
    await runImport(ctx.godotPath, p.projectDir, p.data === 'shared' ? process.env : isolatedEnv(p.data === 'isolated' ? dataHome(p.id) : path.resolve(p.data)), path.join(sdir, 'import.log'));
  }
}

// Godot 4.5 以上が必要（Logger を使うため）。古いと、60 秒待って TIMEOUT になるので先に断る
export function checkGodotVersion(ctx) {
  try {
    const ver = execFileSync(ctx.godotPath, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).toString().trim();
    const m = /^(\d+)\.(\d+)/.exec(ver);
    if (m && (Number(m[1]) < 4 || (Number(m[1]) === 4 && Number(m[2]) < 5))) {
      throw Object.assign(new Error(`Godot ${ver} は古すぎます（4.5 以上が必要です）`), { code: 'GODOT_TOO_OLD', exit: EXIT.USAGE, hint: '--godot / GODRA_GODOT で新しい Godot を指定してください' });
    }
  } catch (e) {
    if (e.code === 'GODOT_TOO_OLD') throw e;
  }
}

// 注入して Godot を起動する。session.json を書き、終了の見張り（exit）と、ready の期限（startTimer）を仕掛ける
export function launchGodot(ctx) {
  const { p, sdir, logFile, journalFile, stackFile, token, port, hbPort, sock, godotPath, env } = ctx;
  // --- 注入して Godot を起動
  inject({ projectDir: p.projectDir, bridgeDir: path.join(packageRoot(), 'bridge'), sessionId: p.id, journalFile, mergeOverride: !!p.mergeOverride });
  // 追記モードで開く（ローテーションで空にしたあと、先頭から続けて書けるように）
  for (const f of [logFile, `${logFile}.1`, path.join(sdir, 'log.jsonl'), path.join(sdir, 'log.jsonl.1'), stackFile]) fs.rmSync(f, { force: true });
  const out = fs.openSync(logFile, 'a', 0o600); // godot.log は、ゲームの出力（秘密を含みうる）なので、自分だけが読める権限で作る
  const display = p.gui
    ? ['--audio-driver', 'Dummy', ...(process.platform === 'darwin' ? ['--display-driver', 'macos'] : []), '--resolution', p.resolution || '960x540', '--position', p.position || '40,40']
    : ['--headless'];
  const args = [...display, ...(p.realtime ? [] : ['--fixed-fps', '60']), '--path', p.projectDir, ...(p.scene ? [p.scene] : []), ...(p.userArgs?.length ? ['--', ...p.userArgs] : [])];
  const godot = spawn(godotPath, args, {
    env: { ...env, GODRA_URL: `ws://127.0.0.1:${port}`, GODRA_TOKEN: token, GODRA_SESSION: p.id, GODRA_HB_PORT: String(hbPort), GODRA_LOG_JSON: path.join(sdir, 'log.jsonl'), GODRA_FIXED_FPS: p.realtime ? '0' : '60', GODRA_FROZEN: p.frozen ? '1' : '0', GODRA_HEADLESS_SIZE: p.gui ? '' : p.resolution || '' },
    stdio: ['ignore', out, out],
  });
  ctx.godot = godot;
  fs.closeSync(out);
  godot.on('error', (e) => ctx.crashed(e)); // 起動できなかった（実行権限・ENOENT など）

  writeSession(p.id, {
    id: p.id, name: p.name, project: p.projectDir, pid: process.pid, godotPid: godot.pid,
    mode: p.gui ? 'gui' : 'headless', realtime: !!p.realtime, git: p.git, godotStart: startTimeOf(godot.pid), ports: { ws: port, hb: hbPort }, status: 'starting', startedAt: new Date().toISOString(), sock, godot: godotPath,
  });

  godot.on('exit', (code, signal) => {
    if (!ctx.ready && !ctx.finished) {
      ctx.fail('DEAD', `Godot が起動中に終了しました（${signal ?? `code=${code}`}）`, EXIT.DEAD, `ログ: ${logFile}\n${tail(logFile, 8)}`);
    }
    if (!ctx.shuttingDown) {
      writeTombstone(ctx, { reason: 'CRASHED', message: `Godot が予期せず終了しました（${signal ?? `code=${code}`}）`, hint: `ログ: ${logFile}` });
      ctx.die(0);
    }
    if (ctx.hung) return; // declareHung が後片付けまで行う
  });

  ctx.startTimer = setTimeout(() => {
    if (ctx.ready) return;
    ctx.fail('TIMEOUT', `${Math.round(p.timeoutMs / 1000)} 秒以内に ready になりませんでした`, EXIT.TIMEOUT, `ログ: ${logFile}\n${tail(logFile, 8)}`);
    ctx.shuttingDown = true;
    ctx.godot.kill('SIGKILL');
    ctx.die(0);
  }, p.timeoutMs);
}

// Godot が終わるまで待つ（もう終わっていれば、すぐ）
export const godotExited = (ctx) => new Promise((r) => {
  if (ctx.godot.exitCode !== null || ctx.godot.signalCode !== null) return r();
  ctx.godot.once('exit', r);
});
