// stdio の MCP サーバ。tool は、CLI を --json で呼ぶだけの薄い層。いくつかの呼び出しをまとめるもの（run を持つ tool）は src/mcp/tools/agent.js。
// 権限は core/mcpperm.js、出力の上限は budget.js、操作の記録は journal.js。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageRoot, sessionDir } from '../core/paths.js';
import { intOf, setting } from '../core/config.js';
import { ctlRequest } from '../core/ctl.js';
import { EXIT } from '../core/errors.js';
import { findProject } from '../core/project.js';
import { denied, permission, sandboxAllow, sandboxed, visible } from '../core/mcpperm.js';
import { str, num, bool, amount, f, pos, cwd, errorText, imageContent, noExecArgs, runCli } from './helpers.js';
import { KINDS } from '../core/input-kinds.js';
import { Store, changes, render, summarize } from './budget.js';
import { Journal } from './journal.js';
import { isArtifactFile, pathProblem } from './pathguard.js';
import { TEMPLATES, listResources, readResource } from './resources.js';
import { getPrompt, listPrompts } from './prompts.js';

const MAX_WIDTH = 1568; // 画像を読むモデルの多くが、これより大きい画像を内部で縮める

// 各 tool: 引数 → CLI の argv（と stdin）に変える
export const TOOLS = {
  godra_start: {
    description: 'Godot を起動して ready まで待つ（既定は headless。--gui は貸出つき）',
    props: { scene: str('res://… のシーン'), gui: bool('GUI で起動'), scenario: str('GUI 貸出のシナリオ名'), expect: str('想定時間（例 3m）'), frozen: bool('凍結して起動'), restart: bool('起動中なら再起動'), seed: str('ユーザーデータのシード（godra data export で作ったフォルダ）。同意ダイアログなどを済ませた状態から始める'), mergeOverride: bool('既存の override.cfg を退避して追記'), ttl: str('無操作で自動停止（既定 30m、0 で無効）'), rngSeed: num('乱数の種を固定する（0 以上の整数）'), clock: str('ゲームに見える日時を偽装する（ISO 日時か now）'), net: bool('マルチプレイヤーの接続を最初から包む（godra_net 用）'), shareCache: str('.godot/ のインポートキャッシュを複製する元の worktree'), label: str('ラベル（k=v をカンマ区切り。例 task=42,owner=a）'), name: str('セッションの名前') },
    argv: (a) => ['start', ...(a.scene ? [f('scene', a.scene)] : []), ...(a.gui ? ['--gui'] : []), ...(a.scenario ? [f('scenario', a.scenario)] : []), ...(a.expect ? [f('expect', a.expect)] : []), ...(a.frozen ? ['--frozen'] : []), ...(a.restart ? ['--restart'] : []), ...(a.seed ? [f('seed', a.seed)] : []), ...(a.mergeOverride ? ['--merge-override'] : []), ...noExecArgs(), ...(a.ttl ? [f('ttl', a.ttl)] : []), ...(a.rngSeed !== undefined ? [f('rng-seed', a.rngSeed)] : []), ...(a.clock ? [f('clock', a.clock)] : []), ...(a.net ? ['--net'] : []), ...(a.shareCache ? [f('share-cache', a.shareCache)] : []), ...String(a.label ?? '').split(',').filter(Boolean).map((l) => f('label', l)), ...(a.name ? [f('name', a.name)] : [])],
  },
  godra_state: {
    description: 'ノードツリー・プロパティ・watch グループの状態を読む',
    props: { path: str('ノードのパス（例 /root/Main/Player）'), group: str('グループ名'), fields: str('カンマ区切りのプロパティ名'), depth: num('深さ（path と一緒に）'), max: num('最大件数'), diff: str('保存したスナップショットの名前。いまの状態との差分を返す（godra_snapshot で保存）') },
    check: (a) => (a.depth !== undefined && !a.path && !a.diff ? 'depth は path と一緒に指定してください（path が無いときは watch グループの状態を返し、深さは使いません）' : null),
    argv: (a) => ['state', ...(a.path ? [pos(a.path)] : []), ...(a.group ? [f('group', a.group)] : []), ...(a.fields ? [f('fields', a.fields)] : []), ...(a.depth !== undefined ? [f('depth', a.depth)] : []), ...(a.max !== undefined ? [f('max', a.max)] : []), ...(a.diff ? [f('diff', a.diff)] : [])],
  },
  godra_find: {
    description: '名前のパターンでノードを探す',
    props: { pattern: str('グロブ（例 *Enemy*）'), type: str('ノード型'), max: num('最大件数') },
    required: ['pattern'],
    argv: (a) => ['find', pos(a.pattern), ...(a.type ? [f('type', a.type)] : []), ...(a.max !== undefined ? [f('max', a.max)] : [])],
  },
  godra_exec: {
    gated: true,
    sandbox: true, // サンドボックス中も使える（許可リスト方式の評価器に切り替わる）
    description: '実行中のゲームで GDScript の式または文を実行する（任意コード実行。信頼できる環境のみ）',
    sandboxDescription: '実行中のゲームで、値を読む式を 1 つ評価する（サンドボックス）。書けるのは、演算・比較・a if c else b・プロパティ・添字・許可されたメソッドだけで、代入・文・ファイル操作はできない。名前は tree / root / scene / autoload。例: scene.get_node("Player").position.x > 100',
    props: { code: str('GDScript') },
    required: ['code'],
    argv: () => ['exec', pos('-')],
    stdin: (a) => a.code,
  },
  godra_logs: {
    description: 'Godot のログを読む',
    props: { n: num('末尾の行数'), since: str('前回の mark（バイト位置）'), errors: bool('エラーだけ') },
    argv: (a) => ['logs', ...(a.n !== undefined ? [f('n', a.n)] : []), ...(a.since ? [f('since', a.since)] : []), ...(a.errors ? ['--errors'] : [])],
  },
  godra_step: {
    description: '凍結中のゲームを進める（フレーム数・ミリ秒・条件）',
    props: { n: num('進めるフレーム数'), ms: str('ミリ秒で進める（例 500ms）'), until: { ...str('この式が真になるまで（GDScript の式。exec と同じ扱い）'), gated: true }, maxMs: str('--until の上限（例 5s）'), report: { type: 'array', items: { type: 'string' }, description: '前後の値を報告する式（GDScript の式。exec と同じ扱い）', gated: true } },
    argv: (a) => ['step', ...(a.n !== undefined ? [pos(a.n)] : []), ...(a.ms ? [f('ms', a.ms)] : []), ...(a.until ? [f('until', a.until)] : []), ...(a.maxMs ? [f('max-ms', a.maxMs)] : []), ...(a.report ?? []).map((r) => f('report', r))],
  },
  godra_input: {
    description: '入力を送る。key / action / text、マウス（click / double_click / long_press / mouse_move / drag / scroll。各 *_node はノードのパスで中心を指す。SubViewport の中のノードと 3D ノードも可）、視点の操作（look: 相対マウス移動）、タッチ（touch / swipe / pinch / touch_down・touch_move・touch_up）、ゲームパッド（joy_button / joy_axis）。座標は画面（ビューポート）座標。value は、種類ごとの引数を空白で区切って渡す',
    props: {
      kind: { type: 'string', enum: KINDS },
      value: str('種類ごとの引数。key: キー名 / action: アクション名 / text: 文字列 / click・double_click・long_press・mouse_move・touch・touch_down・touch_move・touch_up: "x,y"（画面座標。godra_state の座標と同じ） / *_node: ノードのパス（/root/Main/PlayButton） / look: "dx,dy"（右と下が正） / drag・swipe: "x1,y1 x2,y2" / drag_node: "pathA pathB" / scroll: "x,y down" / scroll_node: "path down" / pinch: "cx,cy"（from と to が必要） / joy_button: "番号" / joy_axis: "軸 値（-1.0〜1.0）"'),
      space: { type: 'string', enum: ['viewport', 'window'], description: '座標系。viewport（既定）は画面座標、window はウィンドウのピクセル座標' },
      at: str('いつ（例 3f, 200ms）'), hold: str('押している長さ（long_press の既定は 30f）'), thenStep: amount('送ったあとに進める量（例 5f。数値はフレーム数）'),
      button: num('マウスのボタン（1 左・2 右・3 中、既定 1）'), steps: num('drag / swipe / pinch / look を何段階に分けるか（既定 5、pinch は 8、look は 1）'),
      amount: str('scroll の量（factor。既定 1）'), from: str('pinch の最初の 2 点間の距離（ピクセル）'), to: str('pinch の最後の 2 点間の距離'),
      mode: { type: 'string', enum: ['both', 'gesture', 'touches'], description: 'pinch の送り方。both（既定）は MagnifyGesture と 2 点のタッチの両方、gesture は MagnifyGesture だけ、touches は 2 点のタッチだけ' },
      angle: str('pinch の 2 点を結ぶ線の角度（度、既定 0＝水平）'), index: num('touch 系の指の番号（既定 0）'), device: num('joy_button / joy_axis のデバイス番号（既定 0）'),
    },
    required: ['kind', 'value'],
    argv: (a) => ['input', pos(a.kind), ...(a.kind === 'text' ? [pos(a.value)] : a.value.trim().split(/\s+/).map(pos)), ...(a.space ? [f('space', a.space)] : []), ...(a.at ? [f('at', a.at)] : []), ...(a.hold ? [f('hold', a.hold)] : []), ...(a.thenStep ? [f('then-step', a.thenStep)] : []),
      ...['button', 'steps', 'amount', 'from', 'to', 'mode', 'angle', 'index', 'device'].filter((k) => a[k] !== undefined).map((k) => f(k, a[k]))],
  },
  godra_input_seq: {
    description: '複数の入力をまとめて送る（イベントの配列。ファイルは読まない）。godra_input で送れる種類は、すべて入る',
    props: { events: { type: 'array', items: 'object', description: `各要素は { kind: ${KINDS.join('|')}, … } のオブジェクト。項目は種類ごと（key | action | text | x,y,space,button | path | dx,dy,space,steps（look） | x2,y2,path2,steps | direction,amount | from,to,mode,angle | index,device | axis,value）と、at, hold` }, thenStep: amount('送ったあとに進める量（例 5f。数値はフレーム数）') },
    required: ['events'],
    argv: (a) => ['input', pos('seq'), pos('-'), ...(a.thenStep ? [f('then-step', a.thenStep)] : [])],
    stdin: (a) => JSON.stringify(a.events),
  },
  godra_freeze: { description: '時間を凍結する', props: {}, argv: () => ['freeze'] },
  godra_thaw: { description: '凍結を解いて進める', props: {}, argv: () => ['thaw'] },
  godra_shot: {
    description: 'スクリーンショットを撮る（GUI セッションのみ）。既定は画像を返す。return: "path" でファイルのパスだけ（文脈を使わない）、"both" で両方。compare を付けると基準画像と比べる（違えば SHOT_MISMATCH。update で基準を作る・更新する）',
    props: {
      return: { type: 'string', enum: ['image', 'path', 'both'], description: '返すもの。image（既定）: 画像 / path: 保存したファイルのパス / both: 両方' },
      maxWidth: num('縮小する最大幅。省略時は 1568（0 で縮小しない。compare のときは縮小しない）'), node: str('Control ノードだけ切り出す'),
      compare: str('比べる基準画像（PNG）のパス'), tolerance: str('違うピクセルの割合の許容（0〜1、既定 0.01）'), pixelTolerance: num('1 ピクセルあたりの色差の許容（0〜255、既定 2）'),
      mask: { type: 'array', items: 'string', description: '比べない範囲（x,y,w,h。複数可）' }, update: bool('基準画像を、いまの画面で作る・更新する（compare と一緒に）'), diffOut: str('差分画像（違うピクセルを赤で塗る）の出力先'),
    },
    // tmp: 画像だけを返すときの一時ファイル。パスを返すときは、セッションの shots フォルダに残す
    argv: (a, tmp) => ['shot', ...(tmp ? [f('o', tmp)] : []), ...((a.maxWidth ?? (a.compare ? 0 : MAX_WIDTH)) ? [f('max-width', a.maxWidth ?? MAX_WIDTH)] : []), ...(a.node ? [f('node', a.node)] : []),
      ...(a.compare ? [f('compare', a.compare)] : []), ...(a.tolerance ? [f('tolerance', a.tolerance)] : []), ...(a.pixelTolerance !== undefined ? [f('pixel-tolerance', a.pixelTolerance)] : []),
      ...(a.mask ?? []).map((m) => f('mask', m)), ...(a.update ? ['--update'] : []), ...(a.diffOut ? [f('diff-out', a.diffOut)] : [])],
    image: true,
  },
  godra_stop: { description: 'セッションを止める', props: { force: bool('強制終了') }, argv: (a) => ['stop', ...(a.force ? ['--force'] : [])] },
  godra_ps: { description: '起動中のセッションの一覧', props: {}, argv: () => ['ps'] },
  godra_doctor: { description: 'Godot・状態ディレクトリ・残骸の確認', props: {}, argv: () => ['doctor'] },
  godra_gui_ls: { description: 'GUI の貸出状況', props: {}, argv: () => ['gui', pos('ls')] },
};

