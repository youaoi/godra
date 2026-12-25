// バイト数の文字列（"512M" "4G" "1.5m" "20MB" "1KiB" "100"）を数にする。K/M/G は 1024 倍。大文字小文字は問わない。
// 上限の設定（limits.maxMemory、cleanup.maxBytes、logs.max）が、同じ書き方を受け付けるように、ここに 1 つだけ持つ。
import { EXIT, GodraError } from './errors.js';

const RE = /^(\d+(?:\.\d+)?)\s*([KMG])?i?B?$/i;

// 読めなければ null
export function parseByteSize(text) {
  const m = RE.exec(String(text).trim());
  if (!m) return null;
  return Math.round(Number(m[1]) * 1024 ** ['', 'K', 'M', 'G'].indexOf((m[2] ?? '').toUpperCase()));
}

// 読めなければ USAGE で投げる（flag: 利用者に見せる、オプションや環境変数の名前）
export function parseBytes(text, flag) {
  const n = parseByteSize(text);
  if (n === null) throw new GodraError('USAGE', `${flag} は 512M や 4G の形で指定してください（指定: ${JSON.stringify(text)}）`, { exit: EXIT.USAGE });
  return n;
}

// 読めなければ fallback
export function bytesOf(v, fallback) {
  const n = parseByteSize(v);
  return n === null ? fallback : n;
}
