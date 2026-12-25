// godra egg serve が、明示されなかったときに使うトークンの保存と読み出し。
// 保存先は godra のホーム（GODRA_HOME。既定は ~/.local/state/godra）の直下の egg-token。1 台の Mac に 1 つ（プロジェクトごとではない）。
// 秘密なので、ps / セッションのファイル / ログ / bundle / data export に出ない場所に置く（sessions/ と data/ の外）。
// ・ディレクトリは 0700、ファイルは 0600。書き込みは一時ファイル → 原子的に公開（link / rename）
// ・無いときは「無ければ作る」（link は、先にあれば EEXIST）。同時に 2 つ起動しても、先に作られた 1 つを、両方が使う
// ・権限が緩い / 壊れている / 短い / 形が違う / 通常のファイルでないものは、警告を出して作り直す
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir } from './paths.js';

export const TOKEN_FILE = 'egg-token';
export const LEGACY_TOKEN_FILE = 'ios-token'; // 以前の名前。egg-token が無く、これだけがあるときは、起動時に egg-token へ引き継ぐ
export const SAVED_FORMAT = /^[0-9a-f]{64}$/; // 生成するもの（32 バイトの hex）だけを、保存済みとして認める

const posix = process.platform !== 'win32';
const generate = () => crypto.randomBytes(32).toString('hex');
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 待てなければ、そのまま進める */ } };
const octal = (mode) => (mode & 0o777).toString(8).padStart(4, '0');

export const tokenPath = () => path.join(stateDir(), TOKEN_FILE);

// 戻り値: { state: 'ok', token } | { state: 'missing' } | { state: 'bad', reason }
function inspect(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return { state: 'missing' };
    return { state: 'bad', reason: `読めません（${e.code ?? e.message}）` };
  }
  if (!st.isFile()) return { state: 'bad', reason: st.isSymbolicLink() ? 'シンボリックリンクです' : '通常のファイルではありません' };
  if (posix && (st.mode & 0o077) !== 0) return { state: 'bad', reason: `権限が緩すぎます（${octal(st.mode)}。他のユーザーが読める可能性があります）` };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { state: 'bad', reason: `読めません（${e.code ?? e.message}）` }; }
  const token = text.trim();
  if (token.length < 64) return { state: 'bad', reason: '短すぎます', empty: token.length === 0, ageMs: Date.now() - st.mtimeMs };
  if (!SAVED_FORMAT.test(token)) return { state: 'bad', reason: '形が違います（64 文字の hex ではありません）' };
  return { state: 'ok', token };
}

// 0600 の一時ファイルに書いて返す（同じフォルダ。link / rename が、同じファイルシステムの中で済むように）
function writeTemp(file, token) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: 'wx' });
    if (posix) fs.chmodSync(tmp, 0o600); // umask に関係なく 0600
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return tmp;
}

