// MCP の prompts: よくある頼みごとの定型。tool の順番と、報告の形を決めておく。
import { permission } from '../core/mcpperm.js';

const arg = (name, description, required = false) => ({ name, description, required });

const COMMON = [
  'cwd は、Godot プロジェクト（または worktree）の絶対パスです。',
  '結果に truncated があるときは、切られた部分に答えがある可能性があります。godra_more で続きを見るか、範囲を絞ってください。',
  '確かめていないことを、確かめたように書かないでください。',
];

export const PROMPTS = {
  reproduce_bug: {
    description: 'バグを再現して、最短の手順をシナリオとして残す',
    arguments: [arg('symptom', '起きていること（例: 遊ぶを押しても始まらない）', true), arg('steps', '分かっている手順'), arg('scene', 'res://… のシーン'), arg('cwd', 'プロジェクトの絶対パス')],
    needs: 'input',
    text: (a) => `次のバグを、実際に動かして再現してください。

症状: ${a.symptom}
${a.steps ? `分かっている手順: ${a.steps}\n` : ''}
進め方:
1. godra_start を frozen: true${a.scene ? `, scene: ${JSON.stringify(a.scene)}` : ''} で呼ぶ（凍結すると、同じ操作が同じフレームに届く）。
2. godra_ui で、いま操作できるものを見る。godra_snapshot（save, name: "before"）で、基準を取る。
3. godra_act で操作する。効かなければ godra_why で理由を見る。1 手ごとに changes を読む。
4. godra_logs（errors: true）と godra_diff（before → current）で、症状の証拠を集める。
5. 再現できたら、手順を減らしてもう一度（godra_start の restart: true から）。最短の手順になったら godra_save_scenario で保存する。
6. godra_stop で止める。

報告: 再現できたか／最短の手順／証拠（ログの行、変わったプロパティ）／保存したシナリオのパス／原因の見当（推測なら推測と書く）。再現できなければ、試したことを書く。`,
  },
  verify_screen: {
    description: 'いまの画面が、期待どおりかを検証する',
    arguments: [arg('expectations', '期待すること（例: 「遊ぶ」が押せる、得点が 0）', true), arg('screen', 'どの画面か（例: タイトル画面）'), arg('cwd', 'プロジェクトの絶対パス')],
    needs: 'read',
    text: (a) => `${a.screen ?? 'いまの画面'}が、期待どおりかを検証してください。

期待: ${a.expectations}

進め方:
1. godra_ps で、動いているセッションと mode（gui / headless）を見る。
2. godra_ui（all: true）で、見えているもの・隠れているもの・disabled を確かめる。押せないはずのものは godra_why で理由を見る。
3. 期待を 1 つずつ godra_expect（node 形式。text / visible / prop）で確かめる。
4. mode が gui なら godra_shot で見た目も確かめる（重なり、はみ出し、読めない文字）。headless では画面を撮れないので、見た目は「未確認」と書く。
5. godra_logs（errors: true）で、エラーが出ていないかを見る。

報告: 期待ごとに「合格 / 不合格 / 未確認」と、その根拠。`,
  },
  compare_worktrees: {
    description: '2 つの worktree に同じ操作をして、振る舞いの違いを調べる（A/B 比較）',
    arguments: [arg('a', '変更前の worktree の絶対パス', true), arg('b', '変更後の worktree の絶対パス', true), arg('operation', '試す操作（例: 遊ぶを押して 2 秒）', true)],
    needs: 'input',
    text: (a) => `変更の前後で、振る舞いがどう変わったかを調べてください。

A（変更前）: ${a.a}
B（変更後）: ${a.b}
操作: ${a.operation}

進め方:
1. godra_ab を、a と b、steps（操作の列）で呼ぶ。最初は ignore なしで。
2. firstDivergence（初めて差が出た手）と diff を読む。乱数や時刻による差は、ignore で除いて、もう一度呼ぶ。除いたものは報告に書く。
3. B だけに出たエラー（b.errors）を確かめる。

報告: 意図した差／意図していない差（回帰の疑い）／乱数などによる差。それぞれ、ノードのパスと、前後の値を添える。`,
  },
  write_scenario: {
    description: '操作の流れを試して、回帰テスト用のシナリオにする',
    arguments: [arg('flow', 'テストしたい流れ（例: タイトル → 遊ぶ → ゲーム画面）', true), arg('name', 'シナリオの名前'), arg('cwd', 'プロジェクトの絶対パス')],
    needs: 'input',
    text: (a) => `次の流れを、回帰テストのシナリオにしてください。

流れ: ${a.flow}

進め方:
1. godra_start を frozen: true で呼ぶ。
2. godra_act で、1 手ずつ進める。
3. 要所ごとに godra_expect（node 形式）で確かめる。この確認も、シナリオに入る。
4. godra_save_scenario${a.name ? `（name: ${JSON.stringify(a.name)}）` : ''} で保存し、godra_stop で止める。
5. godra_run で、保存したシナリオが最初から通ることを確かめる。

報告: シナリオのパス／確かめていること／godra_run の結果。`,
  },
};

export const listPrompts = () => Object.entries(PROMPTS).map(([name, p]) => ({ name, description: p.description, arguments: p.arguments }));

const LV = { read: 0, input: 1, exec: 2 };
export function getPrompt(name, args = {}) {
  const p = typeof name === 'string' && Object.hasOwn(PROMPTS, name) ? PROMPTS[name] : null;
  const fail = (message) => Object.assign(new Error(message), { rpc: -32602 });
  if (!p) throw fail(`未知の prompt: ${name}（${Object.keys(PROMPTS).join(' | ')}）`);
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw fail('arguments はオブジェクトで渡してください');
  for (const [k, v] of Object.entries(args)) {
    if (!p.arguments.some((x) => x.name === k)) throw fail(`未知の引数: ${k}`);
    if (typeof v !== 'string' || v.length > 10_000) throw fail(`${k} は 10000 文字までの文字列です`);
  }
  for (const x of p.arguments) if (x.required && !args[x.name]?.trim()) throw fail(`引数 ${x.name} が必要です`);
  const lacking = LV[permission()] < LV[p.needs] ? `\n注意: この MCP の権限は ${permission()} なので、この手順の一部は使えません（${p.needs} が必要）。始める前に、利用者に伝えてください。` : '';
  const text = `${p.text(args)}\n\n約束:\n${[...(args.cwd ? [`cwd は ${args.cwd} です。すべての tool に渡してください。`] : []), ...COMMON].map((c) => `- ${c}`).join('\n')}${lacking}`;
  return { description: p.description, messages: [{ role: 'user', content: { type: 'text', text } }] };
}
