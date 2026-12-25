// godra egg serve の部品。Godot を起動せず、iPhone（Egg）側のブリッジが逆接続してくるのを待つ。
// ネットワークに公開するので、待ち受けアドレス・トークン・認証前の接続の扱いは、ここで一箇所にまとめて確かめられるようにする。
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { encode, renderTerminal } from './qr.js';

export const DEFAULT_PORT = 47600;
export const PRE_AUTH_MAX_PAYLOAD = 4 * 1024; // hello は小さい。認証前の接続には、これ以上を読ませない
export const AUTH_MAX_PAYLOAD = 16 * 1024 * 1024; // 認証後（今までと同じ）
export const AUTH_TIMEOUT_MS = 5000; // この間に hello が来なければ切る
export const MAX_PRE_AUTH = 16; // 認証前の接続の同時数の上限（全体）
export const MAX_PRE_AUTH_PER_IP = 4; // 同じ相手（IP）が持てる、認証前の接続の同時数。1 台が全体の枠を使い切れないようにする（iPhone の再接続は、2 秒に 1 本）
export const MAX_BLOCKED_PER_IP = 2; // 拒否中（4429）の相手が、同時に持てる接続の数。理由（4429）を返す分だけ許し、あとは TCP のまま切る
export const MAX_PRE_AUTH_PER_IP_LIMIT = 64; // 上限を変えるときの最大
export const TOKEN_MIN = 16;

// ---- 待ち受けアドレス ----

// Tailscale のアドレスは 100.64.0.0/10（CGNAT の範囲）
export function isTailscaleAddress(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) && o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

export function isLoopback(host) {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

// os.networkInterfaces() の形（{ 名前: [{ address, family, internal }] }）から、Tailscale のアドレスを探す
export function tailscaleFromInterfaces(interfaces) {
  for (const [name, list] of Object.entries(interfaces ?? {})) {
    for (const a of list ?? []) {
      if (a && !a.internal && (a.family === 'IPv4' || a.family === 4) && isTailscaleAddress(a.address)) return { host: a.address, via: `interface ${name}` };
    }
  }
  return null;
}

// `tailscale ip -4`。PATH のものか、macOS のアプリ同梱のもの。無い・動かない・Tailscale のアドレスでない出力は null
export function tailscaleFromCli(run = defaultTailscaleRun) {
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    let out;
    try { out = run(bin); } catch { continue; }
    const first = String(out ?? '').split('\n')[0].trim();
    if (isTailscaleAddress(first)) return { host: first, via: 'tailscale ip -4' };
  }
  return null;
}

