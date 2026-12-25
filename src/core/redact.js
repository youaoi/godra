// 秘密らしい名前の値を伏せる（userdir --diff、bundle、crashes）。名前で判断するので、名前に出ない秘密は残る。
const WORDS = 'key|token|secret|password|passwd|auth|credential';
const SECRET = new RegExp(WORDS, 'i');
export const MASK = '<redacted>';

// 中身が無いもの（空・null・真偽値・伏せ済み）は、そのまま見せる
const HARMLESS = /^(?:""|''|\{\s*\}|\[\s*\]|null|<null>|nil|true|false|<redacted>|"<redacted>")$/;
// 行全体が「名前 = 値」「"名前": 値」の形。`auth.gd:12` のような場所は拾わないように、裸の名前の : は後ろに空白が要る
const LINE = /^(\s*)(?:("(?:\\.|[^"\\])*")(\s*[:=]\s*)|([\w./-]+)(\s*=\s*|\s*:\s+))(.*?)(\s*,?\s*)$/;
// 行の途中の name=value（ログの print や、JSON の文字列の中）
// 名前は「単語（[\\w-]+）の先頭から末尾まで」に限る。先頭の境界と、秘密の語を含むかの先読みを置くことで、
// 長い英数字の列でも、開始位置ごとに数え直さず（2 乗・3 乗にならず）、全体を 1 回で読む
const INLINE = new RegExp(
  `(\\\\?["']?)(?<![\\w-])(?=[\\w-]*?(?:${WORDS}))([\\w-]+)(\\\\?["']?)(\\s*[:=]\\s*)` +
  `(\\\\"(?:(?!\\\\").)*\\\\"|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|(?:Bearer|Basic|Token)\\s+[^\\s,;"'&(){}\\[\\]]+|[^\\s,;"'&(){}\\[\\]<=:][^\\s,;"'&(){}\\[\\]<]*)`,
  'gi',
);

const inline = (s) => s.replace(INLINE, (m, q1, name, q2, sep, value) => {
  if (HARMLESS.test(value)) return m;
  if (!q1 && sep.includes(':') && name.toLowerCase() === 'key') return m; // 「Unknown key: jump」のような文は残す
  let mask = MASK;
  if (value.startsWith('\\"')) mask = `\\"${MASK}\\"`;
  else if (value.startsWith('"') && sep.includes(':')) mask = `"${MASK}"`;
  return `${q1}${name}${q2}${sep}${mask}`;
});

// JSON の値を、秘密らしいキーの下だけ伏せる（形は変えない）
export function redactValues(v, secret = false) {
  if (Array.isArray(v)) return v.map((x) => redactValues(x, secret));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactValues(x, secret || SECRET.test(k))]));
  if (secret) return v === null || v === '' || typeof v === 'boolean' ? v : MASK;
  return typeof v === 'string' ? inline(v) : v;
}

// 値が次の行へ続くかを、括弧と引用符の深さで追う
function follow(s, { depth, quote }) {
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === '"') quote = false;
    } else if (c === '"') quote = true;
    else if ('{[('.includes(c)) depth += 1;
    else if ('}])'.includes(c)) depth -= 1;
  }
  return quote || depth > 0 ? { depth, quote } : null;
}

const asJson = (s) => {
  const head = s.trimStart()[0];
  if (head !== '{' && head !== '[') return undefined;
  try { return JSON.parse(s); } catch { return undefined; }
};

// 返す配列は、渡した配列と同じ長さ（userdir --diff は、元の行で比べて、伏せた行を見せる）
export function redactLines(lines) {
  let open = null;
  let section = false;
  return lines.map((line) => {
    if (open) {
      open = follow(line, open);
      return MASK;
    }
    const head = /^\s*\[([^\]="]*)\]\s*$/.exec(line);
    if (head) {
      section = SECRET.test(head[1]);
      return line;
    }
    const m = LINE.exec(line);
    if (m) {
      const [, indent, quoted, quotedSep, bare, bareSep, rest, tail] = m;
      const name = quoted ? quoted.slice(1, -1) : bare;
      const sep = quotedSep ?? bareSep;
      if ((SECRET.test(name) || (section && sep.includes('='))) && rest && !HARMLESS.test(rest)) {
        if (/^(?:["{[(]|[A-Z]\w*(?:\[[^\]]*\])?\()/.test(rest)) open = follow(rest, { depth: 0, quote: false });
        return `${indent}${quoted ?? bare}${sep}${MASK}${tail}`;
      }
    }
    const json = asJson(line);
    if (json !== undefined) {
      const clean = JSON.stringify(redactValues(json));
      return clean === JSON.stringify(json) ? line : clean;
    }
    return inline(line);
  });
}

export function redactText(str) {
  const text = String(str);
  const json = asJson(text);
  if (json !== undefined) {
    const clean = redactValues(json);
    if (JSON.stringify(clean) === JSON.stringify(json)) return text;
    return `${JSON.stringify(clean, null, text.trim().includes('\n') ? 2 : 0)}${text.endsWith('\n') ? '\n' : ''}`;
  }
  return redactLines(text.split('\n')).join('\n');
}

// crashes の出来事（メッセージと、デバッグで止めた時点の変数）
export function redactEntries(entries) {
  const variable = (v) => {
    if (SECRET.test(v.name)) return HARMLESS.test(String(v.value)) ? v : { ...v, value: MASK };
    return { ...v, value: typeof v.value === 'string' ? redactText(v.value) : redactValues(v.value) };
  };
  return entries.map((e) => ({
    ...e,
    message: redactText(e.message),
    ...(e.state ? { state: {
      ...e.state,
      frames: (e.state.frames ?? []).map((f) => ({ ...f, vars: (f.vars ?? []).map(variable) })),
      ...(e.state.nodes ? { nodes: redactValues(e.state.nodes) } : {}),
    } } : {}),
  }));
}
