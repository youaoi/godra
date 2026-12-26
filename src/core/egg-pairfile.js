// AirDrop 用のペアリングのファイル（.godraegg）。QR の代わりに、Mac から端末へ送って、Egg で開いてもらう。
// 中身は、QR と同じペアリング URI（godra-egg://pair?host=…&token=…）の 1 行（UTF-8、改行なし、4096 バイト以内）。トークンを含む秘密なので:
//  ・既定では書き出さない（egg serve --pair-file / egg pair --file を付けたときだけ）
//  ・0700 の一時フォルダの中に 0600 で作る。egg serve のものは、終了時（SIGINT / SIGTERM を含む）に消す
//  ・画面・--json・ログには、パスだけを出す（中身は出さない）
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { SAVED_FORMAT, tokenPath } from './egg-token.js';
import { writeAtomic, writeFileExclusive } from './fsutil.js';
import { MAX_PAIR_HOSTS, pairName } from './egg-serve.js';
import { ID_FORMAT } from './egg-id.js';
import { isNumericAlias } from './netaddr.js';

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

// `<アドレス>:<ポート>`（IPv6 は [...]）→ { host, port }。読めなければ null（ホスト名か IP アドレス、1〜65535 のポートだけ。0 や 127.1 のような数字だけの書き方は読めないものとして扱う）
function parseHostPort(text) {
  const m = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(String(text));
  if (!m) return null;
  const port = Number(m[3]);
  if (!(port >= 1 && port <= 65_535)) return null;
  if (m[1] !== undefined) return net.isIPv6(m[1]) ? { host: m[1], port } : null;
  const host = m[2];
  if (!(net.isIP(host) || /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host)) || isNumericAlias(host)) return null;
  return { host, port };
}

// ペアリング URI（QR / .godraegg の中身）を読む。戻り値: { hosts: [{ host, port }…], token, name?, id? }
//  ・host= は繰り返せる（searchParams.getAll）。先頭が既定の接続先で、先頭が読めなければ、全体を拒否する（PAIR_URI_INVALID）。
//    2 つ目以降は、読めないもの・同じもの（大文字小文字を区別しない）を飛ばし、全部で MAX_PAIR_HOSTS（4）つまで
//  ・token が無い・空なら拒否。name は pairName の規則で整え、id は形（32 文字の hex）が合うものだけ
export function parsePairUri(text) {
  const bad = (why) => new GodraError('PAIR_URI_INVALID', `ペアリングの URI が読めません（${why}）`, { exit: EXIT.USAGE });
  const trimmed = String(text).trim();
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_BYTES) throw bad(`長すぎます（${MAX_BYTES} バイトまで）`); // .godraegg の決まりと同じ。長い入力を、走査しない
  let u;
  try { u = new URL(trimmed); } catch { throw bad('URL の形ではありません'); }
  if (u.protocol !== 'godra-egg:' || u.hostname.toLowerCase() !== 'pair') throw bad('godra-egg://pair?… の形ではありません');
  if (u.username !== '' || u.password !== '' || u.port !== '' || u.pathname !== '' || u.hash !== '') throw bad('godra-egg://pair?… の形ではありません（ユーザー・ポート・パス・フラグメントは付けられません）');
  const raw = u.searchParams.getAll('host');
  if (raw.length === 0) throw bad('host がありません');
  const first = parseHostPort(raw[0]);
  if (!first) throw bad('先頭の host が読めません');
  const hosts = [first];
  const key = (h) => `${h.host.toLowerCase()}:${h.port}`;
  for (const r of raw.slice(1)) {
    if (hosts.length >= MAX_PAIR_HOSTS) break;
    const h = parseHostPort(r);
    if (h && !hosts.some((x) => key(x) === key(h))) hosts.push(h);
  }
  const token = u.searchParams.get('token');
  if (!token) throw bad('token がありません');
  const name = pairName(u.searchParams.get('name'));
  const id = u.searchParams.get('id');
  return { hosts, token, ...(name === undefined ? {} : { name }), ...(id !== null && ID_FORMAT.test(id) ? { id } : {}) };
}
