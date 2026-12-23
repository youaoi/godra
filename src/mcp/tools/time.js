import { str, num, float, bool, f, pos, allowExec } from '../helpers.js';

const strs = (description) => ({ type: 'array', items: { type: 'string' }, description });
const safe = () => (allowExec() ? [] : ['--no-exec']); // 記録やシナリオに exec が含まれるものは、ALLOW_EXEC が無ければ断る
const opt = (name, v) => (v === undefined ? [] : [f(name, v)]);

export const tools = {
  godra_rng: {
    description: 'いまの乱数の種（固定していなくても記録されている）と、ノードが持つ RandomNumberGenerator。set で種を入れ直す。最初から固定するには godra_start の rngSeed',
    props: { set: num('入れ直す種（0 以上の整数）'), all: bool('set のとき、ノードが持つ RandomNumberGenerator の種も決め直す') },
    argv: (a) => ['rng', ...(a.all ? ['--all'] : []), ...(a.set === undefined ? [] : [pos('set'), pos(a.set)])],
  },
  godra_clock: {
    description: 'ゲームに見える日時を読む・変える（godra_start の clock で起動したセッションだけ変えられる）。ログインボーナスや期限の検証に使う',
    props: { set: str('ISO 日時（例 2026-12-31T23:59:00）か now'), advance: str('進める時間（例 1d、12h、-2h）') },
    argv: (a) => ['clock', ...(a.set !== undefined ? [pos('set'), pos(a.set)] : a.advance !== undefined ? [pos('advance'), pos(a.advance)] : [])],
  },
  godra_speed: {
    description: 'ゲームの速度の倍率（Engine.time_scale）と物理 tick。引数なしで現在値',
    props: { scale: float('倍率（0 より大きく 100 以下）'), physicsTicks: num('物理 tick（毎秒）'), fine: bool('倍率に合わせて tick を増やし、物理の 1 歩の長さを保つ'), reset: bool('起動時の値に戻す') },
    argv: (a) => ['speed', ...opt('physics-ticks', a.physicsTicks), ...(a.fine ? ['--fine'] : []), ...(a.reset ? ['--reset'] : []), ...(a.scale === undefined ? [] : [pos(a.scale)])],
  },
  godra_determinism: {
    description: '同じ入力を、毎回まっさらな状態から複数回流し、状態の差分と原因の候補を返す（違えば失敗、NONDETERMINISTIC）。起動中のセッションには触らない',
    props: {
      steps: str('input seq の JSON（{kind, at, …} の配列）か、シナリオのファイル'), runs: num('回数（既定 2）'), frames: num('進めるフレーム数（input seq のとき）'), every: num('比べる間隔（フレーム）'),
      rngSeed: num('乱数の種を固定する'), clock: str('日時を固定する（ISO）'), scene: str('res://… のシーン'), ignore: strs('比べないもの（godra_diff と同じ書式）'),
    },
    required: ['steps'],
    argv: (a) => ['determinism', f('steps', a.steps), ...opt('runs', a.runs), ...opt('frames', a.frames), ...opt('every', a.every), ...opt('rng-seed', a.rngSeed), ...opt('clock', a.clock), ...opt('scene', a.scene), ...(a.ignore ?? []).map((x) => f('ignore', x)), ...safe()],
  },
  godra_save: {
    description: 'いまの状態を、起動からの操作の記録として保存する（godra_restore で戻る）。action: save | ls | rm',
    props: { action: { type: 'string', enum: ['save', 'ls', 'rm'], description: 'save | ls | rm' }, name: str('名前（英数字と . _ - の 64 文字まで）'), force: bool('同じ名前を上書きする') },
    required: ['action'],
    argv: (a) => (a.action === 'ls' ? ['save', '--ls'] : a.action === 'rm' ? ['save', f('rm', a.name ?? '')] : ['save', ...(a.force ? ['--force'] : []), pos(a.name ?? '')]),
  },
  godra_restore: {
    description: 'ゲームを起動し直し、保存した記録を再生して同じ状態を作る。保存時と一致したかを exact で返す（近似。凍結して終わる）',
    props: { name: str('保存した名前'), strict: bool('一致しなければ失敗にする') },
    required: ['name'],
    argv: (a) => ['restore', ...(a.strict ? ['--strict'] : []), ...safe(), pos(a.name)],
  },
  godra_rewind: {
    description: 'N フレーム前まで巻き戻す（起動し直して、記録を途中まで再生する。凍結して終わる）',
    props: { frames: num('戻すフレーム数'), verify: bool('先に「いま」まで再生し、同じ状態になるかを確かめる') },
    required: ['frames'],
    argv: (a) => ['rewind', ...(a.verify ? ['--verify'] : []), ...safe(), pos(a.frames)],
  },
  godra_net: {
    description: '高水準マルチプレイヤーへの遅延・欠落・遮断・切断の注入。接続の前に set する（godra_start の net なら、あとからでもよい）。info で状態',
    props: {
      action: { type: 'string', enum: ['info', 'set', 'cut', 'off', 'disconnect'], description: 'info | set | cut | off | disconnect' },
      latency: str('片道の遅延（例 100ms）'), jitter: str('遅延のゆらぎ（例 20ms）'), loss: str('欠落の割合（例 10%）'), for: str('cut の長さ（例 2s。省略で off まで）'), peer: num('disconnect する peer の id'), path: str('SceneTree.set_multiplayer で割り当てたノードのパス'),
    },
    required: ['action'],
    argv: (a) => ['net', ...['latency', 'jitter', 'loss', 'for', 'peer', 'path'].flatMap((k) => opt(k, a[k])), pos(a.action)],
  },
};
