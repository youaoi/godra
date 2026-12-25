// デバッガつきの起動: Godot の代わりの実行ファイル（supervisor に --godot で渡す）と、その中から呼ぶ hub の起動。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { sq } from './shellquote.js';
import { stateDir } from './paths.js';
import { godraBin } from './subproc.js';
import { checkSessionId, configFile, debugDir, hubFile, readJson, writeJson, DEFAULT_CONFIG } from './debug-hub.js';

export const BIN = godraBin;

// 設定をまっさらにして、代わりの実行ファイルを書く。--version と --import は、そのまま本物に通す
export function prepareLaunch(id, godot, config) {
  checkSessionId(id);
  if (process.platform === 'win32') throw new GodraError('DEBUG_UNSUPPORTED', 'デバッガつきの起動は、まだ Windows では動きません', { exit: EXIT.USAGE });
  const dir = debugDir(id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(configFile(id), { ...DEFAULT_CONFIG, ...config });
  const file = path.join(dir, 'godot-debug.sh');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# godra debug start が作った、デバッガつきの Godot の起動',
    'for a in "$@"; do',
    `  case "$a" in --version|--import) exec ${sq(godot)} "$@" ;; --) break ;; esac`,
    'done',
    // HOME は隔離したものに変わっているので、状態の置き場所は明示する
    `extra=$(GODRA_FORMAT= GODRA_HOME=${sq(path.resolve(stateDir()))} ${sq(process.execPath)} ${sq(BIN())} debug __launch ${sq(id)}) || exit 1`,
    'export GODRA_DEBUG=1',
    // $extra は、引用済みの引数の並び。eval には Godot のパスを渡さず、引数だけを組み直して、パスは引用したまま exec する
    'eval "set -- $extra \\"\\$@\\""',
    `exec ${sq(godot)} "$@"`,
    '',
  ].join('\n'), { mode: 0o700 });
  fs.chmodSync(file, 0o700);
  return file;
}

// hub を起こして、Godot に足す引数（シェル用に引用したもの）を返す。最初の数フレームより前の行でも止まれるように、
// ブレークポイントは引数でも渡す（書けない文字を含むものは、接続してから hub が送る）
export async function launchHub(id) {
  checkSessionId(id);
  const old = readJson(hubFile(id));
  if (old) {
    try { process.kill(old.pid, 'SIGTERM'); } catch { /* もういない */ }
    fs.rmSync(hubFile(id), { force: true });
  }
  const child = spawn(process.execPath, [BIN(), 'debug', '__serve', id], { detached: true, stdio: 'ignore', cwd: '/' });
  child.unref();
  const deadline = Date.now() + 10_000;
  let hub = null;
  while (!(hub = readJson(hubFile(id))) || hub.pid !== child.pid) {
    if (Date.now() > deadline) throw new GodraError('TIMEOUT', 'デバッグの受け側が起動しませんでした', { exit: EXIT.TIMEOUT });
    await new Promise((r) => setTimeout(r, 20));
  }
  const cfg = { ...DEFAULT_CONFIG, ...readJson(configFile(id)) };
  const list = cfg.breakpoints.filter((b) => !/[,%]/.test(b.file)).map((b) => `${b.file.replaceAll(' ', '%20')}:${b.line}`);
  return ['--remote-debug', `tcp://127.0.0.1:${hub.port}`, ...(list.length ? ['--breakpoints', list.join(',')] : []), ...(cfg.onError ? [] : ['--ignore-error-breaks'])].map(sq).join(' ');
}
