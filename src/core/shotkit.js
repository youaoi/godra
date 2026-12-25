// 画面まわりの共通部品（crop / annotate / color / film / matrix / textcheck / demo / store）。docs/features/shotkit.md
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { ctlRequest } from './ctl.js';
import { decodePng, encodePng } from './png.js';

export const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

export function requireGui(s, what) {
  if (s.mode !== 'gui') {
    throw new GodraError('WRONG_MODE', `headless のセッションでは ${what} を使えません（画面を描画していません）`, { exit: EXIT.WRONG_MODE, hint: 'godra start --gui --restart' });
  }
  return s;
}

export const bridge = (s, cmd, args = {}, timeoutMs = 20_000) => ctlRequest(s.sock, cmd, { ...args, timeoutMs }, timeoutMs + 5000);

// --- 引数の読み取り

export function parsePoint(s) {
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(String(s));
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

const listOf = (s, flag) => {
  const a = String(s).split(',').map((x) => x.trim()).filter(Boolean);
  if (!a.length) throw usage(`${flag} が空です`);
  return [...new Set(a)];
};

export function parseSizes(s) {
  return listOf(s, '--sizes').map((v) => {
    const m = /^(\d{2,4})x(\d{2,4})$/.exec(v);
    const [w, h] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
    if (w < 64 || h < 64 || w > 8192 || h > 8192) throw usage(`--sizes は 幅x高さ（64〜8192）をカンマ区切りで指定してください: ${JSON.stringify(v)}`, '例: --sizes 390x844,1024x768');
    return [w, h];
  });
}

export function parseLocales(s) {
  return listOf(s, '--locales').map((v) => {
    if (!/^[A-Za-z]{2,3}([_-][A-Za-z0-9]+)*$/.test(v)) throw usage(`--locales の値が使えません: ${JSON.stringify(v)}`, '例: --locales ja,en,zh_TW');
    return v;
  });
}

export function parseThemes(s) {
  return listOf(s, '--themes').map((v) => {
    if (v !== 'default' && !(v.startsWith('res://') && !v.includes('..'))) throw usage(`--themes は default か res:// の Theme リソースです: ${JSON.stringify(v)}`, '例: --themes default,res://dark.tres');
    return v;
  });
}

// "上,右,下,左"（ウィンドウのピクセル）
export function parseSafeArea(s) {
  const a = String(s).split(',').map((v) => (v.trim() === '' ? NaN : Number(v)));
  if (a.length !== 4 || a.some((n) => !Number.isInteger(n) || n < 0 || n > 4096)) throw usage(`--safe-area は 上,右,下,左 のピクセル（整数）です: ${JSON.stringify(s)}`, '例（ノッチのある縦画面）: --safe-area 120,0,80,0');
  return a;
}

export const themeLabel = (t) => (t === 'default' ? 'default' : path.basename(t).replace(/\.(tres|res)$/, '').replace(/[^A-Za-z0-9._-]/g, '_'));

// sizes × locales × themes の組み合わせ。指定の無い次元は、1 つ（undefined）
export function combos({ sizes, locales, themes }) {
  const out = [];
  for (const size of sizes ?? [undefined]) {
    for (const locale of locales ?? [undefined]) {
      for (const theme of themes ?? [undefined]) out.push({ size, locale, theme });
    }
  }
  if (out.length > 200) throw usage(`組み合わせが多すぎます（${out.length}。200 まで）`);
  return out;
}

export const comboName = (c) => [c.size ? `${c.size[0]}x${c.size[1]}` : null, c.locale ?? null, c.theme ? themeLabel(c.theme) : null].filter(Boolean).join('_') || 'current';

export async function applyCombo(s, combo, safe) {
  const args = {};
  if (combo.size) args.size = combo.size;
  if (combo.locale) args.locale = combo.locale;
  if (combo.theme) args.theme = combo.theme;
  if (safe) args.safe = safe;
  return bridge(s, 'shotkit_apply', args);
}

export const restoreScreen = (s) => bridge(s, 'shotkit_restore');

// --- 出力先

export function writeFile(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

export const withTmp = async (fn) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'godra-shotkit-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

// --- 撮影

// いまの画面を撮って、デコードして返す（stretch の黒帯は含まない）
export const capture = (s) => withTmp(async (dir) => {
  const file = path.join(dir, 'shot.png');
  await bridge(s, 'shot', { path: file });
  return decodePng(fs.readFileSync(file)); // 読むのは、こちらが指定したパス（ブリッジの応答の path は信頼しない）
});

export function blank(width, height) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { width, height, data };
}

export function crop(img, x, y, w, h) {
  const x0 = Math.max(0, Math.min(img.width, Math.floor(x)));
  const y0 = Math.max(0, Math.min(img.height, Math.floor(y)));
  const x1 = Math.max(0, Math.min(img.width, Math.ceil(x + w)));
  const y1 = Math.max(0, Math.min(img.height, Math.ceil(y + h)));
  if (x1 <= x0 || y1 <= y0) return null;
  const data = new Uint8Array((x1 - x0) * (y1 - y0) * 4);
  for (let r = y0; r < y1; r++) data.set(img.data.subarray((r * img.width + x0) * 4, (r * img.width + x1) * 4), (r - y0) * (x1 - x0) * 4);
  return { width: x1 - x0, height: y1 - y0, data, x: x0, y: y0 };
}

// ビューポート座標の矩形 [x,y,w,h] → 画像のピクセル座標
export function toImageRect(screen, [x, y, w, h]) {
  const [sx, sy, ox, oy] = screen.stretch;
  return [x * sx + ox, y * sy + oy, w * sx, h * sy];
}

// 撮った画像（黒帯なし）を、ウィンドウの大きさの画像にする（プレイヤーが見る画面と同じ。余りは黒）
export function toWindow(img, screen) {
  const [W, H] = screen.window;
  const [sx, sy, ox, oy] = screen.final;
  const dx = Math.round(ox);
  const dy = Math.round(oy);
  let w = Math.round(sx * screen.visible[0]);
  let h = Math.round(sy * screen.visible[1]);
  if (Math.abs(w - img.width) <= 2 && Math.abs(h - img.height) <= 2) { w = img.width; h = img.height; }
  if (dx === 0 && dy === 0 && w === W && h === H && img.width === W && img.height === H) return img;
  const out = blank(W, H);
  for (let y = Math.max(0, dy); y < Math.min(H, dy + h); y++) {
    const srcY = Math.min(img.height - 1, Math.floor(((y - dy) * img.height) / h));
    for (let x = Math.max(0, dx); x < Math.min(W, dx + w); x++) {
      const srcX = Math.min(img.width - 1, Math.floor(((x - dx) * img.width) / w));
      const s = (srcY * img.width + srcX) * 4;
      out.data.set(img.data.subarray(s, s + 4), (y * W + x) * 4);
    }
  }
  return out;
}

// セーフエリアの外（上,右,下,左）を、赤く薄く塗る
export function tintOutsideSafeArea(img, [t, r, b, l]) {
  const out = { width: img.width, height: img.height, data: new Uint8Array(img.data) };
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      if (y >= t && y < img.height - b && x >= l && x < img.width - r) continue;
      const i = (y * img.width + x) * 4;
      out.data[i] = (out.data[i] + 255) >> 1;
      out.data[i + 1] >>= 1;
      out.data[i + 2] >>= 1;
    }
  }
  return out;
}

