// godra egg push: プロジェクトを pck にして、使い捨ての HTTP サーバーで iPhone の Egg に取りに来てもらい、端末に入れる（--play で、そのまま再生）。
// 安全の条件（待ち受けのアドレス・1 回限りの乱数のパス・配るのは 2 つだけ・1 回ずつで閉じる・期限・sha256・一時ファイル）は、
// egg-http.js（サーバー）と egg-pack.js（pck）に集めてある。説明は docs/features/egg.md。
import fs from 'node:fs';
import { EXIT, GodraError } from './errors.js';
import { sleep } from './time.js';
import { eggCall } from './egg-call.js';
import { readSession } from './session.js';
import { checkHost, hostWarnings } from './egg-serve.js';
import { checkName, exportPack, makeWorkDir, nameFrom, projectDirOf } from './egg-pack.js';
import { isWildcard, serveOnce } from './egg-http.js';
import path from 'node:path';

export const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 500;
const TRANSIENT = new Set(['NOT_CONNECTED', 'DEAD', 'TIMEOUT']); // 端末がアプリの切り替えなどで、一時的に黙っているだけのこともある

const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// pck を配るアドレス。待ち受けが複数あるときは、端末が実際につないできた経路（supervisor が記録した、接続のこちら側のアドレス = session の via）に合わせる
// （Tailscale でつないでいる端末に LAN のアドレスの URL を渡しても届かない）。分からなければ、先頭（session の listen）
export function pushHostOf(session) {
  const first = session.listen?.host;
  const all = session.listeners ?? [];
  if (all.length < 2) return first;
  let via = null;
  try { via = readSession(session.id)?.via ?? null; } catch { /* セッションが読めなければ、先頭 */ }
  return via && all.some((l) => l.host === via) ? via : first;
}

// 中断（Ctrl-C など）や終了のときに、一時フォルダ・サーバー・Godot を片づける。戻り値は、片づけを外す関数
function guard({ work, running, server }) {
  const sweep = () => {
    try { server.current?.close('interrupted'); } catch { /* 閉じている */ }
    try { running.child?.kill('SIGKILL'); } catch { /* 終わっている */ }
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 無視 */ }
  };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((sig) => {
    const h = () => { sweep(); process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[sig] ?? 0)); };
    process.on(sig, h);
    return [sig, h];
  });
  process.on('exit', sweep); // どの経路で終わっても、一時ファイルを残さない
  return () => {
    for (const [sig, h] of handlers) process.off(sig, h);
    process.off('exit', sweep);
  };
}

