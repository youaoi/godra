// godra egg serve の部品。Godot を起動せず、Egg 側のブリッジが逆接続してくるのを待つ。
// ネットワークに公開するので、待ち受けアドレス・トークン・認証前の接続の扱いは、ここで一箇所にまとめて確かめられるようにする。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { encode, renderTerminal } from './qr.js';
import { ID_FORMAT } from './egg-id.js';
import { projectId } from './paths.js';
import { isLoopbackAddress, isNumericAlias, isUnspecified } from './netaddr.js';

export const DEFAULT_PORT = 47600;
export const PRE_AUTH_MAX_PAYLOAD = 4 * 1024; // hello は小さい。認証前の接続には、これ以上を読ませない
export const AUTH_MAX_PAYLOAD = 16 * 1024 * 1024; // 認証後（今までと同じ）
export const AUTH_TIMEOUT_MS = 5000; // この間に hello が来なければ切る
export const MAX_PRE_AUTH = 16; // 認証前の接続の同時数の上限（全体）
export const MAX_PRE_AUTH_PER_IP = 4; // 同じ相手（IP）が持てる、認証前の接続の同時数。1 台が全体の枠を使い切れないようにする（Egg の再接続は、2 秒に 1 本）
export const MAX_BLOCKED_PER_IP = 2; // 拒否中（4429）の相手が、同時に持てる接続の数。理由（4429）を返す分だけ許し、あとは TCP のまま切る
export const MAX_PRE_AUTH_PER_IP_LIMIT = 64; // 上限を変えるときの最大
export const TOKEN_MIN = 24; // 指定するトークン（--token / GODRA_TOKEN）の最小の長さ。proof（HMAC）を盗聴されたときの、オフラインの推測を防ぐ。生成するトークン（64 文字の hex）は、これより長い
export const MAX_LISTENERS = 4; // 同時に待ち受けるアドレスの数の上限（--host a,b,c と --lan の合計）

// ---- 待ち受けアドレス ----

// Tailscale のアドレスは 100.64.0.0/10（CGNAT の範囲）
export function isTailscaleAddress(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) && o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

// このマシンの中だけのアドレスか（localhost・127.0.0.0/8・::1・::ffff:127.x.y.z）。127.example.com のようなホスト名は、含めない
export const isLoopback = (host) => isLoopbackAddress(host);

// 全アドレスでの待ち受けか（0.0.0.0・::・::0・0::・::ffff:0.0.0.0 など、どの書き方でも）
export const isAnyAddress = (host) => isUnspecified(host);

// LAN のアドレスか: プライベート IPv4（10/8、172.16/12、192.168/16）とリンクローカル（169.254/16、fe80::/10）、IPv6 の ULA（fc00::/7）
export function isLanAddress(host) {
  const h = String(host).trim().toLowerCase();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const o = m.slice(1).map(Number);
    if (o.some((n) => n > 255)) return false;
    return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 169 && o[1] === 254);
  }
  if (net.isIPv6(h)) return /^fe[89ab][0-9a-f]:/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h);
  return false;
}

// 待ち受けアドレスの種類: 'tailscale' | 'lan' | 'loopback' | 'any'（全アドレス）| 'other'（公開アドレス・ホスト名）
export function classifyHost(host) {
  if (isAnyAddress(host)) return 'any';
  if (isTailscaleAddress(host)) return 'tailscale';
  if (isLoopback(host)) return 'loopback';
  if (isLanAddress(host)) return 'lan';
  return 'other';
}

export const KIND_LABEL = { tailscale: 'Tailscale', lan: 'LAN', loopback: 'このマシンの中だけ', any: '全アドレス', other: 'その他のアドレス' };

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

// --host の値（カンマ区切りで複数）を、アドレスの配列にする。空の要素・読めない要素・多すぎるものは USAGE。同じものは 1 つにまとめる
export function parseHostList(value) {
  const parts = String(value).split(',').map((x) => x.trim());
  const list = [...new Set(parts)];
  for (const h of list) checkHost(h);
  if (list.length > MAX_LISTENERS) {
    throw new GodraError('USAGE', `--host に指定できるアドレスは ${MAX_LISTENERS} つまでです（指定: ${list.length} つ）`, { exit: EXIT.USAGE });
  }
  return list;
}

// LAN のアドレス（--lan）。プライベート IPv4（10/8、172.16/12、192.168/16）で、内部でないもの。複数あれば、既定の経路（外向きの通信が使う）のものを優先し、無ければ最初の 1 つ
export function lanFromInterfaces(interfaces, defaultAddress) {
  const found = [];
  for (const [name, list] of Object.entries(interfaces ?? {})) {
    for (const a of list ?? []) {
      if (a && !a.internal && (a.family === 'IPv4' || a.family === 4) && isLanAddress(a.address) && !/^169\.254\./.test(a.address)) found.push({ host: a.address, name });
    }
  }
  const hit = found.find((f) => f.host === defaultAddress) ?? found[0];
  return hit ? { host: hit.host, via: `interface ${hit.name}${hit.host === defaultAddress ? '（既定の経路）' : ''}` } : null;
}

