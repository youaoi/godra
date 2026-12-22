// 観測 2（perf / physics / audio / userdir / loads）。CLI の src/cli/cmd/perf.js を呼ぶだけ。どれもゲームの状態を変えない。
import { str, num, bool, f } from '../helpers.js';

export const tools = {
  godra_perf: {
    gated: false,
    description: 'FPS・フレーム時間・draw call・ノード数・メモリ・孤立ノード数。watch を付けると一定時間の最小・平均・最大。取れない項目は null で、unavailable に理由が入る',
    props: { watch: str('サンプルを取る時間（例 5s）') },
    argv: (a) => ['perf', ...(a.watch ? [f('watch', a.watch)] : [])],
  },
  godra_physics: {
    gated: false,
    description: '衝突している組、RigidBody の速度、Area に重なっているボディ',
    props: { max: num('各一覧の最大件数（既定 100）') },
    argv: (a) => ['physics', ...(a.max !== undefined ? [f('max', a.max)] : [])],
  },
  godra_audio: {
    gated: false,
    description: 'オーディオのバス（音量・ミュート・エフェクト）と、再生中の AudioStreamPlayer（ストリーム・位置）。headless でも使える',
    props: { all: bool('止まっている player も出す') },
    argv: (a) => ['audio', ...(a.all ? ['--all'] : [])],
  },
  godra_userdir: {
    gated: false,
    description: 'user:// に何が書かれたかを調べる。snapshot で基準を取り、diff で追加・変更・削除（サイズ、テキストは内容の差分の要約）を返す',
    props: { action: { type: 'string', enum: ['snapshot', 'diff'], description: 'snapshot: 基準を取る / diff: 基準と比べる' }, all: bool('logs とシェーダーキャッシュも見る（snapshot のときに指定）'), lines: num('1 ファイルの差分の行数（既定 20）') },
    required: ['action'],
    argv: (a) => ['userdir', `--${a.action}`, ...(a.all ? ['--all'] : []), ...(a.lines !== undefined ? [f('lines', a.lines)] : [])],
  },
  godra_loads: {
    gated: false,
    description: 'どの res:// がいつ読み込まれたかを記録する。start で始め、log で見る（start より後の、キャッシュに無い読み込みだけ）',
    props: { action: { type: 'string', enum: ['start', 'log', 'stop'], description: 'start: 記録を始める / log: 見る / stop: 見て終える' } },
    required: ['action'],
    argv: (a) => ['loads', `--${a.action}`],
  },
};
