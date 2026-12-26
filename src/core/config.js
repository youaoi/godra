// 設定の解決。優先順位は「コマンドラインのフラグ > 環境変数 > プロファイル > godra.toml > <state>/config.json > 既定値」。
// プロファイル（--profile / GODRA_PROFILE）の中は「godra.toml の [profile.<名前>] > 組み込み」。
// godra.toml はリポジトリに入るファイルなので、安全側を緩める指定は、利用者が GODRA_TRUST_PROJECT などで信頼したときだけ効く。
// 既定値は安全な側に置き、不便になる場合だけ、利用者が明示して外せるようにする（docs/design.md §9）。
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './paths.js';
import { GodraError, EXIT } from './errors.js';
import { loadProjectConfig, projectDirOf } from './dx-project.js';

// key（config.json では "a.b" を { a: { b } } と書く） → { env, type, default, doc }
export const SETTINGS = {
  'exec.disable': { env: 'GODRA_NO_EXEC', type: 'bool', default: false, doc: 'start の既定を --no-exec にする（exec と、step の --until/--report を無効化）', project: true, loosens: (v) => v === false },
  'mergeOverride': { env: 'GODRA_MERGE_OVERRIDE', type: 'bool', default: false, doc: '既存の override.cfg を、毎回 --merge-override なしで退避・追記する', project: true, loosens: (v) => v === true },
  'data': { env: 'GODRA_DATA', type: 'string', default: 'isolated', doc: 'start --data の既定（isolated | shared | <dir>）', project: true, loosens: (v) => v !== 'isolated' },
  'hangAfter': { env: 'GODRA_HANG_AFTER', type: 'duration', default: '10s', doc: '固まりと判定するまでの時間（0 で検知しない）', project: true },
  'ttl': { env: 'GODRA_TTL', type: 'duration', default: '30m', doc: '無操作で自動停止するまでの時間（0 で止めない）', project: true },
  'shot.mkdir': { env: 'GODRA_SHOT_MKDIR', type: 'bool', default: false, doc: 'shot -o の親フォルダが無ければ作る', project: true },
  'logs.window': { env: 'GODRA_LOG_WINDOW', type: 'bytes', default: String(8 * 1024 * 1024), doc: 'logs が読む末尾の大きさ（--all で全体）', project: true },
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
  'mcp.allowPaths': { env: 'GODRA_MCP_ALLOW_PATHS', type: 'string', default: '', doc: 'MCP の tool がファイルを書いてよい場所を足す（: 区切りのフォルダ）。既定は、プロジェクトの中・一時フォルダ・godra の成果物のフォルダだけ' },
  'mcp.unrestrictedPaths': { env: 'GODRA_MCP_UNRESTRICTED_PATHS', type: 'bool', default: false, doc: 'MCP の tool がファイルを書く場所の制限を、すべて外す（godra の設定とトークンのファイルも守らなくなる）' },
  'start.scene': { env: 'GODRA_SCENE', type: 'string', default: '', doc: 'start --scene の既定（空ならプロジェクトのメインシーン）', project: true },
  'start.rngSeed': { env: 'GODRA_RNG_SEED', type: 'number', default: '', doc: 'start --rng-seed の既定（乱数の種）', project: true },
  'start.resolution': { env: 'GODRA_RESOLUTION', type: 'string', default: '', doc: 'start --resolution の既定（幅x高さ。--gui のとき）', project: true },
  'start.frozen': { env: 'GODRA_START_FROZEN', type: 'bool', default: false, doc: 'start を、時間を凍結した状態で始める', project: true },
  'start.seed': { env: 'GODRA_USERDATA_SEED', type: 'string', default: '', doc: 'start --seed の既定（隔離データのひな形のフォルダ。godra.toml ではプロジェクト内の相対パス）', project: true },
  'start.timeout': { env: 'GODRA_START_TIMEOUT', type: 'duration', default: '60s', doc: 'start が ready を待つ時間（--timeout が優先）', project: true },
  'egg.lan': { env: 'GODRA_EGG_LAN', type: 'bool', default: false, doc: 'egg serve が、LAN のアドレスでも待ち受ける（--lan と同じ。LAN の接続は、トークンは送られないが、通信の内容は暗号化されない。godra.toml には書けない）' },
  'egg.legacyAuth': { env: 'GODRA_EGG_LEGACY_AUTH', type: 'string', default: '', doc: 'egg serve が、トークンを平文で送る旧方式（proto 1）を受けるか: allow（どのリスナーでも）| deny（どのリスナーでも断る）| 空（既定: 127.0.0.1 と Tailscale だけ受ける）。--legacy-auth / --no-legacy-auth が優先。godra.toml には書けない' },
  'egg.viewer': { env: 'GODRA_EGG_VIEWER', type: 'bool', default: false, doc: 'egg serve が、閲覧者（Egg の「リモート」タブ）を受けて、ほかのセッションの一覧と画面を見せる（--viewer と同じ。閲覧者の通信は暗号化されない。godra.toml には書けない）' },
  'egg.viewerControl': { env: 'GODRA_EGG_VIEWER_CONTROL', type: 'bool', default: false, doc: 'egg serve が、閲覧者からの入力（クリック・ドラッグ・キー）も受ける（--viewer-control と同じ。egg.viewer を含む。godra.toml には書けない）' },
  'project.trust': { env: 'GODRA_TRUST_PROJECT', type: 'bool', default: false, doc: 'godra.toml の、安全側を緩める指定（exec.disable=false / mergeOverride / data）も効かせる（godra.toml には書けない）' },
};