// 外向きの通信が使う、このマシンのアドレス。UDP の connect だけ（パケットは送らない）で、OS の経路の選択を借りる。取れなければ null
export function defaultRouteAddress({ timeoutMs = 500, target = '192.0.2.1' } = {}) {
  return new Promise((resolve) => {
    let sock;
    const done = (v) => { clearTimeout(t); try { sock?.close(); } catch { /* 閉じている */ } resolve(v); };
    const t = setTimeout(() => done(null), timeoutMs);
    try {
      sock = dgram.createSocket('udp4');
      sock.on('error', () => done(null));
      sock.connect(9, target, () => { try { done(sock.address().address); } catch { done(null); } });
    } catch { done(null); }
  });
}

// 待ち受けるアドレスの決め方（複数）。戻り値: { listeners: [{ host, kind, source }], notice? }
//  ・--host（カンマ区切りで複数）があればそれ。無ければ、Tailscale（無ければ 127.0.0.1）
//  ・lan（--lan / GODRA_EGG_LAN / egg.lan）なら、LAN のアドレスを 1 つ足す（Tailscale が無ければ、LAN だけ。127.0.0.1 には戻さない）
// LAN への待ち受けは、明示したときだけ（ws:// は暗号化されない。トークンは送られないが、通信の内容は同じ Wi-Fi の人に見えうる）
export async function pickHosts({ host, lan = false, interfaces = os.networkInterfaces(), tailscaleRun, defaultAddress } = {}) {
  let listeners;
  let notice;
  if (host !== undefined) listeners = parseHostList(host).map((h) => ({ host: h, source: 'flag' }));
  else if (!lan) {
    const one = pickHost({ interfaces, tailscaleRun });
    listeners = [{ host: one.host, source: one.source, ...(one.via ? { via: one.via } : {}) }];
    notice = one.notice;
  } else {
    const ts = tailscaleFromInterfaces(interfaces) ?? tailscaleFromCli(tailscaleRun);
    listeners = ts ? [{ host: ts.host, source: 'tailscale', via: ts.via }] : [];
  }
  if (lan) {
    const l = lanFromInterfaces(interfaces, defaultAddress === undefined ? await defaultRouteAddress() : defaultAddress);
    if (!l) {
      throw new GodraError('USAGE', 'LAN のアドレス（プライベート IPv4）が見つかりません', { exit: EXIT.USAGE, hint: 'Wi-Fi / 有線につながっているか確かめるか、--host にアドレスを直接指定してください' });
    }
    if (!listeners.some((x) => x.host === l.host)) listeners.push({ host: l.host, source: 'lan', via: l.via });
    if (listeners.length === 1 && host === undefined) notice = `Tailscale が見つからないので、LAN のアドレス（${l.host}）だけで待ち受けます`;
  }
  if (listeners.length > MAX_LISTENERS) {
    throw new GodraError('USAGE', `待ち受けるアドレスは ${MAX_LISTENERS} つまでです（${listeners.length} つになります）`, { exit: EXIT.USAGE });
  }
  return { listeners: listeners.map((l) => ({ ...l, kind: classifyHost(l.host) })), ...(notice ? { notice } : {}) };
}

// QR / .godraegg に入れるアドレス（ペアリング URI の host= は 1 つだけ）。want: undefined | 'tailscale' | 'lan' | 'loopback' | <待ち受けているアドレス>
// 既定は Tailscale、無ければ LAN、無ければ先頭
export function pickQrHost(listeners, want) {
  const byKind = (k) => listeners.find((l) => l.kind === k);
  if (want === undefined) return byKind('tailscale') ?? byKind('lan') ?? listeners[0];
  const have = `待ち受け: ${listeners.map((l) => `${l.host}（${KIND_LABEL[l.kind]}）`).join('、')}`;
  if (want === 'tailscale' || want === 'lan' || want === 'loopback') {
    const hit = byKind(want);
    if (!hit) throw new GodraError('USAGE', `--qr-host ${want}: ${KIND_LABEL[want]}のアドレスでは待ち受けていません（${have}）`, { exit: EXIT.USAGE, hint: want === 'lan' ? '--lan を付けるか、--host に LAN のアドレスを指定してください' : '--host で待ち受けるアドレスを指定してください' });
    return hit;
  }
  checkHost(want);
  const hit = listeners.find((l) => l.host === want);
  if (!hit) throw new GodraError('USAGE', `--qr-host ${want}: そのアドレスでは待ち受けていません（${have}）`, { exit: EXIT.USAGE });
  return hit;
}

// ペアリング URI の host= に並べる経路（QR / --show-uri / .godraegg）の上限。Egg が読むのも、最大 4 つ
export const MAX_PAIR_HOSTS = 4;
const PAIR_HOST_KINDS = ['tailscale', 'lan']; // 追加の経路にするのは、端末から届く見込みのある種類だけ（loopback・全アドレス・その他は入れない）

// 同じアドレスか（大文字小文字を区別しない。IPv6 の FE80::1 と fe80::1 は同じ。parsePairUri の重複の判定と同じ）
const sameHost = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
// host= に並べるアドレスの重複を除く（最初のものを残す）。最大 MAX_PAIR_HOSTS
const uniqueHosts = (list) => list.filter((h, i) => list.findIndex((x) => sameHost(x, h)) === i).slice(0, MAX_PAIR_HOSTS);

