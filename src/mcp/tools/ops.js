// 操作系の新 tool（wait_for / emit / call / type_into / press / monkey）。CLI の src/cli/cmd/ops.js を呼ぶだけ。
import { str, num, bool, f, pos, amount } from '../helpers.js';

const argList = (a) => (a.args ?? []).map((x) => f('arg', x));

export const tools = {
  godra_wait_for: {
    description: '条件が満たされるまで待つ（ノードの有無・表示、シグナル、state が静止するまで、式）。凍結中は 1 フレームずつ進めて見る。満たされなければ WAIT_TIMEOUT（exit 5）',
    props: {
      node: str('待つノードのパス（例 /root/Main/Popup）'),
      state: { type: 'string', enum: ['exists', 'missing', 'visible', 'hidden'], description: 'node の条件（既定 exists。hidden は「無い、または見えていない」）' },
      signal: str('<ノードのパス>:<シグナル名>（そのシグナルが発火するまで）'),
      expr: { ...str('この GDScript の式が真になるまで（exec と同じ扱い）'), gated: true },
      idle: num('state（watch ノードの状態とノード数）が、このフレーム数だけ変わらないまで'),
      timeout: str('実時間の上限（既定 10s。凍結中はゲームの時間に直してフレームで数える）'),
      frames: num('フレーム数の上限'),
    },
    argv: (a) => ['wait_for', ...(a.node ? [f('node', a.node)] : []), ...(a.state ? [`--${a.state}`] : []), ...(a.signal ? [f('signal', a.signal)] : []), ...(a.expr ? [f('expr', a.expr)] : []), ...(a.idle !== undefined ? [f('idle', a.idle)] : []), ...(a.timeout ? [f('timeout', a.timeout)] : []), ...(a.frames !== undefined ? [f('frames', a.frames)] : [])],
  },
  godra_emit: {
    gated: true,
    description: 'ノードのシグナルを発火する（任意の処理が走るので、信頼できる環境のみ）',
    props: { path: str('ノードのパス'), signal: str('シグナル名'), args: { type: 'array', items: 'string', description: 'シグナルの引数（各要素は JSON の文字列。例 ["3", "\\"abc\\""]）' } },
    required: ['path', 'signal'],
    argv: (a) => ['emit', ...argList(a), pos(a.path), pos(a.signal)],
  },
  godra_call: {
    gated: true,
    description: 'ノードのメソッドを呼んで、戻り値を返す（任意の処理が走るので、信頼できる環境のみ。式は評価せず、メソッド名は識別子だけ）',
    props: { path: str('ノードのパス'), method: str('メソッド名（_ で始まる private は allowPrivate が必要）'), args: { type: 'array', items: 'string', description: 'メソッドの引数（各要素は JSON の文字列。例 ["2", "3"]）' }, allowPrivate: bool('_ で始まるメソッドも呼ぶ') },
    required: ['path', 'method'],
    argv: (a) => ['call', ...argList(a), ...(a.allowPrivate ? ['--allow-private'] : []), pos(a.path), pos(a.method)],
  },
  godra_type_into: {
    description: 'LineEdit / TextEdit にフォーカスして、文字を入力する（日本語も可）。凍結中は step で届く（thenStep で続けて進められる）',
    props: { path: str('LineEdit / TextEdit のパス'), text: str('入力する文字列'), submit: bool('最後に Enter を押す'), clear: bool('先に全部消す'), thenStep: amount('送ったあとに進める量（例 2f。数値はフレーム数）') },
    required: ['path', 'text'],
    argv: (a) => ['type_into', ...(a.submit ? ['--submit'] : []), ...(a.clear ? ['--clear'] : []), ...(a.thenStep ? [f('then-step', a.thenStep)] : []), pos(a.path), pos(a.text)],
  },
  godra_press: {
    description: '画面に見えている Control を、表示テキスト（text。無ければ重ねた Label や tooltip）で探して、その中心を押す。複数見つかれば AMBIGUOUS（候補を列挙）、見つからなければ NOT_FOUND（見えているテキストの一覧つき）',
    props: { text: str('表示テキスト（完全一致が優先、なければ部分一致）'), type: str('ノード型で絞る（例 Button）'), index: num('候補が複数あるときの番号（0 から）'), within: str('このノードの下だけ探す'), thenStep: amount('送ったあとに進める量（例 2f。数値はフレーム数）') },
    required: ['text'],
    argv: (a) => ['press', ...(a.type ? [f('type', a.type)] : []), ...(a.index !== undefined ? [f('index', a.index)] : []), ...(a.within ? [f('within', a.within)] : []), ...(a.thenStep ? [f('then-step', a.thenStep)] : []), pos(a.text)],
  },
  godra_monkey: {
    description: 'シード固定のモンキーテスト。見えている操作できる Control をランダムに押し、ゲームのエラーが出たら、そこまでの操作の列（godra_input_seq に渡せる）と一緒に報告して止まる。同じ seed なら同じ操作の列',
    props: {
      seed: num('シード（省略時はランダム。結果に出る）'), steps: num('操作の回数（既定 100）'), msPerStep: str('1 手あたりの時間（既定 100ms。6f のようにフレームでも）'),
      duration: str('ゲームの時間で止める（例 30s）'), onlyButtons: bool('ボタンだけ押す'), keys: str('ランダムに押すキー（カンマ区切り。例 Space,Enter）'),
      continueOnError: bool('エラーが出ても止めずに続ける（最後に、まとめて報告）'), out: str('操作の列（seq の JSON）を保存するファイル'), timeout: str('実時間の上限'),
    },
    argv: (a) => ['monkey', ...(a.seed !== undefined ? [f('seed', a.seed)] : []), ...(a.steps !== undefined ? [f('steps', a.steps)] : []), ...(a.msPerStep ? [f('ms-per-step', a.msPerStep)] : []), ...(a.duration ? [f('duration', a.duration)] : []), ...(a.onlyButtons ? ['--only-buttons'] : []), ...(a.keys ? [f('keys', a.keys)] : []), ...(a.continueOnError ? ['--no-stop-on-error'] : []), ...(a.out ? [f('out', a.out)] : []), ...(a.timeout ? [f('timeout', a.timeout)] : [])],
  },
};
