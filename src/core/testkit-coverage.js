// coverage の後段: プロジェクトの .gd / シーンを静的に数え、実行で観測した分と突き合わせる。
// 収集そのものは src/core/testkit-debugger.js。取れる範囲は docs/features/testkit.md。
import fs from 'node:fs';
import path from 'node:path';
import { signatureKey } from './testkit-debugger.js';
import { globToRegExp } from './testfiles.js';

export const DEFAULT_EXCLUDE = ['addons/**', 'test/**', 'tests/**'];

const SKIP_DIRS = new Set(['.git', '.godot', 'node_modules', '.godra_bridge', 'godra-artifacts']);

export function listFiles(dir, exts, exclude = []) {
  const res = exclude.map(globToRegExp);
  const out = [];
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        // .gdignore のフォルダは、Godot も読まない
        if (!SKIP_DIRS.has(e.name) && !fs.existsSync(path.join(d, e.name, '.gdignore'))) walk(path.join(d, e.name), r);
      } else if (exts.some((x) => e.name.endsWith(x)) && !res.some((re) => re.test(r))) {
        out.push(r);
      }
    }
  };
  walk(dir, '');
  return out.sort();
}

const FUNC_RE = /^\s*(?:@\w+(?:\([^()]*\))?\s+)*(?:static\s+)?func\s+([^\s(]+)\s*\(/;

// GDScript の func 宣言を、名前と行番号で拾う。複数行の文字列（""" / '''）の中は数えない。無名のラムダは含まない
export function parseFunctions(source) {
  const out = [];
  let quote = null; // 開いている三重引用符
  source.split('\n').forEach((line, i) => {
    let code = line;
    if (!quote) {
      const m = FUNC_RE.exec(code);
      if (m) out.push({ name: m[1], line: i + 1 });
    }
    // この行で開閉した三重引用符を追う（コメントと、1 行の文字列の中の記号は除く）
    let j = 0;
    while (j < code.length) {
      if (quote) {
        const e = code.indexOf(quote, j);
        if (e < 0) break;
        j = e + 3; quote = null;
        continue;
      }
      const c = code[j];
      if (c === '#') break;
      if (c === '"' || c === "'") {
        if (code.startsWith(c.repeat(3), j)) { quote = c.repeat(3); j += 3; continue; }
        j += 1;
        while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      }
      j += 1;
    }
  });
  return out;
}

// 起動のときに計測が始まる前に呼ばれうるので、0 回でも「未実行」とは言えないもの
const startupFunction = (name, isAutoload) => name === '_init' || name === '_static_init' || (isAutoload && name === '_enter_tree');

function autoloadScripts(projectDir) {
  const set = new Set();
  let text = '';
  try { text = fs.readFileSync(path.join(projectDir, 'project.godot'), 'utf8'); } catch { return set; }
  const section = /^\[autoload\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text);
  for (const m of (section?.[1] ?? '').matchAll(/="\*?res:\/\/([^"]+\.gd)"/g)) set.add(m[1]);
  return set;
}

const percent = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

// data: createCollector().snapshot() の形
export function buildReport(projectDir, data, { exclude = DEFAULT_EXCLUDE } = {}) {
  const autoloads = autoloadScripts(projectDir);
  const observed = new Map(); // "rel" → [{ name, line, count }]
  for (const [sig, count] of data.functions) {
    const k = signatureKey(sig);
    if (!k || !k.script.startsWith('res://')) continue;
    const rel = k.script.slice(6);
    const name = k.name.slice(k.name.lastIndexOf('.') + 1);
    if (name.startsWith('@') || name.includes('<')) continue; // 自動生成の関数と、無名のラムダ
    if (!observed.has(rel)) observed.set(rel, []);
    observed.get(rel).push({ name, line: k.line, count });
  }
  const seenScripts = new Set(data.scripts.map((s) => s.replace(/^res:\/\//, '')));
  const loadedPaths = new Set([...observed.keys(), ...seenScripts]);

  const scripts = [];
  for (const rel of listFiles(projectDir, ['.gd'], exclude)) {
    const declared = parseFunctions(fs.readFileSync(path.join(projectDir, rel), 'utf8')).map((f) => ({ ...f, calls: 0 }));
    for (const o of observed.get(rel) ?? []) {
      // 観測の行は関数の中の行のことがあるので、同じ名前で、その行より前にある、いちばん近い宣言に付ける
      const hit = declared.filter((f) => f.name === o.name && f.line <= Math.max(o.line, 1)).at(-1) ?? declared.find((f) => f.name === o.name);
      if (hit) hit.calls += o.count;
    }
    const loaded = loadedPaths.has(rel);
    const functions = declared.map((f) => ({
      name: f.name, line: f.line, calls: f.calls,
      status: f.calls > 0 ? 'called' : startupFunction(f.name, autoloads.has(rel)) ? 'unknown' : 'not_called',
    }));
    const called = functions.filter((f) => f.status === 'called').length;
    const unknown = functions.filter((f) => f.status === 'unknown').length;
    scripts.push({ path: `res://${rel}`, loaded, total: functions.length, called, unknown, percent: percent(called, functions.length - unknown), functions });
  }

  const seenScenes = new Set(data.scenes);
  const scenes = listFiles(projectDir, ['.tscn', '.scn'], exclude).map((rel) => ({ path: `res://${rel}`, instantiated: seenScenes.has(`res://${rel}`) }));

  const sum = (k) => scripts.reduce((a, s) => a + s[k], 0);
  const total = sum('total');
  const called = sum('called');
  const unknown = sum('unknown');
  return {
    functions: { total, called, notCalled: total - called - unknown, unknown, percent: percent(called, total - unknown) },
    scripts: { total: scripts.length, loaded: scripts.filter((s) => s.loaded).length, items: scripts },
    scenes: { total: scenes.length, instantiated: scenes.filter((s) => s.instantiated).length, items: scenes },
    lines: { supported: false, reason: 'GDScript の行単位の計測は未対応です（エンジンから取れるのは関数の呼び出し回数までです）' },
    exclude,
  };
}

export function reportText(r, { all = false } = {}) {
  const f = r.functions;
  const out = [
    `関数: ${f.called}/${f.total - f.unknown} 呼ばれた（${f.percent ?? '-'}%）${f.unknown ? `、判定できない ${f.unknown}` : ''}`,
    `スクリプト: ${r.scripts.loaded}/${r.scripts.total} 読み込まれた`,
    `シーン: ${r.scenes.instantiated}/${r.scenes.total} 生成された`,
    '行単位: 未対応',
  ];
  for (const s of r.scripts.items) {
    const missed = s.functions.filter((x) => x.status === 'not_called');
    if (!all && !missed.length && s.loaded) continue;
    out.push('', `${s.path}  ${s.called}/${s.total - s.unknown}${s.loaded ? '' : '（読み込まれていない）'}`);
    for (const x of s.functions) {
      if (x.status === 'not_called') out.push(`  ✗ ${x.name}  (行 ${x.line})`);
      else if (x.status === 'unknown' && all) out.push(`  ? ${x.name}  (行 ${x.line}、起動時に呼ばれた可能性)`);
      else if (all) out.push(`  ✓ ${x.name}  (行 ${x.line}) ×${x.calls}`);
    }
  }
  const missedScenes = r.scenes.items.filter((s) => !s.instantiated);
  if (missedScenes.length) out.push('', '生成されなかったシーン', ...missedScenes.map((s) => `  ✗ ${s.path}`));
  return out.join('\n');
}