// URI の host= に並べる待ち受け（先頭が既定の接続先）。want: undefined | 'all' | 'tailscale' | 'lan' | 'loopback' | <待ち受けているアドレス>
//  ・明示したアドレス・種類（--qr-host tailscale|lan|loopback|<addr>）は、そのアドレス 1 つだけ（利用者が 1 つに絞った意図を尊重する）
//  ・指定なし・all は、pickQrHost の選ぶアドレスを先頭に、残りの tailscale / lan を待ち受けの順に並べる（最大 MAX_PAIR_HOSTS、同じアドレスは 1 つ）。
//    待ち受けが 1 つなら、結果も 1 つ（従来と同じ URI）
export function pickPairHosts(rawListeners, want) {
  const listeners = rawListeners.map((l) => (l.kind ? l : { ...l, kind: classifyHost(l.host) })); // kind が無いものは、アドレスで決める（待ち受けの一覧は、kind つき）
  if (want !== undefined && want !== 'all') return [pickQrHost(listeners, want)];
  const head = pickQrHost(listeners);
  const out = [head];
  for (const l of listeners) {
    if (l === head || out.some((o) => sameHost(o.host, l.host)) || !PAIR_HOST_KINDS.includes(l.kind)) continue;
    out.push(l);
  }
  return out.slice(0, MAX_PAIR_HOSTS);
}

// egg serve が動いていないときの、egg pair --file の接続先（動いているときは、待ち受けているアドレスから pickQrHost が選ぶ）。
// want: undefined | 'tailscale' | 'lan' | 'loopback' | <アドレス>。host（--host）があればそれ。
// 明示した指定（--qr-host tailscale / lan）は、見つからなければ USAGE にする（黙って 127.0.0.1 に変えない。端末から届かないファイルができる）。
// 指定が無いときだけ、pickHost の既定（Tailscale、無ければ 127.0.0.1）
export async function pickPairHost({ host, want, interfaces = os.networkInterfaces(), tailscaleRun, defaultAddress } = {}) {
  if (want === 'lan') {
    const l = lanFromInterfaces(interfaces, defaultAddress === undefined ? await defaultRouteAddress() : defaultAddress);
    if (!l) throw new GodraError('USAGE', 'LAN のアドレス（プライベート IPv4）が見つかりません', { exit: EXIT.USAGE, hint: '--host にアドレスを直接指定してください' });
    return { host: l.host, source: 'lan', via: l.via };
  }
  if (want === 'tailscale') {
    const ts = tailscaleFromInterfaces(interfaces) ?? tailscaleFromCli(tailscaleRun);
    if (!ts) throw new GodraError('USAGE', 'Tailscale のアドレスが見つかりません（--qr-host tailscale）', { exit: EXIT.USAGE, hint: '--host にアドレスを直接指定するか、--qr-host を外してください（外すと、Tailscale が無いときは 127.0.0.1 になります）' });
    return { host: ts.host, source: 'tailscale', via: ts.via };
  }
  if (want === 'loopback') return { host: '127.0.0.1', source: 'loopback' };
  if (want !== undefined) { checkHost(want); return { host: want, source: 'flag' }; }
  return pickHost({ host, interfaces, tailscaleRun });
}

export function checkHost(host) {
  if (typeof host !== 'string' || host.trim() === '' || !(net.isIP(host) || /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host))) {
    throw new GodraError('USAGE', `--host が読めません: ${JSON.stringify(host)}`, { exit: EXIT.USAGE, hint: 'IP アドレス（例 100.101.102.103、127.0.0.1）かホスト名を指定してください' });
  }
  // 0・127.1・2130706433 のような書き方は、OS が IPv4 として読んで、全アドレスや loopback になる。上の判定が見分けられないので、a.b.c.d の形だけを受け付ける
  if (isNumericAlias(host)) {
    throw new GodraError('USAGE', `--host が読めません: ${JSON.stringify(host)}（IP アドレスは a.b.c.d の形で書いてください）`, { exit: EXIT.USAGE, hint: '例: 127.0.0.1、100.101.102.103。全アドレスは 0.0.0.0（推奨しません）' });
  }
}

