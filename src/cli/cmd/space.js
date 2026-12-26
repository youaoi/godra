// 3D の空間情報（godra space）。ブリッジ側は bridge/ext/space.gd、説明は docs/features/space.md。
import { parse, target, liveSession, parseDuration } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';
import { intOf } from '../../core/config.js';
import { COORD_MAX, protectNegatives } from '../../core/input-kinds.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { blue } from '../format.js';

export const help = [
  '  space [nodepath] [--children] [--type T] [--region x,y,z,w,h,d] [--max N] [--timeout 10s]   3D ノードの位置・範囲（AABB）と、カメラからの見え方（画面座標・距離・手前で遮るコライダー）',
  '        パスを省くと、現在のシーンの 3D ノード全部。--region は、最小の角 x,y,z と大きさ w,h,d の領域。screen は click_node が押す位置',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

export function parseRegion(s) {
  const v = String(s).split(',').map((x) => (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(x.trim()) ? Number(x) : NaN));
  if (v.length !== 6 || v.some((x) => !Number.isFinite(x)) || v.slice(3).some((x) => x < 0)) throw usage(`--region は x,y,z,w,h,d の 6 つの数値で指定してください（指定: ${JSON.stringify(s)}）`, '例: --region=-5,0,-5,10,3,10（最小の角と、0 以上の大きさ）');
  if (v.some((x) => Math.abs(x) > COORD_MAX)) throw usage(`--region の値は絶対値 ${COORD_MAX} 以下で指定してください（指定: ${JSON.stringify(s)}）`);
  return v;
}

const xyz = (v) => `(${v.join(', ')})`;
const box = (b, from) => (b ? `${xyz(b.min)}〜${xyz(b.max)}${from === 'collision' ? '（当たり判定から）' : ''}` : '取れません');

function viewText(v) {
  if (!v) return '';
  const state = v.behind ? 'カメラの背後' : v.in_view ? '画面内' : v.touches_view ? '中心は画面外（一部は画面に入りうる）' : '画面外';
  return `\n    view ${state}${v.screen ? ` screen=${v.screen.join(',')}${v.viewport ? `（${v.viewport} の中の座標）` : ''}` : ''} 距離=${v.distance} 右${v.turn_deg[0]}° 上${v.turn_deg[1]}°${v.blocked_by ? ` 手前に ${v.blocked_by}` : ''}`;
}

async function space(args) {
  // 負の数で始まる領域（--region -5,…）が、オプションとして読まれないようにする（--region=-5,… に直す。-- の後ろは触らない）
  const prot = protectNegatives(args);
  const { values, positionals: raw } = parse(prot.args, { children: { type: 'boolean' }, type: { type: 'string' }, region: { type: 'string' }, max: { type: 'string', default: '50' }, timeout: { type: 'string', default: '10s' } }, true);
  const positionals = raw.map(prot.restore);
  if (positionals.length > 1) throw usage('godra space [nodepath] [--children] [--type T] [--region x,y,z,w,h,d] [--max N]');
  const [given] = positionals;
  const path = given === '/' ? '/root' : given;
  if (values.type === '') throw usage('--type にはクラス名か class_name を指定してください（空文字列は指定できません）');
  if (path && !values.children && (values.type !== undefined || values.region !== undefined)) throw usage('--type と --region は、パスを指定したときは --children と一緒に使います');
  const ms = parseDuration(values.timeout, '--timeout');
  const p = { ...(path ? { path } : {}), children: !!values.children, max: intOf(values.max, '--max', { min: 1, max: 1000 }), ...(values.type !== undefined ? { type: values.type } : {}), ...(values.region !== undefined ? { region: parseRegion(values.region) } : {}) };
  const r = await ctlRequest(liveSession(target(values)).sock, 'space', { ...p, timeoutMs: ms }, ms + 5000);
  const lines = [];
  if (r.camera) lines.push(`${blue('camera')} ${r.camera.path} pos=${xyz(r.camera.position)} forward=${xyz(r.camera.forward)} ${r.camera.projection}${r.camera.fov ? ` fov=${r.camera.fov}` : ''}${r.camera.size != null ? ` size=${r.camera.size}` : ''}`);
  lines.push(`${blue('bounds')} ${r.root} ${box(r.bounds, r.bounds_from)}`);
  // --max で増やせるのは、該当が --max より多いとき（nodes < total）だけ。走査の上限（5 万ノード）で打ち切ったときは、--max では増やせないので、別の文言にする
  const hint = `${r.nodes.length < r.total ? '（--max で増やせます）' : ''}${r.scan_truncated ? '（走査の上限で打ち切りました）' : ''}`;
  lines.push(`${blue('nodes')} ${r.nodes.length}/${r.total}${hint}`);
  for (const n of r.nodes) lines.push(`  ${n.path} ${n.type}${n.visible ? '' : ' 非表示'} pos=${xyz(n.position)} rot=${xyz(n.rotation_deg)}${n.bounds ? `\n    bounds ${box(n.bounds, n.bounds_from)}` : ''}${viewText(n.view)}`);
  lines.push(...r.notes.map((n) => `note: ${n}`));
  return { data: r, text: lines.join('\n') };
}

export const commands = { space };
