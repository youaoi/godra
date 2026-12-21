import { GodraError, EXIT } from './errors.js';

export function parseDuration(s, flag = '値') {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(s));
  if (!m) throw new GodraError('USAGE', `${flag} が読めません: ${s}`, { exit: EXIT.USAGE, hint: '例: 30s, 2m, 500ms' });
  return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? 's']);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