// 起動時に出す警告。127.0.0.1 と Tailscale のアドレス以外は、暗号化されていない ws:// が、そのネットワークに見える
export function hostWarnings(host) {
  if (isLoopback(host) || isTailscaleAddress(host)) return [];
  if (isAnyAddress(host)) {
    return [`--host ${host} は、このマシンのすべてのネットワークで待ち受けます。同じネットワークの全員から接続を試せます（トークンで守られます）。トークンは送られませんが、通信の内容は暗号化されません。信頼できるネットワークだけで使ってください`];
  }
  return [`${host} は Tailscale のアドレスではありません。同じネットワークの全員から接続を試せます（トークンで守られます）。トークンは送られませんが、通信の内容は暗号化されません。信頼できるネットワークだけで使ってください`];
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
  if (given.length < TOKEN_MIN) {
    throw new GodraError('USAGE', `${flag !== undefined ? '--token' : '環境変数 GODRA_TOKEN'} のトークンが短すぎます（${given.length} 文字。${TOKEN_MIN} 文字以上が必要です）`, {
      exit: EXIT.USAGE,
      hint: `認証の証明（HMAC）を盗聴されたとき、短いトークンはオフラインで総当たりされるためです。トークンの指定をやめれば、強い乱数（32 バイトの hex）を生成して保存します（ペアリングは QR で 1 回だけ）。決まった値を使うときは、${TOKEN_MIN} 文字以上の、推測されにくいものにしてください`,
    });
  }
  if (given.length > 256 || !/^[\x21-\x7e]+$/.test(given)) {
    throw new GodraError('USAGE', 'トークンは 256 文字以下の、空白を含まない ASCII 文字で指定してください', {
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
// 閲覧者（viewer）の接続を、認証のあとで閉じるときのコード。CLOSE_REASONS（認証の失敗）とは別の表にする（m49 が表の中身を固定している）
export const CLOSE_VIEWER_BUSY = 4409; // 閲覧者の数が上限（一時的。ほかの閲覧者が切れたら、つなぎ直せる）
export const VIEWER_CLOSE_REASONS = Object.freeze({ [CLOSE_VIEWER_BUSY]: 'viewer_busy' });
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

// ---- チャレンジ応答（proto 2）----
// 接続直後にサーバーが challenge（nonce）を送り、ブリッジは cnonce と proof（トークンの HMAC）を hello で返す。サーバーは proof を検証して、welcome（サーバー側の proof）を返す。
// トークンそのものは、ネットワークに流れない。サーバーもトークンを知っていると証明するので（相互認証）、同じ id を名乗る偽の Mac に、トークンの代わりになるものは渡らない。
// proof = hex(HMAC-SHA256(key = トークンの UTF-8 バイト列, msg = ラベル + nonce + "|" + cnonce))。ラベルを向きごとに分けて、片方の proof を、もう片方として使い回せない（反射攻撃）ようにする。
export const PROTO = 2;
export const LABEL_CLIENT = 'godra-egg/v2 client|';
export const LABEL_SERVER = 'godra-egg/v2 server|';
export const LABEL_VIEWER_CLIENT = 'godra-egg/v2 viewer|';
export const LABEL_VIEWER_SERVER = 'godra-egg/v2 viewer-server|';
export const NONCE_HEX = /^[0-9a-f]{32}$/; // 16 バイトの乱数の hex
export const PROOF_HEX = /^[0-9a-f]{64}$/; // HMAC-SHA256 の hex

export const newNonce = () => crypto.randomBytes(16).toString('hex'); // 接続ごとに新しく作る（使い回さない）
export const proofOf = (token, label, nonce, cnonce) => crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`${label}${nonce}|${cnonce}`).digest('hex');

// ブリッジの challenge に応じる（サーバー側の検証と、welcome の proof）。verifyClient は、長さを先に比べて timingSafeEqual（どの桁で違っても、同じ時間）
export function makeProofCheck(token) {
  return {
    verifyClient(nonce, cnonce, proof) {
      if (typeof proof !== 'string' || !PROOF_HEX.test(proof)) return false;
      const want = Buffer.from(proofOf(token, LABEL_CLIENT, nonce, cnonce), 'hex');
      const got = Buffer.from(proof, 'hex');
      return got.length === want.length && crypto.timingSafeEqual(got, want);
    },
    welcomeProof: (nonce, cnonce) => proofOf(token, LABEL_SERVER, nonce, cnonce),
    // 閲覧者（viewer）。ラベルをブリッジと分けるので、ブリッジの proof を閲覧者として（逆も）使い回せない
    verifyViewer(nonce, cnonce, proof) {
      if (typeof proof !== 'string' || !PROOF_HEX.test(proof)) return false;
      const want = Buffer.from(proofOf(token, LABEL_VIEWER_CLIENT, nonce, cnonce), 'hex');
      const got = Buffer.from(proof, 'hex');
      return got.length === want.length && crypto.timingSafeEqual(got, want);
    },
    viewerWelcomeProof: (nonce, cnonce) => proofOf(token, LABEL_VIEWER_SERVER, nonce, cnonce),
  };
}

// caps は、閲覧者（viewer）を受けるときだけ ['viewer']。無いとき（既定）は、今までと同じキー（ev, v, nonce）のまま
export const challengeMessage = (nonce, caps) => JSON.stringify({ ev: 'challenge', v: PROTO, nonce, ...(Array.isArray(caps) && caps.length ? { caps } : {}) });
export const welcomeMessage = (proof) => JSON.stringify({ ev: 'welcome', proof });

// hello が proto 2 の形かどうか（proto が 2 のもの。ev は問わない）。2 でなければ proto 1（旧ブリッジ）の扱い
export const isProto2 = (msg) => typeof msg === 'object' && msg !== null && !Array.isArray(msg) && msg.proto === PROTO;

// proto 2 の hello。形が不正なら null。token の項目があれば不正（平文のトークンを、proto 2 の hello に載せない。載せるのは、ダウングレードされたブリッジか、壊れたブリッジ）。
// 表示に使う値は、parseHello と同じく型を確かめて切り詰める
export function parseHelloV2(msg) {
  if (!isProto2(msg) || msg.ev !== 'hello') return null;
  if (Object.hasOwn(msg, 'token')) return null;
  if (typeof msg.cnonce !== 'string' || !NONCE_HEX.test(msg.cnonce)) return null;
  if (typeof msg.proof !== 'string' || !PROOF_HEX.test(msg.proof)) return null;
  return {
    cnonce: msg.cnonce,
    proof: msg.proof,
    godot: clip(msg.godot, 64),
    headless: typeof msg.headless === 'boolean' ? msg.headless : null,
    proto: PROTO,
  };
}

// 閲覧者（viewer）の hello。role が "viewer" の proto 2。形が不正なら null（token の項目があるものも不正）
export function parseHelloViewer(msg) {
  if (!isProto2(msg) || msg.ev !== 'hello' || msg.role !== 'viewer') return null;
  if (Object.hasOwn(msg, 'token')) return null;
  if (typeof msg.cnonce !== 'string' || !NONCE_HEX.test(msg.cnonce)) return null;
  if (typeof msg.proof !== 'string' || !PROOF_HEX.test(msg.proof)) return null;
  return { cnonce: msg.cnonce, proof: msg.proof };
}
// 閲覧者への welcome。features は、閲覧者の側で使える機能（"jpeg" は常に入る）
export const viewerWelcomeMessage = (proof, features) => JSON.stringify({ ev: 'welcome', proof, features });

// ---- 閲覧者（viewer）の設定 ----
export const DEFAULT_MAX_VIEWERS = 2;
export const MAX_VIEWERS_LIMIT = 8;
// 同時に受ける閲覧者の数。環境変数 GODRA_EGG_MAX_VIEWERS（1〜8）。空なら既定。範囲外・数字でないものは USAGE（黙って既定に戻さない）
export function maxViewersFrom(env = process.env) {
  const raw = env.GODRA_EGG_MAX_VIEWERS;
  if (raw === undefined || raw === '') return DEFAULT_MAX_VIEWERS;
  const n = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_VIEWERS_LIMIT) {
    throw new GodraError('USAGE', `GODRA_EGG_MAX_VIEWERS は 1〜${MAX_VIEWERS_LIMIT} の整数で指定してください（今: ${JSON.stringify(raw)}）`, {
      exit: EXIT.USAGE, hint: `同時につなげる閲覧者の数です。既定は ${DEFAULT_MAX_VIEWERS}`,
    });
  }
  return n;
}
// ---- 閲覧者から起動できるプロジェクト（--viewer-run <名前>=<パス>）----
export const MAX_VIEWER_RUN = 16; // 登録できる数
export const VIEWER_RUN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const DEFAULT_VIEWER_MAX_RUN = 2;
export const VIEWER_MAX_RUN_LIMIT = 8;
// --viewer-run の値（<名前>=<パス>。繰り返せる）を、[{ name, dir, id, dev, ino }] にする。dir は realpath、id は godra start と同じセッション id、dev / ino は登録したときのフォルダの印（文字列）。
// 起動のたびに、この印と同じか確かめる（登録したあとに、入れ替えられていないか）。問題があれば起動する前に USAGE。
// パスは、Mac の端末にも出さない（名前と理由だけ）。iPhone にも、どの経路でも返さない（返すのは名前だけ）
export function parseViewerRuns(list) {
  const out = [];
  const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint: hint ?? '例: --viewer-run mygame=/path/to/project（パスの直下に project.godot が要ります）' });
  if (list.length > MAX_VIEWER_RUN) throw usage(`--viewer-run は ${MAX_VIEWER_RUN} 件までです（指定: ${list.length} 件）`);
  for (const raw of list) {
    const i = String(raw).indexOf('=');
    const name = i < 0 ? '' : raw.slice(0, i);
    const given = i < 0 ? '' : raw.slice(i + 1);
    if (!VIEWER_RUN_NAME_RE.test(name)) throw usage(`--viewer-run の名前が正しくありません（<名前>=<パス> で、名前は英小文字・数字・. _ - の 1〜32 文字。英小文字か数字で始めます）`);
    if (out.some((r) => r.name === name)) throw usage(`--viewer-run の名前が重複しています: ${name}`);
    if (given === '' || given.includes('\0')) throw usage(`--viewer-run ${name} のパスが空です`);
    let dir;
    let st;
    try {
      dir = fs.realpathSync(path.resolve(given));
      st = fs.statSync(dir, { bigint: true });
      if (!st.isDirectory()) throw new Error('not a directory');
    } catch { throw usage(`--viewer-run ${name} のパスが、存在するフォルダではありません`); }
    let isProject = false;
    try { isProject = fs.statSync(path.join(dir, 'project.godot')).isFile(); } catch { /* 無い */ }
    if (!isProject) throw usage(`--viewer-run ${name} のフォルダの直下に project.godot がありません`);
    out.push({ name, dir, id: projectId(dir), dev: String(st.dev), ino: String(st.ino) });
  }
  return out;
}
// viewer 経由で起動したセッションの同時数の上限。環境変数 GODRA_EGG_VIEWER_MAX_RUN（1〜8、既定 2）。不正な値は USAGE
export function maxRunFrom(env = process.env) {
  const raw = env.GODRA_EGG_VIEWER_MAX_RUN;
  if (raw === undefined || raw === '') return DEFAULT_VIEWER_MAX_RUN;
  const n = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > VIEWER_MAX_RUN_LIMIT) {
    throw new GodraError('USAGE', `GODRA_EGG_VIEWER_MAX_RUN は 1〜${VIEWER_MAX_RUN_LIMIT} の整数で指定してください（今: ${JSON.stringify(raw)}）`, {
      exit: EXIT.USAGE, hint: `閲覧者から起動したセッションの同時数の上限です。既定は ${DEFAULT_VIEWER_MAX_RUN}`,
    });
  }
  return n;
}
// 整数の環境変数 1 つ（viewer の run の調整用）。空なら既定。範囲外・数字でないものは USAGE（黙って既定に戻さない）
function intEnv(env, name, { def, min, max, hint }) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new GodraError('USAGE', `${name} は ${min}〜${max} の整数で指定してください（今: ${JSON.stringify(raw)}）`, { exit: EXIT.USAGE, hint: `${hint}。既定は ${def}` });
  }
  return n;
}
export const DEFAULT_VIEWER_RUN_INTERVAL_MS = 2000;
export const DEFAULT_VIEWER_RUN_TIMEOUT_MS = 60_000;
// run の間隔（ms）。全閲覧者の合計の、直前の起動の完了からの間隔で、失敗が続くと倍々に延びる（上限 30 秒）。0 で間隔もバックオフも無効。環境変数 GODRA_EGG_VIEWER_RUN_INTERVAL_MS（0〜60000）
export const runIntervalFrom = (env = process.env) => intEnv(env, 'GODRA_EGG_VIEWER_RUN_INTERVAL_MS', { def: DEFAULT_VIEWER_RUN_INTERVAL_MS, min: 0, max: 60_000, hint: '閲覧者からの run の間隔（ms）です。0 で間隔を置きません' });
// run の期限（ms）。godra start が準備完了になるまで。環境変数 GODRA_EGG_VIEWER_RUN_TIMEOUT_MS（1000〜300000）
export const runTimeoutFrom = (env = process.env) => intEnv(env, 'GODRA_EGG_VIEWER_RUN_TIMEOUT_MS', { def: DEFAULT_VIEWER_RUN_TIMEOUT_MS, min: 1000, max: 300_000, hint: '閲覧者から起動するときに、準備完了を待つ上限（ms）です' });
// 起動した godra start に、追加で引き継ぐ環境変数の名前。環境変数 GODRA_EGG_VIEWER_RUN_ENV=NAME1,NAME2。
// 既定では GODRA_* の一部（viewer.js の START_ENV_ALLOW）しか引き継がない。egg の秘密と、起動の仕方を決める内部の変数（NEVER）は、足せない
export const VIEWER_RUN_ENV_NEVER = Object.freeze(['GODRA_TOKEN', 'GODRA_SCENARIO_PROJECT', 'GODRA_BOOT_JOB', 'GODRA_START_PIN']);
export function runEnvFrom(env = process.env) {
  const raw = env.GODRA_EGG_VIEWER_RUN_ENV;
  if (raw === undefined || raw.trim() === '') return [];
  const names = raw.split(',').map((n) => n.trim()).filter(Boolean);
  for (const n of names) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(n)) throw new GodraError('USAGE', `GODRA_EGG_VIEWER_RUN_ENV の名前が正しくありません: ${JSON.stringify(n.slice(0, 64))}`, { exit: EXIT.USAGE, hint: '環境変数の名前を、カンマ区切りで指定します（例: GODRA_TTL,GODRA_USERDIR_ALLOW）' });
    if (VIEWER_RUN_ENV_NEVER.includes(n)) throw new GodraError('USAGE', `GODRA_EGG_VIEWER_RUN_ENV に ${n} は指定できません`, { exit: EXIT.USAGE, hint: '秘密と、起動の内部の指定は、引き継げません' });
  }
  return [...new Set(names)].slice(0, 32);
}
export const VIEWER_RUN_NOTICE = '登録したプロジェクトは、iPhone から起動できます（プロジェクトのコードが、この Mac で動きます）。登録した名前だけを表示します';
export const VIEWER_ENCRYPTION_NOTICE = '閲覧者の通信は暗号化されません。画面と入力が同じネットワークの人に見えうる。Tailscale 経由なら Tailscale が暗号化します';

