// ノードツリーの差分（純粋関数。I/O なし）。
// ツリーは bridge の tree_dump / state の形: { path, type, class?, props, groups?, children? }。
// ノードはパスで同一視する（名前が変われば「削除 + 追加」）。

const segs = (p) => p.split('/').filter(Boolean).length;
const under = (p, root) => p === root || p.startsWith(`${root}/`);

// ツリーを { path → { type, class, props } } に平らにする（groups は @groups という疑似プロパティ）
export function flatten(tree) {
  const out = new Map();
  const walk = (n) => {
    const props = { ...(n.props ?? {}) };
    if (n.groups?.length) props['@groups'] = n.groups;
    out.set(n.path, { type: n.type, class: n.class, props });
    for (const c of n.children ?? []) walk(c);
  };
  if (tree) walk(tree);
  return out;
}

// グロブ（* は / を含む任意、? は 1 文字）→ RegExp
export function globToRegExp(glob) {
  const re = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`);
}

// --ignore の書式:
//   position              … すべてのノードの、その名前のプロパティ（グロブ可）
//   /root/Main/Player:position … そのノード（パスのグロブ）の、そのプロパティ
//   /root/Main/Fx         … そのノードと、配下すべて（: を含まず / で始まる）
export function compileIgnore(patterns = []) {
  const props = [];
  const nodes = [];
  const nodeProps = [];
  for (const raw of patterns) {
    const p = String(raw).trim();
    if (!p) continue;
    const i = p.lastIndexOf(':');
    if (i > 0 && p.startsWith('/')) nodeProps.push({ node: globToRegExp(p.slice(0, i)), prop: globToRegExp(p.slice(i + 1)) });
    else if (p.startsWith('/')) nodes.push({ self: globToRegExp(p), sub: globToRegExp(`${p.replace(/\/+$/, '')}/*`) });
    else props.push(globToRegExp(p));
  }
  return {
    node: (path) => nodes.some((n) => n.self.test(path) || n.sub.test(path)),
    prop: (path, name) => props.some((r) => r.test(name)) || nodeProps.some((x) => x.node.test(path) && x.prop.test(name)),
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 2 つのツリー（または flatten した Map）の差分。
//   ignore: --ignore のパターン、onlyProps: 比べるプロパティ名（グロブ可）、
//   root / maxSegs: 比べる範囲（root 配下で、パスの段数が maxSegs 以下）
export function diffTrees(a, b, { ignore = [], onlyProps = [], root, maxSegs } = {}) {
  const ig = compileIgnore(ignore);
  const only = onlyProps.map(globToRegExp);
  const inScope = (p) => (root === undefined || under(p, root)) && (maxSegs === undefined || segs(p) <= maxSegs) && !ig.node(p);
  const fa = a instanceof Map ? a : flatten(a);
  const fb = b instanceof Map ? b : flatten(b);
  const added = [];
  const removed = [];
  const changed = [];
  for (const [p, n] of fb) if (!fa.has(p) && inScope(p)) added.push({ path: p, type: n.type });
  for (const [p, n] of fa) {
    if (!inScope(p)) continue;
    const m = fb.get(p);
    if (!m) { removed.push({ path: p, type: n.type }); continue; }
    const props = [];
    if (n.type !== m.type) props.push({ name: '@type', before: n.type, after: m.type });
    const names = new Set([...Object.keys(n.props), ...Object.keys(m.props)]);
    for (const name of [...names].sort()) {
      if (only.length && !only.some((r) => r.test(name))) continue;
      if (ig.prop(p, name)) continue;
      const hasA = Object.hasOwn(n.props, name);
      const hasB = Object.hasOwn(m.props, name);
      if (hasA && hasB && same(n.props[name], m.props[name])) continue;
      props.push({ name, ...(hasA ? { before: n.props[name] } : {}), ...(hasB ? { after: m.props[name] } : {}) });
    }
    if (props.length) changed.push({ path: p, type: m.type, props });
  }
  const byPath = (x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0);
  added.sort(byPath); removed.sort(byPath); changed.sort(byPath);
  const propCount = changed.reduce((s, c) => s + c.props.length, 0);
  return {
    same: !added.length && !removed.length && !changed.length,
    summary: { added: added.length, removed: removed.length, changed: changed.length, props: propCount },
    added, removed, changed,
  };
}

const show = (v) => {
  const s = v === undefined ? '(なし)' : typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v);
  return s.length > 100 ? `${s.slice(0, 97)}…` : s;
};

// 人間向けの行。limit を超えたら、残りの件数を 1 行で示す（0 で無制限）
export function formatDiff(d, { limit = 100 } = {}) {
  const lines = [];
  for (const n of d.added) lines.push(`+ ${n.path} (${n.type})`);
  for (const n of d.removed) lines.push(`- ${n.path} (${n.type})`);
  for (const c of d.changed) {
    lines.push(`~ ${c.path} (${c.type})`);
    for (const p of c.props) lines.push(`    ${p.name}: ${show(p.before)} → ${show(p.after)}`);
  }
  const s = d.summary;
  const head = d.same ? '差分はありません' : `差分: 追加 ${s.added}、削除 ${s.removed}、変更 ${s.changed} ノード（プロパティ ${s.props} 件）`;
  const body = limit > 0 && lines.length > limit ? [...lines.slice(0, limit), `…あと ${lines.length - limit} 行（--limit 0 で全部、--json で構造化）`] : lines;
  return [head, ...body].join('\n');
}

// 比べる範囲: 2 つのスナップショット（root と depth を持つ）の、共通部分
export function commonScope(a, b) {
  const ra = a.root;
  const rb = b.root;
  let root;
  if (under(rb, ra)) root = rb;
  else if (under(ra, rb)) root = ra;
  else return null;
  const cover = (s) => segs(s.root) + (s.depth ?? 32);
  return { root, maxSegs: Math.min(cover(a), cover(b)) };
}
