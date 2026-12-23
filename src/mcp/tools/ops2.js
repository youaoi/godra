// デバッグ 2・運用。CLI の src/cli/cmd/ops2.js を呼ぶだけ。
import { str, num, bool, f, pos } from '../helpers.js';
import { permission } from '../../core/mcpperm.js';

export const tools = {
  godra_profile: {
    description: 'フレーム・物理・描画の時間の統計。launch で起動すると関数ごとの時間も取れる（launch → start → stop、または run）。report は前回の結果',
    props: { action: { type: 'string', enum: ['launch', 'start', 'stop', 'run', 'report'], description: '操作' }, duration: str('run の長さ（既定 3s）'), top: num('関数の件数（既定 20）'), sort: { type: 'string', enum: ['self', 'total', 'calls'], description: '関数の並び順' }, restart: bool('launch: 起動中なら再起動') },
    required: ['action'],
    argv: (a) => (a.action === 'launch'
      ? ['profile', 'launch', ...(a.restart ? ['--restart'] : []), ...(permission() === 'exec' ? [] : ['--no-exec'])]
      : ['profile', a.action, ...(a.duration ? [pos(a.duration)] : []), ...(a.top !== undefined ? [f('top', a.top)] : []), ...(a.sort ? [f('sort', a.sort)] : [])]),
  },
  godra_leaks: {
    perm: 'read',
    description: '孤立ノードとオブジェクト数の増減。watch で増え続けているクラス。log: true は、止めたあとの終了時の警告',
    props: { watch: str('観測する時間（例 10s）'), log: bool('終了時の警告を読む') },
    argv: (a) => ['leaks', ...(a.watch ? [f('watch', a.watch)] : []), ...(a.log ? ['--log'] : [])],
  },
  godra_hang_check: {
    perm: 'read',
    description: 'ゲームが固まっていないかを調べる（停止・メインスレッド・ロック待ち）。異常なときはエラーになる',
    props: {},
    argv: () => ['hang-check'],
  },
  godra_log_query: {
    perm: 'read',
    description: 'フレーム番号・レベル・発生元つきのログを絞り込んで読む',
    props: { level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'このレベル以上' }, grep: str('正規表現'), since: str('例 30s / 5m / ISO 日時'), frame: str('フレームの範囲（例 100..200）'), n: num('末尾の件数（既定 100）') },
    argv: (a) => ['log-query', ...['level', 'grep', 'since', 'frame'].filter((k) => a[k]).map((k) => f(k, a[k])), ...(a.n !== undefined ? [f('n', a.n)] : [])],
  },
  godra_node: {
    gated: true,
    description: 'ノードを足す（add）・消す（rm）・値を変える（set）。script やリソースは変えられない',
    props: { action: { type: 'string', enum: ['add', 'rm', 'set'], description: '操作' }, path: str('add は親のパス、rm / set は対象のパス（/root/…）'), type: str('add: 組み込みのノードのクラス'), name: str('add: 名前'), props: { type: 'object', description: 'add / set: { プロパティ: 値の文字列 }' }, force: bool('rm: 現在のシーンや autoload も消す') },
    required: ['action', 'path'],
    argv: (a) => {
      const kv = Object.entries(a.props ?? {}).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
      if (a.action === 'add') return ['node', ...(a.name ? [f('name', a.name)] : []), ...kv.map((x) => f('set', x)), pos('add'), pos(a.path), pos(a.type ?? '')];
      if (a.action === 'rm') return ['node', ...(a.force ? ['--force'] : []), pos('rm'), pos(a.path)];
      return ['node', pos('set'), pos(a.path), ...kv.map(pos)];
    },
  },
  godra_bundle: {
    description: 'バグ報告に添付する zip を作る（ログ・状態・入力の記録・画像・環境）。打った文字と user:// は既定で入れない',
    props: { out: str('出力先（.zip）'), includeUserdata: { ...bool('user data・打った文字・式も入れる'), perm: 'exec' }, noShot: bool('画像を入れない') },
    required: ['out'],
    argv: (a) => ['bundle', '-o', a.out, ...(a.includeUserdata ? ['--include-userdata'] : []), ...(a.noShot ? ['--no-shot'] : [])],
  },
};
