// iPhone（Egg）の待ち受け。Godot は起動せず、iPhone 側のブリッジが逆接続してくるのを待つ。説明は docs/features/egg.md。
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
import { loadOrCreateToken } from '../../core/egg-token.js';
import { DEFAULT_PORT, authFailureLine, bannerLines, checkHost, hostWarnings, pairUri, pairingLines, pickHost, preAuthPerIpFrom, resolveToken } from '../../core/egg-serve.js';

export const help = [
  '  egg serve [--port 47600] [--host <addr>] [--token <T>] [--rotate-token] [--no-exec | --allow-exec] [--no-qr] [--show-uri]   iPhone の Godot（Egg）の接続を待ち受ける（Godot は起動しない。接続後は state / exec / input / step などが、普通のセッションとして使える）',
  '        --host の既定は Tailscale のアドレス（100.64.0.0/10。無ければ 127.0.0.1）。トークンはどの host でも必須',
  '        トークンの決め方: --token > 環境変数 GODRA_TOKEN > 保存済みのトークン > 新しく生成して保存。指定したトークン（--token / GODRA_TOKEN）は保存しません。保存先は <GODRA_HOME>/egg-token（0600。1 台の Mac に 1 つ）なので、再起動しても同じトークンが使え、iPhone のペアリングをやり直さずに済みます（保存済みのときは、トークンの文字を画面に出しません。QR には入ります）',
  '        --rotate-token: 保存済みのトークンを捨てて、新しく生成して保存します（ペアリングが無効になります。端末をなくしたときなどに。--token / GODRA_TOKEN とは併用できません）',
  '        端末（TTY）には、接続先とトークンの QR コードを出します（iPhone のカメラで読むと Egg が開く）。--no-qr で止める。--show-uri で、QR の下に URI（トークンを含む）も出す。--json では、QR の代わりに result.pairUri（トークンを含む。ログに残さないこと）',
  '        認証前の接続（hello を送る前）は、1 つの相手（IP）につき同時 4 本まで（全体で 16 本）。環境変数 GODRA_EGG_MAX_PRE_AUTH_PER_IP（1〜64）で変えられます',
  '        --token はプロセス一覧（ps）に見えるので、環境変数 GODRA_TOKEN で渡すことを勧めます。Ctrl-C か godra stop で止まる。詳しくは docs/features/egg.md',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

export const commands = {
  // 改名の案内だけ（補完とヘルプには出さない。互換の別名ではない）
  ios: async () => {
    throw usage('`godra ios` は `godra egg` に改名しました', 'godra egg serve [--port N] [--host H] [--token T] [--rotate-token] [--no-qr] [--show-uri]（詳しくは godra egg --help）');
  },
  egg: async (args) => {
    const { values, positionals } = parse(args, {
      port: { type: 'string' }, host: { type: 'string' }, token: { type: 'string' },
      'rotate-token': { type: 'boolean' }, 'no-exec': { type: 'boolean' }, 'allow-exec': { type: 'boolean' }, 'no-qr': { type: 'boolean' }, 'show-uri': { type: 'boolean' },
    }, true);
    if (positionals[0] !== 'serve' || positionals.length > 1) throw usage('egg は serve だけです（godra egg serve [--port N] [--host H] [--token T] [--rotate-token] [--no-qr] [--show-uri]）', 'godra egg --help');
    return serve(values);
  },
};

async function serve(values) {
  const port = values.port === undefined ? DEFAULT_PORT : intOf(values.port, '--port', { min: 0, max: 65_535 });
  if (values.host !== undefined) checkHost(values.host);
  const host = pickHost({ host: values.host });
  // godra.toml が安全側を緩められない決まりは、start と同じ（設定の読み方も同じ関数）
  const noExec = values['allow-exec'] ? false : !!(values['no-exec'] || setting('exec.disable'));

  // プロジェクトの中なら、そのセッション（godra state などを -s なしで使える）。外なら、ポートで決まる別のセッション
  let proj = null;
  try { proj = findProject(); } catch (e) { if (e.code !== 'NO_PROJECT') throw e; }
  const nonce = crypto.randomBytes(6).toString('hex');
  const id = proj?.id ?? crypto.createHash('sha1').update(`egg:${port || nonce}`).digest('hex').slice(0, 8);
  const name = proj?.name ?? `egg-${port || id}`;
  reapStale(id);
  const existing = readSession(id);
  if (existing && isAlive(existing.pid)) {
    throw new GodraError('ALREADY_RUNNING', `${name} は既に起動しています（${id}）`, { exit: EXIT.CONFLICT, hint: 'godra stop で止めてから、やり直してください' });
  }

  // トークン: --token > GODRA_TOKEN > 保存済み > 生成して保存。待ち受けが重複していないと分かってから決める（--rotate-token の書き込みは、始まってから）
  const rotate = !!values['rotate-token'];
  const tok = resolveToken({ flag: values.token, env: process.env.GODRA_TOKEN, rotate, store: { load: loadOrCreateToken } });

  const sdir = sessionDir(id);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const projectDir = proj?.dir ?? fs.realpathSync(process.cwd());
  const maxPreAuthPerIp = preAuthPerIpFrom(process.env); // 不正な値は、起動する前に USAGE で断る
  const pingMs = Number(process.env.GODRA_EGG_PING_MS) >= 100 ? Number(process.env.GODRA_EGG_PING_MS) : undefined; // テスト用。既定は 15 秒
  const params = {
    id, name, projectDir, nonce, git: gitInfo(projectDir), noExec,
    timeoutMs: 15_000, hangAfterMs: 0, ttlMs: 0, // 待ち受けは、操作が無くても止めない。固まりの判定もしない（心拍が無い）
    remote: { host: host.host, port, token: tok.token, pingMs, maxPreAuthPerIp },
  };
  // トークンは ps に見えない 0600 のファイルで渡す（supervisor が読んですぐ消す）
  const paramFile = path.join(sdir, `start-${nonce}.json`);
  const resultFile = path.join(sdir, `result-${nonce}.json`);
  // 止める合図（Ctrl-C など）は、ファイルを書く前から受ける。待ち受けの開始を待つ間に中断されても、supervisor を孤児にせず、トークン入りのファイルを残さない。
  // 待機のあとは、同じ合図を supervisor に転送する（supervisor が止まれば、この前面も終わる）
  let child = null;
  let interrupted = null;
  const removeParamFile = () => fs.rmSync(paramFile, { force: true });
  process.on('exit', removeParamFile); // どの経路で終わっても、トークン入りのファイルを残さない
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      interrupted ??= sig;
      removeParamFile();
      try { child?.kill(sig); } catch { /* 既に終わった */ }
    });
  }
  fs.writeFileSync(paramFile, JSON.stringify(params), { mode: 0o600 });
  const log = fs.openSync(path.join(sdir, 'supervisor.log'), 'a', 0o600);
  const env = { ...process.env };
  delete env.GODRA_TOKEN; // 子には渡さない（渡すのはファイル）
  // detached にしない: 前面で動かし、Ctrl-C が届くようにする
  child = spawn(process.execPath, [fileURLToPath(new URL('../../../bin/godra.js', import.meta.url)), '__supervise', paramFile], { stdio: ['ignore', log, log, 'ipc'], env });
  fs.closeSync(log);
  // supervisor からの知らせ（認証に失敗した接続があった）を、この端末に 1 行出す。stdout は --json の 1 行などに使うので、stderr に出す。
  // 知らせるのは相手のアドレスだけ（トークンは含まない）。同じ相手につき 1 分に 1 回までは、supervisor 側で絞っている
  child.on('message', (m) => {
    if (m && m.type === 'auth-failed' && typeof m.peer === 'string') process.stderr.write(`${authFailureLine(m.peer)}\n`);
  });
  child.channel?.unref?.(); // この接続だけでは、終了を待たせない
  if (interrupted) { try { child.kill(interrupted); } catch { /* 既に終わった */ } } // spawn の前に届いていた合図

  const readResult = () => { try { return JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { return null; } };
  const deadline = Date.now() + params.timeoutMs;
  let result;
  for (;;) {
    if (interrupted) { // 開始を待つ間に中断された: supervisor の終了を待ち（5 秒で SIGKILL）、結果のファイルも消して、合図の終わり方で終わる
      await new Promise((r) => {
        if (child.exitCode !== null || child.signalCode !== null) return r();
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 既に終わった */ } }, 5000);
        child.once('exit', () => { clearTimeout(t); r(); });
      });
      fs.rmSync(resultFile, { force: true });
      process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[interrupted] ?? 0));
    }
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
  if (result.ok) tok.commit?.(); // --rotate-token: 待ち受けが始まったので、新しいトークンを保存する
  if (!result.ok) throw new GodraError(result.error.code, result.error.message, { exit: result.error.exit ?? EXIT.GAME, hint: result.error.hint });

  const listenPort = result.session.listen.port;
  const url = `ws://${net.isIPv6(host.host) ? `[${host.host}]` : host.host}:${listenPort}`;
  const notices = [...(host.notice ? [host.notice] : []), ...hostWarnings(host.host), ...(tok.warnings ?? [])];
  const shown = tok.source === 'generated' ? tok.token : undefined; // 指定されたトークンは、もう知っているので、また出さない
  // ペアリング URI（QR の中身）はトークンを含む。端末への表示と、--json の stdout の 1 行だけに使い、どこにも書かない。
  // 指定されたトークン（--token / GODRA_TOKEN）も入る（画面の文字としては、従来どおり、生成したときだけトークンを出す）
  const uri = pairUri({ host: host.host, port: listenPort, token: tok.token });
  if (values.json || process.env.GODRA_FORMAT === 'json') {
    process.stdout.write(`${JSON.stringify({ ok: true, result: {
      id, name, mode: 'egg', url, host: host.host, port: listenPort, hostSource: host.source, tokenSource: tok.source, ...(shown ? { token: shown } : {}), noExec, warnings: notices, pid: child.pid,
      ...(values['no-qr'] ? {} : { pairUri: uri }), // トークンを含む。ログに残さないこと
    } })}\n`);
  } else {
    const color = !process.env.NO_COLOR && process.env.TERM !== 'dumb';
    const pairing = pairingLines({
      uri, isTTY: !!process.stdout.isTTY, columns: process.stdout.columns, noQr: !!values['no-qr'], showUri: !!values['show-uri'], color,
      wildcard: host.host === '0.0.0.0' || host.host === '::',
    });
    process.stdout.write(`${[...bannerLines({ url, token: shown, tokenSource: tok.source, tokenFile: tok.file, tokenSaved: !!tok.saved, rotated: rotate, sessionId: id, name, notices }), ...pairing].join('\n')}\n`);
  }

  // 前面で待つ。止める合図は、上で登録した処理が supervisor に転送する
  const code = await new Promise((resolve) => child.on('exit', (c, sg) => resolve(c ?? (sg ? 1 : 0))));
  process.exit(code);
}