// src/mcp/tools/*.js の拡張 tool（export const tools = { godra_xxx: { description, props, required?, argv, stdin?, image?, gated? } }）
{
  const dir = fileURLToPath(new URL('./tools/', import.meta.url));
  let files = [];
  try { files = fs.readdirSync(dir).filter((x) => x.endsWith('.js')).sort(); } catch { /* 無い */ }
  for (const file of files) {
    const m = await import(pathToFileURL(path.join(dir, file)).href);
    for (const [name, t] of Object.entries(m.tools ?? {})) {
      if (Object.hasOwn(TOOLS, name)) throw new Error(`tool が重複しています: ${name}（${file}）`);
      TOOLS[name] = t;
    }
  }
}

const bad = (text) => ({ isError: true, content: [{ type: 'text', text }] });

// 出力の量を選べる tool（JSON で、大きくなりうる、見るためのもの）
const VIEWS = new Set(['godra_state', 'godra_find', 'godra_ui', 'godra_physics', 'godra_space', 'godra_audio', 'godra_timers', 'godra_perf', 'godra_ps']);
const VIEW_PROPS = { output: { type: 'string', enum: ['full', 'summary', 'changes'], description: 'full（既定）/ summary: 件数と見本だけ / changes: 同じ引数の前回の結果との差分だけ' } };
// 上限そのものはすべての tool に効く。引数として見せるのは、長くなりうるものだけ（一覧も文脈を使うので）
const LONG = new Set([...VIEWS, 'godra_logs', 'godra_diff', 'godra_snapshot', 'godra_exec', 'godra_call', 'godra_run', 'godra_test', 'godra_watch', 'godra_signals', 'godra_userdir', 'godra_loads', 'godra_monkey']);
const MAX_CHARS = { maxChars: num('結果の文字数の上限（この 1 回だけ。0 で無制限）') };
// 切ったときに、絞り込み方も知らせる
const HINTS = {
  godra_state: 'path・fields・depth・max で範囲を絞るか、output: "summary" を使うと、短くなります', godra_ui: 'within で範囲を絞るか、output: "summary" を使うと、短くなります',
  godra_space: 'path・type・region・max で範囲を絞れます',
  godra_logs: 'errors: true で絞るか、since に前回の mark を渡すと、新しい行だけになります', godra_diff: 'ignore / onlyProps で絞れます', godra_snapshot: 'show は長くなります。godra_diff や godra_state の path で絞れます',
};
const propsOf = (name, t) => ({ ...(VIEWS.has(name) ? VIEW_PROPS : {}), ...(LONG.has(name) || t.long ? MAX_CHARS : {}), ...t.props, cwd });

