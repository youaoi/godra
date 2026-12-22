// MCP の tool 定義で使う道具（server.js と src/mcp/tools/*.js の両方から読む）
import { setting } from '../core/config.js';

export const str = (description) => ({ type: 'string', description });
export const num = (description) => ({ type: 'number', description });
export const bool = (description) => ({ type: 'boolean', description });
// 値は --name=値 の形で渡す（'-' で始まる値がオプションに誤読されない）。位置引数は pos() で包み、'--' の後ろに回す。
export const f = (name, v) => `--${name}=${v}`;
export const pos = (v) => ({ pos: String(v) });
export const cwd = str('Godot プロジェクト（または worktree）のフォルダの絶対パス。省略時はこの MCP サーバの cwd');
// 任意コードの実行は既定で無効。GODRA_MCP_ALLOW_EXEC=1 か config.json の mcp.allowExec で、利用者が明示する。
export const allowExec = () => setting('mcp.allowExec');
