import { str, num, bool, f, pos, noExecArgs } from '../helpers.js';

const list = (description) => ({ type: 'array', items: 'string', description });

export const tools = {
  godra_unit: {
    gated: true, // プロジェクトの GDScript（GUT / gdUnit4 のテスト）を、セッションを使わずに直接動かす。scenario.js の unit（--no-exec で拒否）と同じ扱い
    description: 'プロジェクトに入っている GUT / gdUnit4 のテストを headless で実行し、結果の JSON を返す（ok が false なら results[].error に失敗の内容）。アドオンは追加しない（テストは任意コードを含みうるので、信頼できる環境のみ）',
    props: { framework: str('gut | gdunit4 | auto（既定）'), dir: str('テストのフォルダ（res://…。既定 res://test）'), timeout: str('上限（例 10m）') },
    argv: (a) => ['unit', '--exit-zero', ...(a.framework ? [f('framework', a.framework)] : []), ...(a.dir ? [f('dir', a.dir)] : []), ...(a.timeout ? [f('timeout', a.timeout)] : [])],
  },
  godra_flaky: {
    gated: true,
    description: '同じシナリオを何度も流して、失敗率・失敗した step・所要時間のばらつきを返す（シナリオは任意コードを含みうる）',
    props: { paths: list('シナリオのファイル・フォルダ・グロブ'), runs: num('回数（既定 10）'), jobs: num('並列数（既定 1）'), timeout: str('1 回の上限（例 10m）') },
    required: ['paths'],
    argv: (a) => ['flaky', '--exit-zero', ...(a.runs !== undefined ? [f('runs', a.runs)] : []), ...(a.jobs !== undefined ? [f('jobs', a.jobs)] : []), ...(a.timeout ? [f('timeout', a.timeout)] : []), ...a.paths.map(pos)],
  },
  godra_coverage_start: {
    description: 'カバレッジを記録する状態で Godot を起動する（起動中なら restart）。そのあと普段どおり操作して、godra_coverage_report で読む',
    props: { scene: str('res://… のシーン'), frozen: bool('凍結して起動'), restart: bool('起動中なら再起動') },
    argv: (a) => ['coverage', 'start', ...(a.scene ? [f('scene', a.scene)] : []), ...(a.frozen ? ['--frozen'] : []), ...(a.restart ? ['--restart'] : []), ...noExecArgs()],
  },
  godra_coverage_report: {
    description: '通ったシーン・スクリプト・関数（呼び出し回数）を返す。行単位は未対応。stop: true なら Godot を止めて確定する',
    props: { stop: bool('Godot を止めて確定する') },
    argv: (a) => ['coverage', a.stop ? 'stop' : 'report'],
  },
  godra_coverage_run: {
    gated: true,
    description: 'シナリオを実行しながらカバレッジを記録して返す（シナリオは任意コードを含みうる）',
    props: { paths: list('シナリオのファイル・フォルダ・グロブ') },
    required: ['paths'],
    argv: (a) => ['coverage', 'run', ...a.paths.map(pos)],
  },
  godra_crashes: {
    description: 'スクリプトエラー・クラッシュ・ハングを、直前の入力つきで返す（いまの、または直前のセッション）',
    props: { limit: num('直前の入力の件数（既定 10）') },
    argv: (a) => ['crashes', ...(a.limit !== undefined ? [f('limit', a.limit)] : [])],
  },
  godra_minimize: {
    gated: true,
    description: '落ちるシナリオの steps を、同じ落ち方をする最小の列に縮めて、別のファイルに書く（何度も実行する。任意コードを含みうる）',
    props: {
      path: str('シナリオのファイル'), out: str('出力先（既定 <名前>.min.scenario.json）'), runs: num('候補ごとの実行回数（既定 1）'), maxTests: num('実行の上限（既定 200）'),
      match: str('失敗の出力に合うべき正規表現'), scriptError: bool('スクリプトエラーを「落ちる」とみなす'), force: bool('出力先を上書き'),
    },
    required: ['path'],
    argv: (a) => ['minimize', ...(a.out ? [`-o${a.out}`] : []), ...(a.runs !== undefined ? [f('runs', a.runs)] : []), ...(a.maxTests !== undefined ? [f('max-tests', a.maxTests)] : []), ...(a.match ? [f('match', a.match)] : []), ...(a.scriptError ? ['--script-error'] : []), ...(a.force ? ['--force'] : []), pos(a.path)],
  },
};
