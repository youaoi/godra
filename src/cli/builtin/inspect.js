// ゲームの状態を読む: state・find・exec。
// 依存の向き: ../args.js・../session-target.js・../format.js・core/（ctl・snapdiff・config）。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from '../../core/errors.js';
import { ctlRequest } from '../../core/ctl.js';
import { blue, emerald } from '../format.js';
import { intOf } from '../../core/config.js';
import { compareSnapshots, finishDiff } from '../../core/snapdiff.js';
import { clip, parse, parseDuration, short } from '../args.js';
import { liveSession, target } from '../session-target.js';

const propsLine = (props) => Object.entries(props ?? {}).map(([k, v]) => `${k}=${short(v)}`).join(' ');

function flatten(info, indent, lines) {
  lines.push(`${'  '.repeat(indent)}${info.path} ${blue(info.type)}${info.class ? ` (${info.class})` : ''} ${propsLine(info.props)}`.trimEnd());
  for (const c of info.children ?? []) flatten(c, indent + 1, lines);
  if (info.child_count) lines.push(`${'  '.repeat(indent + 1)}…${info.child_count} children (--depth)`);
}

export async function state(args) {
  const { values, positionals } = parse(args, {
    group: { type: 'string' }, fields: { type: 'string' }, depth: { type: 'string', default: '1' },
    max: { type: 'string', default: '40' }, timeout: { type: 'string', default: '10s' },
    diff: { type: 'string' }, ignore: { type: 'string', multiple: true }, 'only-props': { type: 'string' }, 'fail-on-diff': { type: 'boolean' }, limit: { type: 'string', default: '100' },
  }, true);
  const proj = target(values);
  const s = liveSession(proj);
  if (values.diff !== undefined) {
    // 保存したスナップショットと、いまの状態の差分（範囲と深さは、明示しなければスナップショットに合わせる）
    const given = args.filter((a) => a.startsWith('--depth') || a.startsWith('--max') || a.startsWith('--fields'));
    const r = await compareSnapshots({
      id: proj.id, a: values.diff, b: 'current', getSock: () => s.sock, ignore: values.ignore ?? [],
      onlyProps: values['only-props'] ? values['only-props'].split(',').map((x) => x.trim()).filter(Boolean) : [],
      cur: {
        path: positionals[0] === '/' ? '/root' : positionals[0],
        depth: given.some((a) => a.startsWith('--depth')) ? intOf(values.depth, '--depth', { min: 0, max: 128 }) : undefined,
        max: given.some((a) => a.startsWith('--max')) ? intOf(values.max, '--max', { min: 1, max: 100_000 }) : undefined,
        fields: values.fields ? values.fields.split(',') : undefined,
        timeoutMs: parseDuration(values.timeout, '--timeout'),
      },
    });
    return finishDiff(r, values);
  }
  const r = await ctlRequest(s.sock, 'state', {
    path: positionals[0] === '/' ? '/root' : positionals[0], group: values.group, fields: values.fields ? values.fields.split(',') : [],
    depth: intOf(values.depth, '--depth', { min: 0, max: 64 }), max: intOf(values.max, '--max', { min: 1, max: 10000 }), timeoutMs: parseDuration(values.timeout, '--timeout'),
  }, parseDuration(values.timeout, '--timeout') + 5000);
  if (positionals[0] === undefined && !values.group) await addProjectState(s, r, values);
  const scene = r.scene ? path.basename(r.scene) : '(no scene)';
  const lines = [`${emerald(scene)} f=${r.frames} t=${r.time.toFixed(2)}s ${r.paused ? 'frozen' : 'running'} nodes=${r.nodes}`];
  if (r.node) flatten(r.node, 0, lines);
  for (const w of r.watched ?? r.group ?? []) lines.push(`${w.path} ${blue(w.type)} ${propsLine(w.state)}`.trimEnd());
  for (const [name, v] of Object.entries(r.plugins ?? {})) lines.push(`plugin ${blue(name)} ${short(v)}`);
  return { data: r, text: clip(lines).join('\n') };
}

// 全体の state には、watch グループの外の _godra_state() を持つノードと、プラグインの状態も足す（bridge/ext/plugin.gd）。
// 取れなくても（古いセッションなど）、state は止めない
async function addProjectState(s, r, values) {
  const ms = parseDuration(values.timeout, '--timeout');
  const max = intOf(values.max, '--max', { min: 1, max: 10000 });
  let extra;
  try {
    extra = await ctlRequest(s.sock, 'dx_state', { max, timeoutMs: ms }, ms + 5000);
  } catch (e) {
    if (e.code !== 'UNKNOWN_CMD') r.warnings = [`プロジェクトの状態を取れませんでした: ${e.message}`];
    return;
  }
  const seen = new Set((r.watched ?? []).map((w) => w.path));
  const more = extra.nodes.filter((n) => !seen.has(n.path)).slice(0, Math.max(0, max - seen.size));
  if (more.length) r.watched = [...(r.watched ?? []), ...more];
  if (Object.keys(extra.plugins).length) r.plugins = extra.plugins;
}

export async function find(args) {
  const { values, positionals } = parse(args, {
    type: { type: 'string' }, max: { type: 'string', default: '20' }, timeout: { type: 'string', default: '10s' },
  }, true);
  const proj = target(values);
  const s = liveSession(proj);
  const r = await ctlRequest(s.sock, 'find', {
    pattern: positionals[0] ?? '', type: values.type ?? '', max: intOf(values.max, '--max', { min: 1, max: 10000 }), timeoutMs: parseDuration(values.timeout, '--timeout'),
  }, parseDuration(values.timeout, '--timeout') + 5000);
  const lines = r.matches.map((m) => `${m.path} ${blue(m.type)}`);
  if (r.total > r.matches.length) lines.push(`…+${r.total - r.matches.length} more (--max)`);
  return { data: r, text: lines.length ? lines.join('\n') : '(no match)' };
}

export async function exec(args) {
  const { values, positionals } = parse(args, { file: { type: 'string', short: 'f' }, timeout: { type: 'string', default: '10s' } }, true);
  let code = positionals[0];
  if (values.file) code = values.file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(values.file, 'utf8');
  else if (code === '-') code = fs.readFileSync(0, 'utf8');
  if (!code?.trim()) throw new GodraError('USAGE', '実行する式がありません', { exit: EXIT.USAGE, hint: "godra exec '<式>' | -f file.gd | -" });
  const proj = target(values);
  const s = liveSession(proj);
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'exec', { code, timeoutMs: ms }, ms + 8000);
  return { data: r, text: r.value === null || r.value === undefined ? 'null' : short(r.value) };
}
