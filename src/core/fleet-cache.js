// `.godot/`（インポートキャッシュ）を、元の worktree から新しい worktree へ複製する。
// 読み取り専用の共有（symlink）は、Godot が書き込むので壊れる。そのため、必ず別の複製にする。
// macOS は APFS の clone（cp -c。瞬時で、書き換えた分だけ容量が増える）、Linux は reflink（使えなければ通常のコピー）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { isAlive } from './session.js';

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

const gitOut = (dir, args) => {
  try { return execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return null; }
};

// from は worktree の根でも、プロジェクトのフォルダでもよい。根のときは、相手のプロジェクトと同じサブフォルダを見る。
export function resolveCacheSource(from, projectDir) {
  let dir = path.resolve(from);
  if (!fs.existsSync(path.join(dir, 'project.godot'))) {
    const prefix = gitOut(projectDir, ['rev-parse', '--show-prefix']);
    if (prefix) dir = path.join(dir, prefix);
  }
  if (!fs.existsSync(path.join(dir, 'project.godot'))) {
    throw usage(`--share-cache の指定先に project.godot がありません: ${from}`, '元の worktree（またはそのプロジェクトのフォルダ）を指定してください');
  }
  dir = fs.realpathSync(dir);
  if (dir === fs.realpathSync(projectDir)) throw usage('--share-cache の指定先が、起動するプロジェクト自身です', '別の worktree を指定してください');
  return dir;
}

const TMP_RE = /^\.godot\.godra-(\d+)\.tmp$/;

// 中断で残った作業フォルダを消す（作ったプロセスが死んでいるときだけ）
function sweep(projectDir) {
  for (const name of fs.readdirSync(projectDir)) {
    const m = TMP_RE.exec(name);
    if (m && !isAlive(Number(m[1]))) fs.rmSync(path.join(projectDir, name), { recursive: true, force: true });
  }
}

function removeSymlinks(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) fs.rmSync(p, { force: true });
    else if (e.isDirectory()) removeSymlinks(p);
  }
}

// macOS の APFS clone（cp -c）の引数。srcs が複数なら、dst は既にあるフォルダ。symlink はリンクのまま複製される。
export const cloneArgs = (srcs, dst) => ['-c', '-R', '-p', '--', ...srcs, dst];

function cloneTree(src, dst) {
  if (process.platform === 'darwin') {
    try {
      execFileSync('cp', cloneArgs([src], dst), { stdio: ['ignore', 'ignore', 'pipe'] });
      return 'clone';
    } catch {
      fs.rmSync(dst, { recursive: true, force: true }); // APFS 以外（別ボリュームなど）。通常のコピーに切り替える
    }
  }
  fs.cpSync(src, dst, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, preserveTimestamps: true, verbatimSymlinks: true });
  return 'copy';
}

// 戻り値: { from, copied, method?, ms, reason? }。起動先に .godot があるときは、何もしない（上書きしない）。
export function shareCache({ from, projectDir }) {
  const source = resolveCacheSource(from, projectDir);
  const src = path.join(source, '.godot');
  const dst = path.join(projectDir, '.godot');
  const t0 = Date.now();
  let st = null;
  try { st = fs.lstatSync(src); } catch { /* 無い */ }
  if (!st?.isDirectory()) throw usage(`元の worktree に .godot/ がありません: ${source}`, '元の側で一度 godra start（または godot --headless --import）を実行してください');
  sweep(projectDir);
  if (fs.existsSync(dst)) return { from: source, copied: false, reason: '.godot/ が既にあります', ms: 0 };
  const tmp = path.join(projectDir, `.godot.godra-${process.pid}.tmp`);
  try {
    const method = cloneTree(src, tmp);
    removeSymlinks(tmp); // プロジェクトの外を指すリンクは持ち込まない
    fs.renameSync(tmp, dst); // 途中の状態を .godot として見せない
    return { from: source, copied: true, method, ms: Date.now() - t0 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
