// godra CLI の入口（bin/godra.js から main(argv) が呼ばれる）。ディスパッチと、拡張コマンド向けの再エクスポートだけを持つ。
//
// 構成と依存の向き（上が下を使う。下は上を知らない）:
//   main.js ── registry.js（cmd/*.js の自動登録。実行時に動的 import）
//           ├─ builtin/*.js（start / stop / state などの組み込みコマンド。index.js が一覧にまとめる）
//           ├─ help.js（ヘルプの文面と組み立て）
//           └─ args.js・session-target.js（引数の解析、セッションの決定。builtin/* と cmd/* の共通の道具）
//   cmd/*.js ──→ main.js の再エクスポート（下の export）。main.js は cmd/*.js を静的に import しないので、循環の評価順は崩れない
//               （cmd/*.js は main() の中で registry.js が、main.js の評価が終わった後に import する）。
//
// 状態の持ち主: ヘルプ文面と補完用のコマンド名は help.js、process.env.GODRA_PROFILE は args.js の takeProfile、記録（record 中）は core/record.js。
// main.js 自身は状態を持たない。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from '../core/errors.js';
import { packageRoot } from '../core/paths.js';
import { amber } from './format.js';
import { recordAfter } from '../core/record.js';
import { takeProfile } from './args.js';
import { commandHelp, getHelp, setCommandNames, setHelp } from './help.js';
import { loadExtra } from './registry.js';
import { builtins } from './builtin/index.js';

export async function main(argv) {
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv; // -- の後ろはゲームへの引数
  const wantJson = own.includes('--json') || process.env.GODRA_FORMAT === 'json';
  try {
    if (argv[0] === '__supervise') {
      const { supervise } = await import('../supervisor/main.js');
      await supervise(argv[1]);
      return;
    }
    const [cmd, ...rest] = takeProfile(argv);
    const extra = await loadExtra();
    setHelp(extra.help);
    const commands = { ...extra.commands, ...builtins };
    setCommandNames(Object.keys(commands).filter((c) => !c.startsWith('__')).sort());
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
      process.stdout.write(getHelp());
      return;
    }
    if (commands[cmd] && rest.slice(0, rest.indexOf('--') < 0 ? rest.length : rest.indexOf('--')).some((a) => a === '--help' || a === '-h')) {
      process.stdout.write(commandHelp(cmd));
      return;
    }
    if (cmd === '--version' || cmd === '-v') {
      process.stdout.write(`${JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version}\n`);
      return;
    }
    if (!commands[cmd]) throw new GodraError('USAGE', `不明なコマンド: ${cmd}`, { exit: EXIT.USAGE, hint: 'godra --help' });
    const result = await commands[cmd](rest);
    recordAfter(cmd, rest); // record 中なら、成功したコマンドを記録する（失敗してもコマンドの結果には影響しない）
    if (wantJson) process.stdout.write(`${JSON.stringify({ ok: true, result: result.data })}\n`);
    else if (result.text) process.stdout.write(`${result.text}\n`);
  } catch (e) {
    const err = e instanceof GodraError ? e : new GodraError('ERROR', e.message, { exit: EXIT.GAME });
    if (wantJson) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: { code: err.code, message: err.message, hint: err.hint } })}\n`);
    } else {
      process.stderr.write(`${amber('godra')}: ${err.code}: ${err.message}${err.hint ? `\n  hint: ${err.hint}` : ''}\n`);
    }
    process.exitCode = err.exit;
  }
}

// 拡張コマンド（src/cli/cmd/*.js）が使う共通の道具。import の書き方（from '../main.js'）を変えないための再エクスポート
export { parse, parseDuration, parseWhen, short, clip, stepText, fillWait } from './args.js';
export { target, liveSession } from './session-target.js';
export { catalog } from './help.js';