// 組み込みのプロファイル。godra.toml の [profile.<名前>] で上書き・追加できる。内容は docs/features/dx.md の表
export const PROFILES = {
  strict: { 'exec.disable': true, data: 'isolated', mergeOverride: false, ttl: '10m' },
  dev: { ttl: '2h', hangAfter: '30s', 'shot.mkdir': true },
  ci: { ttl: '5m', hangAfter: '30s', 'shot.mkdir': true },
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

// 利用者の config.json（exec.disable などの安全側の設定）を、使い捨ての状態ディレクトリ（GODRA_HOME を差し替えて動かす検査や並列ジョブ）へ引き継ぐ。
// 呼ぶのは、GODRA_HOME を差し替える「前」。無ければ何もしない
export function inheritConfigFile(destDir) {
  const conf = path.join(stateDir(), 'config.json');
  if (fs.existsSync(conf)) fs.copyFileSync(conf, path.join(destDir, 'config.json'));
}

const dig = (obj, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), obj);

const present = (v) => v !== undefined && v !== '';

// いまのプロジェクト（cwd）の godra.toml。無ければ空
export const projectConfig = (dir = projectDirOf()) => loadProjectConfig(dir, SETTINGS);

export function activeProfile(project = projectConfig()) {
  const name = process.env.GODRA_PROFILE || '';
  if (name && !Object.hasOwn(PROFILES, name) && !Object.hasOwn(project.profiles, name)) {
    const known = [...new Set([...Object.keys(PROFILES), ...Object.keys(project.profiles)])];
    throw new GodraError('USAGE', `プロファイルがありません: ${name}`, { exit: EXIT.USAGE, hint: `使えるのは ${known.join(' / ')}（godra.toml の [profile.<名前>] で足せます）` });
  }
  return name;
}

const warned = new Set();

// 値と、どこから来たか。ignored は、godra.toml にあったが使わなかった指定
export function resolveSetting(key) {
  const def = Object.hasOwn(SETTINGS, key) ? SETTINGS[key] : null;
  if (!def) throw new Error(`未知の設定: ${key}`);
  const cast = (v) => (def.type === 'bool' ? (typeof v === 'boolean' ? v : truthy(v)) : v);
  const env = process.env[def.env];
  if (present(env)) return { value: cast(env), source: 'env' };
  const ignored = [];
  const layers = [];
  const project = def.project ? projectConfig() : null;
  const profile = def.project ? activeProfile(project) : '';
  const own = profile && Object.hasOwn(project?.profiles ?? {}, profile) && Object.hasOwn(project.profiles[profile], key) ? project.profiles[profile][key] : undefined;
  if (own) layers.push({ raw: own.value, source: 'godra.toml', detail: `[profile.${profile}] ${own.line} 行目`, fromRepo: true });
  if (profile && PROFILES[profile] && Object.hasOwn(PROFILES[profile], key)) layers.push({ raw: PROFILES[profile][key], source: 'profile', detail: profile });
  const base = project && Object.hasOwn(project.settings, key) ? project.settings[key] : undefined;
  if (base) layers.push({ raw: base.value, source: 'godra.toml', detail: `${base.line} 行目`, fromRepo: true });
  const trusted = key !== 'project.trust' && def.loosens ? setting('project.trust') : true;
  let hit = null;
  for (const l of layers) {
    if (!present(l.raw)) continue;
    if (l.fromRepo && !trusted && def.loosens(l.raw)) { ignored.push(l); continue; }
    hit = l;
    break;
  }
  if (!hit) {
    const file = dig(fileConfig(), key);
    hit = present(file) ? { raw: file, source: 'config.json' } : { raw: def.default, source: 'default' };
  }
  const value = cast(hit.raw);
  // 緩める指定を無視した結果、書いた値と違っていれば、1 回だけ知らせる
  for (const l of ignored) {
    if (cast(l.raw) === value) continue;
    const text = `godra.toml の ${key} = ${JSON.stringify(l.raw)} は安全側でないので無視します（効かせるには GODRA_TRUST_PROJECT=1）`;
    if (!warned.has(text)) { warned.add(text); process.stderr.write(`godra: warning: ${text}\n`); }
  }
  return { value, source: hit.source, ...(hit.detail ? { detail: hit.detail } : {}), ...(ignored.length ? { ignored: ignored.map((l) => l.raw) } : {}) };
}

export function setting(key) {
  return resolveSetting(key).value;
}

// 数値を厳密に読む（"abc"・負数・NaN は exit 2）
export function intOf(value, flag, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = typeof value === 'number' ? value : Number(String(value));
  if (String(value).trim() === '' || !Number.isInteger(n) || n < min || n > max) {
    throw new GodraError('USAGE', `${flag} は ${max === Number.MAX_SAFE_INTEGER ? `${min} 以上` : `${min}〜${max}`} の整数で指定してください（指定: ${JSON.stringify(value)}）`, { exit: EXIT.USAGE });
  }
  return n;
}
