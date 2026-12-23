// エージェント向けの高水準の tool（act / each / ab / save_scenario / more）。
// run(args, ctx) を持つ tool は、いくつかの CLI の呼び出しや、ほかの tool をまとめる。ctx は server.js が渡す:
//   cli(argv, { stdin, cwd })  CLI を 1 回呼ぶ（成功した操作は記録される）。{ ok, code, result | error }
//   invoke(name, args)         ほかの tool を呼ぶ（権限と引数の検証を通る）
//   cwd / limit / store / journal
import path from 'node:path';
import { EXIT, GodraError } from '../../core/errors.js';
import { permission } from '../../core/mcpperm.js';
import { findProject } from '../../core/project.js';
import { readSession } from '../../core/session.js';
import { dumpCurrent } from '../../core/snapshots.js';
import { diffTrees, flatten } from '../../core/treediff.js';
import { page } from '../budget.js';
import { str, num, bool, f, pos, amount } from '../helpers.js';

const done = (result) => ({ ok: true, code: 0, result });
// 失敗も、読み取れる JSON で返す（candidates など、次の一手に要るものを入れる）
const failed = (code, message, extra = {}) => ({ ok: false, code: EXIT.GAME, result: { ok: false, code, message, ...extra } });
const thrown = (e) => (e instanceof GodraError ? { ok: false, code: e.exit, error: { code: e.code, message: e.message, hint: e.hint } } : (() => { throw e; })());

// ---------------------------------------------------------------- act

const ROLES = {
  button: ['Button', 'TextureButton', 'LinkButton', 'MenuButton', 'OptionButton', 'ColorPickerButton', 'CheckBox', 'CheckButton'],
  checkbox: ['CheckBox', 'CheckButton'],
  select: ['OptionButton', 'MenuButton'],
  textbox: ['LineEdit', 'TextEdit', 'CodeEdit'],
  slider: ['HSlider', 'VSlider'],
  spinbox: ['SpinBox'],
  tab: ['TabBar', 'TabContainer'],
  list: ['ItemList', 'Tree'],
};
const roleOf = (type) => ['checkbox', 'select', 'button', 'textbox', 'slider', 'spinbox', 'tab', 'list'].find((r) => ROLES[r].includes(type)) ?? 'control';
const ACTIONS = ['press', 'double_click', 'long_press', 'hover', 'type', 'scroll_up', 'scroll_down'];
const KIND = { press: 'click_node', double_click: 'double_click_node', long_press: 'long_press_node', hover: 'mouse_move_node', scroll_up: 'scroll_node', scroll_down: 'scroll_node' };

