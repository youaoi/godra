// godra worktree new / rm の git まわり。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { setting } from './config.js';

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });
const conflict = (code, message, hint) => new GodraError(code, message, { exit: EXIT.CONFLICT, hint });

export function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 600_000 });
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? r.error?.message ?? '').trim() };
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const inside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith(`..${path.sep}`) && r !== '..' && !path.isAbsolute(r));
};

// git worktree list。先頭が主 worktree
export function listWorktrees(cwd) {
  const r = git(cwd, ['worktree', 'list', '--porcelain']);
  if (!r.ok) throw usage('git のリポジトリの中で実行してください', r.err);
  return r.out.split('\n\n').filter((b) => b.startsWith('worktree ')).map((block) => {
    const lines = block.split('\n');
    const get = (key) => lines.find((l) => l === key || l.startsWith(`${key} `))?.slice(key.length + 1);
    return { path: real(lines[0].slice(9)), branch: get('branch')?.replace(/^refs\/heads\//, '') ?? null, locked: get('locked') !== undefined };
  });
}

export const slugOf = (branch) => branch.replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^[.-]+/, '') || 'worktree';

export function checkBranch(cwd, branch) {
  if (!branch || branch.startsWith('-') || !git(cwd, ['check-ref-format', '--branch', branch]).ok) throw usage(`ブランチ名が使えません: ${JSON.stringify(branch)}`);
}

// 置き場所。--path > GODRA_WORKTREE_DIR（<dir>/<リポジトリ名>/<ブランチ>） > <主 worktree の隣>/<名前>-worktrees/<ブランチ>
export function worktreePath({ main, branch, explicit }) {
  if (explicit !== undefined) return path.resolve(explicit);
  const base = setting('worktree.dir');
  if (base) return path.join(path.resolve(main, base), path.basename(main), slugOf(branch));
  return path.join(path.dirname(main), `${path.basename(main)}-worktrees`, slugOf(branch));
}

export function addWorktree({ cwd, branch, dest, base }) {
  if (fs.existsSync(dest) && (!fs.statSync(dest).isDirectory() || fs.readdirSync(dest).length)) {
    throw conflict('EXISTS', `作る場所が空ではありません: ${dest}`, '--path で別の場所を指定してください');
  }
  const has = (ref) => git(cwd, ['show-ref', '--verify', '--quiet', ref]).ok;
  const local = has(`refs/heads/${branch}`);
  const remote = !local && git(cwd, ['for-each-ref', '--format=%(refname)', `refs/remotes/*/${branch}`]).out.trim() !== '';
  if (base !== undefined) {
    if (local) throw conflict('BRANCH_EXISTS', `ブランチ ${branch} は既にあります`, '--base は、新しいブランチを作るときだけ指定できます');
    if (base.startsWith('-') || !git(cwd, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).ok) throw usage(`--base が見つかりません: ${base}`);
  }
  // 手元に無くリモートにあるブランチは、git が追跡ブランチを作る
  const args = local || (remote && base === undefined) ? ['worktree', 'add', dest, branch] : ['worktree', 'add', '-b', branch, dest, base ?? 'HEAD'];
  const r = git(cwd, args);
  if (!r.ok) throw conflict('WORKTREE_FAILED', 'git worktree add に失敗しました', r.err);
  return { path: real(dest), createdBranch: args[2] === '-b' };
}

// 消してはいけない変更。.godot/ の未追跡ファイルは作り直せるキャッシュなので数えない（regenerable に分ける）
export function dirtyState(wt, prefix) {
  const r = git(wt, ['status', '--porcelain', '--untracked-files=all', '-z']);
  if (!r.ok) throw conflict('WORKTREE_FAILED', 'git status に失敗しました', r.err);
  const entries = r.out.split('\0').filter(Boolean);
  const changes = [];
  let regenerable = 0;
  for (const e of entries) {
    if (e.startsWith(`?? ${prefix}.godot/`)) regenerable += 1;
    else changes.push(e);
  }
  return { changes, regenerable };
}

export function removeWorktree(main, wt, force) {
  const r = git(main, ['worktree', 'remove', ...(force ? ['--force'] : []), wt]);
  if (!r.ok) throw conflict('WORKTREE_FAILED', 'git worktree remove に失敗しました', r.err);
}