function defaultTailscaleRun(bin) {
  return execFileSync(bin, ['ip', '-4'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString();
}

// --host の決め方。明示があればそれ。無ければ Tailscale、無ければ 127.0.0.1
export function pickHost({ host, interfaces = os.networkInterfaces(), tailscaleRun } = {}) {
  if (host !== undefined) return { host, source: 'flag' };
  const ts = tailscaleFromInterfaces(interfaces) ?? tailscaleFromCli(tailscaleRun);
  if (ts) return { host: ts.host, source: 'tailscale', via: ts.via };
  return {
    host: '127.0.0.1', source: 'fallback',
    notice: 'Tailscale が見つからないので 127.0.0.1 で待ち受けます。LAN から使うときは --host を指定してください',
  };
}

export function checkHost(host) {
  if (typeof host !== 'string' || host.trim() === '' || !(net.isIP(host) || /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host))) {
    throw new GodraError('USAGE', `--host が読めません: ${JSON.stringify(host)}`, { exit: EXIT.USAGE, hint: 'IP アドレス（例 100.101.102.103、127.0.0.1）かホスト名を指定してください' });
  }
}

// 起動時に出す警告。127.0.0.1 と Tailscale のアドレス以外は、暗号化されていない ws:// が、そのネットワークに見える
export function hostWarnings(host) {
  if (isLoopback(host) || isTailscaleAddress(host)) return [];
  if (host === '0.0.0.0' || host === '::') {
    return [`--host ${host} は、このマシンのすべてのネットワークで待ち受けます。ws:// は暗号化されず、同じネットワークの全員から接続を試せます（トークンで守られます）。信頼できるネットワークだけで使ってください`];
  }
  return [`${host} は Tailscale のアドレスではありません。ws:// は暗号化されないので、同じネットワークの全員から接続を試せます（トークンで守られます）。信頼できるネットワークだけで使ってください`];
}

// ---- トークン ----

// --token > 環境変数 GODRA_TOKEN > 保存済みのトークン > 生成して保存。どの host でも必須
// store は、保存済みを扱うもの（loadOrCreateToken の戻り値を返す load と、rotate の指定）。無ければ（単体のテスト）、保存せずに生成だけする。
// 明示したトークン（--token / GODRA_TOKEN）は、保存しない（保存済みも書き換えない）
export function resolveToken({ flag, env, store, rotate = false }) {
  const given = flag ?? (env !== undefined && env !== '' ? env : undefined);
  if (given !== undefined && rotate) {
    throw new GodraError('USAGE', `--rotate-token は、${flag !== undefined ? '--token' : '環境変数 GODRA_TOKEN'} で指定したトークンとは、いっしょに使えません`, {
      exit: EXIT.USAGE, hint: '保存済みのトークンを作り直すときは、--token と GODRA_TOKEN を外してください（指定したトークンは、保存されません）',
    });
  }
  if (given === undefined) {
    if (!store) return { token: crypto.randomBytes(32).toString('hex'), source: 'generated', saved: false, file: null, warnings: [], commit() {} };
    return store.load({ rotate });
  }
  if (given.length < TOKEN_MIN || given.length > 256 || !/^[\x21-\x7e]+$/.test(given)) {
    throw new GodraError('USAGE', `トークンは ${TOKEN_MIN} 文字以上 256 文字以下の、空白を含まない ASCII 文字で指定してください`, {
      exit: EXIT.USAGE, hint: '指定しなければ、強い乱数（32 バイトの hex）を生成して、保存します',
    });
  }
  return { token: given, source: flag !== undefined ? 'flag' : 'env' };
}

// 既存の hello の検証と同じ timingSafeEqual。長さの違いは先に落とす（バイト長で比べる。多バイト文字で例外にならない）
export function makeTokenCheck(token) {
  const want = Buffer.from(token);
  return (t) => {
    if (typeof t !== 'string') return false;
    const got = Buffer.from(t);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  };
}

// ---- 接続 ----

// 認証に失敗した接続を閉じるときの WebSocket close コード（4000 番台は、アプリが自由に決められる範囲）。
// 理由の文字列は固定で、トークンのヒントも内部の情報も入れない。Egg（bridge.gd）が、コードを見て振る舞いを変える
export const CLOSE_UNAUTHORIZED = 4401; // トークン違い・hello の形が不正（ペアリングが無効。つなぎ直しても通らない）
export const CLOSE_HELLO_TIMEOUT = 4408; // hello が来なかった（一時的）
export const CLOSE_TOO_MANY = 4429; // 失敗が続いて、その相手を拒否している間（一時的）
export const CLOSE_REASONS = Object.freeze({
  [CLOSE_UNAUTHORIZED]: 'unauthorized',
  [CLOSE_HELLO_TIMEOUT]: 'hello timeout',
  [CLOSE_TOO_MANY]: 'too many failures',
});
export const CLOSE_GRACE_MS = 1000; // close フレームを送ったあと、相手が閉じなければ、この時間で強制的に切る
export const AUTH_NOTICE_INTERVAL_MS = 60_000; // 認証失敗の知らせは、同じ相手につき、この間に 1 回まで

const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);

