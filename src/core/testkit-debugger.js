// Godot のリモートデバッガ（--remote-debug tcp://…）の受け側。coverage が、関数の呼び出し回数を受け取るのに使う。
// パケットは「4 バイトの長さ（LE）+ Variant のバイナリ」。ゲーム → こちらは [メッセージ名, スレッド id, データ]。
import net from 'node:net';

// Variant の型番号（使うものだけ）
const NIL = 0, BOOL = 1, INT = 2, FLOAT = 3, STRING = 4, STRING_NAME = 21, ARRAY = 28;
const FLAG_64 = 1 << 16;

export function encodeVariant(v) {
  const parts = [];
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); parts.push(b); };
  const enc = (x) => {
    if (x === null || x === undefined) return u32(NIL);
    if (typeof x === 'boolean') { u32(BOOL); return u32(x ? 1 : 0); }
    if (typeof x === 'number' && Number.isInteger(x) && Math.abs(x) < 2 ** 31) { u32(INT); const b = Buffer.alloc(4); b.writeInt32LE(x); return parts.push(b); }
    if (typeof x === 'number') {
      u32(FLOAT | FLAG_64); const b = Buffer.alloc(8); b.writeDoubleLE(x); return parts.push(b);
    }
    if (typeof x === 'string') {
      const s = Buffer.from(x, 'utf8');
      u32(STRING); u32(s.length); parts.push(s, Buffer.alloc((4 - (s.length % 4)) % 4));
      return undefined;
    }
    if (Array.isArray(x)) { u32(ARRAY); u32(x.length); x.forEach(enc); return undefined; }
    throw new Error(`符号化できない値: ${typeof x}`);
  };
  enc(v);
  return Buffer.concat(parts);
}

// buf の off から 1 つ読む。扱わない型が出たら投げる（呼び出し側は、そのメッセージを捨てる）
export function decodeVariant(buf, off = 0) {
  let p = off;
  const u32 = () => { const v = buf.readUInt32LE(p); p += 4; return v; };
  const read = () => {
    const head = u32();
    const type = head & 0xff;
    const wide = (head & FLAG_64) !== 0;
    switch (type) {
      case NIL: return null;
      case BOOL: return u32() !== 0;
      case INT: {
        if (wide) { const v = Number(buf.readBigInt64LE(p)); p += 8; return v; }
        const v = buf.readInt32LE(p); p += 4; return v;
      }
      case FLOAT: {
        const v = wide ? buf.readDoubleLE(p) : buf.readFloatLE(p); p += wide ? 8 : 4; return v;
      }
      case STRING:
      case STRING_NAME: {
        const n = u32(); const s = buf.toString('utf8', p, p + n); p += n + ((4 - (n % 4)) % 4); return s;
      }
      case ARRAY: {
        // 型付き配列（Array[T]）は、要素の型の情報が前に付く
        const kind = (head >>> 16) & 3;
        if (kind === 1) u32(); else if (kind >= 2) read();
        const n = u32() & 0x7fffffff;
        const a = [];
        for (let i = 0; i < n; i++) a.push(read());
        return a;
      }
      default: throw new Error(`未対応の Variant の型: ${type}`);
    }
  };
  return { value: read(), end: p };
}

// パケット（長さを除いた本体）から、名前とデータを取り出す。データが読めなければ null
export function decodeMessage(body) {
  try {
    if ((body.readUInt32LE(0) & 0xff) !== ARRAY || body.readUInt32LE(4) !== 3) return null;
    const name = decodeVariant(body, 8);
    const thread = decodeVariant(body, name.end);
    return { name: name.value, thread: thread.value, data: () => decodeVariant(body, thread.end).value };
  } catch {
    return null;
  }
}

const MAIN_THREAD = 1;
const MAX_FUNCTIONS = 16384; // プロジェクト設定 debug/settings/profiler/max_functions の既定

export function signatureKey(sig) {
  // 例: "res://main.gd::9::Mainy._process"（行は、関数の中の最初の行のことがある）
  const m = /^(.*?)::(\d+)::(.*)$/.exec(sig);
  return m ? { script: m[1], line: Number(m[2]), name: m[3] } : null;
}