// 公開するスキーマには、内部用の印（gated など）を出さない
const schemaOf = (d) => ({ type: d.alsoNumber ? ['string', 'number'] : d.type, description: d.description, ...(d.enum ? { enum: d.enum } : {}), ...(d.type === 'array' ? { items: { type: d.items === 'object' ? 'object' : 'string' } } : {}) });

// inputSchema に合うかを確かめる（型・enum・未知の引数・cwd）
export function validate(t, args, props = { ...t.props, cwd }) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return '引数はオブジェクトで渡してください';
  for (const k of Object.keys(args)) if (!Object.hasOwn(props, k)) return `未知の引数: ${k}`;
  for (const k of t.required ?? []) if (args[k] === undefined) return `引数 ${k} が必要です`;
  for (const [k, v] of Object.entries(args)) {
    const d = props[k];
    if (d.alsoNumber && typeof v === 'number') {
      if (!Number.isInteger(v) || v < 0) return `${k} は 0 以上の整数か、"5f" / "500ms" の文字列です`;
    } else if (d.type === 'array') {
      const ok = Array.isArray(v) && v.every((x) => (d.items === 'object' ? typeof x === 'object' && x !== null && !Array.isArray(x) : typeof x === 'string'));
      if (!ok) return `${k} は ${d.items === 'object' ? 'オブジェクト' : '文字列'}の配列です`;
    } else if (d.type === 'object') {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return `${k} はオブジェクトです`;
    } else if (typeof v !== d.type || (d.type === 'number' && (v < 0 || !(d.fraction ? Number.isFinite(v) : Number.isInteger(v))))) {
      return `${k} は ${d.type === 'number' ? (d.fraction ? '0 以上の数' : '0 以上の整数') : d.type} です`;
    }
    if (typeof v === 'string' && (v.includes('\0') || v.length > 100_000)) return `${k} の値が不正です`;
    if (d.enum && !d.enum.includes(v)) return `${k} は ${d.enum.join(' | ')} のどれかです`;
  }
  if (args.cwd !== undefined) {
    if (!path.isAbsolute(args.cwd) && !setting('mcp.allowRelativeCwd')) return 'cwd は絶対パスで指定してください（相対パスを許すには GODRA_MCP_ALLOW_RELATIVE_CWD=1 または config.json の mcp.allowRelativeCwd）';
    const abs = path.resolve(args.cwd);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return 'cwd は存在するフォルダを指定してください';
  }
  return null;
}