// ---- proto 1（トークンを平文で送る旧方式）を受けるか ----
// 既定: loopback と Tailscale のリスナーでは受ける（外から見えない・暗号化されている）。LAN・全アドレス・その他では拒否（平文の盗聴でトークンが見える）。
// mode: undefined（既定）| true（--legacy-auth: どのリスナーでも受ける）| false（--no-legacy-auth: どのリスナーでも拒否）。kind は classifyHost の値
export function legacyAllowed(kind, mode) {
  if (mode === true) return true;
  if (mode === false) return false;
  return kind === 'loopback' || kind === 'tailscale';
}

// --legacy-auth / --no-legacy-auth / 環境変数・設定（GODRA_EGG_LEGACY_AUTH / egg.legacyAuth: allow | deny | auto）→ mode。両方のフラグは同時に使えない
export function legacyModeFrom({ allowFlag = false, denyFlag = false, setting: value = '' } = {}) {
  if (allowFlag && denyFlag) throw new GodraError('USAGE', '--legacy-auth と --no-legacy-auth は同時に使えません', { exit: EXIT.USAGE });
  if (allowFlag) return true;
  if (denyFlag) return false;
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '' || v === 'auto') return undefined;
  if (/^(1|true|yes|on|allow)$/.test(v)) return true;
  if (/^(0|false|no|off|deny)$/.test(v)) return false;
  throw new GodraError('USAGE', `GODRA_EGG_LEGACY_AUTH / egg.legacyAuth が読めません: ${JSON.stringify(value)}`, { exit: EXIT.USAGE, hint: 'allow（または 1）/ deny（または 0）/ auto（空）のどれかを指定してください' });
}

