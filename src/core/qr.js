// 小さな QR コードのエンコーダー（ISO/IEC 18004）。依存パッケージなし。
// バイトモード（UTF-8）、誤り訂正レベル M、バージョン 1〜10、マスクは 8 種を試して最小ペナルティ。
// godra ios serve が、接続情報（ペアリング URI）を端末に出すために使う。
import { EXIT, GodraError } from './errors.js';

export const MAX_VERSION = 10;

// レベル M のブロック構成: version → [誤り訂正語（1 ブロックあたり）, [[ブロック数, データ語（1 ブロックあたり）], ...]]
const BLOCKS_M = {
  1: [10, [[1, 16]]],
  2: [16, [[1, 28]]],
  3: [26, [[1, 44]]],
  4: [18, [[2, 32]]],
  5: [24, [[2, 43]]],
  6: [16, [[4, 27]]],
  7: [18, [[4, 31]]],
  8: [22, [[2, 38], [2, 39]]],
  9: [22, [[3, 36], [2, 37]]],
  10: [26, [[4, 43], [1, 44]]],
};
// アライメントパターンの中心の座標
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

export const sizeOf = (version) => 17 + 4 * version;
export const dataCodewords = (version) => BLOCKS_M[version][1].reduce((a, [n, d]) => a + n * d, 0);
// バイトモードで入れられる最大のバイト数
export function capacityBytes(version) {
  const ccBits = version < 10 ? 8 : 16;
  return Math.floor((dataCodewords(version) * 8 - 4 - ccBits) / 8);
}
export const MAX_BYTES = capacityBytes(MAX_VERSION);
// ブロック構成（検証用）: { ecLen: 1 ブロックの誤り訂正語数, blocks: [各ブロックのデータ語数, …] }
export function blockLayout(version) {
  const [ecLen, groups] = BLOCKS_M[version];
  return { ecLen, blocks: groups.flatMap(([n, d]) => Array(n).fill(d)) };
}

// ---- GF(256)（既約多項式 0x11D）と Reed-Solomon ----

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x; LOG[x] = i;
  x <<= 1; if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
export const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

// 次数 n の生成多項式 (x - α^0)(x - α^1)…(x - α^(n-1))。最高次の係数（1）は省く
export function rsGenerator(n) {
  const g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], EXP[i]);
    }
    g.splice(0, g.length, ...next);
  }
  return g.slice(1);
}

// data の誤り訂正語（n 個）
export function rsRemainder(data, n) {
  const gen = rsGenerator(n);
  const rem = new Array(n).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift();
    rem.push(0);
    if (factor !== 0) for (let i = 0; i < n; i++) rem[i] ^= gfMul(gen[i], factor);
  }
  return rem;
}

// ---- フォーマット情報・バージョン情報（BCH 符号） ----

// レベル M（ビット 00）とマスク番号から、15 ビットのフォーマット情報（マスク 0x5412 済み）
export function formatBits(mask) {
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}
// バージョン 7 以上の、18 ビットのバージョン情報
export function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

// ---- データ語の組み立て ----

// バイト列 → データ語（モード指示子・文字数・本体・終端・パディング）。version に収まらなければ null
export function dataWords(bytes, version) {
  const cap = dataCodewords(version);
  const ccBits = version < 10 ? 8 : 16;
  if (4 + ccBits + 8 * bytes.length > cap * 8) return null;
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  put(0b0100, 4); // バイトモード
  put(bytes.length, ccBits);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap * 8 - bits.length)); // 終端
  put(0, (8 - (bits.length % 8)) % 8);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  for (let pad = 0xec; out.length < cap; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

// データ語 → ブロック分割 → 誤り訂正語 → インターリーブした最終の語列
export function interleave(data, version) {
  const [ecLen, groups] = BLOCKS_M[version];
  const blocks = [];
  let at = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i++) {
      const d = data.slice(at, at + len); at += len;
      blocks.push({ d, ec: rsRemainder(d, ecLen) });
    }
  }
  const out = [];
  const maxLen = Math.max(...blocks.map((b) => b.d.length));
  for (let i = 0; i < maxLen; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.ec[i]);
  return out;
}

// ---- 行列 ----

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => ((((x * y) % 2) + ((x * y) % 3)) % 2) === 0,
  (x, y) => ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0,
];

const grid = (size) => Array.from({ length: size }, () => new Uint8Array(size));

// 機能パターン（ファインダー・セパレーター・タイミング・アライメント・ダークモジュール・バージョン情報）。
// フォーマット情報の場所も機能領域として確保する（値は drawFormat で入れる）
function functionPatterns(version) {
  const size = sizeOf(version);
  const m = grid(size);
  const fn = grid(size);
  const set = (x, y, dark) => { m[y][x] = dark ? 1 : 0; fn[y][x] = 1; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); } // タイミング
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx; const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4); // d=4 はセパレーター（明）
      }
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const pos = ALIGN[version];
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) continue; // ファインダーと重なる
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  drawFormat(m, fn, size, 0);
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3); const b = Math.floor(i / 3);
      set(a, b, (bits >>> i) & 1); set(b, a, (bits >>> i) & 1);
    }
  }
  return { m, fn };
}