// デバッガの受け側。ゲームの 1 回の接続（1 プロセス）ごとに、関数の呼び出し回数を数える。
// onChange は、数や見えたものが増えたときに呼ぶ（保存はまとめて呼び出し側で）
export function createCollector({ onChange = () => {} } = {}) {
  const counts = new Map(); // signature → 呼び出し回数（全プロセスの合計）
  const scenes = new Set();
  const scripts = new Set();
  const state = { connections: 0, finals: 0, active: 0, dropped: 0 };
  const sockets = new Set();

  const server = net.createServer((sock) => {
    state.connections += 1;
    state.active += 1;
    sockets.add(sock);
    const sigs = new Map(); // このプロセスの sig_id → signature
    const frameSum = new Map(); // signature → フレームごとの回数の合計
    const total = new Map(); // signature → 最後の集計（profile_total）の回数
    let chunk = Buffer.alloc(0);
    let done = false;
    const send = (name, data) => {
      const body = encodeVariant([name, MAIN_THREAD, data]);
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length);
      sock.write(Buffer.concat([head, body]));
    };
    // このプロセスの分を合計へ足す（切断時に 1 回）。集計があれば、フレームの合計との大きい方
    const commit = () => {
      if (done) return;
      done = true;
      state.active -= 1;
      for (const sig of new Set([...frameSum.keys(), ...total.keys(), ...sigs.values()])) {
        const n = Math.max(frameSum.get(sig) ?? 0, total.get(sig) ?? 0);
        counts.set(sig, (counts.get(sig) ?? 0) + n);
      }
      sockets.delete(sock);
      current.delete(sock);
      onChange();
    };
    current.set(sock, { frameSum, total, sigs });

    const profileFrame = (arr, into) => {
      // [frame, frame_time, process_time, physics_time, physics_frame_time, script_time, servers数, (name, n, …)…, funcs*5, …]
      let i = 7;
      for (let s = 0; s < arr[6]; s++) i += 2 + arr[i + 1];
      const n = arr[i] / 5;
      i += 1;
      for (let k = 0; k < n; k++, i += 5) {
        const sig = sigs.get(arr[i]);
        if (sig === undefined) { state.dropped += 1; continue; }
        if (into === total) total.set(sig, arr[i + 1]);
        else frameSum.set(sig, (frameSum.get(sig) ?? 0) + arr[i + 1]);
      }
    };

    const handle = (body) => {
      const msg = decodeMessage(body);
      if (!msg) return;
      try {
        if (msg.name === 'debug_enter') {
          // ブレークポイント（起動直後・終了直前）で止まった。起動直後なら計測を始め、終了直前なら集計を受け取ってから続ける
          const s = current.get(sock);
          if (s.stopped) {
            send('continue', []); // 終了の途中の 2 回目以降の停止は、そのまま続ける
          } else if (!s.enabled) {
            s.enabled = true;
            send('profiler:servers', [true, [MAX_FUNCTIONS, false]]);
            send('continue', []);
          } else {
            // 終了直前。集計（profile_total）が届いてから続ける（先に続けると、送りきる前にプロセスが終わる）
            s.stopping = true;
            send('profiler:servers', [false]);
            s.resume = setTimeout(() => send('continue', []), 5000);
          }
          return;
        }
        if (msg.name === 'servers:function_signature') {
          const [name, id] = msg.data();
          sigs.set(id, name);
          return;
        }
        if (msg.name === 'servers:profile_frame') { profileFrame(msg.data(), frameSum); onChange(); return; }
        if (msg.name === 'servers:profile_total') {
          profileFrame(msg.data(), total);
          state.finals += 1;
          const s = current.get(sock);
          if (s?.stopping) { clearTimeout(s.resume); s.stopping = false; s.stopped = true; send('continue', []); }
          onChange();
          return;
        }
        if (msg.name === 'godra:seen') {
          const [scene, script] = msg.data();
          if (scene) scenes.add(scene);
          if (script) scripts.add(script);
          onChange();
        }
      } catch { /* 読めないメッセージは捨てる */ }
    };

    sock.on('data', (d) => {
      chunk = chunk.length ? Buffer.concat([chunk, d]) : d;
      while (chunk.length >= 4) {
        const n = chunk.readUInt32LE(0);
        if (n > 64 * 1024 * 1024) { sock.destroy(); return; }
        if (chunk.length < 4 + n) break;
        handle(chunk.subarray(4, 4 + n));
        chunk = chunk.subarray(4 + n);
      }
    });
    sock.on('error', () => {});
    sock.on('close', commit);
  });
  const current = new Map();

  // いまの合計（終わったプロセスの分 + 動いているプロセスの分）
  const snapshot = () => {
    const merged = new Map(counts);
    for (const { frameSum, total, sigs } of current.values()) {
      for (const sig of new Set([...frameSum.keys(), ...total.keys(), ...sigs.values()])) {
        merged.set(sig, (merged.get(sig) ?? 0) + Math.max(frameSum.get(sig) ?? 0, total.get(sig) ?? 0));
      }
    }
    return { functions: [...merged], scenes: [...scenes], scripts: [...scripts], connections: state.connections, active: state.active, finals: state.finals, dropped: state.dropped };
  };

  return {
    server,
    state,
    snapshot,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    }),
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  };
}
