// 撮ったフレーム（PNG ファイルと表示時間）を、GIF / MP4 / 連番 PNG にする。MP4 は ffmpeg があるときだけ。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { decodePng } from './png.js';
import { encodeGif } from './shotkit-gif.js';
import { savePng, writeFile, withTmp, blank } from './shotkit.js';

export function findFfmpeg() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const f = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* 次 */ }
  }
  return null;
}

export function formatOf(out) {
  const ext = path.extname(out).toLowerCase();
  if (ext === '.gif') return 'gif';
  if (ext === '.mp4') return 'mp4';
  if (ext === '') return 'png';
  throw new GodraError('USAGE', `出力の形式が分かりません: ${out}`, { exit: EXIT.USAGE, hint: '.gif / .mp4 / 拡張子なし（連番 PNG のフォルダ）' });
}

// 撮ったフレームを、作業フォルダに PNG でためる（メモリに全部は持たない）
export class Frames {
  constructor(dir) { this.dir = dir; this.files = []; this.delays = []; this.size = null; }

  add(img, delayMs) {
    // 途中で画面の大きさが変わっても、最初の大きさにそろえる（はみ出しは切り、足りない所は黒）
    if (!this.size) this.size = [img.width, img.height];
    let f = img;
    if (img.width !== this.size[0] || img.height !== this.size[1]) {
      f = blank(...this.size);
      for (let y = 0; y < Math.min(img.height, f.height); y++) f.data.set(img.data.subarray(y * img.width * 4, (y * img.width + Math.min(img.width, f.width)) * 4), y * f.width * 4);
    }
    const file = path.join(this.dir, `f${String(this.files.length).padStart(5, '0')}.png`);
    savePng(file, f);
    this.files.push(file);
    this.delays.push(delayMs);
  }

  get count() { return this.files.length; }
  load(i) { return decodePng(fs.readFileSync(this.files[i])); }
}

export const withFrames = (fn) => withTmp((dir) => fn(new Frames(dir)));

function writeSequence(frames, dir) {
  fs.mkdirSync(dir, { recursive: true });
  // 前に書いた連番が残ると混ざるので、この形の名前だけ消す
  for (const f of fs.readdirSync(dir)) if (/^frame_\d{5}\.png$/.test(f)) fs.rmSync(path.join(dir, f));
  return frames.files.map((src, i) => {
    const f = path.join(dir, `frame_${String(i + 1).padStart(5, '0')}.png`);
    fs.copyFileSync(src, f);
    return f;
  });
}

function writeGif(frames, out) {
  const g = encodeGif({ count: frames.count, load: (i) => frames.load(i), delaysMs: frames.delays });
  writeFile(out, g.buffer);
  return { width: g.width, height: g.height, gifFrames: g.frames, colors: g.colors };
}

function writeMp4(ffmpeg, frames, out) {
  const list = path.join(frames.dir, 'list.txt');
  const lines = [];
  for (let i = 0; i < frames.count; i++) lines.push(`file '${path.basename(frames.files[i])}'`, `duration ${(frames.delays[i] / 1000).toFixed(4)}`);
  lines.push(`file '${path.basename(frames.files.at(-1))}'`); // concat は、最後の duration のために、もう一度要る
  fs.writeFileSync(list, `${lines.join('\n')}\n`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const total = frames.delays.reduce((a, b) => a + b, 0) / 1000;
  const r = spawnSync(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2,fps=60,format=yuv420p', '-t', total.toFixed(4), '-c:v', 'libx264', '-movflags', '+faststart', out], { encoding: 'utf8', timeout: 300_000 });
  if (r.status !== 0) throw new GodraError('FFMPEG_FAILED', `ffmpeg が失敗しました: ${(r.stderr || r.error?.message || '').trim().slice(-500)}`, { exit: EXIT.GAME, hint: '.gif か連番 PNG（拡張子なしの出力先）なら、ffmpeg は要りません' });
}

// out の拡張子で書き分ける。ffmpeg が無い .mp4 は、同じ名前の .gif と連番 PNG にして、notice で知らせる。
export function writeMovie(frames, out) {
  if (!frames.count) throw new GodraError('NO_FRAMES', '撮れたフレームがありません', { exit: EXIT.GAME });
  const format = formatOf(out);
  const base = { frames: frames.count, durationMs: Math.round(frames.delays.reduce((a, b) => a + b, 0)), width: frames.size[0], height: frames.size[1] };
  if (format === 'png') return { ...base, format, path: out, files: writeSequence(frames, out) };
  if (format === 'gif') return { ...base, format, path: out, ...writeGif(frames, out) };
  const ffmpeg = findFfmpeg();
  if (ffmpeg) {
    writeMp4(ffmpeg, frames, out);
    return { ...base, format, path: out };
  }
  const stem = out.slice(0, -path.extname(out).length);
  const gif = `${stem}.gif`;
  const info = writeGif(frames, gif);
  const dir = `${stem}_frames`;
  writeSequence(frames, dir);
  return { ...base, ...info, format: 'gif', path: gif, framesDir: dir, notice: `ffmpeg が PATH に無いため、MP4 は作れません。代わりに GIF（${gif}）と連番 PNG（${dir}）を書きました` };
}
