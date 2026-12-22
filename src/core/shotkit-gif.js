// GIF89a の書き出し（依存なし）。全フレーム共通の 256 色パレット（色が 256 以下ならそのまま、超えればメディアンカット）と、LZW。
// 2 枚目以降は、前と違う矩形だけを書く。同じ画面が続けば、表示時間をまとめる。

const rgbKey = (d, i) => (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];

// 色の出現数を足していく（フレームを 1 枚ずつ渡せる）
export function addColors(hist, img) {
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const k = rgbKey(d, i);
    hist.set(k, (hist.get(k) ?? 0) + 1);
  }
  return hist;
}

export function buildPalette(hist) {
  const colors = [...hist.keys()];
  if (colors.length <= 256) return colors.map((k) => [k >> 16, (k >> 8) & 255, k & 255]);
  // 上位 5bit ずつにまとめてから、メディアンカット
  const cells = new Map();
  for (const [k, n] of hist) {
    const c = [k >> 16, (k >> 8) & 255, k & 255];
    const id = ((c[0] >> 3) << 10) | ((c[1] >> 3) << 5) | (c[2] >> 3);
    let cell = cells.get(id);
    if (!cell) cells.set(id, (cell = { n: 0, sum: [0, 0, 0] }));
    cell.n += n;
    for (let i = 0; i < 3; i++) cell.sum[i] += c[i] * n;
  }
  const items = [...cells.values()].map((c) => ({ n: c.n, c: c.sum.map((v) => v / c.n) }));
  const range = (box) => {
    let best = { axis: 0, size: -1 };
    for (let a = 0; a < 3; a++) {
      let lo = 255;
      let hi = 0;
      for (const it of box) { lo = Math.min(lo, it.c[a]); hi = Math.max(hi, it.c[a]); }
      if (hi - lo > best.size) best = { axis: a, size: hi - lo };
    }
    return best;
  };
  const boxes = [{ items, ...range(items) }];
  while (boxes.length < 256) {
    let pick = -1;
    for (let i = 0; i < boxes.length; i++) if (boxes[i].items.length > 1 && (pick < 0 || boxes[i].size > boxes[pick].size)) pick = i;
    if (pick < 0) break;
    const box = boxes[pick];
    box.items.sort((a, b) => a.c[box.axis] - b.c[box.axis]);
    const half = box.items.reduce((s, it) => s + it.n, 0) / 2;
    let acc = 0;
    let cut = 1;
    for (let i = 0; i < box.items.length - 1; i++) {
      acc += box.items[i].n;
      cut = i + 1;
      if (acc >= half) break;
    }
    const a = box.items.slice(0, cut);
    const b = box.items.slice(cut);
    boxes.splice(pick, 1, { items: a, ...range(a) }, { items: b, ...range(b) });
  }
  return boxes.map((box) => {
    const n = box.items.reduce((s, it) => s + it.n, 0);
    return [0, 1, 2].map((i) => Math.round(box.items.reduce((s, it) => s + it.c[i] * it.n, 0) / n));
  });
}

function indexer(palette) {
  const cache = new Map();
  return (img) => {
    const d = img.data;
    const out = new Uint8Array(img.width * img.height);
    for (let p = 0, i = 0; p < out.length; p++, i += 4) {
      const k = rgbKey(d, i);
      let idx = cache.get(k);
      if (idx === undefined) {
        let best = Infinity;
        for (let j = 0; j < palette.length; j++) {
          const c = palette[j];
          const v = (c[0] - d[i]) ** 2 + (c[1] - d[i + 1]) ** 2 + (c[2] - d[i + 2]) ** 2;
          if (v < best) { best = v; idx = j; if (v === 0) break; }
        }
        cache.set(k, idx);
      }
      out[p] = idx;
    }
    return out;
  };
}

