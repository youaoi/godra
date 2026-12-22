// GUI を複数同時に開くときの、ウィンドウの位置と大きさ。画面を格子に区切り、貸出の番号（slot）ごとに 1 マス使う。
// 画面の大きさは godra からは分からないので、設定 gui.screen（GODRA_GUI_SCREEN、既定 1920x1080）を使う。
import { EXIT, GodraError } from './errors.js';

const MARGIN = 40; // 画面の端からの余白（メニューバーを避ける）
const GAP = 8;
const TITLEBAR = 40;

export function parseSize(text, flag) {
  const m = /^([1-9]\d{1,4})x([1-9]\d{1,4})$/.exec(String(text));
  if (!m) throw new GodraError('USAGE', `${flag} は 幅x高さ で指定してください（例: 1920x1080）`, { exit: EXIT.USAGE });
  return [Number(m[1]), Number(m[2])];
}

export function placeWindow({ slot, max, screen, resolution }) {
  const [sw, sh] = parseSize(screen, 'GODRA_GUI_SCREEN');
  const cols = Math.ceil(Math.sqrt(max));
  const rows = Math.ceil(max / cols);
  const cellW = Math.floor((sw - MARGIN) / cols);
  const cellH = Math.floor((sh - MARGIN) / rows);
  const maxW = cellW - GAP;
  const maxH = cellH - TITLEBAR - GAP;
  let size = resolution;
  if (!size) {
    const w = Math.max(160, Math.min(960, maxW, Math.floor((maxH * 16) / 9)));
    size = `${w}x${Math.floor((w * 9) / 16)}`;
  }
  const [w, h] = parseSize(size, '--resolution');
  const x = MARGIN + (slot % cols) * cellW;
  const y = MARGIN + (Math.floor(slot / cols) % rows) * cellH;
  return {
    position: `${x},${y}`, resolution: size,
    ...(w > maxW || h > maxH ? { warning: `ウィンドウ ${size} は 1 マス（${maxW}x${maxH}）より大きいので、重なることがあります` } : {}),
  };
}