// ブリッジから来る hello は信頼しない。形と型を確かめて、使う値だけ取り出す（token 以外は表示用）
export function parseHello(msg) {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg) || msg.ev !== 'hello') return null;
  if (typeof msg.token !== 'string' || msg.token.length === 0 || msg.token.length > 512) return null;
  return {
    token: msg.token,
    godot: clip(msg.godot, 64),
    headless: typeof msg.headless === 'boolean' ? msg.headless : null,
    proto: Number.isSafeInteger(msg.proto) ? msg.proto : null,
  };
}

// 認証前に小さくしておいた maxPayload を、認証後に大きくする。ws に公開の API が無いので、内部の値を書き換える。
// 効かなかった（ws の作りが変わった）ときは false
export function raisePayloadLimit(ws, bytes = AUTH_MAX_PAYLOAD) {
  const r = ws?._receiver;
  if (!r || typeof r._maxPayload !== 'number') return false;
  r._maxPayload = bytes;
  return true;
}

// close フレームを、決まったコードと理由で送って閉じる。相手が閉じなければ、CLOSE_GRACE_MS 後に terminate する。
// 送れない（もう閉じかけ・壊れた）ときは、すぐ terminate。呼ぶ側は、先に 'error' の listener を付けておくこと
export function closeWith(ws, code, { graceMs = CLOSE_GRACE_MS } = {}) {
  const reason = CLOSE_REASONS[code];
  if (reason === undefined) throw new Error(`未定義の close コード: ${code}`);
  if (ws.readyState !== 1) { ws.terminate(); return; } // 1 = OPEN
  try { ws.close(code, reason); } catch { ws.terminate(); return; }
  const t = setTimeout(() => ws.terminate(), graceMs);
  t.unref?.();
  ws.once('close', () => clearTimeout(t));
}

// 認証の失敗を、Mac の画面とログに知らせる回数を絞る（同じ相手につき AUTH_NOTICE_INTERVAL_MS に 1 回）。記録の数にも上限がある
export function createNotifier({ intervalMs = AUTH_NOTICE_INTERVAL_MS, maxEntries = 1024, now = Date.now } = {}) {
  const last = new Map(); // 相手 → 最後に知らせた時刻
  return {
    allow(addr) {
      const t = now();
      const at = last.get(addr);
      if (at !== undefined && t - at < intervalMs) return false;
      if (at === undefined && last.size >= maxEntries) {
        for (const [k, v] of last) if (t - v >= intervalMs) last.delete(k);
        if (last.size >= maxEntries) last.delete(last.keys().next().value);
      }
      last.set(addr, t);
      return true;
    },
    get size() { return last.size; },
  };
}

// Mac に出す 1 行。相手のアドレス以外（トークン・相手が送った値）は入れない
export const peerLabel = (addr) => String(addr ?? 'unknown').replace(/[^\x21-\x7e]/g, '?').slice(0, 64);
export function authFailureLine(addr) {
  return `godra egg serve: 認証に失敗した接続がありました（相手: ${peerLabel(addr)}）。Egg のトークンが古いかもしれません。QR を読み直してください`;
}

// 接続元の表記を揃える（::ffff:1.2.3.4 → 1.2.3.4）
export const addrOfSocket = (socket) => String(socket?.remoteAddress ?? 'unknown').replace(/^::ffff:/i, '');
export const peerOf = (req) => addrOfSocket(req?.socket);

// IP ごとの認証前の上限の決め方。環境変数 GODRA_EGG_MAX_PRE_AUTH_PER_IP（1〜64）。空なら既定。範囲外・数字でないものは USAGE（黙って既定に戻さない）
export function preAuthPerIpFrom(env = process.env) {
  const raw = env.GODRA_EGG_MAX_PRE_AUTH_PER_IP;
  if (raw === undefined || raw === '') return MAX_PRE_AUTH_PER_IP;
  const n = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PRE_AUTH_PER_IP_LIMIT) {
    throw new GodraError('USAGE', `GODRA_EGG_MAX_PRE_AUTH_PER_IP は 1〜${MAX_PRE_AUTH_PER_IP_LIMIT} の整数で指定してください（今: ${JSON.stringify(raw)}）`, {
      exit: EXIT.USAGE, hint: `認証前の接続（hello を送る前）を、1 つの相手（IP）が同時に持てる数です。既定は ${MAX_PRE_AUTH_PER_IP}`,
    });
  }
  return n;
}

