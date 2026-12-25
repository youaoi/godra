import net from 'node:net';
import { GodraError, EXIT } from './errors.js';

// obj 自身が持つキーだけを見る。req.cmd のような外から来る名前で、handlers[name] や ALLOWED[kind] を引くときに使う
// （toString・constructor・__proto__ などの継承されたものを「ある」と見なさない）。
//   if (!isOwn(handlers, req.cmd)) → 未知のコマンドとして拒否する
export const isOwn = (obj, key) => obj != null && typeof key === 'string' && Object.hasOwn(obj, key);

// supervisor の UNIX ソケットへ 1 件送って、1 件の応答を待つ（NDJSON）。
export function ctlRequest(sock, cmd, args = {}, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sock);
    let buf = '';
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new GodraError('TIMEOUT', `${cmd} が ${timeoutMs}ms 以内に返りませんでした`, { exit: EXIT.TIMEOUT }));
    }, timeoutMs);
    conn.setEncoding('utf8'); // チャンクの切れ目をまたぐ多バイト文字を壊さない
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: 1, cmd, args, ...(process.env.GODRA_REQUIRE_NO_EXEC ? { noExec: true } : {}) })}\n`));
    conn.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      conn.end();
      // 壊れた行（途中で切れた・JSON でない）で、プロセスごと落ちない
      let msg;
      try { msg = JSON.parse(buf.slice(0, i)); } catch { msg = null; }
      if (!msg || typeof msg !== 'object') {
        reject(new GodraError('DEAD', `${cmd} の応答を読めませんでした（壊れた行）`, { exit: EXIT.DEAD, hint: 'godra ps / godra start' }));
      } else if (msg.ok) resolve(msg.result);
      else {
        const e = msg.error && typeof msg.error === 'object' ? msg.error : {};
        reject(new GodraError(e.code ?? 'ERROR', e.message ?? `${cmd} が失敗しました`, { exit: e.exit ?? EXIT.GAME, hint: e.hint }));
      }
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