// 無ければ作る。先に作られていたら false（作った側のものを読む）
function createExclusive(file, token) {
  const tmp = writeTemp(file, token);
  try {
    try { fs.linkSync(tmp, file); return true; } catch (e) {
      if (e.code === 'EEXIST') return false;
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'].includes(e.code)) throw e;
    }
    // ハードリンクが使えないファイルシステム: wx で排他的に作る（読む側は、空のファイルを少し待つ）
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
    try { fs.writeSync(fd, `${token}\n`); if (posix) fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
    return true;
  } finally { fs.rmSync(tmp, { force: true }); }
}

// 既にあるものを置き換える（rename は、置き換え先がシンボリックリンクでも、リンクごと置き換える）
function replace(file, token) {
  const tmp = writeTemp(file, token);
  try { fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

// 作ったあとの権限を確かめる（chmod が効かないファイルシステムでは、緩いままになる）
function permissionWarning(file) {
  if (!posix) return [];
  try {
    const st = fs.statSync(file);
    if ((st.mode & 0o077) !== 0) return [`トークンのファイルの権限を 0600 にできませんでした（${octal(st.mode)}。このファイルシステムでは権限が効かない可能性があります）。他のユーザーに読まれないか、確かめてください: ${file}`];
  } catch { /* 読めなければ、次回の読み出しで分かる */ }
  return [];
}

// 以前の名前（ios-token）のファイルを、egg-token に引き継ぐ（今ペアリングしている端末のトークンを失わないため）。
// ・egg-token があれば何もしない（古いファイルにも触らない）。通常のファイルでないもの（シンボリックリンクなど）は引き継がない
// ・link は、先にあれば EEXIST で失敗するので、egg-token を上書きしない。同じ inode のまま名前だけ変わるので、中身も権限（0600）もそのまま。同時に 2 つ起動しても、片方が先に引き継げば、もう片方は何もしない
// ・link が使えないファイルシステムでは、egg-token が無いことを確かめて rename する
// 戻り値: 引き継いだら { from, to }。しなかったら null。失敗は warnings に足す
function migrateLegacy(file, warnings) {
  const legacy = path.join(path.dirname(file), LEGACY_TOKEN_FILE);
  let st;
  try { st = fs.lstatSync(legacy); } catch { return null; }
  if (!st.isFile()) return null;
  try { fs.lstatSync(file); return null; } catch (e) { if (e.code !== 'ENOENT') return null; }
  try {
    try { fs.linkSync(legacy, file); } catch (e) {
      if (e.code === 'EEXIST') return null; // 同時に起動した別の側が、先に引き継いだ
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'].includes(e.code)) throw e;
      try { fs.lstatSync(file); return null; } catch { /* 無い */ }
      fs.renameSync(legacy, file);
      return { from: legacy, to: file };
    }
    fs.rmSync(legacy, { force: true });
    return { from: legacy, to: file };
  } catch (e) {
    warnings.push(`以前のトークンのファイル（${LEGACY_TOKEN_FILE}）を ${TOKEN_FILE} に引き継げませんでした（${e.code ?? e.message}）。新しいトークンを作ります。ペアリングをやり直してください: ${legacy}`);
    return null;
  }
}

const saveFailed = (file, e) => `トークンを保存できませんでした（${e.code ?? e.message}: ${file}）。このトークンは、今回の起動だけで使えます`;

// 明示されなかったときのトークン。保存済みなら、それ。無ければ生成して保存する。
// rotate なら、保存済みを捨てて生成する。ただし保存（commit）は、待ち受けが始まってから（始まらなかったのに、ペアリングが無効になるのを避ける）。
// 既定の保存先のときは、以前の名前（ios-token）が残っていれば、先に egg-token へ引き継ぐ（引き継いだときは、画面に 1 行出す）。
// 戻り値: { token, source: 'saved' | 'generated', file, warnings, saved, migrated, commit() }
//   commit() は、rotate のときだけ書き込む（それ以外は何もしない）。警告を足して、saved を更新する
export function loadOrCreateToken({ rotate = false, file = tokenPath() } = {}) {
  const warnings = [];
  const out = { token: null, source: 'generated', file, warnings, saved: false, migrated: null, commit() {} };
  try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); } catch { /* 書けなければ、下で保存の失敗になる */ }
  if (path.basename(file) === TOKEN_FILE) {
    out.migrated = migrateLegacy(file, warnings);
    if (out.migrated) warnings.push(`以前のトークンのファイル（${LEGACY_TOKEN_FILE}）を ${TOKEN_FILE} に引き継ぎました（${out.migrated.to}）`);
  }

  if (rotate) {
    out.token = generate();
    out.commit = () => {
      out.commit = () => {};
      try { replace(file, out.token); out.saved = true; warnings.push(...permissionWarning(file)); } catch (e) { warnings.push(saveFailed(file, e)); }
    };
    return out;
  }

  let waited = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    const cur = inspect(file);
    if (cur.state === 'ok') return Object.assign(out, { token: cur.token, source: 'saved', saved: true });
    if (cur.state === 'bad' && cur.empty && cur.ageMs < 2000 && waited++ < 5) { sleepSync(50); continue; } // 別の起動が、書いている途中（ハードリンクが使えない環境）
    const token = generate();
    try {
      if (cur.state === 'missing') {
        if (!createExclusive(file, token)) continue; // 先に作られた。それを読む
      } else {
        warnings.push(`保存済みのトークンのファイルが使えないので、作り直します: ${cur.reason}（${file}）`);
        replace(file, token);
      }
    } catch (e) {
      warnings.push(saveFailed(file, e));
      return Object.assign(out, { token });
    }
    warnings.push(...permissionWarning(file));
    // 同時に作り直した起動がいても、ファイルに残ったものを使う（同じ起動の中で、2 つに割れない）
    const now = inspect(file);
    return Object.assign(out, { token: now.state === 'ok' ? now.token : token, saved: now.state === 'ok', source: 'generated' });
  }
  const token = generate();
  warnings.push(`トークンのファイルを読めませんでした（${file}）。このトークンは、今回の起動だけで使えます`);
  return Object.assign(out, { token });
}
