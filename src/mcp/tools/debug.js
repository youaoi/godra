import { str, num, bool, f, pos, allowExec } from '../helpers.js';

const list = (description) => ({ type: 'array', items: 'string', description });
const timeout = str('次の行に届くのを待つ時間（例 5s）');
const stepTool = (cmd, what) => ({ description: `止まっているゲームを、${what}。止まった場所を返す`, props: { timeout }, argv: (a) => [cmd, ...(a.timeout ? [f('timeout', a.timeout)] : [])] });

export const tools = {
  godra_debug_start: {
    description: 'デバッガをつないで Godot を起動する（ブレークポイント・ステップ実行・エラー時の停止に必要。動いているゲームには後から足せないので restart する）',
    props: { breakpoints: list('止める場所（res://x.gd:行）'), breakOnError: bool('スクリプトエラーで止めて、状態を保存する（godra_crashes で読む）'), scene: str('res://… のシーン'), frozen: bool('凍結して起動'), restart: bool('起動中なら再起動') },
    argv: (a) => ['debug', 'start', ...(a.breakpoints ?? []).map((b) => f('break', b)), ...(a.breakOnError ? ['--break-on-error'] : []), ...(a.scene ? [f('scene', a.scene)] : []), ...(a.frozen ? ['--frozen'] : []), ...(a.restart ? ['--restart'] : []), ...(allowExec() ? [] : ['--no-exec'])],
  },
  godra_break: {
    description: 'ブレークポイントを置く・外す・一覧する。引数なしは一覧。godra_debug_start で起動したセッションだけ',
    props: { at: list('止める場所（res://x.gd:行）'), clear: bool('at を外す（at が無ければ全部）'), onError: bool('スクリプトエラーで止める（false で解除）'), wait: str('止まるまで待つ時間（例 10s）') },
    argv: (a) => {
      const o = [...(a.clear ? ['--clear'] : []), ...(a.onError === undefined ? [] : [a.onError ? '--on-error' : '--no-on-error']), ...(a.wait ? [f('wait', a.wait)] : [])];
      return ['break', ...(o.length || a.at?.length ? o : ['--list']), ...(a.at ?? []).map(pos)];
    },
  },
  godra_locals: {
    perm: 'read',
    description: '止まった位置のスタックと変数（ローカル・メンバー）を返す',
    props: { frame: num('スタックの段（0 が止まった関数）'), globals: bool('グローバルも含める') },
    argv: (a) => ['locals', ...(a.frame !== undefined ? [f('frame', a.frame)] : []), ...(a.globals ? ['--globals'] : [])],
  },
  godra_continue: {
    description: '止まっているゲームを再開する。wait を付けると、次に止まるまで待つ',
    props: { wait: str('次に止まるまで待つ時間（例 10s）') },
    argv: (a) => ['continue', ...(a.wait ? [f('wait', a.wait)] : [])],
  },
  godra_stepover: stepTool('stepover', '1 行進める（呼び出した関数には入らない）'),
  godra_stepin: stepTool('stepin', '1 行進める（呼び出した関数に入る）'),
  godra_stepout: stepTool('stepout', 'いまの関数を抜けるまで進める'),
  godra_reload: {
    gated: true,
    description: '再起動せずに、変わったスクリプト・シーン・リソースを差し替える（スクリプトは任意コード）。できない範囲は docs/features/debug.md',
    props: { paths: list('res://… （省略時は、変わったもの全部）'), restartScene: bool('現在のシーンを作り直す（状態は消える）') },
    argv: (a) => ['reload', ...(a.restartScene ? ['--restart-scene'] : []), ...(a.paths ?? []).map(pos)],
  },
};
