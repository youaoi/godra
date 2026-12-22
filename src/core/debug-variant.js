// リモートデバッガで届く Variant のバイナリを、JSON にできる値へ直す。
// testkit-debugger.js の decodeVariant は coverage に要る型だけなので、変数の表示のために全部の型を読む。
export const TYPE_NAMES = ['null', 'bool', 'int', 'float', 'String', 'Vector2', 'Vector2i', 'Rect2', 'Rect2i', 'Vector3', 'Vector3i', 'Transform2D', 'Vector4', 'Vector4i', 'Plane', 'Quaternion', 'AABB', 'Basis', 'Transform3D', 'Projection', 'Color', 'StringName', 'NodePath', 'RID', 'Object', 'Callable', 'Signal', 'Dictionary', 'Array', 'PackedByteArray', 'PackedInt32Array', 'PackedInt64Array', 'PackedFloat32Array', 'PackedFloat64Array', 'PackedStringArray', 'PackedVector2Array', 'PackedVector3Array', 'PackedColorArray', 'PackedVector4Array'];

const FLAG_64 = 1 << 16; // OBJECT では「中身ではなく id」の意味
const REALS = { 5: 2, 7: 4, 9: 3, 11: 6, 12: 4, 14: 4, 15: 4, 16: 6, 17: 9, 18: 12, 19: 16 };
const INTS = { 6: 2, 8: 4, 10: 3, 13: 4 };

// 読んだオブジェクトは { $object: "<id>" }（符号つき 64bit の 10 進。instance_from_id に渡せる形）
export function decodeAny(buf, off = 0) {
  let p = off;
  const u32 = () => { const v = buf.readUInt32LE(p); p += 4; return v; };
  const i32 = () => { const v = buf.readInt32LE(p); p += 4; return v; };
  const f32 = () => { const v = buf.readFloatLE(p); p += 4; return Number(v.toPrecision(7)); };
  const f64 = () => { const v = buf.readDoubleLE(p); p += 8; return v; };
  const i64 = () => { const v = buf.readBigInt64LE(p); p += 8; const n = Number(v); return Number.isSafeInteger(n) ? n : v.toString(); };
  const num = (v) => (Number.isFinite(v) ? v : String(v)); // JSON に出せない inf / nan
  const pad = () => { while ((p - off) % 4) p += 1; };
  const string = () => { const n = u32(); const s = buf.toString('utf8', p, p + n); p += n + ((4 - (n % 4)) % 4); return s; };
  const times = (n, fn) => {
    if (n > buf.length) throw new Error('要素の数が、届いた大きさを超えています');
    return Array.from({ length: n }, fn);
  };
  // 型付きの配列・辞書は、要素の型の情報が前に付く（1: 組み込みの型番号、2・3: クラス名 / スクリプトのパス）
  const container = (kind) => { if (kind === 1) u32(); else if (kind) string(); };
  const read = () => {
    const head = u32();
    const type = head & 0xff;
    const wide = (head & FLAG_64) !== 0;
    const real = () => num(wide ? f64() : f32());
    if (REALS[type]) return times(REALS[type], real);
    if (INTS[type]) return times(INTS[type], i32);
    switch (type) {
      case 0: return null;
      case 1: return u32() !== 0;
      case 2: return wide ? i64() : i32();
      case 3: return real();
      case 4: case 21: return string();
      case 20: return times(4, () => num(f32()));
      case 22: {
        const names = u32() & 0x7fffffff;
        const subs = u32();
        const absolute = u32() & 1;
        const a = times(names, string);
        const b = times(subs, string);
        return `${absolute ? '/' : ''}${a.join('/')}${b.map((s) => `:${s}`).join('')}`;
      }
      case 23: return `RID(${i64()})`;
      case 24: {
        if (!wide) throw new Error('オブジェクトの中身は読めません');
        const id = buf.readBigInt64LE(p); p += 8;
        return id === 0n ? null : { $object: id.toString() };
      }
      case 25: return '<Callable>';
      case 26: { const name = string(); p += 8; return `<Signal ${name}>`; }
      case 27: {
        container((head >>> 16) & 3); container((head >>> 18) & 3);
        const n = u32() & 0x7fffffff;
        return new Map(times(n, () => [read(), read()]));
      }
      case 28: { container((head >>> 16) & 3); const n = u32() & 0x7fffffff; return times(n, read); }
      case 29: { const n = u32(); const a = [...buf.subarray(p, p + n)]; p += n; pad(); return a; }
      case 30: return times(u32(), i32);
      case 31: return times(u32(), i64);
      case 32: return times(u32(), () => num(f32()));
      case 33: return times(u32(), () => num(f64()));
      case 34: return times(u32(), () => string().replace(/\0$/, '')); // 末尾に NUL が付いて届く
      case 35: return times(u32(), () => [real(), real()]);
      case 36: return times(u32(), () => [real(), real(), real()]);
      case 37: return times(u32(), () => times(4, () => num(f32())));
      case 38: return times(u32(), () => [real(), real(), real(), real()]);
      default: throw new Error(`未対応の Variant の型: ${type}`);
    }
  };
  const value = read();
  return { value, end: p };
}

// パケットの本体 [メッセージ名, スレッド id, データ]。読めなければ null
export function decodePacket(body) {
  try {
    const { value } = decodeAny(body);
    return Array.isArray(value) && value.length === 3 ? { name: value[0], thread: value[1], data: value[2] } : null;
  } catch {
    return null;
  }
}

const MAX_ITEMS = 50;
const MAX_TEXT = 1000;
const MAX_DEPTH = 4;

// 表示用の JSON にする。オブジェクトは names（id → 説明）で置き換え、長いものは切る
export function displayValue(v, names = new Map(), depth = 0) {
  if (typeof v === 'string') return v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}…（全 ${v.length} 文字）` : v;
  if (v === null || typeof v !== 'object') return v;
  if (v.$object) return names.get(v.$object) ?? `Object#${v.$object}`;
  if (depth >= MAX_DEPTH) return Array.isArray(v) ? '[…]' : '{…}';
  if (Array.isArray(v)) {
    const out = v.slice(0, MAX_ITEMS).map((x) => displayValue(x, names, depth + 1));
    if (v.length > MAX_ITEMS) out.push(`…+${v.length - MAX_ITEMS}`);
    return out;
  }
  const out = {};
  for (const [k, x] of [...v].slice(0, MAX_ITEMS)) {
    const key = displayValue(k, names, depth + 1);
    out[typeof key === 'string' ? key : JSON.stringify(key)] = displayValue(x, names, depth + 1);
  }
  if (v.size > MAX_ITEMS) out['…'] = `+${v.size - MAX_ITEMS}`;
  return out;
}

// 値の中のオブジェクトの id を集める（表示する深さまで）
export function objectIds(v, into = new Set(), depth = 0) {
  if (v === null || typeof v !== 'object' || depth > MAX_DEPTH) return into;
  if (v.$object) into.add(v.$object);
  else for (const x of Array.isArray(v) ? v.slice(0, MAX_ITEMS) : [...v].slice(0, MAX_ITEMS).flat()) objectIds(x, into, depth + 1);
  return into;
}
