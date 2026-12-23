import { str, num, bool, f, pos } from '../helpers.js';
import { uiText } from '../../core/uitext.js';

const strs = (description) => ({ type: 'array', items: { type: 'string' }, description });

export const tools = {
  godra_snapshot: {
    description: '状態のスナップショット。save: いまのノードツリー（既定は /root 全体、プロパティ多め）を名前をつけて保存 / ls: 一覧 / rm: 削除 / show: 内容',
    props: {
      action: { type: 'string', enum: ['save', 'ls', 'rm', 'show'], description: 'save | ls | rm | show' },
      name: str('スナップショットの名前（英数字で始まり、英数字と . _ - の 64 文字まで。current は使えません）'),
      path: str('save の範囲（ノードのパス。既定は /root）'),
      depth: num('save の深さ（既定 32）'),
      max: num('save の最大ノード数（既定 5000）'),
      fields: str('save で保存するプロパティ名（カンマ区切り。省略時は多めの既定）'),
      force: bool('save で、同じ名前を上書きする'),
    },
    required: ['action'],
    argv: (a) => ['snapshot', pos(a.action), ...(a.name ? [pos(a.name)] : []), ...(a.path ? [pos(a.path)] : []),
      ...(a.depth !== undefined ? [f('depth', a.depth)] : []), ...(a.max !== undefined ? [f('max', a.max)] : []), ...(a.fields ? [f('fields', a.fields)] : []), ...(a.force ? ['--force'] : [])],
  },
  godra_diff: {
    description: 'スナップショットどうし（または current = いまの状態）の差分。追加・削除されたノードと、プロパティの変化（前 → 後）。差分があっても失敗にはしない（failOnDiff で失敗）',
    props: {
      a: str('比べる元（保存した名前か current）'),
      b: str('比べる先（保存した名前か current）'),
      ignore: strs('除くもの。position のようなプロパティ名（グロブ可）、/root/X:position のようなノードごと、/root/Fx（そのノードと配下ごと）'),
      onlyProps: str('比べるプロパティ名（カンマ区切り、グロブ可）'),
      failOnDiff: bool('差分があれば失敗（exit 1、DIFF）にする'),
      limit: num('text の最大行数（既定 100、0 で無制限）'),
    },
    required: ['a', 'b'],
    argv: (a) => ['diff', pos(a.a), pos(a.b), ...(a.ignore ?? []).map((x) => f('ignore', x)), ...(a.onlyProps ? [f('only-props', a.onlyProps)] : []), ...(a.failOnDiff ? ['--fail-on-diff'] : []), ...(a.limit !== undefined ? [f('limit', a.limit)] : [])],
  },
  godra_ui: {
    description: 'いま画面に見えている、操作できる Control の一覧（パス・型・表示テキスト・画面座標の中心と大きさ・disabled・focus）。上に重なって入力を止めているノードは blocked_by（all で表示）',
    props: { all: bool('隠れているもの・非表示・画面外・mouse_filter=IGNORE も含める'), within: str('このノードの配下だけ'), max: num('最大件数（既定 200）'), format: { type: 'string', enum: ['full', 'compact'], description: 'full（既定）: JSON / compact: 1 行 1 Control の要約（短い。output とは一緒に使えません）' } },
    check: (a) => (a.format === 'compact' && a.output !== undefined && a.output !== 'full' ? 'format: "compact" は、output と一緒に使えません' : null),
    argv: (a) => ['ui', ...(a.all ? ['--all'] : []), ...(a.within ? [f('within', a.within)] : []), ...(a.max !== undefined ? [f('max', a.max)] : [])],
    present: (result, a) => (a.format === 'compact' ? uiText(result, !!a.all) : result),
  },
  godra_why: {
    description: 'この Control がなぜ押せないか（非表示・親が非表示・disabled・mouse_filter=IGNORE・上に重なる Control・画面外・大きさ 0・SubViewport の中）を、理由の一覧で返す',
    props: { path: str('ノードのパス（例 /root/Main/PlayButton）') },
    required: ['path'],
    argv: (a) => ['why', pos(a.path)],
  },
};
