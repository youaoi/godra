// godra input の「種類」の定義と検証。CLI の引数、seq の JSON、MCP の入力は、すべてここを通って、同じ形のイベント（spec）になる。
// 不正な値（NaN・範囲外・未知の種類・パスの形・未知の項目）は、ブリッジに送る前に USAGE（exit 2）で止める。
import { EXIT, GodraError } from './errors.js';

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, ...(hint ? { hint } : {}) });

const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)$/;
export const COORD_MAX = 1_000_000;
export const MAX_STAGED = 50_000; // 1 回の input がブリッジで展開されたあとのイベントの数の上限（bridge/lib/input_stage.gd の MAX_STAGED と同じ。text の 10,000 文字は 20,000 個）

// ---- 値の検証。どれも「正規化した値」を返し、不正なら USAGE を投げる
function toNumber(v, label) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && DECIMAL.test(v.trim()) ? Number(v.trim()) : NaN);
  if (!Number.isFinite(n)) throw usage(`${label} は数値で指定してください（指定: ${JSON.stringify(v)}）`);
  return n;
}
const range = (lo, hi, { exclusiveLo = false } = {}) => (v, label) => {
  const n = toNumber(v, label);
  if (n < lo || n > hi || (exclusiveLo && n <= lo)) throw usage(`${label} は ${exclusiveLo ? `${lo} より大きく` : `${lo} 以上`}、${hi} 以下の数値で指定してください（指定: ${JSON.stringify(v)}）`);
  return n;
};
const int = (lo, hi) => (v, label) => {
  const n = toNumber(v, label);
  if (!Number.isInteger(n) || n < lo || n > hi) throw usage(`${label} は ${lo}〜${hi} の整数で指定してください（指定: ${JSON.stringify(v)}）`);
  return n;
};
const coord = range(-COORD_MAX, COORD_MAX);
const str = (max = 1000) => (v, label) => {
  if (typeof v !== 'string' || v === '' || v.length > max || v.includes('\0')) throw usage(`${label} は 1〜${max} 文字の文字列で指定してください`);
  return v;
};
const nodePath = (v, label) => {
  if (typeof v !== 'string' || !v.startsWith('/') || v.length > 4096 || /[\0-\x1f]/.test(v) || v.includes('//') || (v.length > 1 && v.endsWith('/'))) {
    throw usage(`${label} はノードの絶対パスで指定してください（例: /root/Main/PlayButton。指定: ${JSON.stringify(v)}）`, 'godra find <pattern> で探せます');
  }
  return v;
};
const oneOf = (...vals) => (v, label) => {
  if (!vals.includes(v)) throw usage(`${label} は ${vals.join(' | ')} のどれかです（指定: ${JSON.stringify(v)}）`);
  return v;
};
const space = oneOf('viewport', 'window');

// "3f" / "200ms" / 数値（フレーム）/ { f } / { ms } → { f } か { ms }
export function whenOf(v, label) {
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    if (Number.isFinite(v.f) && v.f >= 0) return { f: Math.round(v.f) };
    if (Number.isFinite(v.ms) && v.ms >= 0) return { ms: Math.round(v.ms) };
  } else {
    const m = /^(\d+(?:\.\d+)?)(f|ms|s|m)?$/.exec(String(v));
    if (m) {
      const unit = m[2] ?? 'f';
      if (unit === 'f') return { f: Math.round(Number(m[1])) };
      return { ms: Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[unit]) };
    }
  }
  throw usage(`${label} の値が読めません: ${JSON.stringify(v)}`, '例: 3f, 200ms, 1s（seq では数値、{ f }、{ ms } も可）');
}

// ---- 種類ごとの項目。[検証, 必須か]
const R = true;
const xy = { x: [coord, R], y: [coord, R], space: [space] };
const xy2 = { ...xy, x2: [coord, R], y2: [coord, R] };
const button = { button: [int(1, 9)] };
const steps = { steps: [int(1, 1000)] };
const direction = { direction: [oneOf('up', 'down', 'left', 'right'), R], amount: [range(0, 1000, { exclusiveLo: true })] };
const finger = { index: [int(0, 15)] };

