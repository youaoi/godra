// 疑似端末（pty）の中でコマンドを動かすための部品。script コマンドを使う（Node だけでは、端末を作れないため）。
//   macOS / BSD:        script -q /dev/null sh -c "<cmd>"
//   Linux（util-linux）: script -q -e -c "<cmd>" /dev/null     （-e: 子の終了コードを返す）
import { spawn, spawnSync } from 'node:child_process';

export const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// script に渡す引数（cmd は、sh で解釈される 1 本の文字列）
export function scriptArgs(cmd, platform = process.platform) {
  return platform === 'darwin' || platform === 'freebsd' ? ['-q', '/dev/null', 'sh', '-c', cmd] : ['-q', '-e', '-c', cmd, '/dev/null'];
}

// 疑似端末の中で動かす。script の stdin は、ソケットだと断られるので、ignore にする
export function spawnInPty(cmd, opts = {}) {
  return spawn('script', scriptArgs(cmd), { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

// この環境で疑似端末が使えなければ、skip の理由（文字列）。使えれば false。
// 実際に、端末の中で `test -t 1`（標準出力が端末か）が真になることまで確かめる。
export const skipTty = (() => {
  try {
    const r = spawnSync('script', scriptArgs('test -t 1'), { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10_000 });
    if (r.status === 0) return false;
    return r.error?.code === 'ENOENT' ? 'script（疑似端末）のコマンドが無いため' : `script（疑似端末）が使えないため（exit ${r.status}）`;
  } catch (e) {
    return `script（疑似端末）が使えないため（${e.message}）`;
  }
})();
