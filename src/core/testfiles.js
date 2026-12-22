// `godra test` が実行するシナリオを集める: ファイル・フォルダ・グロブの解決と、--filter
import fs from 'node:fs';
import path from 'node:path';
import { GodraError, EXIT } from './errors.js';

// 探索で入らないフォルダ（Godot のキャッシュ、git、依存、godra のリンク）
export const IGNORED_DIRS = new Set(['.git', '.godot', 'node_modules', '.godra_bridge']);

export const hasGlob = (s) => /[*?[]/.test(s);

// グロブ → 正規表現。`**` は区切りを越える、`*` と `?` は越えない。`[abc]` も使える
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else { re += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = end; }
    } else re += c.replace(/[\\^$.|+(){}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export const matchGlob = (glob, text) => globToRegExp(glob).test(text);

const toPosix = (p) => p.split(path.sep).join('/');

// シナリオの名前。name があればそれ、無ければファイル名（拡張子なし）
export function scenarioNameOf(file, json) {
  if (typeof json?.name === 'string' && json.name.trim()) return json.name;
  return path.basename(file).replace(/\.scenario\.json$|\.json$/, '');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

const isScenarioFile = (file) => {
  if (file.endsWith('.scenario.json')) return true;
  if (!file.endsWith('.json')) return false;
  return readJson(file)?.godra === 1;
};

function walk(dir, skip, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, e.name);
    if (skip.has(full)) continue;
    if (e.isDirectory()) {
      if (!IGNORED_DIRS.has(e.name)) walk(full, skip, out);
    } else if (e.isFile() && isScenarioFile(full)) out.push(full);
    // symlink のフォルダはたどらない（循環を避ける）
  }
}

// グロブの、グロブを含まない先頭の部分（探索の起点）
function globBase(pattern) {
  const parts = pattern.split('/');
  const keep = [];
  for (const p of parts) { if (hasGlob(p)) break; keep.push(p); }
  return keep.join('/') || '.';
}

// args（ファイル / フォルダ / グロブ）→ [{ file（絶対）, rel（cwd 基準）, name }]
// 引数が無いときは cwd 以下を探す。明示したファイルは、シナリオでなくても含める（実行して失敗として見せる）
export function discover(args, { cwd, skip = [] } = {}) {
  const skipSet = new Set(skip.map((p) => path.resolve(p)));
  const found = [];
  for (const arg of args.length ? args : ['.']) {
    if (hasGlob(arg)) {
      const baseAbs = path.resolve(cwd, globBase(toPosix(arg)));
      const re = globToRegExp(toPosix(arg).replace(/^\.\//, ''));
      const all = [];
      // グロブが指すものは、ファイルでもフォルダでもよいので、フォルダも候補にする
      const collect = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (skipSet.has(full)) continue;
          const rel = toPosix(path.relative(cwd, full));
          if (e.isDirectory()) {
            if (IGNORED_DIRS.has(e.name)) continue;
            if (re.test(rel)) walk(full, skipSet, found);
            collect(full);
          } else if (e.isFile() && re.test(rel) && isScenarioFile(full)) all.push(full);
        }
      };
      if (fs.existsSync(baseAbs)) collect(baseAbs);
      found.push(...all);
      continue;
    }
    const abs = path.resolve(cwd, arg);
    let st;
    try { st = fs.statSync(abs); } catch {
      throw new GodraError('USAGE', `${arg} が見つかりません`, { exit: EXIT.USAGE, hint: 'ファイル・フォルダ・グロブ（tests/**/*.scenario.json など）を指定します' });
    }
    if (st.isDirectory()) walk(abs, skipSet, found);
    else found.push(abs);
  }
  const seen = new Set();
  const list = [];
  for (const file of found) {
    let real;
    try { real = fs.realpathSync(file); } catch { real = file; }
    if (seen.has(real)) continue;
    seen.add(real);
    list.push({ file, rel: toPosix(path.relative(cwd, file)), name: scenarioNameOf(file, readJson(file)) });
  }
  return list.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

// --filter: 名前・ファイルの相対パス・ファイル名のどれかが、どれかのグロブに合うものだけ残す
export function applyFilter(list, patterns) {
  if (!patterns?.length) return list;
  const res = patterns.map(globToRegExp);
  return list.filter((s) => {
    const base = path.basename(s.rel);
    return res.some((re) => re.test(s.name) || re.test(s.rel) || re.test(base) || re.test(base.replace(/\.scenario\.json$|\.json$/, '')));
  });
}
