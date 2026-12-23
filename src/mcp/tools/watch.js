import { str, num, bool, f, pos } from '../helpers.js';

const strs = (description) => ({ type: 'array', items: { type: 'string' }, description });
const action = (values, description) => ({ type: 'string', enum: values, description });

export const tools = {
  godra_watch: {
    description: 'プロパティの監視（読み取り専用）。add: 始める / list: 一覧と現在値 / log: 変化の記録（tick・frame・時刻・旧値・新値）/ stop: やめる / clear: 記録を消す',
    props: {
      action: action(['add', 'list', 'log', 'stop', 'clear'], 'add | list | log | stop | clear'),
      targets: strs('<ノードの絶対パス>.<プロパティ>（例 /root/Main/Player.hp）。add と stop で使う（stop は省略で全部）'),
      limit: num('log の最大件数（新しい方から。既定 100、0 で全部）'),
    },
    required: ['action'],
    argv: (a) => ['watch', ...(a.action === 'add' ? [] : [`--${a.action}`]), ...(a.limit !== undefined ? [f('limit', a.limit)] : []), ...(a.targets ?? []).map(pos)],
    gated: false,
  },
  godra_signals: {
    description: 'シグナルの記録（読み取り専用）。on: ノードのシグナルの記録を始める / log: どのシグナルが、いつ（tick・frame）、どの引数で発火したか / list / stop / clear',
    props: {
      action: action(['on', 'log', 'list', 'stop', 'clear'], 'on | log | list | stop | clear'),
      node: str('ノードの絶対パス（on では必須。stop は省略で全部）'),
      only: strs('on で記録するシグナル名（省略時は、そのノードの全部）'),
      limit: num('log の最大件数（新しい方から。既定 100、0 で全部）'),
    },
    required: ['action'],
    argv: (a) => ['signals', ...(a.action === 'on' ? [] : [`--${a.action}`]), ...(a.node ? [f('on', a.node)] : []),
      ...(a.only ?? []).map((x) => f('only', x)), ...(a.limit !== undefined ? [f('limit', a.limit)] : [])],
    gated: false,
  },
  godra_focus: {
    description: 'フォーカスのあるノード、マウスの下のノード、入力を止めているノード（モーダルなポップアップ、mouse_filter で遮っている Control）',
    props: {},
    argv: () => ['focus'],
    gated: false,
  },
  godra_scenes: {
    description: 'current_scene の移り変わり（tick・frame・シーンのパス）',
    props: { limit: num('最大件数（新しい方から。既定 100、0 で全部）') },
    argv: (a) => ['scenes', ...(a.limit !== undefined ? [f('limit', a.limit)] : [])],
    gated: false,
  },
  godra_timers: {
    description: 'Timer の残り時間、AnimationPlayer の再生位置とクリップ名、Tween の数',
    props: { all: bool('text で、止まっている Timer / AnimationPlayer も出す（JSON には常に含まれます）') },
    argv: (a) => ['timers', ...(a.all ? ['--all'] : [])],
    gated: false,
  },
};
