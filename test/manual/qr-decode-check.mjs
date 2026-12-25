// 手元でだけ使う確認（CI のテストではない）: godra egg serve の QR が、本物の読み取りで読めるか。
// macOS の CoreImage（CIDetector の QR 検出。iPhone のカメラ読み取りと同じ系統）で、QR の PNG を読み、元の文字列と一致するかを確かめる。
//   node test/manual/qr-decode-check.mjs        … swift が必要（macOS）
// 画像は 2 通り作る: (1) 行列を白地に黒で描いたもの、(2) 端末に出す文字（█ ▀ ▄ とスペース）を、暗い背景の端末のとおり（█ は明るく、スペースは暗く）に描いたもの。
// PNG は node:zlib で自前に書く。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { capacityBytes, encode, renderTerminal } from '../../src/core/qr.js';
import { pairUri } from '../../src/core/egg-serve.js';

const crcTable = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc = (b) => { let c = -1; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
function png(w, h, gray) { // gray(x, y) → 0..255
  const raw = Buffer.alloc(h * (w + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = gray(x, y);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const S = 8;
const hex = (n) => 'f0e1d2c3b4a59687'.repeat(Math.ceil(n / 16)).slice(0, n);
const cases = {
  short: pairUri({ host: '127.0.0.1', port: 1, token: 'a'.repeat(16) }),
  tailscale64: pairUri({ host: '100.101.102.103', port: 47600, token: hex(64) }),
  ipv6: pairUri({ host: 'fe80::1', port: 47600, token: hex(64) }),
  hostname: pairUri({ host: 'mac-mini.tail1234.ts.net', port: 47600, token: hex(64) }),
  nameId: pairUri({ host: '100.101.102.103', port: 47600, token: hex(64), name: 'Yuki-MacBook-Pro', id: '0123456789abcdef0123456789abcdef' }),
  nameJa: pairUri({ host: '100.101.102.103', port: 47600, token: hex(64), name: 'あおいのMac', id: '0123456789abcdef0123456789abcdef' }),
  nameMax: pairUri({ host: '100.101.102.103', port: 47600, token: hex(64), name: 'x'.repeat(40), id: '0123456789abcdef0123456789abcdef' }), // 実際には、QR に入りきらないときは name を外す（pairQrFallbacks）
  token128: pairUri({ host: '100.101.102.103', port: 47600, token: 'Zz9-_.~!'.repeat(16) }),
  japanese: `godra-egg://pair?host=${encodeURIComponent('マック:47600')}&token=${encodeURIComponent('日本語のトークン-0123456789abcdef')}`,
};
for (let v = 1; v <= 10; v++) cases[`v${v}-capacity`] = Array.from({ length: capacityBytes(v) }, (_, i) => String.fromCharCode(33 + ((i * 7 + v) % 90))).join('');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'godra-qr-decode-'));
const expected = {};
for (const [name, text] of Object.entries(cases)) {
  const q = encode(text);
  const n = q.size + 8;
  const file = path.join(dir, `${name}.matrix.png`);
  fs.writeFileSync(file, png(n * S, n * S, (x, y) => { const mx = Math.floor(x / S) - 4; const my = Math.floor(y / S) - 4; return mx >= 0 && my >= 0 && mx < q.size && my < q.size && q.modules[my][mx] ? 0 : 255; }));
  expected[file] = { text, version: q.version };
  const r = renderTerminal(q, { color: false, indent: 0 });
  const cell = (x, y) => { const ch = r.lines[y >> 1][x]; const top = y % 2 === 0; return ch === '█' || (ch === '▀' && top) || (ch === '▄' && !top) ? 255 : 0; };
  const tfile = path.join(dir, `${name}.terminal.png`);
  fs.writeFileSync(tfile, png(r.width * S, r.lines.length * 2 * S, (x, y) => cell(Math.floor(x / S), Math.floor(y / S))));
  expected[tfile] = { text, version: q.version };
}

const swift = path.join(dir, 'decode.swift');
fs.writeFileSync(swift, `import Foundation
import CoreImage
let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])!
for path in CommandLine.arguments.dropFirst() {
  guard let img = CIImage(contentsOf: URL(fileURLWithPath: path)) else { print("\\(path)\\tLOADFAIL"); continue }
  let f = detector.features(in: img).compactMap { $0 as? CIQRCodeFeature }.first
  print("\\(path)\\t\\(f?.messageString?.replacingOccurrences(of: "\\n", with: "\\\\n") ?? "NONE")")
}
`);
const run = spawnSync('swift', [swift, ...Object.keys(expected)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (run.error || run.status !== 0) { console.error('swift を実行できませんでした（macOS と swift が必要）:', run.error?.message ?? run.stderr); process.exit(2); }
let ok = 0; const bad = [];
for (const line of run.stdout.split('\n').filter(Boolean)) {
  const [file, got] = line.split('\t');
  if (got === expected[file].text) ok++; else bad.push(`${path.basename(file)} (v${expected[file].version}): ${got}`);
}
console.log(`CoreImage で読めて、元の文字列と一致: ${ok} / ${Object.keys(expected).length}（バージョン 1〜10 を含む）`);
if (bad.length) { console.error(`不一致:\n${bad.join('\n')}`); process.exit(1); }
fs.rmSync(dir, { recursive: true, force: true });
