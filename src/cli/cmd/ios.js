// iPhone（Egg）の待ち受け。Godot は起動せず、iPhone 側のブリッジが逆接続してくるのを待つ。説明は docs/features/ios.md。
// supervisor は src/supervisor/main.js（p.remote があるとき）。ここでは引数を確かめて、supervisor を起動し、接続先とトークンを画面に出す。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { findProject } from '../../core/project.js';
import { sessionDir } from '../../core/paths.js';
import { isAlive, readSession, reapStale } from '../../core/session.js';
import { gitInfo } from '../../core/fleet.js';
import { intOf, setting } from '../../core/config.js';
import { DEFAULT_PORT, authFailureLine, bannerLines, checkHost, hostWarnings, pairUri, pairingLines, pickHost, resolveToken } from '../../core/ios-serve.js';

export const help = [
  '  ios serve [--port 47600] [--host <addr>] [--token <T>] [--no-exec | --allow-exec] [--no-qr] [--show-uri]   iPhone の Godot（Egg）の接続を待ち受ける（Godot は起動しない。接続後は state / exec / input / step などが、普通のセッションとして使える）',
  '        --host の既定は Tailscale のアドレス（100.64.0.0/10。無ければ 127.0.0.1）。トークンはどの host でも必須で、--token / 環境変数 GODRA_TOKEN / 無ければ生成して表示',
  '        端末（TTY）には、接続先とトークンの QR コードを出します（iPhone のカメラで読むと Egg が開く）。--no-qr で止める。--show-uri で、QR の下に URI（トークンを含む）も出す。--json では、QR の代わりに result.pairUri（トークンを含む。ログに残さないこと）',
  '        --token はプロセス一覧（ps）に見えるので、環境変数 GODRA_TOKEN で渡すことを勧めます。Ctrl-C か godra stop で止まる。詳しくは docs/features/ios.md',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

export const commands = {
  ios: async (args) => {
    const { values, positionals } = parse(args, {
      port: { type: 'string' }, host: { type: 'string' }, token: { type: 'string' },
      'no-exec': { type: 'boolean' }, 'allow-exec': { type: 'boolean' }, 'no-qr': { type: 'boolean' }, 'show-uri': { type: 'boolean' },
    }, true);
    if (positionals[0] !== 'serve' || positionals.length > 1) throw usage('ios は serve だけです（godra ios serve [--port N] [--host H] [--token T] [--no-qr] [--show-uri]）', 'godra ios --help');
    return serve(values);
  },
};

async function serve(values) {
  const port = values.port === undefined ? DEFAULT_PORT : intOf(values.port, '--port', { min: 0, max: 65_535 });
  if (values.host !== undefined) checkHost(values.host);
  const host = pickHost({ host: values.host });
  const tok = resolveToken({ flag: values.token, env: process.env.GODRA_TOKEN });
  // godra.toml が安全側を緩められない決まりは、start と同じ（設定の読み方も同じ関数）
  const noExec = values['allow-exec'] ? false : !!(values['no-exec'] || setting('exec.disable'));

  // プロジェクトの中なら、そのセッション（godra state などを -s なしで使える）。外なら、ポートで決まる別のセッション
  let proj = null;
  try { proj = findProject(); } catch (e) { if (e.code !== 'NO_PROJECT') throw e; }
  const nonce = crypto.randomBytes(6).toString('hex');
  const id = proj?.id ?? crypto.createHash('sha1').update(`ios:${port || nonce}`).digest('hex').slice(0, 8);
  const name = proj?.name ?? `ios-${port || id}`;
  reapStale(id);
  const existing = readSession(id);
  if (existing && isAlive(existing.pid)) {
    throw new GodraError('ALREADY_RUNNING', `${name} は既に起動しています（${id}）`, { exit: EXIT.CONFLICT, hint: 'godra stop で止めてから、やり直してください' });
  }

  const sdir = sessionDir(id);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const projectDir = proj?.dir ?? fs.realpathSync(process.cwd());
  const pingMs = Number(process.env.GODRA_IOS_PING_MS) >= 100 ? Number(process.env.GODRA_IOS_PING_MS) : undefined; // テスト用。既定は 15 秒
  const params = {
    id, name, projectDir, nonce, git: gitInfo(projectDir), noExec,
    timeoutMs: 15_000, hangAfterMs: 0, ttlMs: 0, // 待ち受けは、操作が無くても止めない。固まりの判定もしない（心拍が無い）
    remote: { host: host.host, port, token: tok.token, pingMs },
  };
  // トークンは ps に見えない 0600 のファイルで渡す（supervisor が読んですぐ消す）
  const paramFile = path.join(sdir, `start-${nonce}.json`);
  fs.writeFileSync(paramFile, JSON.stringify(params), { mode: 0o600 });
  const log = fs.openSync(path.join(sdir, 'supervisor.log'), 'a', 0o600);
  const env = { ...process.env };
  delete env.GODRA_TOKEN; // 子には渡さない（渡すのはファイル）
  // detached にしない: 前面で動かし、Ctrl-C が届くようにする
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../../bin/godra.js', import.meta.url)), '__supervise', paramFile], { stdio: ['ignore', log, log, 'ipc'], env });
  fs.closeSync(log);
  // supervisor からの知らせ（認証に失敗した接続があった）を、この端末に 1 行出す。stdout は --json の 1 行などに使うので、stderr に出す。
  // 知らせるのは相手のアドレスだけ（トークンは含まない）。同じ相手につき 1 分に 1 回までは、supervisor 側で絞っている
  child.on('message', (m) => {
    if (m && m.type === 'auth-failed' && typeof m.peer === 'string') process.stderr.write(`${authFailureLine(m.peer)}\n`);
  });
  child.channel?.unref?.(); // この接続だけでは、終了を待たせない

  const resultFile = path.join(sdir, `result-${nonce}.json`);
  const readResult = () => { try { return JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { return null; } };
  const deadline = Date.now() + params.timeoutMs;
  let result;
  for (;;) {
    if ((result = readResult())) break;
    if (child.exitCode !== null || child.signalCode !== null) {
      await new Promise((r) => setTimeout(r, 200));
      if ((result = readResult())) break;
      fs.rmSync(paramFile, { force: true });
      throw new GodraError('DEAD', 'supervisor が結果を残さずに終了しました', { exit: EXIT.DEAD, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      fs.rmSync(paramFile, { force: true });
      throw new GodraError('TIMEOUT', '待ち受けの開始を待ちきれませんでした', { exit: EXIT.TIMEOUT, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  fs.rmSync(resultFile, { force: true });
  if (!result.ok) throw new GodraError(result.error.code, result.error.message, { exit: result.error.exit ?? EXIT.GAME, hint: result.error.hint });

  const listenPort = result.session.listen.port;
  const url = `ws://${net.isIPv6(host.host) ? `[${host.host}]` : host.host}:${listenPort}`;
  const notices = [...(host.notice ? [host.notice] : []), ...hostWarnings(host.host)];
  const shown = tok.source === 'generated' ? tok.token : undefined; // 指定されたトークンは、もう知っているので、また出さない
  // ペアリング URI（QR の中身）はトークンを含む。端末への表示と、--json の stdout の 1 行だけに使い、どこにも書かない。
  // 指定されたトークン（--token / GODRA_TOKEN）も入る（画面の文字としては、従来どおり、生成したときだけトークンを出す）
  const uri = pairUri({ host: host.host, port: listenPort, token: tok.token });
  if (values.json || process.env.GODRA_FORMAT === 'json') {
    process.stdout.write(`${JSON.stringify({ ok: true, result: {
      id, name, mode: 'ios', url, host: host.host, port: listenPort, hostSource: host.source, tokenSource: tok.source, ...(shown ? { token: shown } : {}), noExec, warnings: notices, pid: child.pid,
      ...(values['no-qr'] ? {} : { pairUri: uri }), // トークンを含む。ログに残さないこと
    } })}\n`);
  } else {
    const color = !process.env.NO_COLOR && process.env.TERM !== 'dumb';
    const pairing = pairingLines({
      uri, isTTY: !!process.stdout.isTTY, columns: process.stdout.columns, noQr: !!values['no-qr'], showUri: !!values['show-uri'], color,
      wildcard: host.host === '0.0.0.0' || host.host === '::',
    });
    process.stdout.write(`${[...bannerLines({ url, token: shown, tokenSource: tok.source, sessionId: id, name, notices }), ...pairing].join('\n')}\n`);
  }

  // 前面で待つ。止める合図は supervisor に転送する
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig); } catch { /* 既に終わった */ } });
  const code = await new Promise((resolve) => child.on('exit', (c, sg) => resolve(c ?? (sg ? 1 : 0))));
  process.exit(code);
}
