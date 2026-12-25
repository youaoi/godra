// ファイルを書く共通の道具。「一時ファイルに書いて rename」「0600」「wx」を、ここ 1 か所に持つ。
// 権限を直す・一時ファイル名を変える、といったセキュリティの修正は、ここだけに入れる。
//
// ・一時ファイルは、書き先と同じフォルダ（rename が同じファイルシステムの中で済む）。名前は pid と乱数で、同時に書いても衝突しない
// ・一時ファイルは 'wx' で作る（既にある名前や、置かれたシンボリックリンクには書かない）
// ・書けなかったときは、一時ファイルを残さない
// ・mode を渡さなければ、writeFileSync の既定（0o666 から umask を引いたもの）。秘密を含むものは、呼ぶ側が 0o600 を渡す
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const posix = process.platform !== 'win32';

// 書き先と同じフォルダの、使われていない一時ファイル名。tag は、名前の目印（.gitignore などで絞るため）
export const tempPathFor = (file, { tag = '' } = {}) => `${file}.${tag}${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;

const ensureDir = (file, mkdir) => {
  if (mkdir === undefined || mkdir === false) return;
  fs.mkdirSync(path.dirname(file), typeof mkdir === 'number' ? { recursive: true, mode: mkdir } : { recursive: true });
};

// 一時ファイルに書いて、そのパスを返す（link や rename で公開するのは、呼ぶ側）。失敗したら、一時ファイルを消して投げる
// chmod: true なら、umask に関係なく mode ちょうどにする（POSIX のみ）
export function writeTemp(file, data, { mode, chmod = false, mkdir, tag } = {}) {
  ensureDir(file, mkdir);
  const tmp = tempPathFor(file, { tag });
  try {
    fs.writeFileSync(tmp, data, mode === undefined ? { flag: 'wx' } : { mode, flag: 'wx' });
    if (chmod && mode !== undefined && posix) fs.chmodSync(tmp, mode);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return tmp;
}

// 読む側に、書き込みの途中（空・半端な内容）を見せないように、一時ファイルに書いて rename する
// 置き先が既にあれば置き換える（シンボリックリンクなら、リンクごと）。mkdir: true で親フォルダも作る（数値ならその権限で）
export function writeAtomic(file, data, opts = {}) {
  const tmp = writeTemp(file, data, opts);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// JSON を、writeAtomic で書く。space は整形の幅（0 なら 1 行）。末尾の改行は付けない
export function writeJsonAtomic(file, value, { space = 2, ...opts } = {}) {
  writeAtomic(file, JSON.stringify(value, null, space), opts);
}

// 直接書く（原子的ではない）。既にあれば EEXIST で投げる。force: true なら上書き
// 空のファイルが一瞬見えてよい・上書きを拒むのが目的のとき（--force なしの出力先など）に使う
export function writeFileExclusive(file, data, { mode, force = false, chmod = false } = {}) {
  const flag = force ? 'w' : 'wx';
  fs.writeFileSync(file, data, mode === undefined ? { flag } : { mode, flag });
  if (chmod && mode !== undefined && posix) fs.chmodSync(file, mode); // umask や既存のファイルに関係なく mode ちょうど
}

// JSON のファイルを読む。無い・壊れている・読めないときは fallback（既定は null）
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// link が使えないファイルシステムのエラー
export const LINK_UNSUPPORTED = ['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'];

// from（一時ファイルなど）を、to に link で公開する。to が先にあれば置き換えない。
// 戻り値: 'linked' | 'exists'（先にあった）| 'unsupported'（link が使えない。呼ぶ側が別の手段にする）。ほかのエラーは投げる
export function linkNoReplace(from, to) {
  try {
    fs.linkSync(from, to);
    return 'linked';
  } catch (e) {
    if (e.code === 'EEXIST') return 'exists';
    if (LINK_UNSUPPORTED.includes(e.code)) return 'unsupported';
    throw e;
  }
}
