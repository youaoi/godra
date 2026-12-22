import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GodraError, EXIT } from './errors.js';

const MARKER = '; godra-managed';
const LINK = '.godra_bridge';

// override.cfg と .godra_bridge の symlink を置く。置いた内容は journal に残す。
const lstat = (f) => { try { return fs.lstatSync(f); } catch { return null; } };

// 同じフォルダの一時ファイルに書いてから rename する（途中で止まっても中途半端な内容が残らない）
function writeAtomic(file, data, mode = 0o644) {
  const tmp = `${file}.godra-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// mergeOverride: 既存の override.cfg（godra のものでない）を退避し、[autoload] に 1 行足したものを置く。
export function inject({ projectDir, bridgeDir, sessionId, journalFile, mergeOverride = false }) {
  const overrideFile = path.join(projectDir, 'override.cfg');
  const linkFile = path.join(projectDir, LINK);

  // 前回の異常終了で残った journal があれば、先に元へ戻す（元の override.cfg を失わないため）
  if (fs.existsSync(journalFile)) retract(journalFile);

  const conflict = (message, hint) => new GodraError('OVERRIDE_EXISTS', message, { exit: EXIT.CONFLICT, hint });
  let original = null; // 退避する元の内容
  const ost = lstat(overrideFile);
  if (ost) {
    if (!ost.isFile()) {
      throw conflict('override.cfg が通常のファイルではありません（symlink など）', 'プロジェクトの外を書き換えないよう、godra は触りません。取り除いてください');
    }
    const body = fs.readFileSync(overrideFile, 'utf8');
    if (!body.startsWith(MARKER)) {
      if (!mergeOverride) {
        throw conflict('このプロジェクトには既に override.cfg があります', '--merge-override で、元を退避して追記した状態で起動できます（終わると元に戻します）');
      }
      original = { body, mode: ost.mode & 0o777 };
    } else {
      fs.rmSync(overrideFile); // 前回の残骸
    }
  }
  const lst = lstat(linkFile);
  if (lst) {
    if (!lst.isSymbolicLink()) throw conflict(`${LINK} が既にあります（symlink ではありません）`, `${LINK} を移動してください。godra は消しません`);
    fs.rmSync(linkFile); // symlink の削除はリンク先に影響しない
  }

  const backupFile = original ? `${journalFile}.override.orig` : undefined;
  const journal = { projectDir, overrideFile, linkFile, bridgeDir, sessionId, pid: process.pid, backupFile, backupMode: original?.mode, at: new Date().toISOString() };
  fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));
  if (original) writeAtomic(backupFile, original.body, 0o600);

  ensureExcluded(projectDir);
  fs.symlinkSync(bridgeDir, linkFile, 'dir');
  const entry = `GodraBridge="*res://${LINK}/bridge.gd"`;
  const head = `${MARKER} id=${sessionId} pid=${process.pid}\n`;
  writeAtomic(overrideFile, head + (original ? mergeAutoload(original.body, entry) : `[autoload]\n\n${entry}\n`), original?.mode ?? 0o644);
  return journal;
}

// journal を見て、godra が置いたものだけを消す。他人のファイルには触らない。
// 置いた本人（journal の pid）と印の pid が一致するときだけ消す。別の起動が置き直したものは壊さない。
export function retract(journalFile) {
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  } catch {
    return false;
  }
  const ost = lstat(journal.overrideFile);
  if (ost?.isFile()) {
    const body = fs.readFileSync(journal.overrideFile, 'utf8');
    const mine = body.startsWith(MARKER) && (journal.pid === undefined || new RegExp(`\\bpid=${journal.pid}(\\s|$)`).test(body.split('\n', 1)[0]));
    if (mine) {
      if (journal.backupFile && fs.existsSync(journal.backupFile)) {
        writeAtomic(journal.overrideFile, fs.readFileSync(journal.backupFile), journal.backupMode ?? 0o644);
        fs.rmSync(journal.backupFile, { force: true });
      } else {
        fs.rmSync(journal.overrideFile);
      }
    } else if (body.startsWith(MARKER)) {
      return false; // 別の起動のもの
    }
  }
  // journal が書き換わっていたら（別の起動が始まったら）、symlink と journal には触らない
  try {
    if (JSON.parse(fs.readFileSync(journalFile, 'utf8')).pid !== journal.pid) return false;
  } catch {
    return false;
  }
  const lst = lstat(journal.linkFile);
  if (lst?.isSymbolicLink() && fs.readlinkSync(journal.linkFile) === journal.bridgeDir) fs.rmSync(journal.linkFile);
  fs.rmSync(journalFile, { force: true });
  return true;
}

// .gitignore の記法で意味を持つ文字を、パスの中ではただの文字にする
export const escapeGlob = (s) => s.replace(/([\\*?\[\]])/g, '\\$1').replace(/^([#!])/, '\\$1').replace(/ +$/, (m) => m.replace(/ /g, '\\ '));

// git の共通 info/exclude に、このプロジェクト用の 2 行を一度だけ足す。
function ensureExcluded(projectDir) {
  let exclude, prefix;
  try {
    const git = (args) => execFileSync('git', ['-C', projectDir, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    // --path-format=absolute は git 2.31 以降。古い git でも動くよう、相対で受けて自分で解決する
    exclude = path.resolve(projectDir, git(['rev-parse', '--git-path', 'info/exclude']));
    prefix = git(['rev-parse', '--show-prefix']);
  } catch {
    return; // git の外
  }
  const esc = escapeGlob(prefix);
  const lines = [`/${esc}override.cfg`, `/${esc}${LINK}`, `/${esc}override.cfg.godra-*.tmp`];
  let body = '';
  try {
    body = fs.readFileSync(exclude, 'utf8');
  } catch {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
  }
  const missing = lines.filter((l) => !body.split('\n').includes(l));
  if (missing.length === 0) return;
  const head = body.includes('# godra') ? '' : `${body && !body.endsWith('\n') ? '\n' : ''}# godra\n`;
  fs.appendFileSync(exclude, `${head}${missing.join('\n')}\n`);
}

// 既存の設定に [autoload] があればその直後に、無ければ末尾に、1 行足す。
export function mergeAutoload(body, entry) {
  const lines = body.split('\n');
  const i = lines.findIndex((l) => l.trim() === '[autoload]');
  if (i >= 0) {
    lines.splice(i + 1, 0, entry);
    return lines.join('\n');
  }
  return `${body}${body.endsWith('\n') ? '' : '\n'}\n[autoload]\n\n${entry}\n`;
}
