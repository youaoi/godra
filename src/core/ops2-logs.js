// ログの構造化と絞り込み。log.jsonl（bridge/ext/logjson.gd が書く。フレーム番号つき）があれば使い、
// 無ければ godot.log の見た目から組み立てる（フレーム番号と時刻は無い）。
import fs from 'node:fs';
import path from 'node:path';

export const RANK = { info: 0, warn: 1, error: 2 };

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

export function parseJsonl(text) {
  const out = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    try { out.push(JSON.parse(l)); } catch { /* 書きかけの行 */ }
  }
  return out;
}

const HEAD = /^(ERROR|SCRIPT ERROR|SHADER ERROR|WARNING|USER ERROR|USER WARNING|USER SCRIPT ERROR): (.*)$/;

export function parsePlain(text) {
  const out = [];
  let last = null;
  for (const line of text.split('\n')) {
    const m = HEAD.exec(line);
    if (m) {
      last = { level: m[1].includes('WARNING') ? 'warn' : 'error', msg: m[2], ...(m[1].includes('SCRIPT') ? { kind: 'script' } : {}) };
      out.push(last);
      continue;
    }
    const at = last && /^\s+at:\s+(.*?)\s*\((.*):(\d+)\)\s*$/.exec(line);
    if (at) { Object.assign(last, { func: at[1], file: at[2], line: Number(at[3]) }); continue; }
    if (last && /^\s+(GDScript backtrace|\[\d+\])/.test(line)) continue;
    last = null;
    if (line !== '') out.push({ level: 'info', msg: line });
  }
  return out;
}

export function loadEntries(dir) {
  const jsonl = [read(path.join(dir, 'log.jsonl.1')), read(path.join(dir, 'log.jsonl'))].filter((x) => x !== null);
  if (jsonl.length) return { source: 'jsonl', entries: parseJsonl(jsonl.join('\n')) };
  const plain = [read(path.join(dir, 'godot.log.1')), read(path.join(dir, 'godot.log'))].filter((x) => x !== null);
  if (!plain.length) return null;
  return { source: 'godot.log', entries: parsePlain(plain.join('\n')) };
}

// "100..200" / "100.." / "..200" / "150"
export function parseRange(s) {
  const m = /^(\d*)(\.\.)?(\d*)$/.exec(String(s));
  if (!m || (!m[1] && !m[3])) return null;
  const from = m[1] ? Number(m[1]) : 0;
  const to = m[3] ? Number(m[3]) : m[2] ? Infinity : from;
  return from <= to ? [from, to] : null;
}

export function filterEntries(entries, { level, grep, sinceMs, frames } = {}) {
  return entries.filter((e) => {
    if (level && RANK[e.level] < RANK[level]) return false;
    if (grep && !grep.test(`${e.msg}\n${e.file ?? ''}\n${e.func ?? ''}`)) return false;
    if (sinceMs !== undefined && !(e.t * 1000 >= sinceMs)) return false;
    if (frames && !(e.frame >= frames[0] && e.frame <= frames[1])) return false;
    return true;
  });
}

export function entryText(e) {
  const head = [e.frame === undefined ? '' : `f=${e.frame}`, e.level.toUpperCase().padEnd(5)].filter(Boolean).join(' ');
  const src = e.file ? ` ${e.file}:${e.line}${e.func ? ` (${e.func})` : ''}` : '';
  return `${head}${e.kind ? ` [${e.kind}]` : ''} ${e.msg}${src}`;
}
