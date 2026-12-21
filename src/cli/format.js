// 色は TTY のときだけ。NO_COLOR を守る。テーマ色: Godot Blue / Venom Emerald / Torch Amber
const on = process.stdout.isTTY && !process.env.NO_COLOR;
const rgb = (r, g, b) => (s) => (on ? `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m` : String(s));
export const blue = rgb(0x47, 0x8c, 0xbf);
export const emerald = rgb(0x2d, 0xd4, 0xbf);
export const amber = rgb(0xf5, 0x9e, 0x0b);

export function duration(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
}
