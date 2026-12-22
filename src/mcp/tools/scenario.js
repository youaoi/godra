import { str, bool, f, pos, allowExec } from '../helpers.js';

export const tools = {
  godra_run: {
    description: 'シナリオ（godra の step の列を書いた JSON）を実行する。start と stop も自動。失敗した step の argv・終了コード・出力を返す。exec 系の step は、GODRA_MCP_ALLOW_EXEC=1 のときだけ',
    props: { file: str('シナリオ JSON のパス（cwd 基準。step の相対パスは、このファイルのあるフォルダが基準）'), keep: bool('終わりに stop しない'), artifacts: str('失敗時にログ・ps・画面を残すフォルダ') },
    required: ['file'],
    argv: (a) => ['run', ...(a.keep ? ['--keep'] : []), ...(a.artifacts ? [f('artifacts', a.artifacts)] : []), ...(allowExec() ? [] : ['--no-exec']), pos(a.file)],
  },
  godra_record: {
    description: '操作の記録: start で記録を始め、そのセッションで成功した input / step / exec / shot などを記録する。stop でシナリオ JSON に書き出す（exec の本文もそのまま入る）。status で記録中かを見る',
    props: { action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'start | stop | status' }, name: str('start のとき: シナリオの名前'), out: str('stop のとき: 書き出す先（既定 ./<名前>.scenario.json）'), force: bool('stop のとき: 既存のファイルを上書き') },
    required: ['action'],
    argv: (a) => ['record', ...(a.name ? [f('name', a.name)] : []), ...(a.force ? ['--force'] : []), pos(a.action), ...(a.out ? [pos(a.out)] : [])],
  },
};
