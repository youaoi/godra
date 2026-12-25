// 管理系: gui（貸出の一覧と延長）・doctor・clean・config・mcp。
// 依存の向き: ../args.js・../session-target.js・../format.js・../maint.js・core/。
import path from 'node:path';
import { EXIT, GodraError } from '../../core/errors.js';
import { stateDir } from '../../core/paths.js';
import { amber, duration, emerald } from '../format.js';
import { currentLeases, extend as extendLease, maxGui, queueList } from '../../core/gui.js';
import { parseDuration as parseDur } from '../../core/time.js';
import { SETTINGS, resolveSetting, activeProfile, projectConfig } from '../../core/config.js';
import { clean as cleanCmd, doctor as doctorCmd } from '../maint.js';
import { parse } from '../args.js';
import { target } from '../session-target.js';

export async function gui(args) {
  // --json や -s が前にあっても、サブコマンド（ls / extend）を取り出せるように読む
  const first = parse(args, {}, true);
  const sub = first.positionals[0];
  const rest = args.filter((a, i) => !(a === sub && i === args.indexOf(sub)));
  if (sub === 'ls') {
    const leases = currentLeases();
    const q = queueList();
    const lines = [];
    if (!leases.length) lines.push('(GUI は空いています)');
    for (const l of leases) {
      const elapsed = Date.now() - l.startedAt;
      lines.push(`${emerald(l.name)} ${l.scenario ? `'${l.scenario}'` : '(シナリオ名なし)'} 経過 ${duration(elapsed)}／想定 ${duration(l.expectedMs)}／奪えるのは ${duration(l.stealableAt - l.startedAt)} 以降（${l.stealableAt > Date.now() ? `あと ${duration(l.stealableAt - Date.now())}` : amber('奪える')}）`);
    }
    for (const w of q) lines.push(`待ち: ${w.name}（${duration(Date.now() - w.since)}）`);
    return { data: { lease: leases[0] ?? null, leases, max: maxGui(), queue: q }, text: lines.join('\n') };
  }
  if (sub === 'extend') {
    const { values, positionals } = parse(rest, {}, true);
    if (!positionals[0]) throw new GodraError('USAGE', 'gui extend <時間>', { exit: EXIT.USAGE });
    const proj = target(values);
    const l = extendLease(proj.id, parseDur(positionals[0], '時間'));
    return { data: l, text: `想定 ${duration(l.expectedMs)}、奪えるのは ${duration(l.stealableAt - l.startedAt)} 以降` };
  }
  throw new GodraError('USAGE', 'gui は ls | extend <時間> です', { exit: EXIT.USAGE });
}

export async function doctor(args) {
  parse(args, {});
  const r = doctorCmd();
  if (!r.ok) {
    process.stdout.write(`${r.text}\n`);
    throw new GodraError('DOCTOR_FAILED', '問題が見つかりました', { exit: EXIT.GAME });
  }
  return r;
}

export async function clean(args) {
  const { values } = parse(args, { all: { type: 'boolean' } });
  return cleanCmd({ all: !!values.all });
}

export async function config(args) {
  parse(args, {});
  const project = projectConfig();
  const profile = activeProfile(project);
  const rows = Object.entries(SETTINGS).map(([key, d]) => {
    const r = resolveSetting(key);
    return { key, env: d.env, value: r.value, default: d.default, doc: d.doc, source: r.source, ...(r.detail ? { detail: r.detail } : {}), ...(r.ignored ? { ignored: r.ignored } : {}) };
  });
  const from = (r) => ({ env: `環境変数 ${r.env}`, profile: `プロファイル ${r.detail}`, 'godra.toml': `godra.toml ${r.detail}`, 'config.json': 'config.json', default: '' }[r.source]);
  const line = (r) => `${r.key.padEnd(22)} ${String(r.value === '' ? '-' : r.value).padEnd(10)} ${r.value === r.default ? '(既定)' : amber('(変更済み)')}  ${r.env}${from(r) ? `  ← ${from(r)}` : ''}${r.ignored ? `  ${amber(`（godra.toml の ${JSON.stringify(r.ignored[0])} は無視）`)}` : ''}\n    ${r.doc}`;
  const head = [profile ? `profile: ${profile}` : '', project.file ? `godra.toml: ${project.file}` : ''].filter(Boolean);
  return {
    data: rows,
    text: `${head.length ? `${head.join('\n')}\n\n` : ''}${rows.map(line).join('\n')}\n\n優先順位: フラグ > 環境変数 > プロファイル > godra.toml > ${path.join(stateDir(), 'config.json')} > 既定値`,
  };
}

export async function mcp(args) {
  parse(args, {});
  const { serve } = await import('../../mcp/server.js');
  await serve();
  return {};
}
