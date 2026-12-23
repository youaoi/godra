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
  'gui.grace': { env: 'GODRA_GUI_GRACE', type: 'number', default: '1.2', doc: 'GUI を奪えるまでの倍率（1.0〜3.0。start --grace が優先）' },
  'gui.defaultExpect': { env: 'GODRA_GUI_DEFAULT_EXPECT', type: 'duration', default: '5m', doc: '想定時間が分からないときの GUI の想定時間' },
  'gui.minExpect': { env: 'GODRA_GUI_MIN_EXPECT', type: 'duration', default: '30s', doc: 'GUI の想定時間の下限' },
  'gui.maxExpect': { env: 'GODRA_GUI_MAX_EXPECT', type: 'duration', default: '60m', doc: 'GUI の想定時間の上限' },
  'limits.maxSessions': { env: 'GODRA_MAX_SESSIONS', type: 'number', default: '0', doc: '同時に動かすセッション数の上限。超える start は待つ（0 は無制限）' },
  'limits.maxCpu': { env: 'GODRA_MAX_CPU', type: 'number', default: '0', doc: '動いている Godot の CPU 使用率の合計（%）がこれ以上なら、新しい start は待つ（0 は無制限）' },
  'limits.maxMemory': { env: 'GODRA_MAX_MEMORY', type: 'bytes', default: '0', doc: '動いている Godot のメモリの合計（例 4G）がこれ以上なら、新しい start は待つ（0 は無制限）' },
  'limits.wait': { env: 'GODRA_QUEUE_TIMEOUT', type: 'duration', default: '10m', doc: '上限で待つ時間（start --wait が優先）' },
  'gui.max': { env: 'GODRA_MAX_GUI', type: 'number', default: '1', doc: '同時に開ける GUI の数（1〜16）。2 以上ではウィンドウを自動で並べる' },
  'gui.screen': { env: 'GODRA_GUI_SCREEN', type: 'string', default: '1920x1080', doc: 'ウィンドウを並べる画面の大きさ' },
  'worktree.dir': { env: 'GODRA_WORKTREE_DIR', type: 'string', default: '', doc: 'godra worktree new の置き場所（<dir>/<リポジトリ名>/<ブランチ>）。空なら <リポジトリの隣>/<名前>-worktrees/' },
  'mcp.allowExec': { env: 'GODRA_MCP_ALLOW_EXEC', type: 'bool', default: false, doc: 'MCP で exec / step の --until・--report を使えるようにする（既定は無効）' },
  'mcp.permission': { env: 'GODRA_MCP_PERMISSION', type: 'string', default: '', doc: 'MCP の権限: read（見るだけ）| input（起動・入力まで）| exec（任意の GDScript まで）。空なら input（mcp.allowExec が有効なら exec）。両方あるときは狭いほう' },
  'mcp.sandbox': { env: 'GODRA_MCP_SANDBOX', type: 'bool', default: false, doc: 'MCP の exec を、許可リスト方式の読み取り用の式だけにする（任意の GDScript を動かすほかの tool は無効）' },
  'mcp.sandboxAllow': { env: 'GODRA_MCP_SANDBOX_ALLOW', type: 'string', default: '', doc: 'サンドボックスで追加で許すメソッド（カンマ区切りの <クラス>.<メソッド>）' },
  'mcp.maxChars': { env: 'GODRA_MCP_MAX_CHARS', type: 'string', default: '24000', doc: 'MCP の 1 回の結果の上限の文字数（0 で無制限。続きは godra_more）' },
  'mcp.allowRelativeCwd': { env: 'GODRA_MCP_ALLOW_RELATIVE_CWD', type: 'bool', default: false, doc: 'MCP の cwd に相対パスを許す（MCP サーバの cwd 基準）' },
};

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v));

// config.json が無いのは普通。ただし、あるのに読めないとき（JSON の誤りなど）は、黙って既定に戻さない。
// 戻すと、利用者が書いた安全側の設定（exec.disable など）が、気づかないうちに無効になってしまう。
export function fileConfig() {
  const file = path.join(stateDir(), 'config.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new GodraError('CONFIG', `${file} を読めません（${e.code ?? e.message}）`, { exit: EXIT.USAGE });
  }
  try {
    const v = JSON.parse(text);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('オブジェクトではありません');
    return v;
  } catch (e) {
    throw new GodraError('CONFIG', `${file} が正しい JSON ではありません（${e.message}）`, { exit: EXIT.USAGE, hint: '直すか、いったん削除してください（godra config で確認できます）' });
  }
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
  if (String(value).trim() === '' || !Number.isInteger(n) || n < min || n > max) {
    throw new GodraError('USAGE', `${flag} は ${max === Number.MAX_SAFE_INTEGER ? `${min} 以上` : `${min}〜${max}`} の整数で指定してください（指定: ${JSON.stringify(value)}）`, { exit: EXIT.USAGE });
  }
  return n;
}
