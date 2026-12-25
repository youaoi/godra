// CLI と話す UNIX ソケット（ctl.sock、権限 0600）。1 行 1 件の JSON（NDJSON）。1 本の接続の中では、届いた順に 1 件ずつ処理する。
// 依存: core/ だけ（コマンドの表は、main.js が lookup として渡す。lookup(cmd) → (args, { noExec }) => Promise | undefined）。
// 状態の持ち主: ctl lastActivity（ctx）。draining は ctl-handlers.js の stop が立てる（ここは読むだけ）。
import fs from 'node:fs';
import net from 'node:net';
import { EXIT } from '../core/errors.js';

export async function startCtlServer(ctx, lookup) {
  const { p, sock } = ctx;
  ctx.ctl = net.createServer((conn) => {
    let buf = '';
    let chain = Promise.resolve(); // 1 本の接続の中では、届いた順に 1 件ずつ処理する
    conn.setEncoding('utf8'); // チャンクの切れ目をまたぐ多バイト文字（日本語の大きなシナリオなど）を壊さない
    conn.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        chain = chain.then(() => handleLine(line));
      }
    });
    const handleLine = async (line) => {
      {
        let req;
        try { req = JSON.parse(line); } catch { return; }
        if (typeof req !== 'object' || req === null || Array.isArray(req)) return;
        if (ctx.draining && req.cmd !== 'ping') {
          conn.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: 'DEAD', message: 'セッションは停止中です', exit: EXIT.DEAD } })}\n`);
          return;
        }
        if (req.cmd !== 'ping') ctx.lastActivity = Date.now();
        try {
          const h = lookup(req.cmd);
          if (!h) throw Object.assign(new Error(`未対応のコマンド: ${req.cmd}`), { code: 'UNKNOWN_CMD', exit: EXIT.USAGE });
          conn.write(`${JSON.stringify({ id: req.id, ok: true, result: await h(req.args ?? {}, { noExec: p.noExec || !!req.noExec }) })}\n`);
        } catch (e) {
          conn.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: e.code ?? 'ERROR', message: e.message, hint: e.hint, exit: e.exit } })}\n`);
        }
      }
    };
    conn.on('error', () => {});
  });
  fs.rmSync(sock, { force: true });
  const oldMask = process.umask(0o177);
  try {
    await new Promise((r, j) => { ctx.ctl.once('error', j); ctx.ctl.listen(sock, r); });
  } finally {
    process.umask(oldMask);
  }
  fs.chmodSync(sock, 0o600);
}
