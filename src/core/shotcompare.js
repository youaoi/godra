// godra shot --compare の本体（撮ったあとの比較・基準の更新・差分画像の出力）。
import fs from 'node:fs';
import path from 'node:path';
import { GodraError, EXIT } from './errors.js';
import { decodePng, encodePng, PngError } from './png.js';
import { compareImages, parseMask } from './imgdiff.js';
import { intOf } from './config.js';

// フラグの値を読む（撮る前に呼んで、おかしければ、撮る前に exit 2 にする）
export function readCompareOptions(values) {
  const opts = { compare: values.compare };
  const others = ['tolerance', 'pixel-tolerance', 'mask', 'update', 'diff-out'].filter((k) => values[k] !== undefined && !(Array.isArray(values[k]) && values[k].length === 0));
  if (opts.compare === undefined) {
    if (others.length) throw new GodraError('USAGE', `--${others[0]} は --compare と一緒に使います`, { exit: EXIT.USAGE, hint: 'godra shot --compare <基準.png> [--tolerance 0.01] [--mask x,y,w,h] [--update] [--diff-out <差分.png>]' });
    return null;
  }
  if (opts.compare.trim() === '') throw new GodraError('USAGE', '--compare の基準画像のパスが空です', { exit: EXIT.USAGE });
  opts.baseline = path.resolve(opts.compare);
  opts.tolerance = 0.01;
  if (values.tolerance !== undefined) {
    const t = Number(values.tolerance);
    if (String(values.tolerance).trim() === '' || !Number.isFinite(t) || t < 0 || t > 1) {
      throw new GodraError('USAGE', `--tolerance は 0〜1 の割合で指定してください（違うピクセルの割合の許容。指定: ${JSON.stringify(values.tolerance)}）`, { exit: EXIT.USAGE, hint: '例: 0.01（1%）' });
    }
    opts.tolerance = t;
  }
  opts.pixelTolerance = values['pixel-tolerance'] !== undefined ? intOf(values['pixel-tolerance'], '--pixel-tolerance', { min: 0, max: 255 }) : 2;
  opts.masks = (values.mask ?? []).map(parseMask);
  opts.update = !!values.update;
  opts.diffOut = values['diff-out'] !== undefined ? path.resolve(values['diff-out']) : undefined;
  if (opts.update && opts.diffOut) throw new GodraError('USAGE', '--update と --diff-out は一緒に使えません（更新では比べません）', { exit: EXIT.USAGE });
  return opts;
}

function writeFileAtomic(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

const pct = (r) => `${(r * 100).toFixed(r > 0 && r < 0.0001 ? 4 : 2)}%`;

// 撮った画像（actualPath）を、基準と比べる。一致なら { data, text }、そうでなければ GodraError を投げる
export function finishCompare(opts, actualPath) {
  const actualBuf = fs.readFileSync(actualPath);
  if (opts.update) {
    const existed = fs.existsSync(opts.baseline);
    writeFileAtomic(opts.baseline, actualBuf);
    return { data: { ok: true, updated: true, created: !existed, baseline: opts.baseline }, text: `基準画像を${existed ? '更新' : '作成'}しました: ${opts.baseline}` };
  }
  if (!fs.existsSync(opts.baseline)) {
    throw new GodraError('BASELINE_MISSING', `基準画像がありません: ${opts.baseline}`, { exit: EXIT.GAME, hint: '--update を付けると、いまの画面から基準画像を作れます（撮った画像: ' + actualPath + '）' });
  }
  let baseline;
  try {
    baseline = decodePng(fs.readFileSync(opts.baseline));
  } catch (e) {
    const why = e instanceof PngError ? e.message : `読めません（${e.code ?? e.message}）`;
    throw new GodraError('BASELINE_INVALID', `基準画像が正しくありません: ${opts.baseline}\n  ${why}`, { exit: EXIT.GAME, hint: '--update で、いまの画面から作り直せます' });
  }
  let actual;
  try {
    actual = decodePng(actualBuf);
  } catch (e) {
    throw new GodraError('SHOT_UNREADABLE', `撮った画像を読めません: ${actualPath}\n  ${e.message}`, { exit: EXIT.GAME });
  }
  const r = compareImages(actual, baseline, { tolerance: opts.tolerance, pixelTolerance: opts.pixelTolerance, masks: opts.masks });
  const stats = { baseline: opts.baseline, tolerance: opts.tolerance, pixelTolerance: opts.pixelTolerance, masked: r.masked, total: r.total, diffPixels: r.diffPixels, ratio: r.ratio, maxDiff: r.maxDiff };
  if (r.match) {
    return { data: { ok: true, ...stats }, text: `基準画像と一致しました（違うピクセル ${r.diffPixels} / ${r.total} = ${pct(r.ratio)}、許容 ${pct(opts.tolerance)}。最大の差 ${r.maxDiff}/255）` };
  }
  let diffNote = '';
  if (opts.diffOut && r.diff) {
    writeFileAtomic(opts.diffOut, encodePng(r.diff));
    diffNote = `\n  差分画像: ${opts.diffOut}（違うピクセルを赤で塗っています）`;
  }
  if (r.sizeMismatch) {
    throw new GodraError('SHOT_MISMATCH', `画像が基準と一致しません: ${r.reason}\n  基準: ${opts.baseline}\n  実際の画像: ${actualPath}${opts.diffOut ? '\n  （大きさが違うので、差分画像は作れません）' : ''}`, { exit: EXIT.GAME, hint: '解像度（start --resolution）や --max-width / --node をそろえるか、意図した変更なら --update で基準を更新します' });
  }
  throw new GodraError('SHOT_MISMATCH', `画像が基準と一致しません: ${opts.baseline}\n  違うピクセル: ${r.diffPixels} / ${r.total}（${pct(r.ratio)}。許容 ${pct(opts.tolerance)}）\n  最大の差: ${r.maxDiff}/255（1 ピクセルの許容 ${opts.pixelTolerance}）${r.masked ? `\n  マスクで除いたピクセル: ${r.masked}` : ''}\n  実際の画像: ${actualPath}${diffNote}`, { exit: EXIT.GAME, hint: '意図した変更なら --update で基準を更新します（--diff-out <差分.png> で違う場所を見られます）' });
}
