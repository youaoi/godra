// スナップショットどうし（または「いま」）の比較。CLI の diff と state --diff が共有する。
import { GodraError, EXIT } from './errors.js';
import { intOf } from './config.js';
import { CURRENT, checkName, dumpCurrent, read } from './snapshots.js';
import { commonScope, diffTrees, flatten, formatDiff } from './treediff.js';

const meta = (name, s) => ({ name, createdAt: s.createdAt, root: s.root, depth: s.depth, nodes: s.count, truncated: !!s.truncated });

// a, b: 保存した名前か 'current'。getSock: 'current' が要るときだけ呼ぶ（起動中のセッションの ctl ソケットを返す）
// cur: 'current' を取るときの上書き { path, depth, max, fields, timeoutMs }（無ければ、もう片方のスナップショットの範囲に合わせる）
export async function compareSnapshots({ id, a, b, getSock, ignore = [], onlyProps = [], cur = {} }) {
  if (a === CURRENT && b === CURRENT) throw new GodraError('USAGE', 'current どうしは比べられません', { exit: EXIT.USAGE, hint: 'godra diff <名前> current' });
  const load = (n) => (n === CURRENT ? null : read(id, checkName(n)));
  const sa = load(a);
  const sb = load(b);
  const ref = sa ?? sb;
  const grab = async () => dumpCurrent(await getSock(), {
    path: cur.path ?? ref.root, depth: cur.depth ?? ref.depth, max: cur.max ?? ref.max ?? 5000, fields: cur.fields ?? ref.fields ?? [], timeoutMs: cur.timeoutMs,
  });
  const A = sa ?? (await grab());
  const B = sb ?? (await grab());
  const scope = commonScope(A, B);
  if (!scope) {
    throw new GodraError('SCOPE', `比べる範囲が重なりません（${A.root} と ${B.root}）`, { exit: EXIT.USAGE, hint: '一方がもう一方の配下になるように、取る範囲（パス）をそろえてください' });
  }
  // fields を絞って取ったものがあれば、その名前だけを比べる（絞っていない側との差を、変化と誤認しない）
  const fieldSets = [A.fields, B.fields].filter((f) => f?.length);
  const common = fieldSets.length ? fieldSets.reduce((x, y) => x.filter((k) => y.includes(k))) : [];
  const only = [...new Set([...onlyProps, ...(onlyProps.length ? [] : common)])];
  const d = diffTrees(flatten(A.tree), flatten(B.tree), { ignore, onlyProps: only, ...scope });
  const notes = [];
  if (A.truncated || B.truncated) notes.push('取得が --max で打ち切られています。削除に見える差分は、打ち切りによる可能性があります');
  return { ...d, a: meta(a, A), b: meta(b, B), scope, notes };
}

// diff と state --diff が共有する、出力と終了コード（差分は検査ではないので、既定は exit 0）
export function finishDiff(r, values) {
  const limit = intOf(values.limit ?? '100', '--limit', { min: 0 });
  const head = `${r.a.name} (${r.a.createdAt ?? ''}) → ${r.b.name} (${r.b.createdAt ?? ''})  範囲: ${r.scope.root}`;
  const text = [head, formatDiff(r, { limit }), ...r.notes.map((n) => `注意: ${n}`)].join('\n');
  const fail = values['fail-on-diff'] && !r.same;
  if (fail) {
    process.exitCode = EXIT.GAME;
    if (!(process.argv.includes('--json') || process.env.GODRA_FORMAT === 'json')) process.stderr.write(`godra: DIFF: 差分があります（追加 ${r.summary.added}、削除 ${r.summary.removed}、変更 ${r.summary.changed}）\n`);
  }
  return { data: { ...r, ...(fail ? { code: 'DIFF' } : {}) }, text };
}

