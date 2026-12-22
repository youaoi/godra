import { str, bool, f, pos, allowExec } from '../helpers.js';

const strs = (description) => ({ type: 'array', items: 'string', description });
const noExec = () => (allowExec() ? [] : ['--no-exec']);

export const tools = {
  godra_sessions: {
    description: '起動中のセッションの一覧（ブランチ・コミット・起動からの時間・CPU・メモリ・ラベル）。label で絞れる',
    props: { label: strs('絞り込み。"キー=値" か "キー"（複数はすべて満たすもの）') },
    argv: (a) => ['ps', ...(a.label ?? []).map((l) => f('label', l))],
  },
  godra_label: {
    description: 'このワークツリーのセッションのラベルを付ける・外す・表示する（引数なしで表示）',
    props: { set: strs('"キー=値" の配列'), remove: strs('外すキー') },
    argv: (a) => ['label', ...(a.remove ?? []).map((k) => f('rm', k)), ...(a.set ?? []).map(pos)],
  },
  godra_limits: { description: '同時セッション・CPU・メモリ・GUI の上限と、使用量・待ち行列', props: {}, argv: () => ['limits'] },
  godra_worktree_new: {
    description: 'git worktree add → .godot/ の複製 → godra start を一括で行う（新しい worktree で Godot を動かす）',
    props: { branch: str('ブランチ名（無ければ作る）'), base: str('新しいブランチの起点（既定 HEAD）'), path: str('作る場所（既定はリポジトリの隣の <名前>-worktrees/<branch>）'), noStart: bool('起動しない（worktree とキャッシュだけ用意する）'), noShareCache: bool('.godot/ を複製しない'), label: strs('"キー=値" の配列') },
    required: ['branch'],
    argv: (a) => ['worktree', 'new', ...(a.base ? [f('base', a.base)] : []), ...(a.path ? [f('path', a.path)] : []), ...(a.noStart ? ['--no-start'] : []), ...(a.noShareCache ? ['--no-share-cache'] : []), ...(a.label ?? []).map((l) => f('label', l)), ...noExec(), pos(a.branch)],
  },
  godra_worktree_rm: {
    gated: true,
    description: 'worktree のセッションを止めて worktree を消す（破壊的）。未コミットの変更があるときは force が無いと断る。ブランチは残す',
    props: { target: str('ブランチ名か worktree のパス'), force: bool('未コミットの変更ごと消す（取り戻せない）') },
    required: ['target'],
    argv: (a) => ['worktree', 'rm', ...(a.force ? ['--force'] : []), pos(a.target)],
  },
};
