// 関数ごとの時間の計測: Godot のリモートデバッガの受け側（別プロセス）と、--remote-debug を足して起動する代わりの実行ファイル。
// 受け側は、control.json を見て計測を入れ切りし、区間の集計を result.json に書く。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { sessionDir } from './paths.js';
import { decodeMessage, encodeVariant } from './testkit-debugger.js';

export const profileDir = (id) => path.join(sessionDir(id), 'profile');

export function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const MAIN_THREAD = 1;
const MAX_FUNCTIONS = 16384;

export function newAggregate() {
  return { frames: 0, sums: { frame: 0, process: 0, physics: 0, script: 0 }, max: { frame: 0, process: 0, physics: 0, script: 0 }, functions: new Map(), servers: new Map(), dropped: 0 };
}

// [frame, frame_time, process_time, physics_time, physics_frame_time, script_time, servers 数, (name, n, (name, time)…)…, funcs*5, (id, calls, self, total, internal)…]
// 時間は秒。physics_frame_time は物理の 1 tick の長さ（設定値）なので、使わない
export function addFrame(agg, arr, sigs) {
  agg.frames += 1;
  for (const [key, i] of [['frame', 1], ['process', 2], ['physics', 3], ['script', 5]]) {
    agg.sums[key] += arr[i];
    agg.max[key] = Math.max(agg.max[key], arr[i]);
  }
  let i = 7;
  for (let s = 0; s < arr[6]; s++) {
    const name = arr[i];
    const n = arr[i + 1];
    for (let k = 0; k < n; k += 2) {
      const key = `${name}/${arr[i + 2 + k]}`;
      agg.servers.set(key, (agg.servers.get(key) ?? 0) + arr[i + 3 + k]);
    }
    i += 2 + n;
  }
  const count = arr[i] / 5;
  i += 1;
  for (let k = 0; k < count; k++, i += 5) {
    const sig = sigs.get(arr[i]);
    if (sig === undefined) { agg.dropped += 1; continue; }
    const f = agg.functions.get(sig) ?? { calls: 0, self: 0, total: 0, maxFrameSelf: 0 };
    f.calls += arr[i + 1];
    f.self += arr[i + 2];
    f.total += arr[i + 3];
    f.maxFrameSelf = Math.max(f.maxFrameSelf, arr[i + 2]);
    agg.functions.set(sig, f);
  }
}

const ms = (s) => Math.round(s * 1e6) / 1000;

export function summarize(agg) {
  const per = (k) => ({ avgMs: agg.frames ? ms(agg.sums[k] / agg.frames) : null, maxMs: ms(agg.max[k]), totalMs: ms(agg.sums[k]) });
  const functions = [...agg.functions].map(([sig, f]) => {
    const m = /^(.*?)::(\d+)::(.*)$/.exec(sig);
    return { function: m ? m[3] : sig, script: m ? m[1] : null, line: m ? Number(m[2]) : null, calls: f.calls, selfMs: ms(f.self), totalMs: ms(f.total), maxFrameSelfMs: ms(f.maxFrameSelf) };
  }).filter((f) => !f.script?.startsWith('res://.godra_bridge/')); // godra 自身の分は出さない
  return {
    frames: agg.frames, frame: per('frame'), process: per('process'), physics: per('physics'), script: per('script'), functions,
    servers: [...agg.servers].map(([name, t]) => ({ name, totalMs: ms(t) })).sort((a, b) => b.totalMs - a.totalMs), dropped: agg.dropped,
  };
}

// 別プロセスの受け側（`godra profile __collect <dir>`）。ゲームが切れたまま 15 秒で終わる
export async function collectorMain(dir) {
  const stateFile = path.join(dir, 'state.json');
  let sock = null;
  let sigs = new Map();
  let agg = null;
  let applied = 0;
  let finishing = null;
  let connections = 0;
  const send = (name, data) => {
    const body = encodeVariant([name, MAIN_THREAD, data]);
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    sock?.write(Buffer.concat([head, body]));
  };
  const state = () => writeAtomic(stateFile, JSON.stringify({ connected: !!sock, enabled: !!agg, seq: applied }));
  const finish = () => {
    if (!finishing) return;
    clearTimeout(finishing.timer);
    writeAtomic(path.join(dir, 'result.json'), JSON.stringify({ seq: finishing.seq, ...summarize(agg ?? newAggregate()) }));
    agg = null;
    finishing = null;
    state();
  };
  const handle = (body) => {
    const msg = decodeMessage(body);
    if (!msg) return;
    try {
      if (msg.name === 'debug_enter') send('continue', []); // ゲームの breakpoint で止まらないように
      else if (msg.name === 'servers:function_signature') { const [name, id] = msg.data(); sigs.set(id, name); }
      else if (msg.name === 'servers:profile_frame' && agg) addFrame(agg, msg.data(), sigs);
      else if (msg.name === 'servers:profile_total') finish(); // 切ったときに届く。フレームの合計を使うので中身は見ない
    } catch { /* 読めないメッセージは捨てる */ }
  };
  const server = net.createServer((s) => {
    if (sock) { s.destroy(); return; }
    sock = s;
    connections += 1;
    sigs = new Map();
    let chunk = Buffer.alloc(0);
    s.on('data', (d) => {
      chunk = chunk.length ? Buffer.concat([chunk, d]) : d;
      while (chunk.length >= 4) {
        const n = chunk.readUInt32LE(0);
        if (n > 64 * 1024 * 1024) { s.destroy(); return; }
        if (chunk.length < 4 + n) break;
        handle(chunk.subarray(4, 4 + n));
        chunk = chunk.subarray(4 + n);
      }
    });
    s.on('error', () => {});
    s.on('close', () => { sock = null; finish(); try { state(); } catch { /* フォルダが消された */ } });
    state();
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  state();
  writeAtomic(path.join(dir, 'collector.json'), JSON.stringify({ pid: process.pid, port: server.address().port }));
  const t0 = Date.now();
  let idleSince = null;
  await new Promise((resolve) => {
    const tick = setInterval(() => {
      const c = readJson(path.join(dir, 'control.json'));
      if (c && c.seq > applied && sock && !finishing) {
        applied = c.seq;
        if (c.enable) {
          sigs = new Map();
          agg = newAggregate();
          send('profiler:servers', [true, [MAX_FUNCTIONS, false]]);
          state();
        } else {
          finishing = { seq: c.seq, timer: setTimeout(finish, 3000) };
          send('profiler:servers', [false]);
        }
      }
      if (sock) idleSince = null;
      else if (connections > 0) idleSince ??= Date.now();
      if ((connections === 0 && Date.now() - t0 > 10 * 60_000) || (idleSince && Date.now() - idleSince > 15_000) || !fs.existsSync(dir)) { clearInterval(tick); resolve(); }
    }, 50);
    process.once('SIGTERM', () => { clearInterval(tick); resolve(); });
  });
  sock?.destroy();
  server.close();
}

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function writeWrapper(dir, { godot, port }) {
  if (process.platform === 'win32') throw new GodraError('PROFILE_UNSUPPORTED', '関数の計測は、まだ Windows では動きません', { exit: EXIT.USAGE });
  const file = path.join(dir, 'godot-profile.sh');
  writeAtomic(file, [
    '#!/bin/sh',
    '# godra profile launch が作った、デバッガつきの Godot の起動',
    'for a in "$@"; do',
    `  case "$a" in --version|--import) exec ${sq(godot)} "$@" ;; --) break ;; esac`,
    'done',
    `exec ${sq(godot)} --remote-debug tcp://127.0.0.1:${port} --ignore-error-breaks "$@"`,
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o700);
  return file;
}