// フォーマット情報（2 か所）とダークモジュール
function drawFormat(m, fn, size, mask) {
  const bits = formatBits(mask);
  const set = (x, y, dark) => { m[y][x] = dark ? 1 : 0; fn[y][x] = 1; };
  const bit = (i) => (bits >>> i) & 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, 1); // ダークモジュール
}

// 語列を、右下から 2 列ずつ蛇行して置く
function placeData(m, fn, size, words) {
  let i = 0;
  const total = words.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // タイミングの列は飛ばす
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!fn[y][x] && i < total) { m[y][x] = (words[i >> 3] >>> (7 - (i & 7))) & 1; i++; }
      }
    }
  }
  return i === total;
}

function applyMask(m, fn, size, mask) {
  const f = MASKS[mask];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && f(x, y)) m[y][x] ^= 1;
}

// マスクの選び方のペナルティ（規格の 4 つの規則）
export function penalty(m) {
  const size = m.length;
  let score = 0;
  // 規則 1: 同じ色が 5 つ以上連続（行・列）
  for (let a = 0; a < size; a++) {
    for (const at of [(i) => m[a][i], (i) => m[i][a]]) {
      let run = 1;
      for (let i = 1; i <= size; i++) {
        if (i < size && at(i) === at(i - 1)) { run++; continue; }
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
  }
  // 規則 2: 同じ色の 2×2
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
    const c = m[y][x];
    if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3;
  }
  // 規則 3: ファインダーに似た 1:1:3:1:1 のパターン（前か後ろに明 4 つ）
  const P1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const P2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let a = 0; a < size; a++) {
    for (const at of [(i) => m[a][i], (i) => m[i][a]]) {
      for (let s = 0; s + 11 <= size; s++) {
        let o1 = true; let o2 = true;
        for (let k = 0; k < 11 && (o1 || o2); k++) { const v = at(s + k); if (v !== P1[k]) o1 = false; if (v !== P2[k]) o2 = false; }
        if (o1) score += 40;
        if (o2) score += 40;
      }
    }
  }
  // 規則 4: 暗いモジュールの割合の、50% からのずれ（5% ごとに 10 点）
  let dark = 0;
  for (const row of m) for (const v of row) dark += v;
  score += 10 * Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5);
  return score;
}

// text（UTF-8）→ { version, size, mask, modules }（modules[y][x] は 1 が暗）。入らないときは QR_TOO_LONG
export function encode(text, { mask } = {}) {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  let version = 0; let data = null;
  for (let v = 1; v <= MAX_VERSION && !data; v++) { data = dataWords(bytes, v); if (data) version = v; }
  if (!data) {
    throw new GodraError('QR_TOO_LONG', `QR コードに入りきりません（${bytes.length} バイト。上限は ${MAX_BYTES} バイト）`, { exit: EXIT.USAGE });
  }
  const words = interleave(data, version);
  const size = sizeOf(version);
  const { m: base, fn } = functionPatterns(version);
  if (!placeData(base, fn, size, words)) throw new Error('QR: データが行列に収まりませんでした（内部エラー）');
  let best = null;
  for (const k of mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask]) {
    const m = base.map((r) => Uint8Array.from(r));
    applyMask(m, fn, size, k);
    drawFormat(m, fn, size, k);
    const p = penalty(m);
    if (!best || p < best.penalty) best = { mask: k, penalty: p, modules: m };
  }
  return { version, size, mask: best.mask, penalty: best.penalty, modules: best.modules };
}

// ---- 端末への描画 ----

// 上下 2 モジュールを 1 文字（█ ▀ ▄ とスペース）で描く。
// 規格どおりの向き（暗いモジュールが暗、明るいモジュールと余白が明）のまま、暗い背景の端末でも読めるよう、
// **明るい側（明るいモジュールと余白 4 モジュール）を、明るいブロックで描く**。暗いモジュールは、端末の背景がそのまま暗として見える。
// color が true のときは、前景を白・背景を黒に明示して、端末のテーマ（明るい背景）に左右されないようにする
export function renderTerminal(qr, { color = true, quiet = 4, indent = 2 } = {}) {
  const n = qr.size + quiet * 2;
  const light = (x, y) => { // 余白と、画面の外は明
    const mx = x - quiet; const my = y - quiet;
    return mx < 0 || my < 0 || mx >= qr.size || my >= qr.size || qr.modules[my][mx] === 0;
  };
  const pad = ' '.repeat(indent);
  const lines = [];
  for (let y = 0; y < n; y += 2) {
    let s = '';
    for (let x = 0; x < n; x++) {
      const t = light(x, y); const b = light(x, y + 1);
      s += t && b ? '█' : t ? '▀' : b ? '▄' : ' ';
    }
    lines.push(color ? `${pad}\u001b[97;40m${s}\u001b[0m` : `${pad}${s}`);
  }
  return { lines, width: indent + n, height: lines.length };
}
