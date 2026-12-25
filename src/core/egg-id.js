// godra egg serve の「この Mac の ID」。Bonjour の TXT（id=）に載せ、iPhone（Egg）が「前に見た Mac か」を見分けるのに使う。
// 秘密ではない（LAN の誰にでも見える）。ただし、すり替えられにくいよう、権限は絞る。
// 保存先は <GODRA_HOME>/egg-id（1 台の Mac に 1 つ）。初回に乱数 16 バイトを hex（32 文字）にして、0600 で原子的に保存し、以降は同じ値を使う。
// 壊れている / 他のユーザーが書ける / 形が違う / 通常のファイルでないものは、警告を 1 行出して作り直す。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir } from './paths.js';

export const ID_FILE = 'egg-id';
export const ID_FORMAT = /^[0-9a-f]{32}$/;
// Egg 側が受け付ける形（8〜64 文字の英数字とハイフン）。こちらの出す 32 文字の hex は、これに収まる
export const ID_ACCEPTED = /^[A-Za-z0-9-]{8,64}$/;

const posix = process.platform !== 'win32';
const octal = (mode) => (mode & 0o777).toString(8).padStart(4, '0');

export const idPath = () => path.join(stateDir(), ID_FILE);

// 戻り値: { state: 'ok', id } | { state: 'missing' } | { state: 'bad', reason }
function inspect(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return { state: 'missing' };
    return { state: 'bad', reason: `読めません（${e.code ?? e.message}）` };
  }
  if (!st.isFile()) return { state: 'bad', reason: st.isSymbolicLink() ? 'シンボリックリンクです' : '通常のファイルではありません' };
  if (posix && (st.mode & 0o022) !== 0) return { state: 'bad', reason: `他のユーザーが書き換えられる権限です（${octal(st.mode)}）` };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { state: 'bad', reason: `読めません（${e.code ?? e.message}）` }; }
  const id = text.trim();
  if (!ID_FORMAT.test(id)) return { state: 'bad', reason: id === '' ? '空です' : '形が違います（32 文字の hex ではありません）' };
  return { state: 'ok', id };
}

// 0600 の一時ファイルに書く（同じフォルダ。link / rename が同じファイルシステムの中で済むように）
function writeTemp(file, id) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${id}\n`, { mode: 0o600, flag: 'wx' });
    if (posix) fs.chmodSync(tmp, 0o600); // umask に関係なく 0600
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return tmp;
}

// 戻り値: { id, created: bool, warnings: [文字列] }
// 書けないとき（読み取り専用の状態フォルダなど）は、投げる。呼ぶ側が「広告できません」にする
export function loadOrCreateId({ file = idPath() } = {}) {
  const warnings = [];
  const first = inspect(file);
  if (first.state === 'ok') return { id: first.id, created: false, warnings };
  if (first.state === 'bad') warnings.push(`${file} を作り直します（${first.reason}）。Egg からは、別の Mac に見えます`);
  const id = crypto.randomBytes(16).toString('hex');
  const tmp = writeTemp(file, id);
  try {
    if (first.state === 'missing') {
      // 無ければ作る。同時に 2 つ起動しても、先に作られた 1 つを両方が使う（link は、先にあれば EEXIST）
      try { fs.linkSync(tmp, file); return { id, created: true, warnings }; } catch (e) {
        if (e.code === 'EEXIST') {
          const again = inspect(file);
          if (again.state === 'ok') return { id: again.id, created: false, warnings };
        } else if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'].includes(e.code)) throw e;
      }
    }
    fs.renameSync(tmp, file); // 既にあるものを置き換える（置き換え先がシンボリックリンクでも、リンクごと）
    return { id, created: true, warnings };
  } finally { fs.rmSync(tmp, { force: true }); }
}
