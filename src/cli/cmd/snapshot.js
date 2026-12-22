// 状態のスナップショットと差分、UI のダンプ（snapshot / diff / ui / why）
import { parse, target, liveSession, parseDuration, short } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';
import { intOf } from '../../core/config.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { checkName, dumpCurrent, exists, list, read, remove, save, savedPath } from '../../core/snapshots.js';
import { compareSnapshots, finishDiff } from '../../core/snapdiff.js';
import { blue, emerald } from '../format.js';

export const help = [
  '  snapshot save <名前> [<path>] [--depth 32] [--max 5000] [--fields a,b] [--force]   いまのノードツリー（既定は /root 全体、プロパティ多め）を保存する',
  '        snapshot ls | rm <名前> | show <名前> [--limit N]   保存先: <state>/snapshots/<セッション id>/<名前>.json（0600）。名前は英数字と . _ - の 64 文字まで',
  '  diff <A> <B> [--ignore <グロブ>]... [--only-props a,b] [--fail-on-diff] [--limit N]   スナップショット（または current）どうしの差分。',
  '        --ignore は position のようなプロパティ名、/root/X:position のようなノードごと、/root/Fx（配下ごと）のどれか。差分があっても exit 0（--fail-on-diff で exit 1、DIFF）',
  '  ui [--all] [--within <path>] [--max N]   いま画面で操作できる Control の一覧（中心の画面座標・大きさ・文字・disabled・focus）。--all で隠れているものや非表示も',
  '  why <path>   その Control がなぜ押せないか（非表示・disabled・mouse_filter・上に重なる Control・画面外・大きさ 0・SubViewport）を日本語で列挙する',
];

const at = (p) => `(${p[0]},${p[1]})`;

function tree(node, indent, lines) {
  const props = Object.entries(node.props ?? {}).map(([k, v]) => `${k}=${short(v)}`).join(' ');
  lines.push(`${'  '.repeat(indent)}${node.path} ${blue(node.type)}${node.class ? ` (${node.class})` : ''}${props ? ` ${props.length > 160 ? `${props.slice(0, 157)}…` : props}` : ''}`);
  for (const c of node.children ?? []) tree(c, indent + 1, lines);
  if (node.child_count) lines.push(`${'  '.repeat(indent + 1)}…${node.child_count} children（--depth の外）`);
}

async function snapshotCmd(args) {
  const { values, positionals } = parse(args, {
    depth: { type: 'string', default: '32' }, max: { type: 'string', default: '5000' }, fields: { type: 'string' },
    force: { type: 'boolean' }, limit: { type: 'string', default: '100' }, timeout: { type: 'string', default: '30s' },
  }, true);
  const [sub, name, nodePath] = positionals;
  if (!['save', 'ls', 'rm', 'show'].includes(sub ?? '')) {
    throw new GodraError('USAGE', 'godra snapshot save <名前> [<path>] | ls | rm <名前> | show <名前>', { exit: EXIT.USAGE });
  }
  const proj = target(values);
  if (sub === 'ls') {
    const rows = list(proj.id);
    return { data: rows, text: rows.length ? rows.map((r) => (r.broken ? `${r.name} (壊れています)` : `${emerald(r.name)} ${r.createdAt} ${r.root} depth=${r.depth} nodes=${r.nodes}${r.truncated ? ' (打ち切り)' : ''}`)).join('\n') : '(スナップショットはありません)' };
  }
  if (!name) throw new GodraError('USAGE', `godra snapshot ${sub} <名前>`, { exit: EXIT.USAGE });
  checkName(name);
  if (sub === 'rm') { remove(proj.id, name); return { data: { name, removed: true }, text: `removed ${name}` }; }
  if (sub === 'show') {
    const s = read(proj.id, name);
    const lines = [`${emerald(name)} ${s.createdAt} ${s.root} depth=${s.depth} nodes=${s.count}${s.truncated ? ' (打ち切り)' : ''}${s.scene ? ` ${s.scene}` : ''}`];
    tree(s.tree, 0, lines);
    const limit = intOf(values.limit, '--limit', { min: 0 });
    return { data: s, text: (limit > 0 && lines.length > limit ? [...lines.slice(0, limit), `…あと ${lines.length - limit} 行（--limit 0 で全部）`] : lines).join('\n') };
  }
  // save
  if (exists(proj.id, name) && !values.force) {
    throw new GodraError('EXISTS', `スナップショット ${name} は既にあります`, { exit: EXIT.CONFLICT, hint: '--force で上書きします' });
  }
  const s = liveSession(proj);
  const ms = parseDuration(values.timeout, '--timeout');
  const snap = await dumpCurrent(s.sock, {
    path: nodePath === '/' ? '/root' : nodePath, depth: intOf(values.depth, '--depth', { min: 0, max: 128 }), max: intOf(values.max, '--max', { min: 1, max: 100_000 }),
    fields: values.fields ? values.fields.split(',').map((x) => x.trim()).filter(Boolean) : [], timeoutMs: ms,
  });
  snap.name = name;
  snap.session = { id: proj.id, name: proj.name };
  const file = save(proj.id, name, snap, { force: values.force });
  return { data: { name, path: file, root: snap.root, depth: snap.depth, nodes: snap.count, truncated: snap.truncated }, text: `saved ${emerald(name)} ${snap.root} nodes=${snap.count}${snap.truncated ? '（--max で打ち切りました。--max を増やせます）' : ''}\n${savedPath(proj.id, name)}` };
}