export const SCHEMA = {
  key: { key: [str(100), R] },
  action: { action: [str(200), R], strength: [range(0, 1)] },
  click: { ...xy, ...button },
  click_node: { path: [nodePath, R], ...button },
  text: { text: [str(10_000), R] },
  double_click: { ...xy, ...button },
  double_click_node: { path: [nodePath, R], ...button },
  long_press: { ...xy, ...button },
  long_press_node: { path: [nodePath, R], ...button },
  mouse_move: { ...xy },
  mouse_move_node: { path: [nodePath, R] },
  look: { dx: [coord, R], dy: [coord, R], space: [space], ...steps },
  drag: { ...xy2, ...button, ...steps },
  drag_node: { path: [nodePath, R], path2: [nodePath, R], ...button, ...steps },
  scroll: { ...xy, ...direction },
  scroll_node: { path: [nodePath, R], ...direction },
  touch: { ...xy, ...finger },
  touch_down: { ...xy, ...finger },
  touch_move: { ...xy, ...finger },
  touch_up: { ...xy, ...finger },
  swipe: { ...xy2, ...finger, ...steps },
  pinch: { ...xy, from: [range(0, COORD_MAX, { exclusiveLo: true }), R], to: [range(0, COORD_MAX, { exclusiveLo: true }), R], ...steps, angle: [range(-360, 360)], mode: [oneOf('both', 'gesture', 'touches')] },
  joy_button: { index: [int(0, 127), R], device: [int(0, 15)] },
  joy_axis: { axis: [int(0, 9), R], value: [range(-1, 1), R], device: [int(0, 15)] },
};
export const KINDS = Object.keys(SCHEMA);
const COMMON = ['at', 'hold'];
const ANNOTATIONS = ['note']; // monkey が付ける注釈。検証は通すが、送らない

// 正規化した 1 つの入力が、ブリッジで展開されるイベントの数（bridge/lib/input_stage.gd と同じ数え方。上限の判定に使うので、多めに）
export function expandedCount(e) {
  const kind = e.kind.replace(/_node$/, '');
  switch (kind) {
    case 'text': return 2 * e.text.length;
    case 'look': return e.steps ?? 1;
    case 'drag': return (e.steps ?? 5) + 3;
    case 'swipe': return (e.steps ?? 5) + 3;
    case 'pinch': return 4 + 3 * (e.steps ?? 8);
    case 'mouse_move': case 'touch_down': case 'touch_move': case 'touch_up': return 1;
    case 'key': case 'action': case 'touch': case 'joy_button': case 'joy_axis': return 2;
    case 'double_click': return 5;
    default: return 3; // click / long_press / scroll
  }
}

// 展開後の総数が MAX_STAGED を超えるなら USAGE。seq に、steps の大きい look を何千件も並べて、1 回で数百万のイベントを積ませない
export function checkTotalEvents(events) {
  const total = events.reduce((n, e) => n + expandedCount(e), 0);
  if (total > MAX_STAGED) throw usage(`1 回の input が積むイベントが多すぎます（展開後で ${total} 個。上限 ${MAX_STAGED}）`, 'steps を減らすか、input を分けて送ってください');
  return total;
}

// seq の 1 要素・MCP の 1 イベントを検証して、ブリッジに送る形にする
export function normalizeEvent(e, where = 'seq') {
  if (typeof e !== 'object' || e === null || Array.isArray(e)) throw usage(`${where} の要素は { kind, … } のオブジェクトです`);
  const schema = Object.hasOwn(SCHEMA, e.kind) ? SCHEMA[e.kind] : null;
  if (!schema) throw usage(`不明な入力の種類: ${JSON.stringify(e.kind)}`, `使える種類: ${KINDS.join(' | ')}`);
  for (const k of Object.keys(e)) {
    if (k !== 'kind' && !COMMON.includes(k) && !ANNOTATIONS.includes(k) && !Object.hasOwn(schema, k)) {
      throw usage(`${e.kind} に使えない項目です: ${k}`, `${e.kind} の項目: ${[...Object.keys(schema), ...COMMON].join(', ')}`);
    }
  }
  const out = { kind: e.kind };
  for (const [k, [check, required]] of Object.entries(schema)) {
    if (e[k] === undefined) {
      if (required) throw usage(`${e.kind} には ${k} が必要です`);
      continue;
    }
    out[k] = check(e[k], `${e.kind} の ${k}`);
  }
  for (const k of COMMON) if (e[k] !== undefined) out[k] = whenOf(e[k], `${e.kind} の ${k}`);
  return out;
}