// 認証前の接続（TCP の接続から、hello が通る・閉じるまで）の数を、全体と IP ごとに絞る。
// 1 台が hello を送らずに接続を持ち続けても、ほかの相手（正規の iPhone）の枠を使い切れないようにする。
// enter() は、通れば release 関数（何度呼んでも 1 回だけ数を戻す）、断るときは { refused: 'ip' | 'total' | 'blocked' }
export function createPreAuthTracker({ total = MAX_PRE_AUTH, perIp = MAX_PRE_AUTH_PER_IP, perBlockedIp = MAX_BLOCKED_PER_IP } = {}) {
  const byIp = new Map(); // 相手 → 数
  let all = 0; // 拒否中でない接続の全体の数
  return {
    enter(addr, { blocked = false } = {}) {
      const n = byIp.get(addr) ?? 0;
      if (blocked) {
        // 拒否中の相手の接続は、短い（4429 を返して閉じる）。全体の枠は使わせず、相手ごとの数だけ絞る
        if (n >= perBlockedIp) return { refused: 'blocked' };
      } else {
        if (n >= perIp) return { refused: 'ip' };
        if (all >= total) return { refused: 'total' };
        all++;
      }
      byIp.set(addr, n + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const m = (byIp.get(addr) ?? 1) - 1;
        if (m <= 0) byIp.delete(addr); else byIp.set(addr, m);
        if (!blocked) all--;
      };
    },
    get total() { return all; },
    countOf: (addr) => byIp.get(addr) ?? 0,
    get size() { return byIp.size; },
  };
}

// 同じ相手からの認証の失敗が続いたら、しばらく受け付けない（既定: 1 分に 10 回で、1 分間拒否）
export function createLimiter({ max = 10, windowMs = 60_000, banMs = 60_000, maxEntries = 1024, now = Date.now } = {}) {
  const entries = new Map(); // 相手 → { fails: [時刻], until }
  const prune = (t) => {
    for (const [k, e] of entries) {
      if (e.until <= t && e.fails.every((x) => t - x >= windowMs)) entries.delete(k);
    }
  };
  return {
    blocked(addr) {
      const e = entries.get(addr);
      return !!e && e.until > now();
    },
    fail(addr) {
      const t = now();
      let e = entries.get(addr);
      if (!e) {
        if (entries.size >= maxEntries) {
          prune(t);
          if (entries.size >= maxEntries) entries.delete(entries.keys().next().value); // 一番古い相手を忘れる
        }
        e = { fails: [], until: 0 };
        entries.set(addr, e);
      }
      if (e.until > t) return; // 拒否中は数え足さない（延々と伸びないように）
      e.fails = e.fails.filter((x) => t - x < windowMs);
      e.fails.push(t);
      if (e.fails.length >= max) { e.until = t + banMs; e.fails = []; }
    },
    get size() { return entries.size; },
  };
}

// ---- 表示 ----

// トークンの行。生成したときだけ文字を出す。保存済み・指定されたものは、文字を出さない（QR には入る）
function tokenLines({ token, tokenSource, tokenFile, tokenSaved, rotated }) {
  if (tokenSource === 'generated') {
    const lines = [`  トークン: ${token}（生成したトークンです）`];
    lines.push(tokenSaved
      ? `  保存: ${rotated ? '作り直して、' : ''}${tokenFile} に保存しました。次回の起動からは同じトークンを使います（ペアリングは 1 回で済みます）。作り直すときは --rotate-token`
      : '  保存: このトークンは保存されていません（今回の起動だけで使えます）');
    return lines;
  }
  if (tokenSource === 'saved') return ['  トークン: （保存済みのトークンを使います（前回と同じペアリングが使えます）。作り直すときは --rotate-token）'];
  return [`  トークン: （${tokenSource === 'flag' ? '--token' : '環境変数 GODRA_TOKEN'} で指定されたものを使います。保存はしません）`];
}