async function diffCmd(args) {
  const { values, positionals } = parse(args, {
    ignore: { type: 'string', multiple: true }, 'only-props': { type: 'string' }, 'fail-on-diff': { type: 'boolean' },
    limit: { type: 'string', default: '100' }, timeout: { type: 'string', default: '30s' },
  }, true);
  const [a, b] = positionals;
  if (!a || !b || positionals.length > 2) throw new GodraError('USAGE', 'godra diff <A> <B>（A / B は保存した名前か current）', { exit: EXIT.USAGE });
  const proj = target(values);
  const r = await compareSnapshots({
    id: proj.id, a, b, getSock: () => liveSession(proj).sock, ignore: values.ignore ?? [],
    onlyProps: values['only-props'] ? values['only-props'].split(',').map((x) => x.trim()).filter(Boolean) : [],
    cur: { timeoutMs: parseDuration(values.timeout, '--timeout') },
  });
  return finishDiff(r, values);
}

const flag = (r) => [
  r.disabled ? 'disabled' : null, r.focus ? 'focus' : null, r.in_subviewport ? 'SubViewport内' : null, r.in_window ? `Window内${r.window_origin ? `(原点 ${at(r.window_origin)})` : ''}` : null,
  !r.visible ? '非表示' : null, r.visible && !r.onscreen ? '画面外' : null, r.mouse_filter === 'ignore' ? 'mouse=IGNORE' : null,
  r.blocked_by ? `隠れ:${r.blocked_by}` : null, r.clipped_by ? `clip:${r.clipped_by}` : null,
].filter(Boolean).join(' ');

async function uiCmd(args) {
  const { values } = parse(args, {
    all: { type: 'boolean' }, within: { type: 'string' }, max: { type: 'string', default: '200' }, timeout: { type: 'string', default: '10s' },
  });
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'ui_list', { all: !!values.all, within: values.within, max: intOf(values.max, '--max', { min: 1, max: 10000 }), timeoutMs: ms }, ms + 5000);
  const lines = [`画面 ${r.viewport[0]}x${r.viewport[1]}（座標は画面座標。click と同じ） 操作できる Control ${values.all ? `${r.listed}/${r.total}` : r.listed} 件`];
  for (const c of r.controls) {
    const label = [c.text ? JSON.stringify(c.text) : '', c.placeholder ? `placeholder=${JSON.stringify(c.placeholder)}` : '', c.tooltip ? `tooltip=${JSON.stringify(c.tooltip)}` : '', c.value !== undefined && c.value !== null && !Array.isArray(c.value) ? `value=${c.value}` : ''].filter(Boolean).join(' ');
    lines.push(`${c.path} ${blue(c.type)} ${label} 中心${at(c.center)} ${c.size[0]}x${c.size[1]} ${flag(c)}`.replace(/ +/g, ' ').trimEnd());
  }
  if (r.truncated) lines.push('…まだあります（--max）');
  if (!values.all && (r.hidden || r.inactive)) {
    lines.push(`（隠れている ${r.hidden} 件・非表示/画面外/無効な入力 ${r.inactive} 件は --all で表示）`);
    for (const b of r.blocked_by) lines.push(`  ${b.path} が ${b.count} 件の入力を止めています`);
  }
  return { data: r, text: lines.join('\n') };
}

async function whyCmd(args) {
  const { values, positionals } = parse(args, { timeout: { type: 'string', default: '10s' } }, true);
  if (!positionals[0]) throw new GodraError('USAGE', 'godra why <ノードのパス>', { exit: EXIT.USAGE });
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'ui_why', { path: positionals[0], timeoutMs: ms }, ms + 5000);
  const lines = [`${r.path} ${blue(r.type)}: ${r.clickable ? '押せるはずです（押せない理由は見つかりませんでした）' : '押せません'}`];
  for (const x of r.reasons) lines.push(`  ${x.level === 'info' ? '・' : '✗'} [${x.code}] ${x.message}`);
  return { data: r, text: lines.join('\n') };
}

export const commands = { snapshot: snapshotCmd, diff: diffCmd, ui: uiCmd, why: whyCmd };
