// MCP の tool が「ファイルを書く」パスの検査。ツールを呼ぶ共通の入口（server.js の execTool）と、MCP から走らせるシナリオの step
// （scenario-guard.js）が使う。コアの関数（src/core/*）には手を入れず、MCP の層だけで守る。説明は docs/features/mcp-plus.md §1.4。
//
// 書いてよい場所（既定）:
//   (a) プロジェクトの中（ただし .git / project.godot / override.cfg / godra.toml は除く）
//   (b) 一時フォルダ（os.tmpdir() と /tmp）
//   (c) godra の成果物のフォルダ（<state>/sessions/<id>/shots）
//   (d) 利用者が GODRA_MCP_ALLOW_PATHS（mcp.allowPaths。: 区切り）で足したフォルダ
// 比べるのは、symlink を解決した実体のパス（まだ無いファイルは、いちばん近い親を解決して、残りを足す）。
// GODRA_HOME（設定・トークン・exec.log）の中は、成果物のフォルダ以外、どの権限でも書かせない。
// GODRA_MCP_UNRESTRICTED_PATHS=1 は、これらの制限をすべて外す。godra.toml からは変えられない（mcp.* は project の設定ではない）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setting } from '../core/config.js';
import { stateDir } from '../core/paths.js';
import { findProject } from '../core/project.js';
import { rawExec } from '../core/mcpperm.js';

// ファイルやフォルダを「書く」引数。tool → { 引数名: 'write' | (args) => 'write' | null }
// 'write': 値のパスを書く（フォルダなら、その中に作る）。足し忘れは、test/m40.test.mjs が、引数の名前から見つける。
export const WRITE_PROPS = {
  godra_shot: { diffOut: 'write', compare: (a) => (a.update ? 'write' : null) }, // update は、基準画像（compare）を書き換える
  godra_record: { out: 'write' },
  godra_monkey: { out: 'write' },
  godra_bundle: { out: 'write' },
  godra_annotate: { wireframe: 'write' },
  godra_film: { out: 'write' },
  godra_matrix: { out: 'write' },
  godra_demo: { out: 'write' },
  godra_store: { out: 'write' },
  godra_minimize: { out: 'write' },
  godra_run: { artifacts: 'write' },
  godra_test: { artifacts: 'write' },
  godra_worktree_new: { path: 'worktree' }, // 作る場所。既定の置き場所（<リポジトリの隣>/<名前>-worktrees）は、足さなくても通す
};

// 書き込みではない、パスらしい名前の引数（m40 の網羅の確認に使う。理由つき）
export const NOT_WRITE_PROPS = {
  godra_start: { seed: '読むだけ（ひな形のフォルダを、セッションのデータにコピーする）', shareCache: '読むだけ（.godot/ の複製元）' },
  godra_ab: { seed: '読むだけ', path: 'ノードのパス（ファイルではない）' },
  godra_save_scenario: { out: '書くが、journal.js の insideProject が、プロジェクトの中の *.scenario.json だけに限る（.git と状態フォルダも断る。これより厳しい）' },
  godra_each: { cwds: '各 tool の cwd。各 tool の検査で、それぞれのプロジェクトを基準にする' },
  godra_run: { file: '読むだけ（シナリオ）' },
  godra_demo: { file: '読むだけ（シナリオ）' },
  godra_store: { file: '読むだけ（シナリオ）' },
  godra_minimize: { path: '読むだけ（シナリオ）' },
  godra_snapshot: { path: 'ノードのパス（ファイルではない）' },
  godra_state: { path: 'ノードのパス' },
  godra_space: { path: 'ノードのパス' },
  godra_why: { path: 'ノードのパス' },
  godra_emit: { path: 'ノードのパス' },
  godra_call: { path: 'ノードのパス' },
  godra_type_into: { path: 'ノードのパス' },
  godra_node: { path: 'ノードのパス' },
  godra_net: { path: 'ノードのパス' },
  godra_unit: { dir: 'res:// のテストフォルダ（読むだけ）' },
  godra_test: { paths: '読むだけ（シナリオ）' },
  godra_flaky: { paths: '読むだけ（シナリオ）' },
  godra_coverage_run: { paths: '読むだけ（シナリオ）' },
  godra_reload: { paths: 'res:// のパス' },
  godra_init: { sdk: 'bool（プロジェクトの中に、決まったファイルを置く）' },
  godra_act: { target: '画面のテキスト・ノードの名前（ファイルではない）' },
  godra_color: { target: '"x,y" かノードのパス' },
  godra_monkey: { seed: '乱数の種（数値）' },
  godra_worktree_rm: { target: 'ブランチ名か worktree のパス。消す tool で、exec の権限（gated）のときだけ公開' },
};

