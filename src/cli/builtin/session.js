// セッションの出し入れ: data（隔離ユーザーデータ）・stop・ps。
// 依存の向き: ../args.js・../session-target.js・../format.js・core/。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from '../../core/errors.js';
import { dataHome } from '../../core/paths.js';
import { isAlive, listSessions, reapStale, readSession, stopSession } from '../../core/session.js';
import { blue, duration, emerald } from '../format.js';
import { bytesText, labelText, psRows } from '../../core/fleet.js';
import { parse } from '../args.js';
import { target } from '../session-target.js';

// godra data path | export <dir> : このワークツリーの隔離したユーザーデータ（HOME）を扱う
export async function data(args) {
  const { values, positionals } = parse(args, { force: { type: 'boolean' }, full: { type: 'boolean' } }, true);
  const [sub, dest] = positionals;
  const proj = target(values);
  const home = dataHome(proj.id);
  if (sub === 'path') return { data: { path: home }, text: home };
  if (sub !== 'export' || !dest) throw new GodraError('USAGE', 'godra data path | godra data export <dir> [--force]', { exit: EXIT.USAGE });
  if (!fs.existsSync(home)) throw new GodraError('NO_DATA', 'このワークツリーの隔離データがまだありません', { exit: EXIT.NO_SESSION, hint: '一度 godra start してください（--data shared / <dir> のデータは対象外です）' });
  const out = path.resolve(dest);
  if (fs.existsSync(out)) {
    if (!values.force && fs.readdirSync(out).length > 0) throw new GodraError('EXISTS', `出力先が空ではありません: ${out}`, { exit: EXIT.CONFLICT, hint: '--force で上書きします（中身は消えます）' });
    fs.rmSync(out, { recursive: true, force: true });
  }
  // 既定は軽量版: 作り直せるキャッシュとログ（shader_cache / vulkan / logs）を除く。--full で全部入れる
  const SLIM_SKIP = new Set(['shader_cache', 'vulkan', 'logs']);
  fs.cpSync(home, out, { recursive: true, filter: (src) => !fs.lstatSync(src).isSymbolicLink() && (values.full || !SLIM_SKIP.has(path.basename(src))) });
  const live = readSession(proj.id);
  const note = live && isAlive(live.pid) ? '（起動中のため、書き込み途中のファイルが含まれる可能性があります。止めてから取り出すと確実です）' : '';
  return { data: { path: out }, text: `exported ${out}${values.full ? ' (full)' : ' (キャッシュとログは除外。--full で全部)'}${note ? ` ${note}` : ''}` };
}

export async function stop(args) {
  const { values } = parse(args, { force: { type: 'boolean' }, all: { type: 'boolean' } });
  if (values.all) {
    const rows = listSessions();
    for (const s of rows) await stopSession({ id: s.id, name: s.name, dir: s.project }, s, !!values.force);
    return { data: { stopped: rows.map((s) => s.id) }, text: rows.length ? `stopped ${rows.map((s) => s.id).join(' ')}` : '(no sessions)' };
  }
  const proj = target(values);
  reapStale(proj.id);
  const s = readSession(proj.id);
  if (!s || !isAlive(s.pid)) {
    throw new GodraError('NO_SESSION', `${proj.name} のセッションがありません`, { exit: EXIT.NO_SESSION, hint: 'godra ps' });
  }
  await stopSession(proj, s, !!values.force);
  return { data: { id: proj.id, stopped: true }, text: `stopped ${blue(proj.id)} ${emerald(proj.name)}` };
}

export async function ps(args) {
  const { values } = parse(args, { all: { type: 'boolean' }, label: { type: 'string', multiple: true } });
  const rows = psRows(listSessions(), values.label ?? []);
  const line = (s) => [
    blue(s.id), emerald(s.name.padEnd(24)), s.mode, s.status, duration(s.uptimeMs),
    s.commit ? `${s.branch ?? '(detached)'}@${s.commit}` : '',
    s.cpu === null ? '' : `cpu=${s.cpu}% mem=${bytesText(s.memBytes)}`,
    labelText(s.labels), s.scene ? path.basename(s.scene) : '',
  ].filter(Boolean).join(' ');
  return { data: rows, text: rows.length ? rows.map(line).join('\n') : '(no sessions)' };
}
