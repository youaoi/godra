// ヘルプの文面と、その組み立て。
// 依存の向き: 何にも依存しない（文字列を扱うだけ）。
// 状態の持ち主: このモジュール。helpText（拡張コマンドの help を差し込んだ後のヘルプ）と commandNames（シェル補完が使うコマンド名の一覧）は、
//   main() が 1 回だけ setHelp / setCommandNames で入れる。読むのは help（--help）・commandHelp（<cmd> --help）・catalog（補完）。

export const HELP = `godra — エディタなしで、ワークツリーごとに Godot を動かして操作・観測する CLI

使い方: godra <コマンド> [オプション]

  start [--gui [--scenario <名前>] [--expect 3m] [--grace 1.2] [--wait 30s]] [--resolution WxH] [--frozen] [--realtime] [--scene res://x.tscn] [--data isolated|shared|<dir>] [--fresh] [--seed <dir>]
        [--import auto|always|never] [--godot <path>] [--timeout 60s] [--restart] [--share-cache <元の worktree>] [--label k=v]... [--name <名前>] [-- ゲームへの引数]
        （--share-cache は .godot/ が無いときだけ複製して、差分を import する。GODRA_MAX_SESSIONS などの上限に当たれば --wait の間待つ）
        headless の画面の大きさは --resolution（無ければプロジェクトの display/window/size/viewport_*）。
        時間は --fixed-fps 60 で、headless では実時間より速く進む。実時間で進めるには --realtime
  data path | data export <dir> [--force] [--full]   隔離したユーザーデータ（user:// を含む HOME）の場所 / 取り出し。取り出したものは start --seed で入れられる（既定は shader_cache / vulkan / logs を除く軽量版）
  state [nodepath] [--group g] [--fields a,b] [--depth N] [--max N] [--diff <スナップショット名> [--ignore <グロブ>]... [--only-props a,b] [--fail-on-diff]]
  find <pattern> [--type T] [--max N]
  exec '<式>' | -f file.gd | -        実行中のゲームで GDScript を実行する
  logs [-n 50] [--since <mark>] [--errors] [-f] [--all | --max-bytes N]
  shot [-o path [--mkdir]] [--max-width 960] [--node path]     （--gui のセッションのみ）
        [--compare <基準.png> [--tolerance 0.01] [--pixel-tolerance 2] [--mask x,y,w,h]... [--update] [--diff-out <差分.png>]]   基準画像と比べる（違えば exit 1、--update で基準を作る・更新する）
  gui ls | gui extend <時間>        GUI の貸出状況 / 延長
  freeze | thaw                      時間の凍結と再開（start --frozen で最初から凍結）
  step [N] [--ms M] [--until '<式>' --max-ms M] [--report '<式>']...
  input <種類> <引数> [--at 3f] [--hold 2f|200ms] [--then-step N]     入力を送る（座標は画面＝ビューポート座標。--space window でウィンドウのピクセル）
        key <Key> | action <name> | text "<str>"
        click x,y | double_click x,y | long_press x,y [--hold 1s] | mouse_move x,y        [--button N]（各 *_node <nodepath> でノードの中心。SubViewport の中と 3D ノードも可）
        look dx,dy [--steps N]   相対マウス移動（視点の操作。右と下が正。N フレームに分ける）
        drag x1,y1 x2,y2 [--steps N] | drag_node <pathA> <pathB> | scroll x,y up|down|left|right [--amount N] | scroll_node <path> <dir>
        touch x,y | swipe x1,y1 x2,y2 [--steps N] | pinch cx,cy --from D1 --to D2 [--mode both|gesture|touches] [--angle deg]   [--index N]（touch_down / touch_move / touch_up で多点）
        joy_button <index> [--device N] | joy_axis <axis> <-1..1> [--device N]
        seq <file|->（{ kind, … } の配列。どの種類も入る）。詳しくは docs/features/input-kinds.md
  stop [--force] [--all]
  ps [--label k=v]...   起動中のセッションの一覧（ブランチ・コミット・経過・CPU・メモリ・ラベル）
  doctor      Godot・状態ディレクトリ・残骸の確認（問題があれば exit 1）
  clean [--all]   止まったセッションの残骸を journal から元に戻す（--all でログも消す）
  config      設定の一覧（安全側の既定と、外し方、値の出どころ）。優先順位: フラグ > 環境変数 > プロファイル > godra.toml > config.json > 既定
  mcp         stdio の MCP サーバとして動く（各コマンドを tool として公開）。exec 系は既定で無効（GODRA_MCP_ALLOW_EXEC=1 で有効）

start の追加: [--allow-exec] [--no-steal | --steal] [--no-takeover] 他の GUI セッションの貸出を、期限切れでも奪わない（空きが無ければ GUI_BUSY）／[--merge-override | --no-merge-override] 既存の override.cfg を退避して追記し、終わったら戻す／[--ttl 30m] 操作が無ければ自動で止める（0 で無効）
start の追加: [--rng-seed N] 乱数の種を固定する（--seed はフォルダ。別物）／[--clock <ISO 日時|now>] 時計を偽装する（godra clock で動かす）／[--net] マルチプレイヤーの接続を最初から包む（godra net で遅延・欠落・切断を入れられる）。環境変数 GODRA_RNG_SEED / GODRA_CLOCK でも可

共通: --json（1 行の JSON）、-s <id|名前>（別のワークツリーを指す）、--profile <strict|dev|ci|…>（GODRA_PROFILE）
`;

// HELP から、そのコマンドの行（と続きの行）だけを取り出す
let helpText = HELP;
let commandNames = [];

// 拡張コマンド（cmd/*.js の help）を、「start の追加」の前に差し込む。無ければ HELP のまま
export function setHelp(extraLines) {
  if (extraLines.length) helpText = HELP.replace('\nstart の追加', `${extraLines.join('\n')}\n\nstart の追加`);
}

export const setCommandNames = (names) => { commandNames = names; };

export const getHelp = () => helpText;

// シェル補完が使う、コマンド名の一覧とヘルプ
export const catalog = () => ({ commands: commandNames, help: helpText });

export function commandHelp(cmd) {
  const lines = helpText.split('\n');
  const out = [];
  let on = false;
  for (const l of lines) {
    if (new RegExp(`^  ${cmd}( |$)`).test(l)) { on = true; out.push(l); continue; }
    if (on && /^ {8}\S/.test(l)) { out.push(l); continue; }
    on = false;
  }
  if (cmd === 'start') out.push('', ...lines.filter((l) => l.startsWith('start の追加')));
  out.push('', ...lines.filter((l) => l.startsWith('共通:')));
  return `${out.join('\n')}\n`;
}
