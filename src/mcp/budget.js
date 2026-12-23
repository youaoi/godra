// 出力の予算: 上限を超えた結果を、JSON のまま縮める・要約する・前回との差分にする。続きは godra_more で取る。
// 考え方は docs/features/mcp-plus.md §1.2。ここは純粋な計算と、覚えておく入れ物だけ（I/O なし）。

const size = (v) => (JSON.stringify(v) ?? 'null').length;
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const esc = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');

// JSON Pointer（"/node/children/0"）で中を指す。無ければ undefined
export function at(value, pointer = '') {
  if (pointer === '') return value;
  if (!pointer.startsWith('/')) return undefined;
  return pointer.slice(1).split('/').reduce((o, k) => {
    const key = k.replace(/~1/g, '/').replace(/~0/g, '~');
    return typeof o === 'object' && o !== null && Object.hasOwn(o, key) ? o[key] : undefined;
  }, value);
}

// 縮められる場所（要素が 2 つ以上の配列、長い文字列、キーが 2 つ以上のオブジェクト）を集める
function collect(v, ptr, out) {
  if (typeof v === 'string') { if (v.length > 200) out.push({ ptr, kind: 'string', size: v.length, len: v.length }); return; }
  if (Array.isArray(v)) {
    // 1 つの要素が大きいだけの配列は、要素を捨てずに、その中を減らす。loss は、いちばん大きい要素を除いた大きさ
    const sizes = v.map(size);
    if (v.length > 1) out.push({ ptr, kind: 'array', size: sizes.reduce((x, y) => x + y, 0), loss: sizes.reduce((x, y) => x + y, 0) - Math.max(...sizes), len: v.length });
    v.forEach((x, i) => collect(x, `${ptr}/${i}`, out));
  } else if (isObj(v)) {
    const entries = Object.entries(v);
    if (entries.length > 1) {
      const sizes = entries.map(([k, x]) => k.length + 4 + size(x));
      const sum = sizes.reduce((x, y) => x + y, 0);
      out.push({ ptr, kind: 'object', size: sum, loss: sum - Math.max(...sizes), len: entries.length });
    }
    for (const [k, x] of entries) collect(x, `${ptr}/${esc(k)}`, out);
  }
}

function replaceAt(root, pointer, next) {
  if (pointer === '') return next;
  const cut = pointer.lastIndexOf('/');
  at(root, pointer.slice(0, cut))[pointer.slice(cut + 1).replace(/~1/g, '/').replace(/~0/g, '~')] = next;
  return root;
}

const countOf = (x) => (typeof x === 'string' || Array.isArray(x) ? x.length : Object.keys(x).length);

// value を limit 文字以内の JSON にする。tail: 末尾（新しいほう）を残す配列の場所。
// → { value, omitted: [{ at, kind, from, to, total }] }（from〜to が、見せている範囲）。縮めきれなければ null
export function fit(value, limit, { tail } = {}) {
  let v = structuredClone(value);
  const cuts = new Map(); // 場所 → { kind, keep, total }
  while (size(v) > limit) {
    const spots = [];
    collect(v, '', spots);
    // 配列を先に減らす。大きいものから。配列で減らせなくなったら、長い文字列を切る。それも無ければ、オブジェクトのキーを減らす
    const largest = (kind, by) => spots.filter((s) => s.kind === kind).sort((a, b) => b[by] - a[by])[0];
    const best = largest('array', 'loss') ?? largest('string', 'size') ?? largest('object', 'loss');
    if (!best) return null;
    // 超えている割合に合わせて減らす（1 回で大きく減らしすぎないよう、少なくとも 1 つ残す）
    const over = size(v) - limit;
    const keep = Math.max(1, Math.min(best.len - 1, Math.floor(best.len * Math.max(0.1, 1 - over / best.size))));
    const cur = at(v, best.ptr);
    const cut = best.kind === 'object' ? Object.fromEntries(Object.entries(cur).slice(0, keep)) : best.ptr === tail ? cur.slice(-keep) : cur.slice(0, keep);
    v = replaceAt(v, best.ptr, cut);
    cuts.set(best.ptr, { kind: best.kind, keep, total: countOf(at(value, best.ptr)) });
    // 減らした配列の中の切り方は、要素ごと消えたものを忘れる
    for (const p of cuts.keys()) if (p !== best.ptr && at(v, p) === undefined) cuts.delete(p);
  }
  const omitted = [...cuts].map(([ptr, c]) => ({
    at: ptr, kind: c.kind, from: ptr === tail ? c.total - c.keep : 0, to: ptr === tail ? c.total : c.keep, total: c.total,
  }));
  return { value: v, omitted };
}