// proto 1 を受けたときの警告（起動中 1 回だけ。接続のたびには出さない）。トークンは平文でネットワークを通るので、受け入れていることを 1 行で知らせる
export const LEGACY_WARNING = 'proto 1 のブリッジ（トークンを平文で送る旧方式）の接続を受け入れました。Egg を更新すると、トークンは送られなくなります（--no-legacy-auth で拒否できます）';
export function createLegacyWarner(emit) {
  let done = false;
  return () => { if (done) return false; done = true; emit(LEGACY_WARNING); return true; };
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
  const reason = CLOSE_REASONS[code] ?? VIEWER_CLOSE_REASONS[code];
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

// proto 1（旧方式）をこのリスナーでは受けないために断ったとき、Mac に出す 1 行。相手のアドレス以外は入れない
export function legacyAuthFailureLine(addr) {
  return `godra egg serve: proto 1（トークンを平文で送る旧方式）の接続を断りました（相手: ${peerLabel(addr)}）。Egg を更新してください（トークンが平文で流れるのを承知で、このまま使うときは --legacy-auth）`;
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
// 1 台が hello を送らずに接続を持ち続けても、ほかの相手（正規の Egg）の枠を使い切れないようにする。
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

// extraUrls: 2 つ目以降の待ち受け（{ url, kind, host? }）。あるときは、先頭の接続先に種類を添える。qrHosts: QR / .godraegg に入る経路のアドレス（先頭が既定。複数のとき、追加の経路にも印を付ける）
export function bannerLines({ url, kind, extraUrls = [], qrHosts = [], token, tokenSource, tokenFile, tokenSaved = false, rotated = false, sessionId, name, notices }) {
  const lines = ['godra egg serve: 待ち受けを始めました（Godot は起動しません）'];
  for (const n of notices) lines.push(`注意: ${n}`);
  lines.push(
    `  接続先:   ${url}${extraUrls.length && kind ? `（${KIND_LABEL[kind]}。QR / .godraegg ${qrHosts.length > 1 ? 'の先頭（既定の接続先）' : 'はこちら'}）` : ''}`,
    ...extraUrls.map((u) => `            ${u.url}（${KIND_LABEL[u.kind]}${qrHosts.length > 1 && qrHosts.includes(u.host) ? '。QR / .godraegg にも載ります' : ''}）`),
    ...tokenLines({ token, tokenSource, tokenFile, tokenSaved, rotated }),
    '  Egg に入れる内容: 接続先（GODRA_URL）とトークン（GODRA_TOKEN）。GODRA_KEEP_ALIVE=1 なら、切れても 2 秒ごとにつなぎ直します',
    `  セッション: ${sessionId} ${name}（godra ps / godra <コマンド> -s ${sessionId} / godra stop -s ${sessionId}）`,
    '  停止: Ctrl-C、または godra stop',
  );
  return lines;
}

// ---- ペアリング（QR コード） ----

// URI に載せる Mac の名前（表示用。認証には使わない。トークンと違い秘密ではない）。制御文字（と、対にならないサロゲート）を除き、
// 60 文字（コードポイント。サロゲートペアや日本語を途中で切らない）までにして、前後の空白を除く。空になったら undefined（name を付けない）
export const PAIR_NAME_MAX = 60;
export function pairName(raw) {
  const s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');
  const cut = Array.from(s).slice(0, PAIR_NAME_MAX).join('').trim();
  return cut === '' ? undefined : cut;
}

// URI に名前を載せるか。フラグ（--no-pair-name）> 環境変数 GODRA_EGG_PAIR_NAME（0 / 1）> 既定（載せる）。読めない環境変数は USAGE
// （Bonjour とは独立: URI を作るのは、利用者が QR / AirDrop / --json を使うときだけ。godra.toml からは変えられません）
export function pairNameWanted({ flagOff = false, env = process.env } = {}) {
  if (flagOff) return false;
  const v = env.GODRA_EGG_PAIR_NAME;
  if (v === undefined || v === '') return true;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  throw new GodraError('USAGE', `環境変数 GODRA_EGG_PAIR_NAME が読めません: ${JSON.stringify(v)}`, { exit: EXIT.USAGE, hint: '0（名前を載せない）か 1（載せる）で指定してください' });
}

// Egg が開くペアリング URI。host は `<アドレス>:<ポート>` 全体（IPv6 は [...] で囲む）。host・token・name は URL エンコードする。
// 経路が複数あるときは、host= を繰り返す（hosts の順。先頭が既定の接続先。同じものは 1 つ、最大 MAX_PAIR_HOSTS。ポートは共通）。
// hosts が無ければ、host 1 つ（従来と同じ形）。古い Egg は、先頭の host だけを読む。
// name と id は省略可（古い Egg は無視する）。どちらも秘密ではなく、認証には使わない（Egg が同じ Mac を見分けて、表示するだけ）。
//  ・name: Mac の名前（表示用。pairName の規則で整える。空なら付けない）
//  ・id: Bonjour の TXT の id と同じ値（egg-id.js の、Mac ごとの固定 ID。32 文字の hex）。形が違うものは付けない
// トークンが入るので、端末への表示と --json の 1 行の出力だけに使う（ファイル・ログ・セッションには書かない。.godraegg は別）
export function pairUri({ host, hosts, port, token, name, id }) {
  const list = uniqueHosts(Array.isArray(hosts) && hosts.length ? hosts : [host]);
  const hostParams = list.map((h) => `host=${encodeURIComponent(`${net.isIPv6(h) ? `[${h}]` : h}:${port}`)}`).join('&');
  const shown = pairName(name);
  return `godra-egg://pair?${hostParams}&token=${encodeURIComponent(token)}${shown === undefined ? '' : `&name=${encodeURIComponent(shown)}`}${typeof id === 'string' && ID_FORMAT.test(id) ? `&id=${id}` : ''}`;
}

// QR に入りきらないときの、段階的な URI。外す順は、name → id → 追加の経路（後ろから 1 つずつ）。先頭の host と token は外さない。
// 同じになる段階は省く。pairingLines の qrFallbacks に渡す（{ uri, note } の配列。--show-uri と .godraegg は、いつも完全な形）
export function pairQrFallbacks({ host, hosts, port, token, name, id }) {
  const list = uniqueHosts(Array.isArray(hosts) && hosts.length ? hosts : [host]);
  const full = pairUri({ hosts: list, port, token, name, id });
  const steps = [];
  let prev = full;
  const add = (uri, note) => { if (uri !== prev) { steps.push({ uri, note }); prev = uri; } };
  add(pairUri({ hosts: list, port, token, id }), 'QR に入りきらないので、Mac の名前（name）を QR に載せませんでした（--show-uri の URI と .godraegg には載ります）');
  const dropped = [...(pairName(name) === undefined ? [] : ['Mac の名前（name）']), ...(typeof id === 'string' && ID_FORMAT.test(id) ? ['ID（id）'] : [])]; // 載せているものだけ（--no-pair-name のときは name が無い）
  add(pairUri({ hosts: list, port, token }), `QR に入りきらないので、${dropped.join('と ')}を QR に載せませんでした（--show-uri の URI と .godraegg には載ります）`);
  for (let k = list.length - 1; k >= 1; k--) {
    add(pairUri({ hosts: list.slice(0, k), port, token }), `QR に入りきらないので、${[...dropped, `追加の経路（host）${list.length - k} 個`].join('・')}を QR に載せませんでした（--show-uri の URI と .godraegg には全部載ります）`);
  }
  return steps;
}

export const DEFAULT_COLUMNS = 80; // 端末の幅が分からないとき

// 端末（人が見る画面）に出すペアリングの表示。QR（既定）、--no-qr、--show-uri、幅が足りないとき、長すぎるときの扱いを、ここで一箇所に決める。
// TTY でなければ（パイプ・CI）、QR も URI も出さない（トークンがログに残るため）。--show-uri が明示されていたときだけ、省いたことを 1 行知らせる。
// 戻り値は、出す行の配列（出さないときは空）
export function pairingLines({ uri, qrFallbacks = [], isTTY, columns, noQr = false, showUri = false, color = true, wildcard = false }) {
  if (!isTTY) return showUri ? ['  注意: 標準出力が端末ではないので、QR と接続用の URI は出しません（--json なら result.pairUri に入ります）'] : [];
  const lines = [];
  let drawn = false;
  if (!noQr) {
    // QR には容量がある（約 210 バイト）。name / id を足した URI が入りきらないときは、qrFallbacks（name を外したもの、id も外したもの。{ uri, note }）を、順に試す。
    // --show-uri と .godraegg は、完全な URI のまま（容量の上限がない）
    let qr = null;
    let tooLong = null;
    let note = null;
    for (const c of [{ uri }, ...qrFallbacks]) {
      try { qr = renderTerminal(encode(c.uri), { color }); note = c.note ?? null; break; } catch (e) {
        if (e?.code !== 'QR_TOO_LONG') throw e;
        tooLong ??= e;
      }
    }
    if (!qr) lines.push(`  注意: 接続情報が長すぎて QR にできませんでした（${tooLong.message}）。トークンを短くするか、--show-uri で URI を出してください`);
    if (qr) {
      const cols = Number(columns) > 0 ? Number(columns) : DEFAULT_COLUMNS;
      if (qr.width > cols) {
        lines.push(`  端末の幅が足りないので QR を省きました（必要: ${qr.width} 桁、現在: ${cols} 桁）。--no-qr で止められます。端末を広げるか、--show-uri で URI を出してください`);
      } else {
        if (note) lines.push(`  注意: ${note}`);
        lines.push('  端末のカメラで読み取ると、Egg に接続先とトークンが入ります（QR にはトークンが入っています。画面を人に見せたり、録画したりしないでください）:', ...qr.lines);
        drawn = true;
      }
    }
  }
  if (wildcard && (drawn || showUri)) lines.push('  注意: --host が全アドレス（0.0.0.0 / ::）のままです。端末から届くこのマシンのアドレスを --host に指定してください');
  if (showUri) lines.push(`  ${uri}`);
  return lines;
}
