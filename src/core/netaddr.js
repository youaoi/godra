// アドレスの判定（待ち受けのアドレスの種類）を、1 か所に持つ。egg serve（egg-serve.js）と egg push（egg-http.js）が、同じ関数で決める。
// 文字列の比較（'0.0.0.0' や /^127\./）では、別の書き方（::0、0::、::ffff:0.0.0.0、127.example.com）を取りこぼすので、
// IPv4 は net.isIPv4 で確かめ、IPv6 は 16 バイトに直してから判定する。
import net from 'node:net';

// IPv6 の文字列 → 16 バイト（Buffer）。[ ] と %ゾーン は外す。::ffff:a.b.c.d のような末尾の IPv4 も読む。読めなければ null
export function ipv6Bytes(text) {
  let s = String(text).trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!net.isIPv6(s)) return null;
  const dot = s.lastIndexOf('.');
  if (dot >= 0) {
    const colon = s.lastIndexOf(':');
    const o = s.slice(colon + 1).split('.').map(Number);
    s = `${s.slice(0, colon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const groups = (part) => (part ? part.split(':') : []);
  const h = groups(head);
  const t = tail === undefined ? [] : groups(tail);
  const all = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (all.length !== 8) return null;
  const out = Buffer.alloc(16);
  all.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
}

// ::ffff:a.b.c.d（IPv4 射影）なら、その 4 バイト。そうでなければ null
const mappedV4 = (b) => (b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff ? b.subarray(12) : null);

// ホスト → { v4: Buffer(4) } | { v6: Buffer(16) } | null（IP アドレスではない。ホスト名など）。IPv4 射影は v4 にする
export function addressBytes(host) {
  const s = String(host).trim();
  if (net.isIPv4(s)) return { v4: Buffer.from(s.split('.').map(Number)) };
  const b = ipv6Bytes(s);
  if (!b) return null;
  const v4 = mappedV4(b);
  return v4 ? { v4: Buffer.from(v4) } : { v6: b };
}

// 全アドレスでの待ち受け: 0.0.0.0、::、::0、0::、0:0:0:0:0:0:0:0、::ffff:0.0.0.0、[::]
export function isUnspecified(host) {
  const a = addressBytes(host);
  if (!a) return false;
  return (a.v4 ?? a.v6).every((x) => x === 0);
}

// このマシンの中だけ: localhost、127.0.0.0/8、::1、::ffff:127.x.y.z。ホスト名は localhost 以外は、名前が 127. で始まっても、そうではない
export function isLoopbackAddress(host) {
  const s = String(host).trim().toLowerCase();
  if (s === 'localhost') return true;
  const a = addressBytes(s);
  if (!a) return false;
  if (a.v4) return a.v4[0] === 127;
  return a.v6.subarray(0, 15).every((x) => x === 0) && a.v6[15] === 1;
}

// IP アドレスの書き方ではないのに、数字だけ（または 0x…）でできた名前（0、127.1、2130706433、0x7f.1 など）。
// getaddrinfo が IPv4 として読んでしまい、上の判定をすり抜けて、全アドレスや loopback になりうるので、ホストとして受け付けない
export const isNumericAlias = (host) => {
  const s = String(host).trim();
  return !net.isIP(s) && (/^[0-9.]+$/.test(s) || /^0x[0-9a-f.x]*$/i.test(s));
};
