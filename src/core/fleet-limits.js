// 同時セッション数・CPU・メモリの上限。超えるときは待ち行列に入り、空いたら起動する。
// どれも既定は 0（無制限）。無制限のときは何もせず、状態ファイルも作らない（今の動作を変えない）。
// 数える範囲は、同じ GODRA_HOME のセッション。CPU とメモリは起動を受け付けるときの判定で、動いているものは絞らない。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { intOf, setting } from './config.js';
import { withLock } from './gui.js';
import { stateDir } from './paths.js';
import { isAlive, listSessions } from './session.js';
import { bytesText, procStats } from './fleet.js';
import { parseDuration, sleep } from './time.js';

const dir = () => path.join(stateDir(), 'fleet');
const queueFile = () => path.join(dir(), 'queue.json');
const reserveFile = () => path.join(dir(), 'reserved.json');

export function parseBytes(text, flag) {
  const m = /^(\d+(?:\.\d+)?)\s*([KMG])?i?B?$/i.exec(String(text).trim());
  if (!m) throw new GodraError('USAGE', `${flag} は 512M や 4G の形で指定してください（指定: ${JSON.stringify(text)}）`, { exit: EXIT.USAGE });
  return Math.round(Number(m[1]) * 1024 ** (['', 'K', 'M', 'G'].indexOf((m[2] ?? '').toUpperCase())));
}

export function limits() {
  return {
    maxSessions: intOf(setting('limits.maxSessions'), 'GODRA_MAX_SESSIONS'),
    maxCpu: intOf(setting('limits.maxCpu'), 'GODRA_MAX_CPU'),
    maxMemory: parseBytes(setting('limits.maxMemory'), 'GODRA_MAX_MEMORY'),
  };
}

const readList = (f) => { try { const v = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; } };
const writeList = (f, v) => { fs.mkdirSync(dir(), { recursive: true, mode: 0o700 }); const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 }); fs.renameSync(tmp, f); };
const waiting = () => readList(queueFile()).filter((w) => isAlive(w.pid) && w.until > Date.now());
const reserved = () => readList(reserveFile()).filter((r) => isAlive(r.pid));

export function usage() {
  const live = listSessions();
  const stats = procStats(live.map((s) => s.godotPid));
  const sum = (key) => [...stats.values()].reduce((a, s) => a + s[key], 0);
  return { sessions: live.length, cpu: Math.round(sum('cpu') * 10) / 10, memBytes: sum('memBytes'), ids: live.map((s) => s.id) };
}

export function queueState() {
  return { queue: waiting().map(({ id, name, since }) => ({ id, name, since })), starting: reserved().map(({ id, since }) => ({ id, since })) };
}

// 起動してよいか。だめなら理由の文
function blocker(lim, id) {
  const res = reserved().filter((r) => r.id !== id);
  const live = usage();
  const others = live.ids.filter((x) => x !== id);
  if (lim.maxSessions > 0) {
    const n = new Set([...others, ...res.map((r) => r.id)]).size;
    if (n >= lim.maxSessions) return `同時セッション数が上限です（${n}/${lim.maxSessions}）`;
  }
  if (lim.maxCpu > 0 || lim.maxMemory > 0) {
    // ほかの起動が終わるまで、使用量が見えない。1 件ずつ起動する
    if (res.length) return 'ほかのセッションが起動中です';
    // 1 件も動いていないときは、上限が小さくても起動する（永久に待たせない）
    if (others.length) {
      if (lim.maxCpu > 0 && live.cpu >= lim.maxCpu) return `Godot の CPU 使用率が上限です（${live.cpu}% / ${lim.maxCpu}%）`;
      if (lim.maxMemory > 0 && live.memBytes >= lim.maxMemory) return `Godot のメモリ使用量が上限です（${bytesText(live.memBytes)} / ${bytesText(lim.maxMemory)}）`;
    }
  }
  return null;
}

// 起動の枠を取る。戻り値の release() は、起動が終わったら（成否を問わず）呼ぶ。
// restart は、いま自分の枠を空けたところなので、待ち行列の順番を飛ばす。
export async function acquireSlot({ id, name, waitMs, restart = false, onWait }) {
  const lim = limits();
  if (!lim.maxSessions && !lim.maxCpu && !lim.maxMemory) return { release: () => {}, waitedMs: 0 };
  const t0 = Date.now();
  const wait = waitMs ?? parseDuration(setting('limits.wait'), 'GODRA_QUEUE_TIMEOUT');
  const deadline = t0 + wait;
  const me = { id, name, pid: process.pid, since: t0, until: deadline + 5000 };
  let queued = false;
  try {
    for (;;) {
      const reason = withLock(() => {
        const q = waiting();
        const b = blocker(lim, id);
        const myTurn = restart || q.length === 0 || q[0].pid === process.pid;
        if (!b && myTurn) {
          writeList(reserveFile(), [...reserved().filter((r) => r.pid !== process.pid), { id, pid: process.pid, since: Date.now() }]);
          writeList(queueFile(), q.filter((w) => w.pid !== process.pid));
          queued = false;
          return null;
        }
        if (!queued && wait > 0) { writeList(queueFile(), [...q, me]); queued = true; }
        return b ?? '先に待っている起動があります';
      });
      if (reason === null) break;
      if (Date.now() >= deadline) {
        throw new GodraError('LIMIT', reason, { exit: EXIT.CONFLICT, hint: 'godra ps / godra limits で状況を確認してください。--wait <時間> で待てます（GODRA_QUEUE_TIMEOUT）' });
      }
      if (onWait) { onWait(reason); onWait = null; }
      await sleep(300);
    }
  } finally {
    if (queued) withLock(() => writeList(queueFile(), waiting().filter((w) => w.pid !== process.pid)));
  }
  return {
    waitedMs: Date.now() - t0,
    release: () => withLock(() => writeList(reserveFile(), reserved().filter((r) => r.pid !== process.pid))),
  };
}
