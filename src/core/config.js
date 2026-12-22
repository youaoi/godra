// 設定の解決。優先順位は「コマンドラインのフラグ > 環境変数 > <state>/config.json > 既定値」。
// 既定値は安全な側に置き、不便になる場合だけ、利用者が明示して外せるようにする（docs/design.md §9）。
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './paths.js';
import { GodraError, EXIT } from './errors.js';

// key（config.json では "a.b" を { a: { b } } と書く） → { env, type, default, doc }
export const SETTINGS = {
  'exec.disable': { env: 'GODRA_NO_EXEC', type: 'bool', default: false, doc: 'start の既定を --no-exec にする（exec と、step の --until/--report を無効化）' },
  'mergeOverride': { env: 'GODRA_MERGE_OVERRIDE', type: 'bool', default: false, doc: '既存の override.cfg を、毎回 --merge-override なしで退避・追記する' },
  'data': { env: 'GODRA_DATA', type: 'string', default: 'isolated', doc: 'start --data の既定（isolated | shared | <dir>）' },
  'hangAfter': { env: 'GODRA_HANG_AFTER', type: 'duration', default: '10s', doc: '固まりと判定するまでの時間（0 で検知しない）' },
  'ttl': { env: 'GODRA_TTL', type: 'duration', default: '30m', doc: '無操作で自動停止するまでの時間（0 で止めない）' },
  'shot.mkdir': { env: 'GODRA_SHOT_MKDIR', type: 'bool', default: false, doc: 'shot -o の親フォルダが無ければ作る' },
  'logs.window': { env: 'GODRA_LOG_WINDOW', type: 'bytes', default: String(8 * 1024 * 1024), doc: 'logs が読む末尾の大きさ（--all で全体）' },
  'gui.noSteal': { env: 'GODRA_GUI_NO_STEAL', type: 'bool', default: false, doc: 'GUI の貸出を、想定時間 × 倍率では奪われないようにする（上限まで）' },
  'mcp.allowExec': { env: 'GODRA_MCP_ALLOW_EXEC', type: 'bool', default: false, doc: 'MCP で exec / step の --until・--report を使えるようにする（既定は無効）' },
  'mcp.allowRelativeCwd': { env: 'GODRA_MCP_ALLOW_RELATIVE_CWD', type: 'bool', default: false, doc: 'MCP の cwd に相対パスを許す（MCP サーバの cwd 基準）' },
};

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v));

function fileConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir(), 'config.json'), 'utf8')); } catch { return {}; }
}

const dig = (obj, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), obj);

export function setting(key) {
  const def = SETTINGS[key];
  if (!def) throw new Error(`未知の設定: ${key}`);
  let raw = process.env[def.env];
  if (raw === undefined || raw === '') raw = dig(fileConfig(), key);
  if (raw === undefined || raw === '') raw = def.default;
  if (def.type === 'bool') return typeof raw === 'boolean' ? raw : truthy(raw);
  return raw;
}

// 数値を厳密に読む（"abc"・負数・NaN は exit 2）
export function intOf(value, flag, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = typeof value === 'number' ? value : Number(String(value));
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new GodraError('USAGE', `${flag} は ${min} 以上の整数で指定してください（指定: ${value}）`, { exit: EXIT.USAGE });
  }
  return n;
}
