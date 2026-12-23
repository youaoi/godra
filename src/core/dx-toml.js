// godra.toml を読むための、TOML の小さなサブセット（依存を足さない）。対応範囲は docs/features/dx.md。
// 対応: コメント、[table] / [a.b]、key / "key" / a.b.c = 値、基本文字列・リテラル文字列、整数（_ 可）・小数、true / false、配列（改行可）。
// 未対応（分かるエラーにする）: [[配列テーブル]]、インラインテーブル { }、複数行の文字列、日時、16 進などの整数。
// 返り値は、ドットでつないだキー → { value, line } の Map（テーブルの階層は持たない）。
import { EXIT, GodraError } from './errors.js';

export function parseToml(text, file = 'godra.toml') {
  let pos = 0;
  let line = 1;
  const src = String(text).replace(/\r\n/g, '\n').replace(/^﻿/, '');
  const fail = (msg, at = line) => new GodraError('CONFIG', `${file}:${at}: ${msg}`, { exit: EXIT.USAGE, hint: '使える書き方は docs/features/dx.md の「godra.toml」を見てください' });

  const peek = (n = 0) => src[pos + n];
  const next = () => { const c = src[pos++]; if (c === '\n') line++; return c; };
  const spaces = () => { while (peek() === ' ' || peek() === '\t') pos++; };
  const comment = () => { if (peek() === '#') while (pos < src.length && peek() !== '\n') pos++; };
  // 空白・コメント・改行をまとめて飛ばす（配列の中と、行の間）
  const blank = () => { for (;;) { spaces(); comment(); if (peek() !== '\n') return; next(); } };
  const endOfLine = () => {
    spaces(); comment();
    if (pos < src.length && next() !== '\n') throw fail('値や見出しのあとに、余分な文字があります', line);
  };

  const ESC = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  function string() {
    const q = next();
    if (peek() === q && peek(1) === q) throw fail('複数行の文字列（""" と \'\'\'）には対応していません');
    let out = '';
    for (;;) {
      if (pos >= src.length || peek() === '\n') throw fail('文字列が閉じていません');
      const c = next();
      if (c === q) return out;
      if (c === '\\' && q === '"') {
        const e = next();
        if (e === 'u' || e === 'U') {
          const len = e === 'u' ? 4 : 8;
          const hex = src.slice(pos, pos + len);
          if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex) || parseInt(hex, 16) > 0x10ffff) throw fail(`\\${e} の後ろは ${len} 桁の 16 進数です`);
          pos += len;
          out += String.fromCodePoint(parseInt(hex, 16));
        } else if (Object.hasOwn(ESC, e)) out += ESC[e];
        else throw fail(`未対応のエスケープです: \\${e}（Windows 風のパスは、'…' で書けます）`);
      } else out += c;
    }
  }

  function keyPart() {
    if (peek() === '"' || peek() === "'") return string();
    const m = /^[A-Za-z0-9_-]+/.exec(src.slice(pos, pos + 200));
    if (!m) throw fail('キーが読めません（英数字・_・-、または "…"）');
    pos += m[0].length;
    return m[0];
  }

  function dottedKey() {
    const parts = [keyPart()];
    spaces();
    while (peek() === '.') { pos++; spaces(); parts.push(keyPart()); spaces(); }
    for (const p of parts) if (p === '' || p.includes('.')) throw fail(`キーの名前に "." や空文字は使えません: ${JSON.stringify(p)}`);
    return parts.join('.');
  }

  function value(depth = 0) {
    const c = peek();
    if (c === '"' || c === "'") return string();
    if (c === '[') {
      if (depth > 3) throw fail('配列の入れ子が深すぎます');
      pos++;
      const out = [];
      for (;;) {
        blank();
        if (peek() === ']') { pos++; return out; }
        out.push(value(depth + 1));
        blank();
        if (peek() === ',') { pos++; continue; }
        if (peek() === ']') { pos++; return out; }
        throw fail('配列は , で区切って ] で閉じます');
      }
    }
    if (c === '{') throw fail('インラインテーブル { … } には対応していません（[テーブル] の形で書いてください）');
    const word = /^[^\s,\]#]*/.exec(src.slice(pos, pos + 200))[0];
    pos += word.length;
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (/^[+-]?(0|[1-9](_?\d)*)$/.test(word)) {
      const n = Number(word.replace(/_/g, ''));
      if (!Number.isSafeInteger(n)) throw fail(`整数が大きすぎます: ${word}`);
      return n;
    }
    if (/^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d+)?$/.test(word)) return Number(word.replace(/_/g, ''));
    if (/^\d{4}-\d{2}-\d{2}|^\d{2}:\d{2}/.test(word)) throw fail(`日時には対応していません。文字列にしてください: "${word}"`);
    throw fail(word === '' ? '値がありません' : `値が読めません: ${word}（文字列は "…" で囲みます）`);
  }

  const out = new Map();
  const tables = new Set();
  let prefix = '';
  for (;;) {
    blank();
    if (pos >= src.length) return out;
    const at = line;
    if (peek() === '[') {
      pos++;
      if (peek() === '[') throw fail('配列テーブル [[…]] には対応していません');
      spaces();
      prefix = dottedKey();
      if (next() !== ']') throw fail('テーブルの見出しは [名前] です', at);
      if (tables.has(prefix)) throw fail(`テーブル [${prefix}] が 2 回あります`, at);
      tables.add(prefix);
      endOfLine();
      continue;
    }
    const key = dottedKey();
    if (next() !== '=') throw fail('キー = 値 の形で書いてください', at);
    spaces();
    const full = prefix ? `${prefix}.${key}` : key;
    if (out.has(full)) throw fail(`${full} が 2 回指定されています（前は ${out.get(full).line} 行目）`, at);
    out.set(full, { value: value(), line: at });
    endOfLine();
  }
}
