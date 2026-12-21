import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function stateDir() {
  return process.env.GODRA_HOME || path.join(os.homedir(), '.local', 'state', 'godra');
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
  const dir = path.join('/tmp', `godra-${process.getuid?.() ?? 'u'}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${id}.sock`);
}

export function projectId(projectDir) {
  const real = fs.realpathSync(projectDir);
  return crypto.createHash('sha1').update(real).digest('hex').slice(0, 8);
}

export function packageRoot() {
  return path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
}
