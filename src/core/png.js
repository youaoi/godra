// PNG の読み書き（node:zlib だけ）。8bit RGB / RGBA、非インターレース、5 種類すべてのフィルタに対応する。
// 画像の比較（imgdiff.js）と、テストで画像を作るために使う。
import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export class PngError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PngError';
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// 1 ピクセル 4 バイト（RGBA）の { width, height, data } にする。RGB は、不透明な RGBA に広げる。
// maxPixels は、壊れた（または悪意のある）ヘッダで、巨大なメモリを確保しないための上限。
export function decodePng(input, { maxPixels = 100_000_000 } = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new PngError('PNG ではありません（シグネチャが違います）');
  let off = 8;
  let ihdr = null;
  let sawEnd = false;
  const idat = [];
  while (off < buf.length) {
    if (off + 12 > buf.length) throw new PngError('PNG が途中で切れています');
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (off + 12 + len > buf.length) throw new PngError(`PNG が途中で切れています（${type} チャンク）`);
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc32(buf.subarray(off + 4, off + 8 + len)) !== crc) throw new PngError(`PNG が壊れています（${type} チャンクの CRC が合いません）`);
    if (type === 'IHDR') {
      if (len !== 13) throw new PngError('PNG が壊れています（IHDR の長さが不正です）');
      ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], colorType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
    off += 12 + len;
  }
  if (!ihdr) throw new PngError('PNG が壊れています（IHDR がありません）');
  if (!sawEnd) throw new PngError('PNG が途中で切れています（IEND がありません）');
  const { width, height, depth, colorType } = ihdr;
  if (width < 1 || height < 1) throw new PngError('PNG が壊れています（大きさが 0 です）');
  if (width * height > maxPixels) throw new PngError(`画像が大きすぎます（${width}x${height}）`);
  if (ihdr.compression !== 0 || ihdr.filter !== 0) throw new PngError('PNG が壊れています（圧縮方式かフィルタ方式が不正です）');
  if (ihdr.interlace !== 0) throw new PngError('インターレースの PNG には対応していません');
  if (depth !== 8 || (colorType !== 2 && colorType !== 6)) throw new PngError(`この PNG の形式には対応していません（8bit の RGB / RGBA のみ。ビット深度 ${depth}、カラータイプ ${colorType}）`);
  if (idat.length === 0) throw new PngError('PNG が壊れています（IDAT がありません）');

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1024 });
  } catch (e) {
    throw new PngError(`PNG が壊れています（画素データを展開できません: ${e.code ?? e.message}）`);
  }
  if (raw.length !== expected) throw new PngError('PNG が壊れています（画素データの長さが合いません）');

  // フィルタを戻す
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    if (f > 4) throw new PngError(`PNG が壊れています（不明なフィルタ ${f}）`);
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= bpp ? px[dst + x - bpp] : 0;
      const b = y > 0 ? px[up + x] : 0;
      const c = x >= bpp && y > 0 ? px[up + x - bpp] : 0;
      let add;
      switch (f) {
        case 0: add = 0; break;
        case 1: add = a; break;
        case 2: add = b; break;
        case 3: add = (a + b) >> 1; break;
        default: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
      }
      px[dst + x] = (v + add) & 255;
    }
  }
  if (bpp === 4) return { width, height, hasAlpha: true, data: new Uint8Array(px.buffer, px.byteOffset, px.length) };
  const data = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < px.length; i += 3, j += 4) {
    data[j] = px[i]; data[j + 1] = px[i + 1]; data[j + 2] = px[i + 2]; data[j + 3] = 255;
  }
  return { width, height, hasAlpha: false, data };
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// { width, height, data: RGBA（1 ピクセル 4 バイト） } を PNG にする。alpha: false なら RGB（アルファを捨てる）。
export function encodePng({ width, height, data }, { alpha = true } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new PngError('画像の大きさが不正です');
  if (data.length !== width * height * 4) throw new PngError('画素データの長さが、大きさと合いません');
  const bpp = alpha ? 4 : 3;
  const stride = width * bpp;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const o = y * (stride + 1);
    raw[o] = 0; // フィルタなし
    if (alpha) {
      Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, o + 1);
    } else {
      for (let x = 0; x < width; x++) {
        const s = (y * width + x) * 4;
        raw[o + 1 + x * 3] = data[s]; raw[o + 2 + x * 3] = data[s + 1]; raw[o + 3 + x * 3] = data[s + 2];
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
