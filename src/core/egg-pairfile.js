// AirDrop 用のペアリングのファイル（.godraegg）。QR の代わりに、Mac から端末へ送って、Egg で開いてもらう。
// 中身は、QR と同じペアリング URI（godra-egg://pair?host=…&token=…）の 1 行（UTF-8、改行なし、4096 バイト以内）。トークンを含む秘密なので:
//  ・既定では書き出さない（egg serve --pair-file / egg pair --file を付けたときだけ）
//  ・0700 の一時フォルダの中に 0600 で作る。egg serve のものは、終了時（SIGINT / SIGTERM を含む）に消す
//  ・画面・--json・ログには、パスだけを出す（中身は出さない）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { SAVED_FORMAT, tokenPath } from './egg-token.js';
import { writeAtomic, writeFileExclusive } from './fsutil.js';

export const EXTENSION = '.godraegg';
export const FILE_NAME = `godra-egg${EXTENSION}`;
export const MAX_BYTES = 4096;
const SERVE_PREFIX = 'godra-egg-pair-'; // egg serve が作るフォルダ。名前に持ち主の pid を含め、残骸（pid が死んでいる）を、次の起動で掃除する
const PAIR_PREFIX = 'godra-egg-pairfile-'; // egg pair --file が作るフォルダ。利用者が自分で消す（掃除の対象にしない）
const posix = process.platform !== 'win32';

// ファイルを書く。dir は、あれば使い（権限はそのまま）、無ければ 0700 で作る。既存のファイルは、force なしで上書きしない
export function writePairFile(dir, uri, { force = false } = {}) {
  const bytes = Buffer.byteLength(uri, 'utf8');
  if (/[\r\n]/.test(uri) || bytes === 0 || bytes > MAX_BYTES) {
    throw new GodraError('PAIR_FILE_TOO_LONG', `ペアリングの内容が .godraegg の決まり（改行なしの 1 行、${MAX_BYTES} バイト以内）に合いません（${bytes} バイト）`, { exit: EXIT.GAME, hint: 'トークンを短くしてください（--token / GODRA_TOKEN）' });
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, FILE_NAME);
  try {
    // umask や既存のファイルに関係なく 0600。--force のときは、新しい 0600 の一時ファイルに書いて rename で置き換える
    // （既存のファイルを開いて書くと、緩い権限のままトークンが書かれる時間ができ、シンボリックリンクなら、リンク先を書き換えてしまう）
    if (force) writeAtomic(file, uri, { mode: 0o600, chmod: true });
    else writeFileExclusive(file, uri, { mode: 0o600, chmod: true });
  } catch (e) {
    if (e.code === 'EEXIST') throw new GodraError('EXISTS', `${file} は既にあります`, { exit: EXIT.CONFLICT, hint: '--force で上書きします（中身は、新しいペアリング情報になります）' });
    throw new GodraError('WRITE_FAILED', `ペアリングのファイルを書けませんでした（${e.code ?? e.message}: ${file}）`, { exit: EXIT.GAME });
  }
  return { file, dir, bytes };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// 前の egg serve が SIGKILL などで消せなかった残骸（持ち主の pid が居ない、自分のもの）を消す。消した数を返す
export function sweepStale(tmp = os.tmpdir()) {
  let n = 0;
  let names = [];
  try { names = fs.readdirSync(tmp); } catch { return 0; }
  for (const name of names) {
    const m = new RegExp(`^${SERVE_PREFIX}(\\d+)-`).exec(name);
    if (!m || alive(Number(m[1]))) continue;
    const dir = path.join(tmp, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      n++;
    } catch { /* 無視 */ }
  }
  return n;
}

// egg serve --pair-file: 一時フォルダに書く。戻り値: { file, dir, remove() }（remove は、何度呼んでもよい。終了時に呼ぶ）
export function createServePairFile(uri, { tmp = os.tmpdir() } = {}) {
  sweepStale(tmp);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(tmp), `${SERVE_PREFIX}${process.pid}-`)); // 0700
  try {
    const w = writePairFile(dir, uri);
    return { ...w, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}

// egg pair --file: --out があればそこ（無ければ作る）、なければ新しい一時フォルダ。消すのは、利用者
export function createPairFile(uri, { out, force = false, tmp = os.tmpdir() } = {}) {
  const temporary = out === undefined;
  const dir = temporary ? fs.mkdtempSync(path.join(fs.realpathSync(tmp), PAIR_PREFIX)) : path.resolve(out);
  try {
    return { ...writePairFile(dir, uri, { force }), temporary };
  } catch (e) {
    if (temporary) fs.rmSync(dir, { recursive: true, force: true }); // 作った一時フォルダは、書けなかったなら残さない
    throw e;
  }
}

// 保存済みのトークンを読む（作らない。egg serve が作ったものだけ）。無い・使えないときは、先に egg serve を案内する
export function readSavedToken(file = tokenPath()) {
  const fail = (why) => new GodraError('NO_TOKEN', `保存済みのトークンがありません（${why}）`, { exit: EXIT.USAGE, hint: '先に godra egg serve を起動してください（トークンを作って保存します）。そのあとで、もう一度 godra egg pair --file' });
  let st;
  try { st = fs.lstatSync(file); } catch { throw fail('まだ egg serve を起動していません'); }
  if (!st.isFile()) throw fail('通常のファイルではありません');
  if (posix && (st.mode & 0o077) !== 0) throw fail('権限が緩すぎます。egg serve が作り直します');
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!SAVED_FORMAT.test(token)) throw fail('形が違います。egg serve が作り直します');
  return token;
}