// 面積平均で縮小する（--max-width）
export function downscale(img, maxWidth) {
  if (!maxWidth || img.width <= maxWidth) return img;
  const width = maxWidth;
  const height = Math.max(1, Math.round((img.height * maxWidth) / img.width));
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * img.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * img.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / width));
      const sum = [0, 0, 0, 0];
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * img.width + xx) * 4;
          for (let k = 0; k < 4; k++) sum[k] += img.data[i + k];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      for (let k = 0; k < 4; k++) data[(y * width + x) * 4 + k] = Math.round(sum[k] / n);
    }
  }
  return { width, height, data };
}

export const savePng = (file, img) => writeFile(file, encodePng(img, { alpha: false }));

// --- 色

export const hex = (c) => `#${c.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`;

export function pixelColor(img, x, y) {
  const i = (y * img.width + x) * 4;
  return [...img.data.subarray(i, i + 4)];
}

// 平均色と、いちばん多い色
export function regionColors(img) {
  const sum = [0, 0, 0, 0];
  const count = new Map();
  const n = img.width * img.height;
  for (let i = 0; i < img.data.length; i += 4) {
    for (let k = 0; k < 4; k++) sum[k] += img.data[i + k];
    const key = (img.data[i] << 16) | (img.data[i + 1] << 8) | img.data[i + 2];
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  let best = 0;
  let bestN = 0;
  for (const [k, c] of count) if (c > bestN) { best = k; bestN = c; }
  return {
    average: sum.map((v) => Math.round(v / n)),
    dominant: [best >> 16, (best >> 8) & 255, best & 255, 255],
    dominantRatio: bestN / n,
  };
}

// --- SVG のワイヤーフレーム（headless でも、矩形と名前を見られる）

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function wireframeSvg([width, height], boxes, { labels = true } = {}) {
  const body = boxes.map((b, i) => {
    const color = `hsl(${Math.round(((i * 0.381966) % 1) * 360)},80%,40%)`;
    const [x, y, w, h] = b.rect;
    return `  <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${color}" stroke-width="2"/>${labels ? `\n  <text x="${x + 2}" y="${y + 12}" fill="${color}" font-size="12" font-family="sans-serif">${esc(b.label)}</text>` : ''}`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n  <rect width="100%" height="100%" fill="white"/>\n${body.join('\n')}\n</svg>\n`;
}
