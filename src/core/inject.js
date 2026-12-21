import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GodraError, EXIT } from './errors.js';

const MARKER = '; godra-managed';
const LINK = '.godra_bridge';

// override.cfg と .godra_bridge の symlink を置く。置いた内容は journal に残す。
// mergeOverride: 既存の override.cfg（godra のものでない）を退避し、[autoload] に 1 行足したものを置く。
export function inject({ projectDir, bridgeDir, sessionId, journalFile, mergeOverride = false }) {
  const overrideFile = path.join(projectDir, 'override.cfg');
  const linkFile = path.join(projectDir, LINK);

  let original = null; // 退避する元の内容
  if (fs.existsSync(overrideFile)) {
    const body = fs.readFileSync(overrideFile, 'utf8');
    if (!body.startsWith(MARKER)) {
      if (!mergeOverride) {
        throw new GodraError('OVERRIDE_EXISTS', 'このプロジェクトには既に override.cfg があります', {
          exit: EXIT.CONFLICT,
          hint: '--merge-override で、元を退避して追記した状態で起動できます（終わると元に戻します）',
        });
      }
      original = { body, mode: fs.statSync(overrideFile).mode & 0o777 };
    } else {
      fs.rmSync(overrideFile); // 前回の残骸
    }
  }
  fs.rmSync(linkFile, { force: true, recursive: false });

  const backupFile = original ? `${journalFile}.override.orig` : undefined;
  const journal = { projectDir, overrideFile, linkFile, bridgeDir, sessionId, backupFile, backupMode: original?.mode, at: new Date().toISOString() };
  if (original) fs.writeFileSync(backupFile, original.body, { mode: 0o600 });
  fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));

  ensureExcluded(projectDir);
  fs.symlinkSync(bridgeDir, linkFile, 'dir');
  const entry = `GodraBridge="*res://${LINK}/bridge.gd"`;
  const head = `${MARKER} id=${sessionId} pid=${process.pid}\n`;
  fs.writeFileSync(overrideFile, head + (original ? mergeAutoload(original.body, entry) : `[autoload]\n\n${entry}\n`));
  return journal;
}

// journal を見て、godra が置いたものだけを消す。他人のファイルには触らない。
export function retract(journalFile) {
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  } catch {
    return false;
  }
  try {
    const body = fs.readFileSync(journal.overrideFile, 'utf8');
    if (body.startsWith(MARKER)) {
      fs.rmSync(journal.overrideFile);
      if (journal.backupFile) {
        // 元の override.cfg を戻す。godra の印が無ければ、誰かが書き換えたので戻さずに退避を残す
        fs.writeFileSync(journal.overrideFile, fs.readFileSync(journal.backupFile), { mode: journal.backupMode ?? 0o644 });
        fs.rmSync(journal.backupFile, { force: true });
      }
    }
  } catch {
    // すでに無い
  }
  try {
    const st = fs.lstatSync(journal.linkFile);
    if (st.isSymbolicLink() && fs.readlinkSync(journal.linkFile) === journal.bridgeDir) fs.rmSync(journal.linkFile);
  } catch {
    // すでに無い
  }
  fs.rmSync(journalFile, { force: true });
  return true;
}

// git の共通 info/exclude に、このプロジェクト用の 2 行を一度だけ足す。
function ensureExcluded(projectDir) {
  let exclude, prefix;
  try {
    const git = (args) => execFileSync('git', ['-C', projectDir, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    exclude = git(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']);
    prefix = git(['rev-parse', '--show-prefix']);
  } catch {
    return; // git の外
  }
  const lines = [`/${prefix}override.cfg`, `/${prefix}${LINK}`];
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