export function lzwEncode(indices, minCodeSize) {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  const bytes = [];
  let cur = 0;
  let bits = 0;
  let codeSize = minCodeSize + 1;
  let next = eoi + 1;
  let table = new Map();
  const emit = (code) => {
    cur |= code << bits;
    bits += codeSize;
    while (bits >= 8) { bytes.push(cur & 255); cur >>>= 8; bits -= 8; }
  };
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const c = indices[i];
    const key = (prefix << 8) | c;
    const hit = table.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix);
    if (next === 4096) {
      emit(clear);
      table = new Map();
      codeSize = minCodeSize + 1;
      next = eoi + 1;
    } else {
      table.set(key, next);
      // 復号側は 1 つ遅れて表を作るので、この番号を使い始めるところで幅を広げる
      if (next === (1 << codeSize)) codeSize++;
      next++;
    }
    prefix = c;
  }
  emit(prefix);
  emit(eoi);
  if (bits > 0) bytes.push(cur & 255);
  return Buffer.from(bytes);
}

function subBlocks(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 255) {
    const part = data.subarray(i, i + 255);
    out.push(Buffer.from([part.length]), part);
  }
  out.push(Buffer.from([0]));
  return Buffer.concat(out);
}

const u16 = (v) => [v & 255, (v >> 8) & 255];

function changedRect(prev, cur, width, height) {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (prev[y * width + x] !== cur[y * width + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// count 枚を load(i) で 1 枚ずつ読み、delaysMs[i] だけ表示する GIF にする。全フレームは同じ大きさ。
export function encodeGif({ count, load, delaysMs, loop = 0 }) {
  if (!count) throw new Error('フレームがありません');
  const hist = new Map();
  let width;
  let height;
  for (let i = 0; i < count; i++) {
    const img = load(i);
    if (i === 0) ({ width, height } = img);
    else if (img.width !== width || img.height !== height) throw new Error(`フレームの大きさが違います（${width}x${height} と ${img.width}x${img.height}）`);
    addColors(hist, img);
  }
  const palette = buildPalette(hist);
  let bitsPerColor = 1;
  while ((1 << bitsPerColor) < palette.length) bitsPerColor++;
  const table = Buffer.alloc((1 << bitsPerColor) * 3);
  palette.forEach((c, i) => table.set(c, i * 3));

  const toIndex = indexer(palette);
  const frames = []; // { rect, data, start, end }（時間は ms の累計）
  let prev = null;
  let t = 0;
  for (let i = 0; i < count; i++) {
    const idx = toIndex(load(i));
    t += delaysMs[i];
    const rect = prev ? changedRect(prev, idx, width, height) : { x: 0, y: 0, w: width, h: height };
    if (!rect) { frames.at(-1).end = t; continue; }
    const sub = new Uint8Array(rect.w * rect.h);
    for (let y = 0; y < rect.h; y++) sub.set(idx.subarray((rect.y + y) * width + rect.x, (rect.y + y) * width + rect.x + rect.w), y * rect.w);
    frames.push({ rect, data: sub, start: t - delaysMs[i], end: t });
    prev = idx;
  }

  const minCode = Math.max(2, bitsPerColor);
  const out = [Buffer.from('GIF89a'), Buffer.from([...u16(width), ...u16(height), 0x80 | 0x70 | (bitsPerColor - 1), 0, 0]), table];
  out.push(Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, ...u16(loop), 0]));
  for (const f of frames) {
    // 表示時間は 1/100 秒。丸めの誤差が積もらないように、累計から引き算する。2 未満は、多くの表示側で遅くなる
    const delay = Math.min(65535, Math.max(2, Math.round(f.end / 10) - Math.round(f.start / 10)));
    out.push(Buffer.from([0x21, 0xf9, 4, 1 << 2, ...u16(delay), 0, 0]));
    out.push(Buffer.from([0x2c, ...u16(f.rect.x), ...u16(f.rect.y), ...u16(f.rect.w), ...u16(f.rect.h), 0, minCode]));
    out.push(subBlocks(lzwEncode(f.data, minCode)));
  }
  out.push(Buffer.from([0x3b]));
  return { buffer: Buffer.concat(out), width, height, frames: frames.length, colors: palette.length };
}