// 件数と見本だけにする。配列は { count, types?, sample }、長い文字列は頭だけ
export function summarize(v, sample = 3) {
  if (typeof v === 'string') return v.length > 200 ? `${v.slice(0, 200)}…（全 ${v.length} 文字）` : v;
  if (Array.isArray(v)) {
    if (v.length <= sample || v.every((x) => typeof x !== 'object' || x === null) && size(v) <= 200) return v.map((x) => summarize(x, sample));
    const types = {};
    for (const x of v) if (isObj(x) && typeof x.type === 'string') types[x.type] = (types[x.type] ?? 0) + 1;
    return { count: v.length, ...(Object.keys(types).length ? { types } : {}), sample: v.slice(0, sample).map((x) => summarize(x, sample)) };
  }
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, summarize(x, sample)]));
  return v;
}

// 毎回変わるので、差分に数えないもの（いまの値は now に入れる）
const VOLATILE = new Set(['frames', 'time', 'fps']);
const byPath = (a) => a.length > 0 && a.every((x) => isObj(x) && typeof x.path === 'string') && new Set(a.map((x) => x.path)).size === a.length;
const brief = (x) => Object.fromEntries(['path', 'type', 'text'].filter((k) => x[k] !== undefined && x[k] !== '').map((k) => [k, x[k]]));

// 前回と今回の結果の差分。path を持つ要素（ノード）の並びは、添字ではなくパスで突き合わせる
export function changes(before, after) {
  const r = { added: [], removed: [], changed: [] };
  const walk = (a, b, node, key) => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    const put = () => r.changed.push({ ...(node ? { path: node } : {}), key, ...(a === undefined ? {} : { before: a }), ...(b === undefined ? {} : { after: b }) });
    if (Array.isArray(a) && Array.isArray(b)) {
      if ((byPath(a) || a.length === 0) && (byPath(b) || b.length === 0)) {
        const old = new Map(a.map((x) => [x.path, x]));
        for (const x of b) { if (old.has(x.path)) walk(old.get(x.path), x, x.path, ''); else r.added.push(brief(x)); old.delete(x.path); }
        for (const x of old.values()) r.removed.push(brief(x));
        return;
      }
      if (a.length !== b.length || a.every((x) => typeof x !== 'object' || x === null)) return put(); // 座標などは、まとめて 1 つの値
      a.forEach((x, i) => walk(x, b[i], node, `${key}[${i}]`));
      return;
    }
    if (isObj(a) && isObj(b)) {
      // ノード（path を持つもの）に入ったら、そこからの名前にする
      const [n, base] = typeof b.path === 'string' && b.path !== node ? [b.path, ''] : [node, key];
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (base === '' && !n && VOLATILE.has(k)) continue;
        walk(a[k], b[k], n, base ? `${base}.${k}` : k);
      }
      return;
    }
    put();
  };
  walk(before, after, '', '');
  const now = isObj(after) ? Object.fromEntries(Object.entries(after).filter(([k]) => VOLATILE.has(k))) : {};
  return { same: !r.added.length && !r.removed.length && !r.changed.length, ...(Object.keys(now).length ? { now } : {}), ...r };
}

// 直近の結果を覚えておく入れ物。古いものから捨てる
export class Store {
  constructor({ maxItems = 20, maxChars = 32_000_000 } = {}) {
    Object.assign(this, { maxItems, maxChars, items: new Map(), n: 0 });
  }

  set(key, value) {
    const old = this.items.get(key);
    this.items.delete(key);
    this.items.set(key, { value, size: size(value), at: Date.now() });
    let total = 0;
    for (const x of this.items.values()) total += x.size;
    for (const [k, x] of this.items) {
      if (this.items.size <= this.maxItems && total <= this.maxChars) break;
      this.items.delete(k);
      total -= x.size;
    }
    return old;
  }

  put(value) {
    const id = `r${++this.n}`;
    this.set(id, value);
    return id;
  }

  get(key) { return this.items.get(key); }
}

