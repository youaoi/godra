import { str, num, bool, f, pos } from '../helpers.js';

// code（GDScript の式）は任意コードの評価なので、props 側で gated にする。node 形式は式を評価しないので、常に使える。
export const tools = {
  godra_expect: {
    description: '表明（assert）。code で GDScript の式が真であることを、または node でノードの状態（存在・表示・プロパティ・text・グループの数）を検査する。偽なら ASSERT_FAILED のエラー。timeout / frames を付けると、満たされるまで待つ（凍結中は step で進める）',
    props: {
      code: { ...str('真であるべき GDScript の式（exec と同じ扱い）'), gated: true },
      node: str('検査するノードのパス（例 /root/Main/Label）。count と group のときは、数える範囲（省略で /root）'),
      exists: bool('ノードが存在する'),
      missing: bool('ノードが存在しない'),
      visible: bool('ノードが表示されている（親を含めて）'),
      hidden: bool('ノードが表示されていない'),
      prop: str('検査するプロパティ名（eq と一緒に）'),
      eq: str('prop の期待値（数値・true/false・"x,y"・JSON・文字列）'),
      approx: str('prop が数値のときの許容差（例 0.01）'),
      text: str('text プロパティの期待値（完全一致）'),
      count: num('group のノード数の期待値'),
      group: str('数えるグループ名（count と一緒に）'),
      timeout: str('満たされるまで待つ上限（例 5s）'),
      frames: num('満たされるまで待つ上限のフレーム数'),
      message: str('失敗時に添える説明'),
    },
    argv: (a) => [
      'expect',
      ...(a.exists ? ['--exists'] : []), ...(a.missing ? ['--missing'] : []), ...(a.visible ? ['--visible'] : []), ...(a.hidden ? ['--hidden'] : []),
      ...(a.prop !== undefined ? [f('prop', a.prop)] : []), ...(a.eq !== undefined ? [f('eq', a.eq)] : []), ...(a.approx ? [f('approx', a.approx)] : []),
      ...(a.text !== undefined ? [f('text', a.text)] : []), ...(a.count !== undefined ? [f('count', a.count)] : []), ...(a.group ? [f('group', a.group)] : []),
      ...(a.timeout ? [f('timeout', a.timeout)] : []), ...(a.frames !== undefined ? [f('frames', a.frames)] : []), ...(a.message ? [f('message', a.message)] : []),
      ...(a.code !== undefined ? [pos(a.code)] : a.node !== undefined ? [pos('node'), pos(a.node)] : a.count !== undefined || a.group ? [pos('node')] : []),
    ],
  },
};
