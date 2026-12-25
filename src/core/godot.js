import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { GodraError, EXIT } from './errors.js';

export function findGodot(explicit) {
  if (explicit) {
    // 明示した場合は、見つからないときに別の Godot へ黙って切り替えない
    try {
      fs.accessSync(explicit, fs.constants.X_OK);
      return explicit;
    } catch {
      throw new GodraError('NO_GODOT', `指定された Godot が実行できません: ${explicit}`, { exit: EXIT.USAGE, hint: '--godot のパスを確認してください（省略すると自動で探します）' });
    }
  }
  const candidates = [
    process.env.GODRA_GODOT,
    which('godot'),
    which('godot4'),
    '/Applications/Godot.app/Contents/MacOS/Godot',
    '/Applications/Godot_mono.app/Contents/MacOS/Godot',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // 次の候補へ
    }
  }
  throw new GodraError('NO_GODOT', 'Godot の実行ファイルが見つかりません', {
    exit: EXIT.USAGE,
    hint: '--godot <path> か環境変数 GODRA_GODOT で指定してください',
  });
}

function which(cmd) {
  try {
    return execFileSync('which', [cmd], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

// 隔離した HOME / XDG_DATA_HOME で Godot を動かすための環境変数
export function isolatedEnv(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return { ...process.env, HOME: home, XDG_DATA_HOME: path.join(home, '.local', 'share') };
}

// running を渡すと、running.child に子を入れる（呼ぶ側が、Ctrl-C などの中断のときに止められる。egg push の初回の取り込み）
export function runImport(godot, projectDir, env, logFile, timeoutMs = 300_000, running) {
  return new Promise((resolve, reject) => {
    const out = fs.openSync(logFile, 'a');
    const child = spawn(godot, ['--headless', '--path', projectDir, '--import'], { env, stdio: ['ignore', out, out] });
    if (running) running.child = child;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (running?.child === child) running.child = null;
      fs.closeSync(out);
      if (code === 0) resolve();
      else reject(new GodraError('IMPORT_FAILED', `--import が失敗しました（code=${code ?? signal}）`, { exit: EXIT.DEAD, hint: `ログ: ${logFile}` }));
    });
  });
}

// プロセスの開始時刻（PID の使い回しを見分けるため）。取れなければ null
export function startTimeOf(pid) {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).toString().trim() || null;
  } catch {
    return null;
  }
}
