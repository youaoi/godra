// 固まりの調査: プロセスの状態（SIGSTOP など）、心拍、全スレッドのネイティブのスタック。
import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';

// ps の状態。T = 停止（SIGSTOP・デバッガ）、Z = ゾンビ
export function procStat(pid) {
  if (!pid) return null;
  try {
    const out = execFileSync('ps', ['-o', 'stat=,%cpu=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim();
    const [stat, cpu] = out.split(/\s+/);
    return stat ? { stat, cpu: Number(cpu), stopped: stat.startsWith('T'), zombie: stat.startsWith('Z') } : null;
  } catch {
    return null;
  }
}

const run = (cmd, args, timeout) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err && !stdout ? null : String(stdout)));
});

// 全スレッドのネイティブのスタックを取る。macOS は sample（記号解決つき）、Linux は eu-stack か gdb があれば使う。
// 取れなければ { error }
export async function nativeStack(pid, { seconds = 1 } = {}) {
  if (process.platform === 'darwin') {
    const out = await run('/usr/bin/sample', [String(pid), String(seconds), '-mayDie'], 20_000);
    return out ? { tool: 'sample', text: out } : { error: 'sample でスタックを取れませんでした' };
  }
  if (process.platform === 'linux') {
    for (const [tool, args] of [['eu-stack', ['-p', String(pid)]], ['gdb', ['-batch', '-p', String(pid), '-ex', 'thread apply all bt']]]) {
      const out = await run(tool, args, 20_000);
      if (out && /#\d+/.test(out)) return { tool, text: out };
    }
    return { error: 'eu-stack / gdb が無いか、ptrace が許されていないので、ネイティブのスタックは取れません' };
  }
  return { error: 'このOSでは、ネイティブのスタックは取れません' };
}

// 固まりの途中で取るネイティブのスタック。どの固まり（stall）で採取し終えたかを覚えて、今回のものだけを返す。
// 前の固まりの結果は、ファイルに残っていても返さない
export function stallSampler(file, sample) {
  let started = null;
  let done = null;
  return {
    start(stall) {
      if (started === stall) return;
      started = stall;
      Promise.resolve().then(sample).then((r) => {
        if (started !== stall || !r?.text) return; // 次の固まりの採取が始まっていれば、捨てる
        fs.writeFileSync(file, r.text.slice(0, 200_000), { mode: 0o600 });
        done = stall;
      }).catch(() => {});
    },
    read(stall) {
      if (done !== stall) return null;
      try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
    },
  };
}

// sample の Call graph を、スレッドごとの「いちばん深い枝（= サンプルが多い枝）」にする
export function parseSample(text) {
  const threads = [];
  let cur = null;
  const graph = text.split(/^Call graph:$/m)[1]?.split(/^(?:Total number in stack|Sort by top of stack)/m)[0] ?? '';
  for (const line of graph.split('\n')) {
    const t = /^ {4}(\d+) (Thread_\S+.*)$/.exec(line);
    if (t) { cur = { name: t[2].trim(), frames: [], depth: 0, done: false }; threads.push(cur); continue; }
    if (!cur || cur.done) continue;
    const f = /^([ +!:|]*)(\d+) (.+?)\s+\(in ([^)]+)\)/.exec(line);
    if (!f) continue;
    if (f[1].length <= cur.depth) { cur.done = true; continue; } // 最初の枝だけ
    cur.depth = f[1].length;
    // 記号が無いとき（公式の Godot は大半が削られている）は、後で atos などで解決できるよう、モジュール内の位置を残す
    const offset = f[3] === '???' ? /\+ (0x[0-9a-f]+)\s+\[/.exec(line)?.[1] : null;
    cur.frames.push({ symbol: offset ? `${f[4]}+${offset}` : f[3], module: f[4] });
  }
  return threads.map(({ name, frames }) => ({ name, frames: frames.slice(-12).reverse() }));
}

// ロックや join で待っているスレッド。条件変数の待ちは、暇なワーカーの普通の姿なので数えない
const LOCK_WAIT = /__psynch_mutexwait|__psynch_rw_(rd|wr)lock|__ulock_wait|_pthread_join|pthread_mutex_lock|__lll_lock_wait|futex.*lock/;

export function lockSuspects(threads) {
  return threads.filter((t) => t.frames.slice(0, 4).some((f) => LOCK_WAIT.test(f.symbol)))
    .map((t) => ({ thread: t.name, main: /main-thread|DispatchQueue_1\b/.test(t.name), top: t.frames.slice(0, 6).map((f) => `${f.symbol} (${f.module})`) }));
}

export function readTail(file, max = 64 * 1024) {
  try {
    const buf = fs.readFileSync(file);
    return buf.subarray(Math.max(0, buf.length - max)).toString('utf8');
  } catch {
    return '';
  }
}