// 結果 → { text, notice? }。上限以内なら、これまでどおりの読みやすい JSON（dense なら、字下げなし）
export function render(value, limit, store, { tail, hint, dense = false } = {}) {
  const pretty = typeof value === 'string' ? value : JSON.stringify(value, null, dense ? 0 : 2) ?? 'null';
  if (!limit || pretty.length <= limit) return { text: pretty };
  const compact = typeof value === 'string' ? value : JSON.stringify(value);
  if (compact.length <= limit) return { text: compact };
  const total = compact.length;
  const f = typeof value === 'string' ? null : fit(value, limit, { tail });
  if (!f && typeof value === 'string') {
    // もともと文字列。文字の途中で切って、続きを文字の位置で取れるようにする
    const id = store.put(compact);
    return { text: compact.slice(0, limit), notice: notice(total, limit, [{ at: '', kind: 'string', from: 0, to: limit, total }], id, hint) };
  }
  if (!f) {
    // どこを減らしても収まらない形。JSON は途中で切ると壊れるので、要約だけを返し、全体は JSON の文字列として取れるようにする
    const id = store.put(compact);
    const text = JSON.stringify({ truncated: true, chars: total });
    return { text, notice: notice(total, text.length, [{ at: '', kind: 'string', from: 0, to: 0, total }], id, hint) };
  }
  const id = store.put(value);
  const text = JSON.stringify(f.value);
  return { text, notice: notice(total, text.length, f.omitted, id, hint) };
}

const LIST = 6;
function notice(total, shown, omitted, id, hint) {
  const rows = [...omitted].sort((a, b) => (b.total - b.to + b.from) - (a.total - a.to + a.from));
  return {
    truncated: true,
    message: `結果が長いので、${total} 文字のうち ${shown} 文字だけを返しました（配列・文字列・キーの一部を省いています）。続きは godra_more で取れます`,
    omitted: rows.slice(0, LIST).map((o) => ({
      at: o.at, shown: `${o.from}-${o.to}`, total: o.total, unit: { array: '件', object: 'キー', string: '文字' }[o.kind],
      more: { tool: 'godra_more', arguments: { id, at: o.at, offset: o.from > 0 ? Math.max(0, o.from - (o.to - o.from)) : o.to } },
    })),
    ...(rows.length > LIST ? { omittedPlaces: rows.length } : {}),
    ...(hint ? { hint } : {}),
  };
}

// godra_more の中身。pointer の指す配列・文字列・オブジェクトを、offset から limit 文字まで
export function page(value, { id, at: pointer = '', offset = 0, limit }) {
  const v = at(value, pointer);
  if (v === undefined) return { error: `${pointer} はありません` };
  const base = { id, at: pointer };
  const max = limit || Infinity;
  if (typeof v === 'string') {
    const part = v.slice(offset, offset + max);
    const end = offset + part.length;
    return { ...base, offset, total: v.length, text: part, ...(end < v.length ? { next: { id, at: pointer, offset: end } } : {}) };
  }
  if (Array.isArray(v)) {
    const items = [];
    let used = 0;
    let omitted;
    for (let i = offset; i < v.length; i++) {
      const s = size(v[i]) + 1;
      if (used + s > max) {
        if (items.length) break;
        // 1 件だけで上限を超えるときは、その 1 件を縮めて返す
        const one = fit(v[i], max);
        if (one) { items.push(one.value); omitted = one.omitted.map((o) => ({ ...o, at: `${pointer}/${i}${o.at}` })); } else items.push(null);
        break;
      }
      items.push(v[i]);
      used += s;
    }
    const end = offset + items.length;
    return { ...base, offset, total: v.length, items, ...(omitted ? { omitted } : {}), ...(end < v.length ? { next: { id, at: pointer, offset: end } } : {}) };
  }
  // オブジェクトは、offset 番目のキーから
  const keys = isObj(v) ? Object.keys(v) : [];
  const rest = offset && isObj(v) ? Object.fromEntries(Object.entries(v).slice(offset)) : v;
  const f = size(rest) > max ? fit(rest, max) : { value: rest, omitted: [] };
  if (!f) return { error: `${pointer} は大きすぎて縮められません。もっと深い場所を at で指してください（キー: ${keys.slice(0, 30).join(', ')}）` };
  const top = f.omitted.find((o) => o.at === '' && o.kind === 'object'); // ここのキーを減らした
  const end = top ? offset + top.to : keys.length;
  const omitted = f.omitted.filter((o) => o !== top).map((o) => ({ ...o, at: `${pointer}${o.at}` }));
  return { ...base, ...(offset || top ? { offset, total: keys.length } : {}), value: f.value, ...(omitted.length ? { omitted } : {}), ...(end < keys.length ? { next: { id, at: pointer, offset: end } } : {}) };
}
