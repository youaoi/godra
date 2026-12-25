// src/cli/cmd/*.js の拡張コマンドの自動登録（ファイル名順に import して、commands と help を集める）。
// 依存の向き: node の標準モジュールだけ。cmd/*.js が main.js を import する（循環）ので、ここは main() の中で実行時に呼ぶ。
// main.js の評価が終わった後に import するので、cmd/*.js が main.js の再エクスポート（parse など）を、評価順の問題なく読める。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// src/cli/cmd/*.js の拡張コマンド。各ファイルは export const commands = { 名前: async (args) => ({ data, text }) } と、
// export const help = ['  名前 …  説明', …]（HELP の書式、続きの行は 8 文字インデント）を出す
export async function loadExtra() {
  const dir = fileURLToPath(new URL('./cmd/', import.meta.url));
  const commands = {};
  const help = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort(); } catch { /* 無い */ }
  for (const f of files) {
    const m = await import(pathToFileURL(path.join(dir, f)).href);
    Object.assign(commands, m.commands ?? {});
    help.push(...(m.help ?? []));
  }
  return { commands, help };
}