// 結果を覚えておくもの。サーバ（1 つの MCP セッション）が生きている間だけ
const store = new Store(); // 切った結果の全体（godra_more で読む）
const last = new Store({ maxItems: 50 }); // 同じ呼び出しの前回の結果（output: "changes" で使う）
const journal = new Journal(); // 成功した操作（godra_save_scenario で書き出す）

const usage = (message) => ({ ok: false, plain: true, error: { message } });
const cwdOf = (args) => (args.cwd ? path.resolve(args.cwd) : process.cwd());

// tool を 1 つ動かす。表示の形にする前の結果 { ok, code, result | error, images? } を返す。権限と引数の検証も、ここで行う
async function execTool(name, args = {}) {
  const t = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!t) return usage(`未知の tool: ${name}`);
  const isObject = typeof args === 'object' && args !== null && !Array.isArray(args);
  const problem = denied(name, t, isObject ? args : {}) ?? validate(t, args, propsOf(name, t)) ?? t.check?.(args);
  if (problem) return usage(problem);
  const dir = cwdOf(args);
  const pathBad = pathProblem(name, args, dir); // ファイルを書く引数は、書いてよい場所だけ（src/mcp/pathguard.js）
  if (pathBad) return usage(pathBad);
  // CLI を呼び、成功した操作を記録する
  const cli = async (argv, { stdin, cwd: at = dir } = {}) => {
    const ticket = journal.ticket();
    const r = await runCli(argv, { cwd: at, stdin });
    if (r.ok) journal.add(ticket, argv, { cwd: at, stdin, result: r.result });
    return r;
  };
  if (t.run) return t.run(args, { cli, cwd: dir, invoke: execTool, store, journal, limit: limitOf(args) });
  if (name === 'godra_exec' && sandboxed()) return sandboxEval(args.code, dir);
  if (!t.image || t.textOnly?.(args)) { // textOnly: この引数では画像を作らない
    const r = await cli(t.argv(args), { stdin: t.stdin?.(args) });
    return r.ok && t.present ? { ...r, result: t.present(r.result, args) } : r; // present: 結果の見せ方を変える（format など）
  }
  return shot(t, args, cli);
}