const norm = (s) => String(s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const nameOf = (p) => p.slice(p.lastIndexOf('/') + 1);

// 「遊ぶを押す」のような短い文 → { action, target, value }。読めるのは決まった形だけ（推測はしない）
const VERBS = [
  [/^(.+?)に(.+?)(?:と|を)(?:入力|記入)(?:する|して)?$/, (m) => ({ action: 'type', target: m[1], value: m[2] })],
  [/^(.+?)を(?:ダブルクリック)(?:する|して)?$/, (m) => ({ action: 'double_click', target: m[1] })],
  [/^(.+?)を(?:長押し)(?:する|して)?$/, (m) => ({ action: 'long_press', target: m[1] })],
  [/^(.+?)を(?:押す|押して|(?:クリック|タップ|選択)(?:する|して)?|選ぶ|選んで)$/, (m) => ({ action: 'press', target: m[1] })],
  [/^type (.+) into (.+)$/i, (m) => ({ action: 'type', target: m[2], value: m[1] })],
  [/^double[- ]click (?:on )?(.+)$/i, (m) => ({ action: 'double_click', target: m[1] })],
  [/^long[- ]press (?:on )?(.+)$/i, (m) => ({ action: 'long_press', target: m[1] })],
  [/^(?:press|click|tap|select) (?:on )?(.+)$/i, (m) => ({ action: 'press', target: m[1] })],
];
// 引用符と、種類を表す語（「遊ぶ」ボタン → 遊ぶ、role=button）を外す
const ROLE_WORDS = [[/\s*(?:の)?(?:ボタン|button)$/i, 'button'], [/\s*(?:の)?(?:入力欄|テキスト欄|field|textbox)$/i, 'textbox'], [/\s*(?:の)?(?:チェックボックス|checkbox)$/i, 'checkbox']];
export function parseDo(text) {
  const s = text.trim().replace(/[。.]$/, '');
  for (const [re, make] of VERBS) {
    const m = re.exec(s);
    if (!m) continue;
    const r = make(m);
    const unquote = (x) => x.trim().replace(/^[「『"'“](.*)[」』"'”]$/s, '$1');
    for (const [w, role] of ROLE_WORDS) {
      const cut = r.target.replace(w, '');
      if (cut !== r.target && cut.trim()) { r.target = cut; r.role = role; break; }
    }
    r.target = unquote(r.target);
    if (r.value !== undefined) r.value = unquote(r.value);
    return r;
  }
  return null;
}

// 一致の強さ。表示テキスト → プレースホルダ・ツールチップ・ノード名 の順。完全一致 → 部分一致 の順
function score(c, want) {
  if (want === undefined) return 1;
  if (norm(c.path) === want) return 5;
  const others = [c.placeholder, c.tooltip, nameOf(c.path)].map(norm);
  const texts = [c.text, ...(c.labels ?? [])].map(norm); // labels: ボタンに重ねた Label の文字
  if (texts.includes(want)) return 4;
  if (others.includes(want)) return 3;
  if (texts.some((x) => x.includes(want))) return 2;
  return others.some((x) => x.includes(want)) ? 1 : 0;
}

export function pick(controls, { target, role }) {
  const want = target === undefined ? undefined : norm(target);
  const rows = controls.filter((c) => !role || ROLES[role].includes(c.type)).map((c) => ({ c, s: score(c, want) })).filter((x) => x.s > 0);
  const top = Math.max(0, ...rows.map((x) => x.s));
  return rows.filter((x) => x.s === top).map((x) => x.c);
}

const row = (c, index) => ({
  ...(index === undefined ? {} : { index }), path: c.path, type: c.type, role: roleOf(c.type), ...(c.text ? { text: c.text } : {}), ...(c.labels ? { labels: c.labels } : {}), ...(c.placeholder ? { placeholder: c.placeholder } : {}),
  center: c.center, ...(c.disabled ? { disabled: true } : {}),
});

// 操作の前後で、操作できるものがどう変わったか
function uiChanges(before, after) {
  const a = new Map(before.controls.map((c) => [c.path, c]));
  const b = new Map(after.controls.map((c) => [c.path, c]));
  const changed = [];
  for (const [p, c] of b) {
    const o = a.get(p);
    if (!o) continue;
    const diff = Object.fromEntries(['text', 'value', 'disabled', 'focus'].filter((k) => JSON.stringify(o[k]) !== JSON.stringify(c[k])).map((k) => [k, [o[k] ?? null, c[k] ?? null]]));
    if (Object.keys(diff).length) changed.push({ path: p, ...diff });
  }
  const r = { appeared: [...b.values()].filter((c) => !a.has(c.path)).map((c) => row(c)), disappeared: [...a.keys()].filter((p) => !b.has(p)), changed };
  return r.appeared.length || r.disappeared.length || r.changed.length ? r : { none: true };
}

async function act(a, { cli }) {
  let spec = { action: a.action, target: a.target, role: a.role, value: a.value };
  if (a.do !== undefined) {
    if (a.target !== undefined || a.action !== undefined) return failed('USAGE', 'do と、target / action は、どちらか片方だけ指定してください');
    const p = parseDo(a.do);
    if (!p) return failed('DO_UNREADABLE', `do の文が読めません: ${a.do}`, { hint: '読めるのは「X を押す」「X を長押し」「X をダブルクリック」「X に Y と入力」と、"press X" "type Y into X" の形です。target と action でも指定できます' });
    spec = { ...p, role: a.role ?? p.role, value: a.value ?? p.value };
  }
  spec.action ??= spec.value !== undefined ? 'type' : 'press';
  if (spec.action === 'type' && spec.role === undefined) spec.role = 'textbox';
  if (spec.action === 'type' && spec.value === undefined) return failed('USAGE', 'action: type には value（入力する文字列）が必要です');
  if (spec.target === undefined && spec.role === undefined) return failed('USAGE', 'do か、target / role を指定してください');

  const within = a.within ? [f('within', a.within)] : [];
  const ui = await cli(['ui', ...within]);
  if (!ui.ok) return ui;
  let found = pick(ui.result.controls, spec);
  // 「遊ぶボタン」という表示そのものを探しているかもしれない。role を外した語で見つからなければ、元の語でも探す
  if (!found.length && a.do !== undefined && a.role === undefined && spec.action !== 'type') found = pick(ui.result.controls, { target: spec.target });
  if (a.index !== undefined && found.length) {
    if (a.index >= found.length) return failed('BAD_INDEX', `候補は ${found.length} 件です（index は 0〜${found.length - 1}）`, { candidates: found.slice(0, 20).map(row) });
    found = [found[a.index]];
  }
  if (found.length > 1) {
    return failed('AMBIGUOUS', `候補が ${found.length} 件あります。まだ何も操作していません。index か、target にパスを指定して、もう一度呼んでください`, { candidates: found.slice(0, 20).map(row), ...(found.length > 20 ? { more: found.length - 20 } : {}) });
  }
  if (!found.length) return notFound(spec, ui.result, within, cli);
  const c = found[0];
  if (c.disabled) {
    const why = await cli(['why', pos(c.path)]);
    return failed('DISABLED', `${c.path} は、いまは操作できません（まだ何も操作していません）`, { target: row(c), ...(why.ok ? { reasons: why.result.reasons } : {}) });
  }

  let sent;
  if (spec.action === 'type') {
    sent = await cli(['type_into', ...(a.submit ? ['--submit'] : []), ...(a.clear ? ['--clear'] : []), pos(c.path), pos(spec.value)]);
  } else if (c.in_window && c.window_origin && spec.action === 'press') {
    // 埋め込みの Window の中は click_node で指せないので、画面座標に直して押す
    sent = await cli(['input', pos('click'), pos(`${c.center[0] + c.window_origin[0]},${c.center[1] + c.window_origin[1]}`)]);
  } else {
    sent = await cli(['input', pos(KIND[spec.action]), pos(c.path), ...(spec.action.startsWith('scroll_') ? [pos(spec.action.slice(7))] : [])]);
  }
  if (!sent.ok) return sent;
  const out = { ok: true, action: spec.action, target: row(c), ...(sent.result.warnings?.length ? { warnings: sent.result.warnings } : {}) };
  // 凍結中は、進めないと届かない。既定では、押して離すまで（long_press は 30 フレーム）を進める
  if (sent.result.frozen) {
    const step = await cli(['step', pos(a.thenStep ?? `${(sent.result.span ?? 1) + 3}f`)]);
    if (!step.ok) return { ok: false, code: step.code, result: { ...out, ok: false, code: step.error.code, message: `入力は送りましたが、時間を進められませんでした: ${step.error.message}` } };
    out.stepped = step.result.frames;
  } else {
    await new Promise((r) => setTimeout(r, spec.action === 'long_press' ? 700 : 150)); // 動いているゲームに届くのを待つ
  }
  const after = await cli(['ui', ...within]);
  // 画面が変わって、within の範囲ごと無くなることもある。操作そのものは成功
  out.changes = after.ok ? uiChanges(ui.result, after.result) : { unknown: after.error.message };
  if (out.changes.none) out.note = '操作できるものの一覧に、変化はありません（効果が別の所に出ることもあります。godra_state / godra_diff / godra_logs で確かめてください）';
  return done(out);
}

// 見つからない理由を、分かる範囲で返す（隠れている・見えていない・そもそも無い）
async function notFound(spec, seen, within, cli) {
  const label = [spec.role && `role=${spec.role}`, spec.target !== undefined && JSON.stringify(spec.target)].filter(Boolean).join(' ');
  const all = await cli(['ui', '--all', ...within]);
  const hidden = all.ok ? pick(all.result.controls, spec) : [];
  if (hidden.length) {
    const why = await cli(['why', pos(hidden[0].path)]);
    return failed('NOT_CLICKABLE', `${label} はありますが、いまは操作できません（まだ何も操作していません）`, { candidates: hidden.slice(0, 5).map(row), ...(why.ok ? { reasons: why.result.reasons } : {}) });
  }
  return failed('NOT_FOUND', `${label} に合うものが、画面にありません`, { visible: seen.controls.slice(0, 30).map((c) => row(c)), ...(seen.controls.length > 30 ? { more: seen.controls.length - 30 } : {}) });
}

// ---------------------------------------------------------------- each

const NESTED = ['godra_each', 'godra_ab', 'godra_more'];
const full = (name) => (name.startsWith('godra_') ? name : `godra_${name}`);
const outcome = (r) => (r.ok ? { ok: true, result: r.result } : { ok: false, exit: r.code, error: r.error ?? r.result });

async function each(a, { invoke }) {
  const tool = full(a.tool);
  if (NESTED.includes(tool)) return failed('USAGE', `${tool} は、godra_each の中では使えません`);
  if (!a.cwds.length || a.cwds.length > 16) return failed('USAGE', 'cwds は 1〜16 個です');
  if (new Set(a.cwds.map((c) => path.resolve(c))).size !== a.cwds.length) return failed('USAGE', 'cwds に、同じフォルダがあります');
  if (a.args && Object.hasOwn(a.args, 'cwd')) return failed('USAGE', 'args に cwd は書けません（cwds で指定します）');
  const args = { ...(tool === 'godra_shot' ? { return: 'path' } : {}), ...a.args };
  const results = await Promise.all(a.cwds.map(async (cwd) => ({ cwd, ...outcome(await invoke(tool, { ...args, cwd })) })));
  return done({ ok: results.every((r) => r.ok), tool, results });
}

// ---------------------------------------------------------------- ab

// A/B で流せるもの（時間と入力を動かすもの）。権限は、それぞれの tool の判定に従う
const AB_TOOLS = ['input', 'input_seq', 'press', 'act', 'type_into', 'step', 'wait_for', 'freeze', 'thaw', 'exec', 'call', 'emit'].map((x) => `godra_${x}`);
const TOP = 200; // 差分に載せるノードの数（種類ごと）

async function ab(a, { cli, invoke }) {
  const sides = [];
  for (const [label, dir] of [['a', a.a], ['b', a.b]]) {
    if (!path.isAbsolute(dir)) return failed('USAGE', `${label} は絶対パスで指定してください: ${dir}`);
    try { sides.push({ label, cwd: dir, proj: findProject(dir) }); } catch (e) { return thrown(e instanceof GodraError ? e : new GodraError('NO_PROJECT', `${label}: ${e.message}`, { exit: EXIT.USAGE })); }
  }
  if (sides[0].proj.id === sides[1].proj.id) return failed('USAGE', 'a と b が、同じプロジェクトです。別の worktree を指定してください');
  const steps = [];
  for (const [i, s] of (a.steps ?? []).entries()) {
    if (s.kind !== undefined) {
      const { frames, ...ev } = s;
      if (frames !== undefined && (!Number.isInteger(frames) || frames < 1)) return failed('USAGE', `steps[${i}].frames は 1 以上の整数です`);
      steps.push({ tool: 'godra_input_seq', args: { events: [ev], thenStep: `${frames ?? 5}f` } });
    } else if (typeof s.tool === 'string' && AB_TOOLS.includes(full(s.tool)) && Object.keys(s).every((k) => ['tool', 'args'].includes(k)) && !Object.hasOwn(s.args ?? {}, 'cwd')) steps.push({ tool: full(s.tool), args: s.args ?? {} });
    else return failed('USAGE', `steps[${i}] が読めません`, { hint: `{ kind: "key", key: "Space", frames: 5 } のような入力か、{ tool, args } です。tool は ${AB_TOOLS.join(' / ')}（args に cwd は書けません）` });
  }
  const both = (fn) => Promise.all(sides.map(fn));
  const at = (s) => ({ cwd: s.cwd });
  try {
    // --- 起動（既定）。凍結して始めると、同じ入力が同じフレームに届く
    if (a.start !== false) {
      const argv = ['start', '--frozen', ...(a.scene ? [f('scene', a.scene)] : []), ...(a.restart ? ['--restart'] : []), ...(permission() === 'exec' ? [] : ['--no-exec'])];
      const r = await both((s) => cli([...argv, ...(a.seed ? [f('seed', path.resolve(s.cwd, a.seed))] : [])], at(s)));
      sides.forEach((s, i) => { s.started = r[i].ok; });
      const bad = r.findIndex((x) => !x.ok);
      if (bad >= 0) return failed('START_FAILED', `${sides[bad].label}（${sides[bad].cwd}）を起動できませんでした: ${r[bad].error.message}`, { hint: r[bad].error.code === 'ALREADY_RUNNING' ? 'restart: true で起動し直すか、start: false で、動いているものをそのまま使えます' : r[bad].error.hint });
    } else {
      // 動いているものを使うときは、これより前のログは数えない
      const r = await both((s) => cli(['logs', f('n', 0)], at(s)));
      sides.forEach((s, i) => { s.mark = r[i].ok ? r[i].result.mark : 0; });
    }
    // --- 比べる
    const compare = async () => {
      const [ta, tb] = await both((s) => {
        const live = readSession(s.proj.id);
        if (!live?.sock) throw new GodraError('NO_SESSION', `${s.label}（${s.cwd}）のセッションがありません`, { exit: EXIT.NO_SESSION, hint: 'start: false のときは、先に両方を godra_start してください' });
        return dumpCurrent(live.sock, { path: a.path ?? '/root', depth: 32, max: 5000, fields: [] });
      });
      return { d: diffTrees(flatten(ta.tree), flatten(tb.tree), { ignore: a.ignore ?? [], onlyProps: a.onlyProps ?? [] }), cut: ta.truncated || tb.truncated };
    };
    const short = (d) => ({ summary: d.summary, changed: d.changed.slice(0, 10).map(abNode), added: d.added.slice(0, 10), removed: d.removed.slice(0, 10) });
    let cur = await compare();
    let first = cur.d.same ? null : { step: 0, when: '操作の前（起動した時点）', ...short(cur.d) };
    let stopped = null;
    let ran = 0;
    for (const [i, s] of steps.entries()) {
      const r = await both((side) => invoke(s.tool, { ...s.args, cwd: side.cwd }));
      ran = i + 1;
      if (r[0].plain) return r[0]; // 権限・引数の誤り。両方とも同じ理由で動いていない
      cur = await compare();
      if (!cur.d.same && !first) first = { step: i + 1, when: `${i + 1} 番目の ${s.tool} のあと`, ...short(cur.d) };
      if (r.some((x) => !x.ok)) {
        stopped = { step: i + 1, tool: s.tool, a: outcome(r[0]), b: outcome(r[1]) };
        break; // 片方だけ進めても、比べる意味がない
      }
    }
    const logs = await both((s) => cli(['logs', '--errors', f('n', 50), ...(s.mark ? [f('since', s.mark)] : [])], at(s)));
    const errors = logs.map((r) => (r.ok ? r.result.lines : []));
    const { d } = cur;
    return done({
      same: d.same && !stopped && JSON.stringify(errors[0]) === JSON.stringify(errors[1]), steps: ran,
      a: { cwd: sides[0].cwd, id: sides[0].proj.id, errors: errors[0] }, b: { cwd: sides[1].cwd, id: sides[1].proj.id, errors: errors[1] },
      ...(stopped ? { failedStep: stopped } : {}),
      firstDivergence: first,
      diff: {
        summary: { onlyInA: d.summary.removed, onlyInB: d.summary.added, changed: d.summary.changed, props: d.summary.props },
        onlyInA: d.removed.slice(0, TOP), onlyInB: d.added.slice(0, TOP), changed: d.changed.slice(0, TOP).map(abNode),
      },
      ...(cur.cut ? { note: 'ノードが多すぎて、一部だけを比べました。path で範囲を絞ってください' } : {}),
    });
  } catch (e) {
    return thrown(e);
  } finally {
    if (!a.keep) await both(async (s) => { if (s.started) { const r = await cli(['stop'], at(s)); if (!r.ok) await cli(['stop', '--force'], at(s)); } });
  }
}
const abNode = (c) => ({ path: c.path, type: c.type, props: c.props.map((p) => ({ name: p.name, ...(Object.hasOwn(p, 'before') ? { a: p.before } : {}), ...(Object.hasOwn(p, 'after') ? { b: p.after } : {}) })) });

// ---------------------------------------------------------------- 定義

export const tools = {
  godra_act: {
    perm: 'input', long: true,
    description: '画面の操作を、表示テキストや役割で指定して行う（do: "遊ぶを押す"、または target / role / action）。押せる場所を探して操作し、凍結中なら届くまで進めて、画面がどう変わったかを返す。候補が複数なら、操作せずに candidates を返す（AMBIGUOUS）。見つからない・押せないときは、見えているもの、または理由を返す',
    props: {
      do: str('短い文。「X を押す」「X を長押し」「X をダブルクリック」「X に Y と入力」、"press X"、"type Y into X"'),
      target: str('表示テキスト（ボタンに重ねた Label も）・プレースホルダ・ツールチップ・ノード名・ノードのパスのどれか（完全一致が優先、なければ部分一致）'),
      role: { type: 'string', enum: Object.keys(ROLES), description: '役割で絞る（target なしでも可）' },
      action: { type: 'string', enum: ACTIONS, description: '操作（既定 press。value があれば type）' },
      value: str('type で入力する文字列'), clear: bool('type の前に全部消す'), submit: bool('type のあとに Enter を押す'),
      index: num('候補が複数あるときの番号（candidates の index）'), within: str('このノードの下だけ探す'), thenStep: amount('凍結中に、操作のあと進める量（例 30f、500ms。数値はフレーム数。既定は、入力が届くまで）'),
    },
    run: act,
  },
  godra_each: {
    perm: 'read', long: true, // 中で呼ぶ tool の権限は、それぞれ確かめる
    description: '同じ tool を、複数の worktree のセッションに並行して行い、結果をまとめて返す（起動・停止・入力・状態の読み取りなど）',
    props: { cwds: { type: 'array', items: 'string', description: 'プロジェクトの絶対パス（16 個まで）' }, tool: str('tool 名（例 godra_state、start）'), args: { type: 'object', description: 'その tool の引数（cwd を除く）' } },
    required: ['cwds', 'tool'],
    run: each,
  },
  godra_ab: {
    perm: 'input', long: true,
    description: 'A/B 比較。2 つの worktree（変更前と変更後）を凍結して起動し、同じ操作を流して、状態の差分（ノードの増減、プロパティの a と b の値）、初めて差が出た手、それぞれのエラーを返す。終わったら止める',
    props: {
      a: str('変更前の worktree の絶対パス'), b: str('変更後の worktree の絶対パス'),
      steps: { type: 'array', items: 'object', description: `流す操作。入力（{ kind: "key", key: "Space", frames: 5 }。godra_input_seq の要素と同じ形 + frames = そのあと進めるフレーム数、既定 5）か、{ tool, args }（${AB_TOOLS.map((x) => x.slice(6)).join(' / ')}）` },
      path: str('比べる範囲（ノードのパス。既定 /root）'), ignore: { type: 'array', items: 'string', description: '除くもの（godra_diff の ignore と同じ。例 position、/root/Main/Fx）' },
      onlyProps: { type: 'array', items: 'string', description: '比べるプロパティ名（グロブ可）' },
      scene: str('res://… のシーン'), seed: str('ユーザーデータのシード（相対パスなら、それぞれの worktree が基準）'), start: bool('false で、起動せずに、動いているセッションを使う'), restart: bool('起動中なら再起動する'), keep: bool('終わっても止めない'),
    },
    required: ['a', 'b'],
    run: ab,
  },
  godra_save_scenario: {
    perm: 'input',
    description: 'この MCP で行って成功した操作（最後の godra_start から）を、シナリオ（<name>.scenario.json）に保存する。godra_run で再生できる。godra_expect の確認も入る。読み取りだけの tool は入らない',
    props: { name: str('シナリオの名前'), out: str('保存先（.scenario.json で終わる、プロジェクトの中のパス。既定 <cwd>/<name>.scenario.json）'), description: str('説明'), force: bool('既存のファイルを上書きする'), clear: bool('保存したあと、記録を空にする') },
    required: ['name'],
    run: async (a, { journal, cwd }) => { try { return done(journal.save({ ...a, cwd })); } catch (e) { return thrown(e); } },
  },
  godra_more: {
    perm: 'read', long: true, noBudget: true,
    description: '切られた結果（truncated）の続きを読む。引数は、その知らせの more をそのまま渡す。ゲームには問い合わせ直さない。覚えているのは直近 20 件まで',
    props: { id: str('結果の番号（例 r3）'), at: str('結果の中の場所（JSON Pointer。例 /node/children。省略で全体）'), offset: num('何件目（文字列なら何文字目）から') },
    required: ['id'],
    run: async (a, { store, limit }) => {
      const hit = /^r\d+$/.test(a.id) ? store.get(a.id) : undefined;
      if (!hit) return failed('EXPIRED', `${a.id} は、もう覚えていません（直近 20 件まで）`, { hint: '元の tool を、もう一度呼んでください' });
      const r = page(hit.value, { id: a.id, at: a.at, offset: a.offset, limit });
      return r.error ? failed('BAD_POINTER', r.error) : done(r);
    },
  },
};
