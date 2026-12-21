import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GodraError, EXIT } from './errors.js';

const MARKER = '; godra-managed';
const LINK = '.godra_bridge';

// override.cfg と .godra_bridge の symlink を置く。置いた内容は journal に残す。
export function inject({ projectDir, bridgeDir, sessionId, journalFile }) {
  const overrideFile = path.join(projectDir, 'override.cfg');
  const linkFile = path.join(projectDir, LINK);

  if (fs.existsSync(overrideFile)) {
    const body = fs.readFileSync(overrideFile, 'utf8');
    if (!body.startsWith(MARKER)) {
      throw new GodraError('OVERRIDE_EXISTS', 'このプロジェクトには既に override.cfg があります', {
        exit: EXIT.CONFLICT,
        hint: '--merge-override で追記して起動できます（M4 で対応予定）',
      });
    }
    fs.rmSync(overrideFile); // 前回の残骸
  }
  fs.rmSync(linkFile, { force: true, recursive: false });

  const journal = { projectDir, overrideFile, linkFile, bridgeDir, sessionId, at: new Date().toISOString() };
  fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));

  ensureExcluded(projectDir);
  fs.symlinkSync(bridgeDir, linkFile, 'dir');
  fs.writeFileSync(
    overrideFile,
    `${MARKER} id=${sessionId} pid=${process.pid}\n[autoload]\n\nGodraBridge="*res://${LINK}/bridge.gd"\n`,
  );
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
    if (body.startsWith(MARKER)) fs.rmSync(journal.overrideFile);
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
