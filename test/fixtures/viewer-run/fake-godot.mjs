#!/usr/bin/env node
// m69 用の偽の Godot。test/fixtures/split-supervisor/fake-godot.mjs（読み取りだけ）を包んで、プロジェクトごとに振る舞いを変える。
// 振る舞いは、--path で渡されるプロジェクトのフォルダの中の印のファイルで決める（egg serve の環境変数は、全プロジェクトで共通なので）:
//   fake-delay-ms  中身（数字）の ms だけ待ってから、ブリッジに hello / ready を送る（godra start が、しばらく準備中のままになる）
//   fake-die       ready の前に終わる（godra start が失敗する）
//   fake-hang      hello だけ送って ready を送らない（godra start が --timeout まで待つ）
//   fake-import-ms 中身（数字）の ms だけ、--import（初回の取り込み）で待つ（supervisor が session.json を書く前の、長い起動）。始めた pid は <フォルダ>/fake-imports に追記する
// 起動のたびに、<フォルダ>/fake-launches に 1 行（pid・cwd・渡された GODRA_TOKEN・渡された GODRA_* の名前の一覧）を追記する。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const probe = argv.includes('--version') || argv.includes('--import');
const at = argv.indexOf('--path');
const dir = at >= 0 ? argv[at + 1] : null;
const mark = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { return null; } };
if (argv.includes('--import') && dir) {
  const ms = Number(mark('fake-import-ms'));
  if (Number.isFinite(ms) && ms > 0) {
    try { fs.appendFileSync(path.join(dir, 'fake-imports'), `${process.pid}\n`); } catch { /* 無視 */ }
    await new Promise((r) => setTimeout(r, ms));
  }
}
if (!probe && dir) {
  try {
    fs.appendFileSync(path.join(dir, 'fake-launches'), `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), token: process.env.GODRA_TOKEN ?? null, godraEnv: Object.keys(process.env).filter((k) => k.startsWith('GODRA_')).sort(), argv })}\n`);
  } catch { /* 無視 */ }
  if (mark('fake-die') !== null) process.exit(3);
  if (mark('fake-hang') !== null) process.env.FAKE_NO_READY = '1';
  const delay = Number(mark('fake-delay-ms'));
  if (Number.isFinite(delay) && delay > 0) await new Promise((r) => setTimeout(r, delay));
}
await import(new URL('../split-supervisor/fake-godot.mjs', import.meta.url).href);
