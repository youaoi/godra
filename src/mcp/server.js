// stdio の MCP サーバ。CLI を --json で呼ぶだけの薄い層で、ロジックは持たない。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageRoot } from '../core/paths.js';
import { setting } from '../core/config.js';
import { str, num, bool, f, pos, cwd, allowExec } from './helpers.js';
import { KINDS } from '../core/input-kinds.js';

// 各 tool: 引数 → CLI の argv（と stdin）に変える
export const TOOLS = {
  godra_start: {
    description: 'Godot を起動して ready まで待つ（既定は headless。--gui は貸出つき）',
    props: { scene: str('res://… のシーン'), gui: bool('GUI で起動'), scenario: str('GUI 貸出のシナリオ名'), expect: str('想定時間（例 3m）'), frozen: bool('凍結して起動'), restart: bool('起動中なら再起動'), seed: str('ユーザーデータのシード（godra data export で作ったフォルダ）。同意ダイアログなどを済ませた状態から始める'), mergeOverride: bool('既存の override.cfg を退避して追記'), ttl: str('無操作で自動停止（既定 30m、0 で無効）'), rngSeed: num('乱数の種を固定する（0 以上の整数）'), clock: str('ゲームに見える日時を偽装する（ISO 日時か now）'), net: bool('マルチプレイヤーの接続を最初から包む（godra_net 用）') },
    argv: (a) => ['start', ...(a.scene ? [f('scene', a.scene)] : []), ...(a.gui ? ['--gui'] : []), ...(a.scenario ? [f('scenario', a.scenario)] : []), ...(a.expect ? [f('expect', a.expect)] : []), ...(a.frozen ? ['--frozen'] : []), ...(a.restart ? ['--restart'] : []), ...(a.seed ? [f('seed', a.seed)] : []), ...(a.mergeOverride ? ['--merge-override'] : []), ...(allowExec() ? [] : ['--no-exec']), ...(a.ttl ? [f('ttl', a.ttl)] : []), ...(a.rngSeed !== undefined ? [f('rng-seed', a.rngSeed)] : []), ...(a.clock ? [f('clock', a.clock)] : []), ...(a.net ? ['--net'] : [])],
  },
  godra_state: {
    description: 'ノードツリー・プロパティ・watch グループの状態を読む',
    props: { path: str('ノードのパス（例 /root/Main/Player）'), group: str('グループ名'), fields: str('カンマ区切りのプロパティ名'), depth: num('深さ'), max: num('最大件数'), diff: str('保存したスナップショットの名前。いまの状態との差分を返す（godra_snapshot で保存）') },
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
    description: '実行中のゲームで GDScript の式または文を実行する（任意コード実行。信頼できる環境のみ）',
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
    description: '入力を送る。key / action / text、マウス（click / double_click / long_press / mouse_move / drag / scroll。各 *_node はノードのパスで中心を指す。SubViewport の中のノードも可）、タッチ（touch / swipe / pinch / touch_down・touch_move・touch_up）、ゲームパッド（joy_button / joy_axis）。座標は画面（ビューポート）座標。value は、種類ごとの引数を空白で区切って渡す',
    props: {
      kind: { type: 'string', enum: KINDS },
      value: str('種類ごとの引数。key: キー名 / action: アクション名 / text: 文字列 / click・double_click・long_press・mouse_move・touch・touch_down・touch_move・touch_up: "x,y"（画面座標。godra_state の座標と同じ） / *_node: ノードのパス（/root/Main/PlayButton） / drag・swipe: "x1,y1 x2,y2" / drag_node: "pathA pathB" / scroll: "x,y down" / scroll_node: "path down" / pinch: "cx,cy"（from と to が必要） / joy_button: "番号" / joy_axis: "軸 値（-1.0〜1.0）"'),
      space: { type: 'string', enum: ['viewport', 'window'], description: '座標系。viewport（既定）は画面座標、window はウィンドウのピクセル座標' },
      at: str('いつ（例 3f, 200ms）'), hold: str('押している長さ（long_press の既定は 30f）'), thenStep: str('送ったあとに進める量（例 5f）'),
      button: num('マウスのボタン（1 左・2 右・3 中、既定 1）'), steps: num('drag / swipe / pinch の途中経過の数（既定 5、pinch は 8）'),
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
    props: { events: { type: 'array', items: 'object', description: `各要素は { kind: ${KINDS.join('|')}, … } のオブジェクト。項目は種類ごと（key | action | text | x,y,space,button | path | x2,y2,path2,steps | direction,amount | from,to,mode,angle | index,device | axis,value）と、at, hold` }, thenStep: str('送ったあとに進める量（例 5f）') },
    required: ['events'],
    argv: (a) => ['input', pos('seq'), pos('-'), ...(a.thenStep ? [f('then-step', a.thenStep)] : [])],
    stdin: (a) => JSON.stringify(a.events),
  },
  godra_freeze: { description: '時間を凍結する', props: {}, argv: () => ['freeze'] },
  godra_thaw: { description: '凍結を解いて進める', props: {}, argv: () => ['thaw'] },
  godra_shot: {
    description: 'スクリーンショットを撮る（GUI セッションのみ）。画像を返す。compare を付けると基準画像と比べる（違えば SHOT_MISMATCH。update で基準を作る・更新する）',
    props: {
      maxWidth: num('縮小する最大幅'), node: str('Control ノードだけ切り出す'),
      compare: str('比べる基準画像（PNG）のパス'), tolerance: str('違うピクセルの割合の許容（0〜1、既定 0.01）'), pixelTolerance: num('1 ピクセルあたりの色差の許容（0〜255、既定 2）'),
      mask: { type: 'array', items: 'string', description: '比べない範囲（x,y,w,h。複数可）' }, update: bool('基準画像を、いまの画面で作る・更新する（compare と一緒に）'), diffOut: str('差分画像（違うピクセルを赤で塗る）の出力先'),
    },
    argv: (a, tmp) => ['shot', f('o', tmp), ...(a.maxWidth ? [f('max-width', a.maxWidth)] : []), ...(a.node ? [f('node', a.node)] : []),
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

function run(argv, { cwd: dir, stdin } = {}) {
  return new Promise((resolve) => {
    const words = argv.filter((x) => typeof x === 'string');
    const positionals = argv.filter((x) => typeof x !== 'string').map((x) => x.pos);
    // コマンド名 → オプション → '--' → 位置引数 の順。値が '-' で始まっても、オプションとして読まれない
    const full = [words[0], '--json', ...words.slice(1), ...(positionals.length ? ['--', ...positionals] : [])];
    const child = spawn(process.execPath, [path.join(packageRoot(), 'bin', 'godra.js'), ...full], {
      cwd: dir || process.cwd(), stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ code: 1, out: '', err: e.message }));
    child.on('close', (code) => resolve({ code, out, err }));
    // CLI が stdin を読まずに先に終わる（セッションが無いなど）と、書き込みが EPIPE になる。
    // 拾わないとサーバごと落ちる。結果は終了コードと stderr で分かるので、ここでは何もしない。
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

const bad = (text) => ({ isError: true, content: [{ type: 'text', text }] });

// 公開するスキーマには、内部用の印（gated など）を出さない
const schemaOf = (d) => ({ type: d.type, description: d.description, ...(d.enum ? { enum: d.enum } : {}), ...(d.type === 'array' ? { items: { type: d.items === 'object' ? 'object' : 'string' } } : {}) });

// inputSchema に合うかを確かめる（型・enum・未知の引数・cwd）
export function validate(t, args) {
  const props = { ...t.props, cwd };
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return '引数はオブジェクトで渡してください';
  for (const k of Object.keys(args)) if (!Object.hasOwn(props, k)) return `未知の引数: ${k}`;
  for (const k of t.required ?? []) if (args[k] === undefined) return `引数 ${k} が必要です`;
  for (const [k, v] of Object.entries(args)) {
    const d = props[k];
    if (d.gated && !allowExec()) return `${k} は GDScript の式を評価するので、この MCP では無効です（GODRA_MCP_ALLOW_EXEC=1 または config.json の mcp.allowExec で有効にできます）`;
    if (d.type === 'array') {
      const ok = Array.isArray(v) && v.every((x) => (d.items === 'object' ? typeof x === 'object' && x !== null && !Array.isArray(x) : typeof x === 'string'));
      if (!ok) return `${k} は ${d.items === 'object' ? 'オブジェクト' : '文字列'}の配列です`;
    } else if (typeof v !== d.type || (d.type === 'number' && (!Number.isInteger(v) || v < 0))) {
      return `${k} は ${d.type === 'number' ? '0 以上の整数' : d.type} です`;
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

async function callTool(name, args = {}) {
  const t = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!t) return bad(`未知の tool: ${name}`);
  if (t.gated && !allowExec()) return bad(`${name} は任意コードを実行するので、この MCP では無効です（GODRA_MCP_ALLOW_EXEC=1 または config.json の mcp.allowExec で有効にできます）`);
  const problem = validate(t, args);
  if (problem) return bad(problem);
  // 0700 の専用フォルダに、推測されにくい名前で作る
  const tmpDir = t.image ? fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'godra-shot-')) : null;
  const tmp = tmpDir ? path.join(tmpDir, 'shot.png') : null;
  let r;
  try {
    r = await run(t.argv(args, tmp), { cwd: args.cwd ? path.resolve(args.cwd) : undefined, stdin: t.stdin?.(args) });
  } catch (e) {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }
  if (r.code !== 0) {
    let msg = r.err.trim() || r.out.trim();
    try {
      const j = JSON.parse(r.err.trim().split('\n').pop());
      msg = `${j.error.code}: ${j.error.message}${j.error.hint ? `\nhint: ${j.error.hint}` : ''}`;
    } catch { /* 文字列のまま */ }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    return { isError: true, content: [{ type: 'text', text: `exit ${r.code}\n${msg}` }] };
  }
  let result = r.out.trim();
  try { result = JSON.stringify(JSON.parse(result).result, null, 2); } catch { /* そのまま */ }
  const content = [{ type: 'text', text: result }];
  if (tmp && fs.existsSync(tmp)) {
    content.push({ type: 'image', data: fs.readFileSync(tmp).toString('base64'), mimeType: 'image/png' });
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  return { content };
}

export async function serve() {
  const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  const inflight = new Set();
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    const p = (async () => {
      try {
        if (method === 'initialize') {
          send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'godra', version: JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version } } });
        } else if (method === 'ping') {
          send({ id, result: {} });
        } else if (method === 'tools/list') {
          send({ id, result: { tools: Object.entries(TOOLS).filter(([, t]) => !t.gated || allowExec()).map(([name, t]) => [name, { ...t, props: Object.fromEntries(Object.entries(t.props).filter(([, d]) => !d.gated || allowExec())) }]).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.entries({ ...t.props, cwd }).map(([k, d]) => [k, schemaOf(d)])), ...(t.required ? { required: t.required } : {}) } })) } });
        } else if (method === 'tools/call') {
          send({ id, result: await callTool(params?.name, params?.arguments) });
        } else if (id !== undefined) {
          send({ id, error: { code: -32601, message: `未対応のメソッド: ${method}` } });
        }
      } catch (e) {
        if (id !== undefined) send({ id, error: { code: -32603, message: e.message } });
      }
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  });
  await new Promise((r) => rl.on('close', r));
  await Promise.all(inflight);
}
