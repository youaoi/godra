// エラーで止まった時点の状態（sessions/<id>/breaks/*.json）の保存と、godra crashes への付け足し。
import fs from 'node:fs';
import path from 'node:path';

const KEEP = 20;
export const breaksDir = (sdir) => path.join(sdir, 'breaks');

function tailText(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, bytes));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch {
    return '';
  }
}

export const logTail = (sdir, n = 60) => tailText(path.join(sdir, 'godot.log'), 64 * 1024).trimEnd().split('\n').slice(-n);

// events.jsonl（bridge/ext/testkit_events.gd）の、直前の入力
export function lastInputs(sdir, n = 10) {
  const out = [];
  for (const l of tailText(path.join(sdir, 'events.jsonl'), 64 * 1024).split('\n')) {
    try { const e = JSON.parse(l); if (e.in !== undefined) out.push({ frame: e.f, input: e.in }); } catch { /* 書きかけ・途中から読んだ行 */ }
  }
  return out.slice(-n);
}

// 新しい KEEP 件だけ残す
export function saveDump(sdir, dump) {
  const dir = breaksDir(sdir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = dump.at.replace(/[:.]/g, '-');
  let name = `${base}.json`;
  for (let i = 1; fs.existsSync(path.join(dir, name)); i++) name = `${base}-${i}.json`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(dump, null, 1), { mode: 0o600 });
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort().slice(0, -KEEP)) fs.rmSync(path.join(dir, f), { force: true });
  return { name, file };
}

// ログに名前が残っているもの（= この起動で保存したもの）だけを読む
export function readDumps(sdir, log) {
  const out = [];
  for (const [, name] of (log ?? '').matchAll(/^godra-break: ([\w-]+\.json)\s*$/gm)) {
    const file = path.join(breaksDir(sdir), name);
    try { out.push({ file, ...JSON.parse(fs.readFileSync(file, 'utf8')) }); } catch { /* 古くて消えた */ }
  }
  return out;
}

// crashes の項目に、停止した時点の状態を付ける。同じエラーで何度も止まったら、最後のもの
export function attachDumps(entries, dumps, source) {
  for (const d of dumps) {
    let e = entries.find((x) => x.kind === 'script_error' && x.message === d.message && x.location === d.location);
    if (!e) {
      e = { kind: 'script_error', message: d.message, location: d.location, func: d.func, backtrace: d.stack.map((f) => `${f.func} (${f.file}:${f.line})`), count: 1, inputs: [], source };
      entries.push(e);
    }
    if (!e.inputs.length) e.inputs = d.inputs;
    e.state = { file: d.file, at: d.at, frames: d.frames, nodes: d.tree?.nodes ?? null };
  }
  return entries;
}

const clip = (v, n = 80) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > n ? `${s.slice(0, n)}…` : s; };
export const varsText = (vars, scope) => vars.filter((v) => v.scope === scope).map((v) => `${v.name}=${clip(v.value)}`);

export function stateText(state) {
  const vars = state.frames[0]?.vars ?? [];
  const pick = [['ローカル変数', 'local'], ['メンバー', 'member']].map(([label, scope]) => [label, varsText(vars, scope)]).filter(([, v]) => v.length);
  return ['  止まった時点の状態:', ...pick.map(([label, v]) => `    ${label}: ${v.slice(0, 8).join('  ')}${v.length > 8 ? `  …+${v.length - 8}` : ''}`), `    全部（スタック・変数・ノードツリー・ログ）: ${state.file}`];
}
