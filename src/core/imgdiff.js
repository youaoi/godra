// 画像の比較。2 段階の許容: 1 ピクセルの色差（pixelTolerance、0〜255）と、違うピクセルの割合（tolerance、0〜1）。
import { GodraError, EXIT } from './errors.js';

// "x,y,w,h" → { x, y, w, h }
export function parseMask(s) {
  const parts = String(s).split(',').map((v) => (v.trim() === '' ? NaN : Number(v)));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n)) || parts[2] < 1 || parts[3] < 1) {
    throw new GodraError('USAGE', `--mask は x,y,w,h（整数。w と h は 1 以上）で指定してください: ${JSON.stringify(s)}`, { exit: EXIT.USAGE, hint: '例: --mask 0,0,200,40（左上の 200x40 を比べない）' });
  }
  const [x, y, w, h] = parts;
  return { x, y, w, h };
}

// 比べる。a・b は decodePng の結果（RGBA）。b を基準、a を実際として報告する。
// → { match, sizeMismatch, reason?, width, height, total, masked, diffPixels, ratio, maxDiff, diff? }
//   diff は、実際の画像の上で、違うピクセルを赤く塗った { width, height, data }（大きさが違うときは無い）
export function compareImages(actual, baseline, { tolerance = 0.01, pixelTolerance = 2, masks = [] } = {}) {
  if (actual.width !== baseline.width || actual.height !== baseline.height) {
    return {
      match: false, sizeMismatch: true,
      reason: `大きさが違います（基準 ${baseline.width}x${baseline.height}、実際 ${actual.width}x${actual.height}）`,
      width: actual.width, height: actual.height, total: 0, masked: 0, diffPixels: 0, ratio: 1, maxDiff: 255,
    };
  }
  const { width, height } = actual;
  const n = width * height;
  const skip = new Uint8Array(n);
  let masked = 0;
  for (const m of masks) {
    const x0 = Math.max(0, m.x); const y0 = Math.max(0, m.y);
    const x1 = Math.min(width, m.x + m.w); const y1 = Math.min(height, m.y + m.h);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = y * width + x;
        if (!skip[i]) { skip[i] = 1; masked++; }
      }
    }
  }
  const diff = new Uint8Array(actual.data); // コピー（実際の画像）
  let diffPixels = 0;
  let maxDiff = 0;
  const a = actual.data; const b = baseline.data;
  for (let i = 0; i < n; i++) {
    if (skip[i]) continue;
    const o = i * 4;
    const d = Math.max(Math.abs(a[o] - b[o]), Math.abs(a[o + 1] - b[o + 1]), Math.abs(a[o + 2] - b[o + 2]), Math.abs(a[o + 3] - b[o + 3]));
    if (d > maxDiff) maxDiff = d;
    if (d > pixelTolerance) {
      diffPixels++;
      diff[o] = 255; diff[o + 1] = 0; diff[o + 2] = 0; diff[o + 3] = 255;
    }
  }
  const total = n - masked;
  const ratio = total > 0 ? diffPixels / total : 0;
  return { match: ratio <= tolerance, sizeMismatch: false, width, height, total, masked, diffPixels, ratio, maxDiff, diff: { width, height, data: diff } };
}
