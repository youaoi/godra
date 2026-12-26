// MCP の権限（read / input / exec）。「この MCP で、この tool・引数・値を使えるか」の判定は、すべてここで行う。
// 考え方と、以前の GODRA_MCP_ALLOW_EXEC との関係は docs/features/mcp-plus.md §1.1。
import { SETTINGS, fileConfig, setting } from './config.js';
import { EXIT, GodraError } from './errors.js';

export const LEVELS = ['read', 'input', 'exec'];
const rank = (l) => LEVELS.indexOf(l);

// ゲームを見るだけの tool。ここにも tool の定義（perm）にも無いものは input として扱う（足し忘れても、read で黙って使えない）
const READ = new Set([
  'godra_ps', 'godra_doctor', 'godra_gui_ls', 'godra_logs', 'godra_state', 'godra_find', 'godra_shot',
  'godra_snapshot', 'godra_diff', 'godra_ui', 'godra_why', 'godra_expect',
  'godra_perf', 'godra_physics', 'godra_audio', 'godra_userdir', 'godra_loads', 'godra_space',
  'godra_watch', 'godra_signals', 'godra_focus', 'godra_scenes', 'godra_timers',
  'godra_sessions', 'godra_limits', 'godra_crashes', 'godra_crop', 'godra_color', 'godra_annotate',
]);

// tool は使えても、もっと広い権限が要る引数・値
const NARROW = {
  godra_shot: { props: { update: 'input', diffOut: 'input' } }, // 任意の場所のファイルを書き換える
  godra_snapshot: { props: { force: 'input' }, values: { action: { save: 'input', rm: 'input' } } }, // 保存する（状態フォルダに書く）・保存済みのものを消す・上書きする
  godra_expect: { props: { timeout: 'input', frames: 'input' } }, // 凍結中のゲームを進める
  godra_init: { props: { force: 'exec' } }, // godra.toml（exec.disable など）や .github/workflows を、.bak に退避して置き換える。input の権限では、無いファイルを作るだけ
  godra_annotate: { props: { wireframe: 'input' } }, // 任意の場所の SVG を書く
  // ゲームの中にフックを置く・外す、状態のファイルを書くもの。見る（list / log / diff）だけなら read
  godra_watch: { values: { action: { add: 'input', stop: 'input', clear: 'input' } } },
  godra_signals: { values: { action: { on: 'input', stop: 'input', clear: 'input' } } },
  godra_loads: { values: { action: { start: 'input', stop: 'input' } } },
  godra_userdir: { values: { action: { snapshot: 'input' } } }, // 基準のファイルを書く
};

// 明示された値だけを返す（既定値は undefined）。「allowExec=0 と書いてある」と「何も書いていない」を区別する
function explicit(key) {
  const env = process.env[SETTINGS[key].env];
  if (env !== undefined && env !== '') return env;
  const v = key.split('.').reduce((o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), fileConfig());
  return v === '' ? undefined : v;
}

// いまの権限。両方が書いてあるときは、狭いほう
export function permission() {
  const want = explicit('mcp.permission');
  const old = explicit('mcp.allowExec');
  if (want === undefined) return setting('mcp.allowExec') ? 'exec' : 'input';
  if (!LEVELS.includes(want)) {
    throw new GodraError('CONFIG', `GODRA_MCP_PERMISSION（mcp.permission）は ${LEVELS.join(' | ')} です（いまは ${JSON.stringify(want)}）`, { exit: EXIT.USAGE, hint: '思ったより広い権限で動かないように、読めない値では起動しません' });
  }
  return want === 'exec' && old !== undefined && !setting('mcp.allowExec') ? 'input' : want;
}

export const sandboxed = () => permission() === 'exec' && setting('mcp.sandbox');
// 任意の GDScript を動かしてよいか（サンドボックス中は、exec の権限があっても不可）
export const rawExec = () => permission() === 'exec' && !setting('mcp.sandbox');
export const sandboxAllow = () => String(setting('mcp.sandboxAllow')).split(',').map((s) => s.trim()).filter(Boolean);

const levelOfTool = (name, t) => (t.gated ? 'exec' : t.perm ?? (READ.has(name) ? 'read' : 'input'));
const levelOfProp = (name, d, k) => (d.gated ? 'exec' : d.perm ?? NARROW[name]?.props?.[k] ?? 'read');
const levelOfValue = (name, k, v) => NARROW[name]?.values?.[k]?.[v] ?? 'read';

// exec の段階のうち、sandbox: true と書いた tool（godra_exec）だけは、サンドボックス中も使える
const can = (level, viaSandbox = false) => (level === 'exec' ? rawExec() || (viaSandbox && sandboxed()) : rank(permission()) >= rank(level));

function reason(what, level) {
  if (level === 'exec') {
    if (sandboxed()) return `${what} は任意の GDScript を動かすので、サンドボックス（GODRA_MCP_SANDBOX）では使えません。値を読む式だけなら godra_exec を使えます`;
    return `${what} は任意コード（GDScript）を実行するので、この MCP では無効です（いまの権限: ${permission()}。GODRA_MCP_PERMISSION=exec か GODRA_MCP_ALLOW_EXEC=1、または config.json の mcp.permission / mcp.allowExec で有効にできます）`;
  }
  return `${what} には ${level} の権限が必要です（いまの権限: ${permission()}。GODRA_MCP_PERMISSION=${level} または config.json の mcp.permission で変えられます）`;
}

// 使えない理由（使えるなら null）
export function denied(name, t, args = {}) {
  const lv = levelOfTool(name, t);
  if (!can(lv, t.sandbox)) return reason(name, lv);
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(t.props, k)) continue; // 未知の引数は validate が知らせる
    const d = t.props[k];
    const pl = levelOfProp(name, d, k);
    if (!can(pl)) return reason(`${name} の ${k}`, pl);
    const vl = typeof v === 'string' ? levelOfValue(name, k, v) : 'read';
    if (!can(vl)) return reason(`${name} の ${k}=${v}`, vl);
  }
  return null;
}

// いまの権限で見せる形（使えない引数と値を除く）。tool ごと使えないなら null
export function visible(name, t) {
  if (!can(levelOfTool(name, t), t.sandbox)) return null;
  const props = {};
  for (const [k, d] of Object.entries(t.props)) {
    if (!can(levelOfProp(name, d, k))) continue;
    props[k] = d.enum ? { ...d, enum: d.enum.filter((v) => can(levelOfValue(name, k, v))) } : d;
  }
  return { ...t, props };
}
