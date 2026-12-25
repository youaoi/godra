// プロジェクトの godra.toml を読み、検証する。設定の優先順位と「緩める指定は無視する」判定は config.js。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { findProject } from './project.js';
import { parseToml } from './dx-toml.js';

export const PROJECT_FILE = 'godra.toml';
export const PLUGIN_DIR = 'godra_plugins';

const err = (file, line, msg, hint = '使えるキーは docs/features/dx.md の「godra.toml」を見てください') =>
  new GodraError('CONFIG', `${file}${line ? `:${line}` : ''}: ${msg}`, { exit: EXIT.USAGE, hint });

// cwd のプロジェクトのフォルダ（外なら null）。findProject は git を呼ぶので、覚えておく
const found = new Map();
export function projectDirOf(cwd = process.cwd()) {
  if (!found.has(cwd)) {
    let dir = null;
    try { dir = findProject(cwd).dir; } catch (e) { if (!(e instanceof GodraError) && e.code !== 'ENOENT') throw e; }
    found.set(cwd, dir);
  }
  return found.get(cwd);
}

// フォルダの中に収まる相対パスだけを、絶対パスにする（リポジトリのファイルに、外の場所を指させない）
function inside(dir, rel) {
  const abs = path.resolve(dir, rel);
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { /* まだ無い */ }
  const r = path.relative(fs.realpathSync(dir), real);
  return r === '' || r.startsWith('..') || path.isAbsolute(r) ? null : abs;
}

function typed(file, key, def, { value, line }, dir) {
  if (def.type === 'bool') {
    if (typeof value !== 'boolean') throw err(file, line, `${key} は true か false です`);
    return value;
  }
  if (def.type === 'number') {
    if (typeof value !== 'number' && typeof value !== 'string') throw err(file, line, `${key} は数値です`);
    return String(value);
  }
  if (typeof value !== 'string' && !(typeof value === 'number' && (def.type === 'duration' || def.type === 'bytes'))) {
    throw err(file, line, `${key} は文字列です`);
  }
  const s = String(value);
  if (key === 'start.seed' && s !== '') {
    const abs = inside(dir, s);
    if (!abs) throw err(file, line, `start.seed は、プロジェクトの中のフォルダを相対パスで指定してください（指定: ${s}）`);
    return abs;
  }
  if (key === 'data' && !['', 'isolated', 'shared'].includes(s)) return path.resolve(dir, s);
  return s;
}

// 名前をそのままオブジェクトのキーにするので、Object.prototype を書き換えうる名前は受け付けない
const UNSAFE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

const resPath = (p) => typeof p === 'string' && /^res:\/\/[^\0\n\r]+\.gd$/.test(p) && !p.slice(6).split('/').includes('..');

// settings: config.js の SETTINGS。dir が null（プロジェクトの外）や、ファイルが無いときは、空
export function loadProjectConfig(dir, settings) {
  const empty = { file: null, settings: Object.create(null), profiles: Object.create(null), plugins: { dir: true, paths: [] } };
  if (!dir) return empty;
  const file = path.join(dir, PROJECT_FILE);
  let text;
  try {
    if (!fs.statSync(file).isFile()) throw err(file, 0, '通常のファイルではありません');
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return empty;
    if (e instanceof GodraError) throw e;
    throw err(file, 0, `読めません（${e.code ?? e.message}）`);
  }
  const out = { ...empty, file, settings: Object.create(null), profiles: Object.create(null), plugins: { dir: true, paths: [] } };
  const put = (target, key, entry) => {
    const def = Object.hasOwn(settings, key) ? settings[key] : null;
    if (!def) throw err(file, entry.line, `未知のキー: ${key}`);
    if (!def.project) throw err(file, entry.line, `${key} は、このマシン全体の設定なので、godra.toml には書けません`, `config.json か環境変数 ${def.env} で指定してください`);
    target[key] = { value: typed(file, key, def, entry, dir), line: entry.line };
  };
  for (const [key, entry] of parseToml(text, file)) {
    if (key === 'plugins.dir') {
      if (typeof entry.value !== 'boolean') throw err(file, entry.line, 'plugins.dir は true か false です');
      out.plugins.dir = entry.value;
    } else if (key === 'plugins.paths') {
      if (!Array.isArray(entry.value) || !entry.value.every(resPath)) throw err(file, entry.line, 'plugins.paths は "res://….gd" の配列です');
      out.plugins.paths = entry.value;
    } else if (key.startsWith('profile.')) {
      const [, name, ...rest] = key.split('.');
      if (!rest.length) throw err(file, entry.line, '[profile.<名前>] の中にキーを書いてください');
      if (UNSAFE_NAMES.has(name)) throw err(file, entry.line, `プロファイル名に ${name} は使えません`, '英数字・_・- の、ふつうの名前にしてください');
      if (!Object.hasOwn(out.profiles, name)) out.profiles[name] = Object.create(null);
      put(out.profiles[name], rest.join('.'), entry);
    } else put(out.settings, key, entry);
  }
  return out;
}

// Godot に読ませるプラグインの指定（bridge/ext/plugin.gd が環境変数 GODRA_PLUGINS で受け取る）。読むものが無ければ空文字
export function pluginSpec(dir, settings) {
  const cfg = loadProjectConfig(dir, settings);
  const useDir = cfg.plugins.dir && fs.existsSync(path.join(dir, PLUGIN_DIR));
  if (!useDir && cfg.plugins.paths.length === 0) return '';
  return JSON.stringify({ dir: useDir, paths: cfg.plugins.paths });
}
