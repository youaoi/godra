import net from 'node:net';
import { GodraError, EXIT } from './errors.js';

// supervisor の UNIX ソケットへ 1 件送って、1 件の応答を待つ（NDJSON）。
export function ctlRequest(sock, cmd, args = {}, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sock);
    let buf = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new GodraError('TIMEOUT', `${cmd} が ${timeoutMs}ms 以内に返りませんでした`, { exit: EXIT.TIMEOUT }));
    }, timeoutMs);
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: 1, cmd, args, ...(process.env.GODRA_REQUIRE_NO_EXEC ? { noExec: true } : {}) })}\n`));
    conn.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      conn.end();
      const msg = JSON.parse(buf.slice(0, i));
      if (msg.ok) resolve(msg.result);
      else reject(new GodraError(msg.error.code, msg.error.message, { exit: msg.error.exit ?? EXIT.GAME, hint: msg.error.hint }));
    });
    conn.on('close', () => {
      // 返事を受け取る前に相手が閉じた = supervisor が死んだ
      clearTimeout(timer);
      reject(new GodraError('DEAD', `${cmd} の応答を受け取る前に supervisor が終了しました`, { exit: EXIT.DEAD, hint: 'godra ps / godra start' }));
    });
    conn.on('error', (e) => {
      clearTimeout(timer);
      reject(new GodraError('DEAD', `supervisor に接続できません（${e.code ?? e.message}）`, { exit: EXIT.DEAD }));
    });
  });
}
