import { str, num, bool, f, pos, allowExec } from '../helpers.js';

const dims = {
  sizes: str('画面の大きさ（例 390x844,1024x768）'),
  locales: str('ロケール（例 ja,en）'),
  themes: str('テーマ（default か res://…tres。カンマ区切り）'),
  safeArea: str('セーフエリアの余白 上,右,下,左（ピクセル）'),
};
const dimArgs = (a) => [...(a.sizes ? [f('sizes', a.sizes)] : []), ...(a.locales ? [f('locales', a.locales)] : []), ...(a.themes ? [f('themes', a.themes)] : []), ...(a.safeArea ? [f('safe-area', a.safeArea)] : [])];
const noExec = () => (allowExec() ? [] : ['--no-exec']);

export const tools = {
  godra_crop: {
    description: 'ノードの矩形で画面を切り抜いて撮る（--gui のセッションのみ）。画像を返す',
    props: { node: str('ノードのパス（Control か、get_rect を持つ Node2D）'), pad: num('周りに足すピクセル') },
    required: ['node'],
    image: true,
    argv: (a, tmp) => ['crop', f('o', tmp), ...(a.pad !== undefined ? [f('pad', a.pad)] : []), pos(a.node)],
  },
  godra_annotate: {
    description: '画面に、操作できる Control の矩形と名前を重ねて撮る（--gui のセッションのみ）。画像を返す。wireframe を指定すると SVG を書き出す（headless でも可）',
    props: { all: bool('隠れた Control も含める'), allNodes: bool('描画されるノード全部'), noLabel: bool('名前を描かない'), wireframe: str('SVG の出力先（画像は返さない）') },
    image: true,
    textOnly: (a) => !!a.wireframe, // SVG を書くだけ。画像として添えず、path もそのまま返す
    argv: (a, tmp) => ['annotate', ...(a.wireframe ? [f('wireframe', a.wireframe)] : [f('o', tmp)]), ...(a.all ? ['--all'] : []), ...(a.allNodes ? ['--all-nodes'] : []), ...(a.noLabel ? ['--no-label'] : [])],
  },
  godra_color: {
    description: '画面の色を調べる（--gui）。target が x,y ならその点の色、ノードのパスなら矩形の平均色と最多の色',
    props: { target: str('"x,y"（ビューポート座標）か、ノードのパス'), pixel: bool('x,y を画像のピクセル座標として扱う') },
    required: ['target'],
    argv: (a) => ['color', ...(a.pixel ? ['--pixel'] : []), pos(a.target)],
  },
  godra_film: {
    description: '連番撮影して GIF / MP4 / 連番 PNG にする（--gui）。frames（枚数）か steps（進めるフレーム数の列 "1,1,5"）を指定',
    props: { out: str('出力先（.gif / .mp4 / 拡張子なしのフォルダ）'), frames: num('撮る枚数'), interval: str('撮る間隔（例 6f, 200ms）'), steps: str('step の列（例 "1,1,5"）'), node: str('このノードの矩形だけ'), maxWidth: num('横幅の上限') },
    required: ['out'],
    argv: (a) => ['film', f('o', a.out), ...(a.frames !== undefined ? [f('frames', a.frames)] : []), ...(a.interval ? [f('interval', a.interval)] : []), ...(a.node ? [f('node', a.node)] : []), ...(a.maxWidth !== undefined ? [f('max-width', a.maxWidth)] : []), ...(a.steps ? [pos(a.steps)] : [])],
  },
  godra_matrix: {
    description: '大きさ・ロケール・テーマの組み合わせで画面を撮って、フォルダに書き出す（--gui）。終わったら元に戻す',
    props: { out: str('出力フォルダ'), ...dims },
    required: ['out'],
    argv: (a) => ['matrix', f('o', a.out), ...dimArgs(a)],
  },
  godra_textcheck: {
    description: '文字の切れ・画面や親からのはみ出し・兄弟との重なりを調べる（headless でも可）。sizes / locales / themes で組み合わせごとに調べられる',
    props: { within: str('このノードの中だけ'), ...dims, strict: bool('ボタンに重ねた Label も overlap に数える'), failOnIssue: bool('問題があればエラーにする') },
    argv: (a) => ['textcheck', ...(a.within ? [f('within', a.within)] : []), ...dimArgs(a), ...(a.strict ? ['--strict'] : []), ...(a.failOnIssue ? ['--fail-on-issue'] : [])],
  },
  godra_demo: {
    description: 'シナリオを再生しながら撮って、GIF / MP4 / 連番 PNG にする。exec 系の step は GODRA_MCP_ALLOW_EXEC=1 のときだけ',
    props: { file: str('シナリオ JSON'), out: str('出力先（.gif / .mp4 / フォルダ）'), every: num('何フレームごとに撮るか（既定 6）'), maxWidth: num('横幅の上限') },
    required: ['file', 'out'],
    argv: (a) => ['demo', f('o', a.out), ...(a.every !== undefined ? [f('every', a.every)] : []), ...(a.maxWidth !== undefined ? [f('max-width', a.maxWidth)] : []), ...noExec(), pos(a.file)],
  },
  godra_store: {
    description: 'ストア用スクリーンショット: シナリオを言語×大きさごとに再生して、shot の step の画面をフォルダに書き出す。exec 系の step は GODRA_MCP_ALLOW_EXEC=1 のときだけ',
    props: { file: str('シナリオ JSON（start が必要）'), out: str('出力フォルダ'), ...dims },
    required: ['file', 'out'],
    argv: (a) => ['store', f('o', a.out), ...dimArgs(a), ...noExec(), pos(a.file)],
  },
};