// o: { projectArg, name, play, scene, session, timeoutMs, godot, preset, include, host, showUrl, log(line), tick(line) }
export async function eggPush(o, { pickSession }) {
  const started = Date.now();
  const log = o.log ?? (() => {});
  const projectDir = projectDirOf(o.projectArg);
  const name = o.name !== undefined ? checkName(o.name) : nameFrom(path.basename(projectDir));
  if (!name) throw new GodraError('USAGE', 'プロジェクトの名前を決められません', { exit: EXIT.USAGE, hint: '--name <名前> で指定してください' });
  if (o.scene !== undefined && !o.play) throw new GodraError('USAGE', '--scene は --play といっしょに指定してください', { exit: EXIT.USAGE, hint: '入れたあとに再生するときは --play --scene res://main.tscn' });
  if (o.scene !== undefined && !/^res:\/\/\S+\.(?:tscn|scn)$/.test(o.scene)) throw new GodraError('USAGE', `--scene が読めません: ${o.scene}`, { exit: EXIT.USAGE, hint: '例: res://main.tscn' });
  if (o.host !== undefined) checkHost(o.host);

  const session = pickSession();
  // 先に、端末がつながっているかを確かめる（書き出しに時間をかけたあとで分かるより早い）
  await eggCall(session, 'status', [], { what: 'status' });

  const host = o.host ?? pushHostOf(session);
  if (!host || isWildcard(host)) {
    throw new GodraError('USAGE', `egg serve が全アドレス（${host ?? '不明'}）で待ち受けているので、pck を配るアドレスを決められません`, {
      exit: EXIT.USAGE, hint: '--host に、端末から届くこのマシンのアドレス（Tailscale など）を指定してください',
    });
  }

  // Tailscale と 127.0.0.1 以外では、http:// の中身（ゲームのデータ）が、そのネットワークに見える（URL の乱数で守られるのは、取得の権利だけ）
  const warnings = hostWarnings(host);
  for (const w of warnings) log(`注意: ${w}`);

  const work = makeWorkDir();
  const running = { child: null };
  const server = { current: null };
  const unguard = guard({ work, running, server });
  try {
    log(`書き出し: ${projectDir}`);
    const pack = await exportPack({ projectDir, workDir: work, godot: o.godot, usePresetName: o.preset, include: o.include, running, onStatus: log });
    log(`pck: ${kb(pack.bytes)}（sha256 ${pack.sha256.slice(0, 12)}…）`);

    const ttlMs = Math.min(o.timeoutMs, 2 ** 31 - 1);
    const srv = await serveOnce({
      host, ttlMs,
      files: { 'game.pck': { path: pack.pck }, 'project.godot': { path: pack.projectGodot } },
    });
    server.current = srv;
    // URL とパスの乱数は、ログにも --json にも出さない（--show-url のときだけ）
    if (o.showUrl) log(`url: ${srv.urls['game.pck']}\nurl: ${srv.urls['project.godot']}`);
    log(`配信を始めました（${host}:${srv.port}。取得されたら閉じます）`);

    const waitStart = Date.now();
    await eggCall(session, 'install_start', [name, srv.urls['game.pck'], srv.urls['project.godot'], pack.sha256], { what: 'install_start' });

    // 端末が ready になるまで待つ。一時的に黙っている（アプリの切り替えなど）のは、期限まで待つ
    let st = null;
    let lastErr = null;
    let shown = '';
    for (;;) {
      if (Date.now() - waitStart > o.timeoutMs) {
        const where = st ? `状態: ${st.state}${typeof st.bytes === 'number' ? `、${st.bytes} バイト` : ''}` : '状態は取れませんでした';
        throw new GodraError('TIMEOUT', `端末への取り込みが ${Math.round(o.timeoutMs / 1000)} 秒で終わりませんでした（${where}）`, {
          exit: EXIT.TIMEOUT, hint: `${lastErr ? `${lastErr.message}。` : ''}Egg を前面にして、待機の画面にしてください。--timeout で待つ時間を延ばせます`,
        });
      }
      try {
        st = await eggCall(session, 'install_status', [name], { timeoutMs: 5000, what: 'install_status' });
        lastErr = null;
      } catch (e) {
        if (!TRANSIENT.has(e.code)) throw e;
        lastErr = e;
        await sleep(1000);
        continue;
      }
      if (st?.state === 'ready') break;
      if (st?.state === 'error') throw new GodraError('INSTALL_FAILED', `端末への取り込みに失敗しました: ${st.error ?? '(理由は返りませんでした)'}`, { exit: EXIT.GAME });
      const line = st?.state === 'downloading' && typeof st.bytes === 'number'
        ? `ダウンロード中: ${kb(st.bytes)} / ${kb(pack.bytes)}（${Math.min(100, Math.floor((st.bytes / pack.bytes) * 100))}%）`
        : `端末の状態: ${st?.state ?? '不明'}`;
      if (line !== shown) { shown = line; (o.tick ?? log)(line); }
      await sleep(POLL_MS);
    }
    srv.close('finished'); // ready なら、取り終わっている。まだ開いていても、ここで閉じる
    const { served } = await srv.done;
    log('端末に入りました');

    let played = null;
    if (o.play) {
      played = await eggCall(session, 'play', o.scene !== undefined ? [name, o.scene] : [name], { what: 'play' });
      log(`再生しました: ${name}${o.scene ? ` ${o.scene}` : ''}`);
    }
    return {
      name, session: { id: session.id, name: session.name }, bytes: pack.bytes, sha256: pack.sha256, preset: pack.preset, state: 'ready',
      played: !!o.play, ...(warnings.length ? { warnings } : {}), ...(o.play && o.scene !== undefined ? { scene: o.scene } : {}), served, durationMs: Date.now() - started,
      ...(played && typeof played === 'object' ? { play: played } : {}),
      ...(o.showUrl ? { urls: srv.urls } : {}),
    };
  } finally {
    try { server.current?.close('finished'); } catch { /* 閉じている */ }
    try { running.child?.kill('SIGKILL'); } catch { /* 終わっている */ }
    unguard();
    fs.rmSync(work, { recursive: true, force: true });
  }
}
