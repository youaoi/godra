// godra の CLI を、子プロセスとして 1 回呼ぶ共通の道具（テストキット・プロファイル・デバッグ・セーブステート・シナリオ・MCP などが使う）。
// 失敗しても投げない。結果は { code, out, err, durationMs, timedOut, signal, error } で、out / err は前後の空白を除いた文字列。
//   code      終了コード。シグナルで終わったときは null。起動できなかったときは 1（そのとき error に原因）
//   timedOut  timeoutMs を過ぎて SIGKILL したか。signal が abort されたときも SIGKILL する
//   signal    終わらせたシグナルの名前（なければ null）。引数の signal が、呼ぶ前から abort 済みなら、起動せず code 1 と error を返す
import { spawn } from 'node:child_process';
import path from 'node:path';
import { packageRoot } from './paths.js';

export const godraBin = () => path.join(packageRoot(), 'bin', 'godra.js');

// opts: { cwd, env, bin（既定は godra 本体）, timeoutMs, signal（AbortSignal）, stdin（文字列。渡さなければ ignore）,
//         captureLimit（これを超えた分は溜めない。文字数でなくバイト数） }
export function runGodra(argv, { cwd, env, bin = godraBin(), timeoutMs, signal, stdin, captureLimit = Infinity } = {}) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    // すでに中断されている signal では、'abort' はもう発火しない。起動せずに、起動できなかったときの形で返す
    if (signal?.aborted) {
      resolve({ code: 1, out: '', err: '', durationMs: 0, timedOut: false, signal: null, error: new Error('中断済みなので、起動しませんでした') });
      return;
    }
    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let done = false;
    let timedOut = false;
    let timer;
    const child = spawn(process.execPath, [bin, ...argv], { cwd, env, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const kill = () => { try { child.kill('SIGKILL'); } catch { /* 既に終わった */ } };
    const onAbort = () => kill();
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ out: Buffer.concat(out).toString('utf8').trim(), err: Buffer.concat(err).toString('utf8').trim(), durationMs: Date.now() - t0, timedOut, signal: null, error: undefined, ...r });
    };
    if (timeoutMs !== undefined) timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { if (outBytes < captureLimit) { out.push(d); outBytes += d.length; } });
    child.stderr.on('data', (d) => { if (errBytes < captureLimit) { err.push(d); errBytes += d.length; } });
    child.on('error', (e) => finish({ code: 1, error: e }));
    child.on('close', (code, sig) => finish({ code, signal: sig ?? null }));
    // CLI が stdin を読まずに先に終わると、書き込みが EPIPE になる。拾わないと呼んだ側ごと落ちる（結果は終了コードと stderr で分かる）
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

// { code, out, err } だけの形（起動できなかったときは、err が原因の文）。結果の使い手が、これだけを読むとき
export const plain = (r) => ({ code: r.code, out: r.out, err: r.error ? r.error.message : r.err });
