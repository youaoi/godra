// 組み込みコマンドの一覧（コマンド名 → 実装）。main() が、拡張コマンド（cmd/*.js）の後ろに重ねる（同名なら組み込みが勝つ）。
// 依存の向き: builtin/*.js だけ。各ファイルは ../args.js と ../session-target.js を使い、main.js には依存しない（循環しない）。
import { start } from './start.js';
import { data, stop, ps } from './session.js';
import { state, find, exec } from './inspect.js';
import { freeze, thaw, step, input } from './drive.js';
import { shot, logs } from './observe.js';
import { gui, doctor, clean, config, mcp } from './admin.js';

export const builtins = { start, data, state, find, exec, logs, freeze, thaw, step, input, shot, gui, stop, ps, doctor, clean, mcp, config };