async function shot(t, args, cli) {
  const want = args.return ?? 'image';
  // 0700 の専用フォルダに、推測されにくい名前で作る
  const tmpDir = want === 'image' ? fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'godra-shot-')) : null;
  try {
    const r = await cli(t.argv(args, tmpDir && path.join(tmpDir, 'shot.png')));
    if (!r.ok || want === 'path') return r;
    // 読むのは、自分が頼んだ一時ファイル、または godra の成果物のフォルダの中だけ（ブリッジが返した path を、そのまま読まない）
    const own = tmpDir && path.join(tmpDir, 'shot.png');
    const trusted = own ?? (typeof r.result.path === 'string' && isArtifactFile(r.result.path) ? r.result.path : null);
    const img = trusted ? imageContent(trusted) : { note: '返されたパスが godra の成果物のフォルダの外なので、画像を添えていません' };
    const { path: file, ...rest } = r.result;
    return { ...r, result: { ...(tmpDir ? rest : r.result), ...(img.note ? { note: img.note } : {}) }, images: img.content ? [img.content] : [] }; // 一時ファイルのパスは、消えるので返さない
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// サンドボックスの式の評価。CLI には無いコマンドなので、supervisor に直接送る。
// サンドボックスのときは、起動系の tool がすべて --no-exec を付ける（helpers.js の noExecArgs）。sandbox_eval は、--no-exec のセッションでも通る
// （bridge/ext/sandbox.json は exec: false。許可リスト方式の式だけで、任意の GDScript ではない）。そのぶん、exec.log への記録は、ここで行う
function logSandbox(id, code, allow) {
  const file = path.join(sessionDir(id), 'exec.log');
  try { if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`); } catch { /* まだ無い */ }
  fs.appendFileSync(file, `${new Date().toISOString()} sandbox_eval ${JSON.stringify({ code, allow })}\n`, { mode: 0o600 });
}

async function sandboxEval(code, dir) {
  try {
    const { liveSession } = await import('../cli/main.js');
    const proj = findProject(dir);
    const s = liveSession(proj);
    const allow = sandboxAllow();
    try { logSandbox(proj.id, code, allow); } catch { /* 記録できなくても、式は読み取りだけ */ }
    return { ok: true, code: 0, result: await ctlRequest(s.sock, 'sandbox_eval', { code, allow }, 15_000) };
  } catch (e) {
    return { ok: false, code: e.exit ?? EXIT.GAME, error: { code: e.code, message: e.message, hint: e.hint } };
  }
}

// 1 回の結果の上限（文字数）。0 は無制限。小さすぎると何も読めないので、500 は残す
function limitOf(args) {
  const n = args.maxChars ?? intOf(setting('mcp.maxChars'), 'GODRA_MCP_MAX_CHARS（mcp.maxChars）');
  return n === 0 ? 0 : Math.max(500, n);
}

// tools/call の答え: 結果の JSON が 1 つ目、切ったときの知らせが 2 つ目の text
async function callTool(name, args = {}) {
  const t = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  const r = await execTool(name, args);
  if (r.plain) return bad(r.error.message);
  const text = (x) => ({ type: 'text', text: x });
  const limit = limitOf(args);
  if (!r.ok) {
    const out = render(r.result !== undefined ? r.result : errorText(r), limit, store, { dense: true });
    return { isError: true, content: [text(out.text), ...(out.notice ? [text(JSON.stringify(out.notice))] : [])] };
  }
  if (t.noBudget) return { content: [text(JSON.stringify(r.result))] };
  let { result } = r;
  const notes = [];
  if (VIEWS.has(name)) {
    const { output = 'full', maxChars, ...rest } = args;
    const key = JSON.stringify([name, cwdOf(args), Object.entries({ ...rest, cwd: undefined }).filter(([, v]) => v !== undefined).sort()]);
    const prev = last.set(key, result);
    if (output === 'summary') {
      const id = store.put(result);
      result = summarize(result);
      notes.push({ summary: true, message: '件数と見本だけです。全体は godra_more で取れます', more: { tool: 'godra_more', arguments: { id, at: '' } } });
    } else if (output === 'changes') {
      if (prev) result = { since: `${((Date.now() - prev.at) / 1000).toFixed(1)} 秒前の同じ呼び出し`, ...changes(prev.value, result) };
      else notes.push({ baseline: true, message: '同じ引数の前回の結果が無いので、全体を返しました。次から差分になります' });
    }
  }
  const out = render(result, limit, store, { tail: name === 'godra_logs' ? '/lines' : undefined, hint: HINTS[name], dense: !!t.run });
  if (out.notice) notes.push(out.notice);
  return { content: [text(out.text), ...notes.map((n) => text(JSON.stringify(n))), ...(r.images ?? [])] };
}

function listTools() {
  return Object.entries(TOOLS).map(([name, t]) => [name, visible(name, t)]).filter(([, t]) => t).map(([name, t]) => ({
    name, description: t.sandboxDescription && sandboxed() ? t.sandboxDescription : t.description,
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(Object.entries(propsOf(name, t)).map(([k, d]) => [k, schemaOf(d)])),
      ...(t.required ? { required: t.required } : {}),
    },
  }));
}

const instructions = () => `Godot のゲームを、エディタなしで動かして操作・観測します。権限は ${permission()}${sandboxed() ? '（exec はサンドボックス）' : ''} です。`
  + '画面を操作するときは、godra_ui で見て godra_act で動かすのが簡単です。結果が長いと切られ、2 つ目の text に続きの取り方（godra_more）が入ります。';

const METHODS = {
  initialize: (p) => ({
    protocolVersion: p?.protocolVersion ?? '2025-03-26', capabilities: { tools: {}, resources: {}, prompts: {} },
    serverInfo: { name: 'godra', version: JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version }, instructions: instructions(),
  }),
  ping: () => ({}),
  'tools/list': () => ({ tools: listTools() }),
  'tools/call': (p) => callTool(p?.name, p?.arguments),
  'resources/list': () => ({ resources: listResources() }),
  'resources/templates/list': () => ({ resourceTemplates: TEMPLATES }),
  'resources/read': async (p) => ({ contents: await readResource(p?.uri) }),
  'prompts/list': () => ({ prompts: listPrompts() }),
  'prompts/get': (p) => getPrompt(p?.name, p?.arguments),
};

export async function serve() {
  permission(); // 設定が読めないときは、動き始める前に知らせる（exit 2）
  limitOf({});
  const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  const inflight = new Set();
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (typeof msg !== 'object' || msg === null) return;
    const { id, method, params } = msg;
    const p = (async () => {
      try {
        if (typeof method === 'string' && Object.hasOwn(METHODS, method)) send({ id, result: await METHODS[method](params) });
        else if (id !== undefined) send({ id, error: { code: -32601, message: `未対応のメソッド: ${method}` } });
      } catch (e) {
        if (id !== undefined) send({ id, error: { code: e.rpc ?? -32603, message: e.message } });
      }
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  });
  await new Promise((r) => rl.on('close', r));
  await Promise.all(inflight);
}