const isInside = (root, p) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// symlink を解決した実体のパス。まだ無いパスは、あるところまで解決して、残りを足す。解決できなければ null
export function resolveReal(file) {
  let cur = path.resolve(file);
  const tail = [];
  for (let hops = 0; hops < 64; hops++) {
    let st = null;
    try { st = fs.lstatSync(cur); } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return null;
    }
    if (!st) {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.unshift(path.basename(cur));
      cur = parent;
      continue;
    }
    if (st.isSymbolicLink()) {
      try { return path.join(fs.realpathSync(cur), ...tail); } catch { // 先が無い symlink: 先のパスを辿る（先に書くと、そこにできてしまう）
        // 相対のリンク先は、symlink がある場所の「実体」から数える（OS もそう解決する）。親が symlink のとき、字面の親から数えると、別の場所を指してしまう
        try { cur = path.resolve(fs.realpathSync(path.dirname(cur)), fs.readlinkSync(cur)); } catch { return null; }
        continue;
      }
    }
    try { return path.join(fs.realpathSync(cur), ...tail); } catch { return null; }
  }
  return null;
}

const real = (p) => resolveReal(p) ?? path.resolve(p);

function tmpRoots() {
  return [...new Set([os.tmpdir(), '/tmp'].map(real))];
}

// 設定・トークン・exec.log などがある godra の状態フォルダ。中で書いてよいのは、セッションの shots/ だけ
export function inStateDir(p) {
  const state = real(stateDir());
  if (!isInside(state, p)) return null;
  const parts = path.relative(state, p).split(path.sep);
  const shots = parts[0] === 'sessions' && parts.length >= 3 && parts[2] === 'shots';
  return { shots };
}

const PROJECT_PROTECTED = ['project.godot', 'override.cfg', 'godra.toml'];
function projectProtected(project, p) {
  const rel = path.relative(project, p).split(path.sep);
  return rel.includes('.git') || (rel.length === 1 && PROJECT_PROTECTED.includes(rel[0]));
}

function projectOf(dir) {
  try { return findProject(dir).dir; } catch { return null; }
}

export const extraRoots = () => String(setting('mcp.allowPaths')).split(':').map((s) => s.trim()).filter(Boolean).map((s) => real(s));

const LOOSEN = 'GODRA_MCP_ALLOW_PATHS=<フォルダ>（: 区切り。config.json の mcp.allowPaths）で場所を足すか、GODRA_MCP_UNRESTRICTED_PATHS=1（mcp.unrestrictedPaths）で制限をすべて外せます（godra.toml からは変えられません）';