export function bannerLines({ url, token, tokenSource, tokenFile, tokenSaved = false, rotated = false, sessionId, name, notices }) {
  const lines = ['godra egg serve: 待ち受けを始めました（Godot は起動しません）'];
  for (const n of notices) lines.push(`注意: ${n}`);
  lines.push(
    `  接続先:   ${url}`,
    ...tokenLines({ token, tokenSource, tokenFile, tokenSaved, rotated }),
    '  Egg に入れる内容: 接続先（GODRA_URL）とトークン（GODRA_TOKEN）。GODRA_KEEP_ALIVE=1 なら、切れても 2 秒ごとにつなぎ直します',
    `  セッション: ${sessionId} ${name}（godra ps / godra <コマンド> -s ${sessionId} / godra stop -s ${sessionId}）`,
    '  停止: Ctrl-C、または godra stop',
  );
  return lines;
}

// ---- ペアリング（QR コード） ----

// Egg が開くペアリング URI。host は `<アドレス>:<ポート>` 全体（IPv6 は [...] で囲む）。host と token は URL エンコードする。
// トークンが入るので、端末への表示と --json の 1 行の出力だけに使う（ファイル・ログ・セッションには書かない）
export function pairUri({ host, port, token }) {
  const addr = net.isIPv6(host) ? `[${host}]` : host;
  return `godra-egg://pair?host=${encodeURIComponent(`${addr}:${port}`)}&token=${encodeURIComponent(token)}`;
}

export const DEFAULT_COLUMNS = 80; // 端末の幅が分からないとき

// 端末（人が見る画面）に出すペアリングの表示。QR（既定）、--no-qr、--show-uri、幅が足りないとき、長すぎるときの扱いを、ここで一箇所に決める。
// TTY でなければ（パイプ・CI）、QR も URI も出さない（トークンがログに残るため）。--show-uri が明示されていたときだけ、省いたことを 1 行知らせる。
// 戻り値は、出す行の配列（出さないときは空）
export function pairingLines({ uri, isTTY, columns, noQr = false, showUri = false, color = true, wildcard = false }) {
  if (!isTTY) return showUri ? ['  注意: 標準出力が端末ではないので、QR と接続用の URI は出しません（--json なら result.pairUri に入ります）'] : [];
  const lines = [];
  let drawn = false;
  if (!noQr) {
    let qr = null;
    try { qr = renderTerminal(encode(uri), { color }); } catch (e) {
      if (e?.code !== 'QR_TOO_LONG') throw e;
      lines.push(`  注意: 接続情報が長すぎて QR にできませんでした（${e.message}）。トークンを短くするか、--show-uri で URI を出してください`);
    }
    if (qr) {
      const cols = Number(columns) > 0 ? Number(columns) : DEFAULT_COLUMNS;
      if (qr.width > cols) {
        lines.push(`  端末の幅が足りないので QR を省きました（必要: ${qr.width} 桁、現在: ${cols} 桁）。--no-qr で止められます。端末を広げるか、--show-uri で URI を出してください`);
      } else {
        lines.push('  iPhone のカメラで読み取ると、Egg に接続先とトークンが入ります（QR にはトークンが入っています。画面を人に見せたり、録画したりしないでください）:', ...qr.lines);
        drawn = true;
      }
    }
  }
  if (wildcard && (drawn || showUri)) lines.push('  注意: --host が全アドレス（0.0.0.0 / ::）のままです。iPhone から届くこのマシンのアドレスを --host に指定してください');
  if (showUri) lines.push(`  ${uri}`);
  return lines;
}