// ---- CLI: godra input <kind> <引数…> [オプション] → spec
// 位置引数の形: xy = "x,y"、path = ノードのパス、word = そのまま（型は SCHEMA が検証する）
const POSITIONALS = {
  key: ['key'], action: ['action'], text: ['text*'],
  click: ['xy'], double_click: ['xy'], long_press: ['xy'], mouse_move: ['xy'], look: ['dxy'],
  click_node: ['path'], double_click_node: ['path'], long_press_node: ['path'], mouse_move_node: ['path'],
  scroll: ['xy', 'direction'], scroll_node: ['path', 'direction'],
  drag: ['xy', 'xy2'], drag_node: ['path', 'path2'],
  touch: ['xy'], touch_down: ['xy'], touch_move: ['xy'], touch_up: ['xy'], swipe: ['xy', 'xy2'], pinch: ['xy'],
  joy_button: ['index'], joy_axis: ['axis', 'value'],
};
const EXAMPLES = {
  key: 'key Space', action: 'action jump', text: 'text "hello"',
  click: 'click 120,80', double_click: 'double_click 120,80', long_press: 'long_press 120,80 --hold 1s', mouse_move: 'mouse_move 120,80', look: 'look 120,-30 --steps 10',
  click_node: 'click_node /root/Main/PlayButton', double_click_node: 'double_click_node /root/Main/Item', long_press_node: 'long_press_node /root/Main/Item --hold 1s', mouse_move_node: 'mouse_move_node /root/Main/Item',
  scroll: 'scroll 300,200 down --amount 3', scroll_node: 'scroll_node /root/Main/List down',
  drag: 'drag 100,100 300,200 --steps 8', drag_node: 'drag_node /root/Main/Card /root/Main/Slot',
  touch: 'touch 120,80', touch_down: 'touch_down 120,80 --index 1', touch_move: 'touch_move 140,80 --index 1', touch_up: 'touch_up 140,80 --index 1',
  swipe: 'swipe 300,400 300,100', pinch: 'pinch 400,300 --from 100 --to 300',
  joy_button: 'joy_button 0', joy_axis: 'joy_axis 0 -1.0 --hold 30f',
};
// オプション名 → spec の項目。--button / --space / --at / --hold は、使えない種類でも黙って無視する（従来どおり）。新しいものは、使えない種類ならエラー
const LENIENT = new Set(['button', 'space', 'at', 'hold']);
const OPTION_KEYS = ['at', 'hold', 'button', 'space', 'steps', 'amount', 'from', 'to', 'mode', 'angle', 'index', 'device'];
export const OPTION_DEFS = Object.fromEntries(OPTION_KEYS.map((k) => [k, { type: 'string' }]));

function parseXY(s, kind) {
  const parts = String(s).split(',');
  if (parts.length !== 2 || parts.some((p) => p.trim() === '')) throw usage(`${kind} は ${kind === 'look' ? 'dx,dy' : 'x,y'} で指定してください（例: ${EXAMPLES[kind]}）`);
  return parts;
}

export function eventFromCli(kind, rest, values) {
  if (!Object.hasOwn(SCHEMA, kind ?? '')) throw usage(`input の種類が不明です: ${kind ?? '(なし)'}`, `使える種類: ${KINDS.join(' | ')} | seq（godra input --help）`);
  const shape = POSITIONALS[kind];
  const multi = shape[shape.length - 1].endsWith('*');
  if (multi ? rest.length < shape.length : rest.length !== shape.length) {
    throw usage(`${kind} の引数が${rest.length < shape.length ? '足りません' : '多すぎます'}（例: ${EXAMPLES[kind]}）`);
  }
  const e = { kind };
  shape.forEach((p, i) => {
    if (p === 'xy') { [e.x, e.y] = parseXY(rest[i], kind); }
    else if (p === 'dxy') { [e.dx, e.dy] = parseXY(rest[i], kind); }
    else if (p === 'xy2') { [e.x2, e.y2] = parseXY(rest[i], kind); }
    else if (p === 'text*') e.text = rest.slice(i).join(' ');
    else e[p] = rest[i];
  });
  for (const k of OPTION_KEYS) {
    if (values[k] === undefined) continue;
    if (!Object.hasOwn(SCHEMA[kind], k) && !COMMON.includes(k)) {
      if (LENIENT.has(k)) continue;
      throw usage(`${kind} では --${k} は使えません`, `${kind} のオプション: ${[...Object.keys(SCHEMA[kind]), ...COMMON].filter((x) => OPTION_KEYS.includes(x)).map((x) => `--${x}`).join(' ') || '(なし)'}`);
    }
    // joy_button は index が位置引数なので、--index は重複
    if (k === 'index' && kind === 'joy_button') throw usage('joy_button の番号は位置引数で指定してください（例: joy_button 0）');
    e[k] = values[k];
  }
  return normalizeEvent(e, 'input');
}

// -0.5 や -10,5 のような負の数が、オプションとして誤読されないように守る（--angle -45 は --angle=-45 に直す）
const NEG = /^-(\d|\.\d)/;
export function protectNegatives(args) {
  const out = [];
  const marks = new Map();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i)); break; }
    if (/^--[a-z][a-z-]*$/.test(a) && NEG.test(args[i + 1] ?? '')) { out.push(`${a}=${args[++i]}`); continue; }
    if (NEG.test(a)) { const k = `\u0001${marks.size}`; marks.set(k, a); out.push(k); continue; }
    out.push(a);
  }
  return { args: out, restore: (s) => marks.get(s) ?? s };
}
