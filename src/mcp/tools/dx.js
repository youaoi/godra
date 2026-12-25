// 開発体験の tool（init / config / marks / hook / plugin）。CLI の src/cli/cmd/dx.js を呼ぶだけ。
import { str, num, bool, f, pos } from '../helpers.js';

const argList = (a) => (a.args ?? []).map((x) => f('arg', x));
const jsonList = { type: 'array', items: 'string', description: '引数（各要素は JSON の文字列。例 ["10", "\\"abc\\""]）' };

export const tools = {
  godra_init: {
    perm: 'input',
    description: 'Godot プロジェクトに godra の雛形（godra.toml、.gitignore への追記、CI の workflow、tests/smoke.scenario.json）を作る。既にあるファイルは上書きしない。先に dryRun で確かめられる',
    props: { sdk: bool('ゲーム側の SDK（addons/godra/godra.gd）も置く'), dryRun: bool('何をするかだけを返し、書かない'), force: bool('既にあるファイルを .bak を残して置き換える（godra.toml や CI の workflow も。exec の権限のときだけ）') },
    argv: (a) => ['init', ...(a.sdk ? ['--sdk'] : []), ...(a.dryRun ? ['--dry-run'] : []), ...(a.force ? ['--force'] : [])],
  },
  godra_config: {
    perm: 'read',
    description: 'godra の設定の一覧と、値がどこから来たか（環境変数 / プロファイル / godra.toml / config.json / 既定）',
    props: {},
    argv: () => ['config'],
  },
  godra_marks: {
    perm: 'read',
    description: 'ゲームの Godra.mark() が、いつ・どのフレームで通ったか。expect は通っていなければ失敗する',
    props: { name: str('この名前だけ'), expect: str('この mark を通ったことを確かめる'), count: num('expect の回数（以上）'), limit: num('返す件数（新しい順に残す。既定 100）') },
    argv: (a) => ['marks', ...(a.name ? [pos(a.name)] : []), ...(a.expect ? [f('expect', a.expect)] : []), ...(a.count !== undefined ? [f('count', a.count)] : []), ...(a.limit !== undefined ? [f('limit', a.limit)] : [])],
  },
  godra_wait_mark: {
    perm: 'input', // 凍結中はゲームを進める
    description: 'ゲームがその mark を通るまで待つ（凍結中は 1 フレームずつ進める）',
    props: { name: str('mark の名前'), count: num('回数（以上。既定 1）'), timeout: str('上限（既定 10s）') },
    required: ['name'],
    argv: (a) => ['marks', f('wait', a.name), ...(a.count !== undefined ? [f('count', a.count)] : []), ...(a.timeout ? [f('timeout', a.timeout)] : [])],
  },
  godra_hook: {
    gated: true,
    description: 'ゲームが Godra.hook() で登録したテスト用のフックを呼ぶ（name を省くと一覧）',
    props: { name: str('フックの名前'), args: jsonList },
    argv: (a) => ['hook', ...argList(a), ...(a.name ? [pos(a.name)] : [])],
  },
  godra_plugin_list: {
    perm: 'read',
    description: '読み込まれたプロジェクトのプラグインと、そのコマンド',
    props: {},
    argv: () => ['plugin', pos('ls')],
  },
  godra_plugin_call: {
    gated: true,
    description: 'プロジェクトのプラグインのコマンドを呼ぶ（任意の処理が走るので、信頼できる環境のみ）',
    props: { plugin: str('プラグイン名'), command: str('コマンド名'), args: jsonList },
    required: ['plugin', 'command'],
    argv: (a) => ['plugin', ...argList(a), pos('call'), pos(a.plugin), pos(a.command)],
  },
};
