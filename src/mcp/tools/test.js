import { str, num, bool, f, pos } from '../helpers.js';

// シナリオには exec / expect（GDScript の式）の step が入りうるので、任意コードの実行にあたる。
// GODRA_MCP_ALLOW_EXEC=1（または config.json の mcp.allowExec）のときだけ公開する。
export const tools = {
  godra_test: {
    gated: true,
    description: 'シナリオ（*.scenario.json）をまとめて実行し、結果の JSON を返す。ok が false なら失敗があり、results[].failedStep に失敗した step の argv・終了コード・出力が入る。失敗しても tool のエラーにはしない（任意コードを含みうるので、信頼できる環境のみ）',
    props: {
      paths: { type: 'array', items: 'string', description: 'シナリオのファイル・フォルダ・グロブ（省略時は cwd 以下を探す）' },
      jobs: num('並列数（既定 1。2 以上はシナリオごとにプロジェクトを一時フォルダへコピーする）'),
      retries: num('失敗したシナリオの再実行回数'),
      bail: bool('最初の失敗で止める'),
      filter: str('シナリオ名・パスのグロブで絞る'),
      timeout: str('1 シナリオの上限（例 10m）'),
      artifacts: str('失敗の成果物を集めるフォルダ（既定 ./godra-artifacts）'),
    },
    argv: (a) => ['test', '--exit-zero', ...(a.jobs !== undefined ? [f('jobs', a.jobs)] : []), ...(a.retries !== undefined ? [f('retries', a.retries)] : []), ...(a.bail ? ['--bail'] : []), ...(a.filter ? [f('filter', a.filter)] : []), ...(a.timeout ? [f('timeout', a.timeout)] : []), ...(a.artifacts ? [f('artifacts', a.artifacts)] : []), ...(a.paths ?? []).map(pos)],
  },
};
