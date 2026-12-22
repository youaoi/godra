// godra init: プロジェクトの雛形を作る。既にあるファイルは上書きしない（--force でも .bak を残す）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { packageRoot } from './paths.js';

export const SDK_PATH = 'addons/godra/godra.gd';

const TOML = `# godra の設定（このプロジェクト）。優先順位: フラグ > 環境変数 > プロファイル > このファイル > config.json > 既定値
# どれも省略できます。いまの値と出どころは godra config で確かめられます。書き方は godra の docs/features/dx.md。

# data = "isolated"          # 隔離したユーザーデータ（既定）
# ttl = "30m"                # 無操作で自動停止（"0" で止めない）
# hangAfter = "10s"          # 固まりと判定するまで

[start]
# scene = "res://main.tscn"  # 既定のシーン
# rngSeed = 42               # 乱数の種
# resolution = "960x540"     # --gui のウィンドウ
# frozen = true              # 時間を凍結して始める
# seed = "tests/seed"        # ユーザーデータのひな形（godra data export で作る）

[exec]
# disable = true             # exec などの任意コードを無効にする（--no-exec）

# [plugins]
# dir = true                 # res://godra_plugins/*.gd を読む（既定）
# paths = ["res://tools/godra_debug.gd"]

# godra --profile ci … / GODRA_PROFILE=ci で使う。組み込みの strict / dev / ci に上書きします
# [profile.ci]
# ttl = "3m"
`;

const SCENARIO = {
  godra: 1,
  name: 'smoke',
  description: 'メインシーンが起動して、30 フレーム進められることを確かめます。godra run tests/smoke.scenario.json',
  start: ['--frozen'],
  steps: [
    ['step', '30'],
    ['state'],
    ['logs', '--errors'],
  ],
};

// project.godot の config/features から、Godot の版（4.x）を読む
function godotMinor(projectDir) {
  try {
    const m = /config\/features=PackedStringArray\(([^)]*)\)/.exec(fs.readFileSync(path.join(projectDir, 'project.godot'), 'utf8'));
    return m ? /"(\d+\.\d+)"/.exec(m[1])?.[1] ?? null : null;
  } catch {
    return null;
  }
}

function workflow(projectDir, sub) {
  const version = JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version;
  const minor = godotMinor(projectDir);
  const inputs = [
    '          scenarios: tests',
    ...(sub ? [`          project-path: ${JSON.stringify(sub)}`] : []),
    ...(minor && minor !== '4.5' ? [`          godot-version: '${minor}.0'    # project.godot の版に合わせています`] : []),
  ];
  return `name: godra
on: [push, pull_request]

jobs:
  scenarios:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: youaoi/godra@v${version}
        with:
${inputs.join('\n')}
`;
}

function gitTop(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return dir;
  }
}

const lstat = (f) => { try { return fs.lstatSync(f); } catch { return null; } };

// root の外に書かないように、すでにある親フォルダの実体が root の中かを確かめる（symlink 対策）
function escapes(root, file) {
  let dir = path.dirname(file);
  while (!lstat(dir)) dir = path.dirname(dir);
  let real;
  try { real = fs.realpathSync(dir); } catch { return true; }
  const r = path.relative(fs.realpathSync(root), real);
  return r.startsWith('..') || path.isAbsolute(r);
}

function backupName(file) {
  for (let i = 0; ; i++) {
    const b = `${file}.bak${i || ''}`;
    if (!lstat(b)) return b;
  }
}

function plan(root, file, content, force) {
  const item = { path: file };
  if (escapes(root, file)) return { ...item, action: 'skip', reason: '親フォルダがリポジトリの外を指しています' };
  const st = lstat(file);
  if (!st) return { ...item, action: 'create', content };
  if (!st.isFile()) return { ...item, action: 'skip', reason: '通常のファイルではありません' };
  if (fs.readFileSync(file, 'utf8') === content) return { ...item, action: 'skip', reason: '同じ内容です' };
  if (!force) return { ...item, action: 'skip', reason: '既にあります（--force で .bak を残して置き換え）' };
  return { ...item, action: 'overwrite', content, backup: backupName(file) };
}

// .gitignore は、足りない行を足すだけ（--force でも置き換えない）
function planIgnore(root, file, lines) {
  const item = { path: file };
  if (escapes(root, file)) return { ...item, action: 'skip', reason: '親フォルダがリポジトリの外を指しています' };
  const st = lstat(file);
  if (st && !st.isFile()) return { ...item, action: 'skip', reason: '通常のファイルではありません' };
  const body = st ? fs.readFileSync(file, 'utf8') : '';
  const have = new Set(body.split('\n').map((l) => l.trim().replace(/^\//, '').replace(/\/$/, '')));
  const missing = lines.filter((l) => !have.has(l.replace(/\/$/, '')));
  if (!missing.length) return { ...item, action: 'skip', reason: '追記する行はありません' };
  const append = `${body && !body.endsWith('\n') ? '\n' : ''}${body ? '\n' : ''}# godra\n${missing.join('\n')}\n`;
  return { ...item, action: st ? 'append' : 'create', content: append, lines: missing };
}

// SDK を置いたのに class_name（Godra）がまだ登録されていないと、Godra を使うスクリプトがコンパイルできない。そのときは import し直す
export function sdkNeedsImport(projectDir) {
  if (!fs.existsSync(path.join(projectDir, SDK_PATH))) return false;
  try {
    return !fs.readFileSync(path.join(projectDir, '.godot', 'global_script_class_cache.cfg'), 'utf8').includes('&"Godra"');
  } catch {
    return fs.existsSync(path.join(projectDir, '.godot'));
  }
}

// proj: { dir }。返り値 { root, files: [{ path, action, reason?, backup? }] }
export function initProject(proj, { force = false, dryRun = false, sdk = false } = {}) {
  const root = fs.realpathSync(gitTop(proj.dir));
  const sub = path.relative(root, proj.dir).split(path.sep).join('/');
  const items = [
    plan(proj.dir, path.join(proj.dir, 'godra.toml'), TOML, force),
    planIgnore(proj.dir, path.join(proj.dir, '.gitignore'), ['godra-artifacts/']),
    plan(root, path.join(root, '.github', 'workflows', 'godra.yml'), workflow(proj.dir, sub), force),
    plan(proj.dir, path.join(proj.dir, 'tests', 'smoke.scenario.json'), `${JSON.stringify(SCENARIO, null, 2)}\n`, force),
  ];
  if (sdk) items.push(plan(proj.dir, path.join(proj.dir, SDK_PATH), fs.readFileSync(path.join(packageRoot(), 'bridge', 'sdk', 'godra.gd'), 'utf8'), force));
  if (!dryRun) {
    for (const it of items) {
      if (it.action === 'skip') continue;
      fs.mkdirSync(path.dirname(it.path), { recursive: true });
      if (it.backup) fs.copyFileSync(it.path, it.backup, fs.constants.COPYFILE_EXCL);
      if (it.action === 'append') fs.appendFileSync(it.path, it.content);
      else fs.writeFileSync(it.path, it.content, it.action === 'create' ? { flag: 'wx' } : {});
    }
  }
  return { root, files: items.map(({ content, ...i }) => i) };
}
