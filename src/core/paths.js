import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function stateDir() {
  const d = process.env.GODRA_HOME || path.join(os.homedir(), '.local', 'state', 'godra');
  // 中に exec.log などを置くので、自分だけが読める権限で作る
  try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch { /* 読み取りだけのコマンドでは無視 */ }
  return d;
}

export function sessionDir(id) {
  return path.join(stateDir(), 'sessions', id);
}

export function dataHome(id) {
  return path.join(stateDir(), 'data', id, 'home');
}

// macOS の UNIX ソケットのパスは 104 バイトまで。超えるときは /tmp に逃がす。
export function socketPath(id) {
  const preferred = path.join(sessionDir(id), 'ctl.sock');
  if (Buffer.byteLength(preferred) <= 100) return preferred;
  const uid = process.getuid?.();
  const dir = process.env.GODRA_SOCK_DIR || path.join('/tmp', `godra-${uid ?? 'u'}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 共有の /tmp では、他人が先に作ったフォルダや symlink を使わない
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    throw new Error(`${dir} が安全ではありません（所有者・権限・種別を確認してください）`);
  }
  return path.join(dir, `${id}.sock`);
}

export function projectId(projectDir) {
  const real = fs.realpathSync(projectDir);
  return crypto.createHash('sha1').update(real).digest('hex').slice(0, 8);
}

export function packageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}