// file を書いてよいか。書けないなら理由、書けるなら null。dir は、tool の cwd（プロジェクトを探す起点）。
// extra: 追加で許す場所（worktree の既定の置き場所など）
export function writeProblem(file, { dir, label = 'パス', extra = [] } = {}) {
  if (setting('mcp.unrestrictedPaths')) return null;
  const abs = path.resolve(dir ?? process.cwd(), file);
  const p = resolveReal(abs);
  if (p === null) return `${label}（${file}）の場所を調べられません。symlink が深すぎるか、読めない場所です`;
  const st = inStateDir(p);
  if (st && !st.shots) return `${label}（${file}）は godra の状態フォルダの中です。設定・トークン・exec.log を壊さないよう、ここへは書けません（書けるのは sessions/<id>/shots だけです）`;
  if (rawExec()) return null; // exec の権限は、任意の GDScript で、どこにでも書ける。ここでの検査は意味がないので、状態フォルダだけ守る
  if (st?.shots) return null;
  const project = projectOf(dir ?? process.cwd());
  if (project && isInside(project, p)) {
    return projectProtected(project, p) ? `${label}（${file}）は、プロジェクトの .git / project.godot / override.cfg / godra.toml のどれかです。壊さないよう、ここへは書けません。${LOOSEN}` : null;
  }
  const roots = [...tmpRoots(), ...extraRoots(), ...extra.map(real)];
  if (roots.some((r) => isInside(r, p))) return null;
  const where = [project ? `プロジェクトの中（${project}）` : null, `一時フォルダ（${tmpRoots().join(' / ')}）`, 'godra の成果物のフォルダ（<状態フォルダ>/sessions/<id>/shots）', ...extraRoots().map((r) => `許可したフォルダ（${r}）`)].filter(Boolean);
  return `${label}（${file}${p !== abs ? ` → ${p}` : ''}）は、書き出してよい場所の外です。書けるのは ${where.join('、')} だけです。${LOOSEN}`;
}

// worktree の既定の置き場所（<リポジトリの隣>/<名前>-worktrees、GODRA_WORKTREE_DIR）。--path を明示したときも、ここは通す
function worktreeRoots(dir) {
  const project = projectOf(dir);
  const roots = [];
  if (project) roots.push(path.join(path.dirname(project), `${path.basename(project)}-worktrees`));
  const set = String(setting('worktree.dir') ?? '').trim();
  if (set) roots.push(path.resolve(set));
  return roots;
}

// 出力先の引数を省いたときに、CLI が書く既定の場所（cwd からの相対）。tool → (args) => 相対パス | null。
// 比べるのは、その場所の「フォルダ」が保護領域（.git・状態フォルダなど）に入っていないか。中のファイル名は、代わりの名前でよい
export const DEFAULT_WRITES = {
  godra_record: (a) => (a.action === 'stop' && !a.out ? '<名前>.scenario.json' : null), // ./<名前>.scenario.json
  godra_test: (a) => (a.artifacts ? null : 'godra-artifacts/x'), // ./godra-artifacts
  godra_flaky: () => 'godra-artifacts/x', // artifacts の引数が無く、いつも ./godra-artifacts
  godra_minimize: (a) => (a.out || typeof a.path !== 'string' ? null : path.join(path.dirname(a.path), '<名前>.min.scenario.json')), // 入力と同じフォルダ
};

// tool の引数のうち、ファイルを書くものを検査する。問題があれば文、なければ null
export function pathProblem(name, args, dir) {
  const fallback = Object.hasOwn(DEFAULT_WRITES, name) ? DEFAULT_WRITES[name](args) : null;
  if (fallback) {
    const bad = writeProblem(fallback, { dir, label: `${name} の既定の出力先` });
    if (bad) return bad;
  }
  const spec = Object.hasOwn(WRITE_PROPS, name) ? WRITE_PROPS[name] : null;
  if (!spec) return null;
  for (const [k, rule] of Object.entries(spec)) {
    const v = args[k];
    if (typeof v !== 'string' || v === '') continue;
    const kind = typeof rule === 'function' ? rule(args) : rule;
    if (!kind) continue;
    const bad = writeProblem(v, { dir, label: `${name} の ${k}`, extra: kind === 'worktree' ? worktreeRoots(dir) : [] });
    if (bad) return bad;
  }
  return null;
}

// 成果物のフォルダ（<state>/sessions/<id>/shots）の中にある通常のファイルか。ブリッジが返したパスを読む前に確かめる
export function isArtifactFile(file) {
  const p = resolveReal(file);
  if (!p) return false;
  const st = inStateDir(p);
  return !!st?.shots;
}
