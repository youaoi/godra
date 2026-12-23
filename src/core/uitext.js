// ui の 1 行 1 Control の表示（CLI の ui と、MCP の godra_ui の format: compact）
import { blue } from '../cli/format.js';

const at = (p) => `(${p[0]},${p[1]})`;

const flag = (r) => [
  r.disabled ? 'disabled' : null, r.focus ? 'focus' : null, r.in_subviewport ? 'SubViewport内' : null, r.in_window ? `Window内${r.window_origin ? `(原点 ${at(r.window_origin)})` : ''}` : null,
  !r.visible ? '非表示' : null, r.visible && !r.onscreen ? '画面外' : null, r.mouse_filter === 'ignore' ? 'mouse=IGNORE' : null,
  r.blocked_by ? `隠れ:${r.blocked_by}` : null, r.clipped_by ? `clip:${r.clipped_by}` : null,
].filter(Boolean).join(' ');

export function uiText(r, all) {
  const lines = [`画面 ${r.viewport[0]}x${r.viewport[1]}（座標は画面座標。click と同じ） 操作できる Control ${all ? `${r.listed}/${r.total}` : r.listed} 件`];
  for (const c of r.controls) {
    const label = [c.text ? JSON.stringify(c.text) : '', ...(c.labels ?? []).map((t) => `label=${JSON.stringify(t)}`), c.placeholder ? `placeholder=${JSON.stringify(c.placeholder)}` : '', c.tooltip ? `tooltip=${JSON.stringify(c.tooltip)}` : '', c.value !== undefined && c.value !== null && !Array.isArray(c.value) ? `value=${c.value}` : ''].filter(Boolean).join(' ');
    lines.push(`${c.path} ${blue(c.type)} ${label} 中心${at(c.center)} ${c.size[0]}x${c.size[1]} ${flag(c)}`.replace(/ +/g, ' ').trimEnd());
  }
  if (r.truncated) lines.push('…まだあります（--max）');
  if (!all && (r.hidden || r.inactive)) {
    lines.push(`（隠れている ${r.hidden} 件・非表示/画面外/無効な入力 ${r.inactive} 件は --all で表示）`);
    for (const b of r.blocked_by) lines.push(`  ${b.path} が ${b.count} 件の入力を止めています`);
  }
  return lines.join('\n');
}
