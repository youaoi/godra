// M35: godra egg serve の QR コード（接続情報のペアリング）。
// - 自前の QR エンコーダー（src/core/qr.js）: 既知のテストベクトル（Reed-Solomon・BCH）、機能パターンの位置、行列を読み戻して元の文字列に戻ること
// - ペアリング URI と、端末への表示（QR・--no-qr・--show-uri・幅が足りないとき・長すぎるとき・非 TTY・--json）
// - トークンが、ps・セッションのファイル・ログ・bundle のどこにも出ていないこと
// 実際のカメラ相当の読み取り（macOS の CoreImage）は、手元でだけ確かめる（test/manual/qr-decode-check.mjs）。ここは CI でも通る範囲。
// 端末の Godot は要らない（egg serve は Godot を起動しない）。端末の表示は、script（疑似端末。macOS と Linux）で確かめる。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertBundleClean } from './helpers/unzip.mjs';
import { spawnInPty, shQuote, skipTty } from './helpers/pty.mjs';
import {
  MAX_BYTES, blockLayout, capacityBytes, dataCodewords, encode, formatBits, gfMul, penalty, renderTerminal, rsGenerator, rsRemainder, sizeOf, versionBits,
} from '../src/core/qr.js';
import { pairName, pairUri, pairingLines } from '../src/core/egg-serve.js';
import { displayName } from '../src/core/egg-bonjour.js';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m35-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && k !== 'GODRA_HOME') delete baseEnv[k];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = 20_000, step = 50, what = '条件' } = {}) {
  const end = Date.now() + scaled(ms); // 負荷が高いときは、期限を延ばす（test/helpers/gate.mjs）
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`${what}を待ちきれませんでした`);
    await sleep(step);
  }
}

function godra(args, { env = {}, timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd: root, env: { ...baseEnv, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}

// egg serve が URI に載せる name と id（Bonjour の TXT と同じ値。id は <GODRA_HOME>/egg-id）。名前は、この Mac のホスト名（M50 が詳しく確かめる）
const extras = () => ({ name: pairName(displayName()), id: fs.readFileSync(path.join(state, 'egg-id'), 'utf8').trim() });

const running = new Set();
// egg serve を起動して、画面の出力がそろうまで待つ。tty のときは疑似端末（script）の中で動かす（macOS と Linux。test/helpers/pty.mjs）
async function serve({ args = [], env = {}, tty = false, cols = 100 } = {}) {
  fs.rmSync(path.join(state, 'egg-token'), { force: true }); // 保存済みのトークン（m36 が確かめる）を持ち越さない。この m35 は、起動ごとに生成される前提
  const argv = ['egg', 'serve', '--port', '0', '--host', '127.0.0.1', ...args];
  let child;
  if (tty) {
    const cmd = `stty cols ${cols}; exec ${[process.execPath, BIN, ...argv].map(shQuote).join(' ')}`;
    child = spawnInPty(cmd, { cwd: root, env: { ...baseEnv, ...env } });
  } else {
    child = spawn(process.execPath, [BIN, ...argv], { cwd: root, env: { ...baseEnv, ...env } });
  }
  const s = { child, out: '', err: '', exited: null };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); // 多バイト文字が、チャンクの境目で割れても壊れないように
  child.stdout.on('data', (d) => { s.out += d; });
  child.stderr.on('data', (d) => { s.err += d; });
  s.closed = new Promise((r) => child.on('close', (code, signal) => { s.exited = code ?? signal; r(s.exited); }));
  running.add(s);
  // 起動時の出力は 1 回の書き込みなので、最後の行（text は「停止:」、json は改行）が来れば、そろっている
  await until(() => s.exited !== null || (s.out.startsWith('{') ? s.out.includes('\n') : s.out.includes('停止:')), { what: 'egg serve の起動' });
  if (s.exited !== null) throw new Error(`egg serve が終わりました: ${s.out}${s.err}`);
  for (let last = -1; last !== s.out.length;) { last = s.out.length; await sleep(250); } // 疑似端末は、小分けに届くことがある。止まるまで待つ
  s.text = () => s.out.replace(/\r/g, '').replace(/^[\x04\x08]+/, '');
  s.id = s.out.startsWith('{') ? JSON.parse(s.out.split('\n')[0]).result.id : /セッション: ([0-9a-f]{8}) /.exec(s.text())?.[1];
  s.stop = async () => {
    if (s.exited === null && s.id) { await godra(['stop', '-s', s.id]); await Promise.race([s.closed, sleep(10_000)]); }
    if (s.exited === null) child.kill('SIGKILL');
    running.delete(s);
  };
  return s;
}

after(async () => {
  for (const s of [...running]) { try { s.child.kill('SIGKILL'); } catch { /* 無視 */ } }
  await godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------ 行列を読み戻す（テスト側の独立した実装）

const MASK_FNS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0,
];
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

// 規格の図どおりに、機能領域（データではない場所）の印をつける
function functionArea(version) {
  const size = sizeOf(version);
  const fn = Array.from({ length: size }, () => new Uint8Array(size));
  const box = (x0, y0, w, h) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (x >= 0 && y >= 0 && x < size && y < size) fn[y][x] = 1; };
  box(0, 0, 9, 9); box(size - 8, 0, 8, 9); box(0, size - 8, 9, 8); // ファインダー + セパレーター + フォーマット情報
  box(6, 0, 1, size); box(0, 6, size, 1); // タイミング
  const pos = ALIGN[version];
  for (const cx of pos) for (const cy of pos) {
    if ((cx === 6 && cy === 6) || (cx === 6 && cy === pos.at(-1)) || (cx === pos.at(-1) && cy === 6)) continue;
    box(cx - 2, cy - 2, 5, 5);
  }
  if (version >= 7) { box(size - 11, 0, 3, 6); box(0, size - 11, 6, 3); }
  return fn;
}

// 行列 → { version, mask, text }。フォーマット情報は 2 か所とも、BCH の表と一致することを確かめる。誤り訂正語のシンドロームがゼロであることも確かめる
function readMatrix(m) {
  const size = m.length;
  const version = (size - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 10, `サイズ ${size}`);
  const bit = (x, y) => m[y][x];
  // フォーマット情報（規格の図の 2 か所。bit 14 が最上位）
  const copy1 = []; const copy2 = [];
  for (let i = 0; i <= 5; i++) copy1[i] = bit(8, i);
  copy1[6] = bit(8, 7); copy1[7] = bit(8, 8); copy1[8] = bit(7, 8);
  for (let i = 9; i < 15; i++) copy1[i] = bit(14 - i, 8);
  for (let i = 0; i < 8; i++) copy2[i] = bit(size - 1 - i, 8);
  for (let i = 8; i < 15; i++) copy2[i] = bit(8, size - 15 + i);
  const val = (a) => a.reduce((v, b, i) => v | (b << i), 0);
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((k) => formatBits(k) === val(copy1));
  assert.notEqual(mask, undefined, 'フォーマット情報（1 か所目）が表のどれとも合わない');
  assert.equal(val(copy2), val(copy1), 'フォーマット情報の 2 か所が違う');
  assert.equal(bit(8, size - 8), 1, 'ダークモジュール');
  if (version >= 7) { // バージョン情報（2 か所）
    for (const [a, b] of [[0, 1], [1, 0]]) {
      let v = 0;
      for (let i = 0; i < 18; i++) { const x = size - 11 + (i % 3); const y = Math.floor(i / 3); v |= (a ? bit(x, y) : bit(y, x)) << i; void b; }
      assert.equal(v, versionBits(version), 'バージョン情報');
    }
  }
  const fn = functionArea(version);
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j; const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      if (!fn[y][x]) bits.push(m[y][x] ^ (MASK_FNS[mask](x, y) ? 1 : 0));
    }
  }
  const words = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((v, b) => (v << 1) | b, 0));
  const { ecLen, blocks } = blockLayout(version);
  assert.equal(words.length, dataCodewords(version) + ecLen * blocks.length, '語数');
  // インターリーブを戻す
  const dataBlocks = blocks.map(() => []); const ecBlocks = blocks.map(() => []);
  let at = 0;
  for (let i = 0; i < Math.max(...blocks); i++) blocks.forEach((len, b) => { if (i < len) dataBlocks[b].push(words[at++]); });
  for (let i = 0; i < ecLen; i++) blocks.forEach((_, b) => { ecBlocks[b].push(words[at++]); });
  // シンドローム: 符号語（データ + 誤り訂正）を α^0…α^(ecLen-1) で評価して、すべてゼロ
  blocks.forEach((_, b) => {
    const cw = [...dataBlocks[b], ...ecBlocks[b]];
    let alpha = 1;
    for (let i = 0; i < ecLen; i++) {
      assert.equal(cw.reduce((acc, c) => gfMul(acc, alpha) ^ c, 0), 0, `ブロック ${b} のシンドローム ${i}`);
      alpha = gfMul(alpha, 2);
    }
  });
  // データ語 → 文字列（バイトモードだけ）
  const data = dataBlocks.flat();
  const dbits = data.flatMap((w) => Array.from({ length: 8 }, (_, i) => (w >>> (7 - i)) & 1));
  const take = (n) => dbits.splice(0, n).reduce((v, b) => (v << 1) | b, 0);
  assert.equal(take(4), 0b0100, 'バイトモード');
  const len = take(version < 10 ? 8 : 16);
  const bytes = Buffer.from(Array.from({ length: len }, () => take(8)));
  assert.equal(take(Math.min(4, dbits.length)), 0, '終端');
  return { version, mask, text: bytes.toString('utf8') };
}

// 端末に出た文字（█ ▀ ▄ とスペース）→ 行列。明るい側が █ なので、暗いモジュールは「描かれていない」ほう。余白 4 モジュールを外す
function matrixFromTerminal(lines, { indent = 2, quiet = 4 } = {}) {
  const rows = lines.map((l) => l.replace(/\u001b\[[0-9;]*m/g, '').slice(indent));
  const n = rows[0].length;
  const dark = [];
  for (const r of rows) {
    assert.equal(r.length, n, '行の幅が揃っている');
    dark.push([...r].map((c) => (c === '█' || c === '▀' ? 0 : 1)), [...r].map((c) => (c === '█' || c === '▄' ? 0 : 1)));
  }
  const size = n - quiet * 2;
  return Array.from({ length: size }, (_, y) => Uint8Array.from({ length: size }, (_, x) => dark[y + quiet][x + quiet]));
}

const hex = (n, seed = 'f0e1d2c3b4a59687') => seed.repeat(Math.ceil(n / seed.length)).slice(0, n);

// ------------------------------------------------------------ 単体: エンコーダー

test('Reed-Solomon: 既知のテストベクトル（"HELLO WORLD" の 1-M の例）と、生成多項式', () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsRemainder(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  // 次数 10 の生成多項式（最高次の 1 を除く）。規格の表は、係数を α の指数で書く: α^251 x^9 + α^67 x^8 + …
  const alphaPow = (e) => { let v = 1; for (let i = 0; i < e; i++) v = gfMul(v, 2); return v; };
  assert.deepEqual(rsGenerator(10), [251, 67, 46, 61, 118, 70, 64, 94, 32, 45].map(alphaPow));
  assert.deepEqual(rsRemainder([], 4), [0, 0, 0, 0]);
  // GF(256): 0x11D。2 の 8 乗は 0x1D、逆元の関係
  let p = 1; for (let i = 0; i < 8; i++) p = gfMul(p, 2);
  assert.equal(p, 0x1d);
  assert.equal(gfMul(0, 77), 0);
});

test('フォーマット情報（M）・バージョン情報の BCH 符号が、規格の表と一致する', () => {
  const bin = (v, n) => v.toString(2).padStart(n, '0');
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((k) => bin(formatBits(k), 15)), [
    '101010000010010', '101000100100101', '101111001111100', '101101101001011',
    '100010111111001', '100000011001110', '100111110010111', '100101010100000',
  ]);
  assert.equal(versionBits(7), 0x07c94);
  assert.equal(versionBits(8), 0x085bc);
  assert.equal(versionBits(9), 0x09a99);
  assert.equal(versionBits(10), 0x0a4d3);
});

test('バージョンの選び方: 入る最小のもの（M・バイトモードの容量）。入らなければ QR_TOO_LONG', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(capacityBytes), [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
  assert.equal(MAX_BYTES, 213);
  for (let v = 1; v <= 10; v++) {
    assert.equal(encode('a'.repeat(capacityBytes(v))).version, v, `ちょうど入る (v${v})`);
    if (v < 10) assert.equal(encode('a'.repeat(capacityBytes(v) + 1)).version, v + 1, `1 バイト超えると次 (v${v})`);
  }
  assert.throws(() => encode('a'.repeat(214)), (e) => e.code === 'QR_TOO_LONG' && /214/.test(e.message));
  assert.throws(() => encode('あ'.repeat(72)), (e) => e.code === 'QR_TOO_LONG', '日本語は 1 文字 3 バイト（216 バイト）');
  assert.equal(encode('あ'.repeat(71)).version, 10);
});

test('機能パターン: ファインダー・セパレーター・タイミング・アライメント・ダークモジュールの位置（全バージョン）', () => {
  for (let v = 1; v <= 10; v++) {
    const q = encode(`v${v}`.padEnd(capacityBytes(v), 'x'));
    assert.equal(q.version, v);
    const m = q.modules; const n = q.size;
    assert.equal(n, 21 + 4 * (v - 1));
    // 3 つのファインダー（7x7: 外周と中心 3x3 が暗、その間の 1 周が明）と、外側のセパレーター（明）
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx; const y = cy + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        assert.equal(m[y][x], d === 2 || d === 4 ? 0 : 1, `v${v} ファインダー (${x},${y})`);
      }
    }
    // タイミング（行 6・列 6。ファインダーの間は、偶数が暗）
    for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0 ? 1 : 0, `v${v} 横のタイミング ${i}`); assert.equal(m[i][6], i % 2 === 0 ? 1 : 0, `v${v} 縦のタイミング ${i}`); }
    // アライメント（5x5: 外周と中心が暗、間が明）
    const pos = ALIGN[v];
    for (const cx of pos) for (const cy of pos) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === pos.at(-1)) || (cx === pos.at(-1) && cy === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) assert.equal(m[cy + dy][cx + dx], Math.max(Math.abs(dx), Math.abs(dy)) === 1 ? 0 : 1, `v${v} アライメント (${cx},${cy})`);
    }
    assert.equal(m[n - 8][8], 1, `v${v} ダークモジュール`);
  }
});

test('行列を読み戻すと、元の文字列に戻る（全バージョン・全マスク・多バイト文字）。フォーマット情報・バージョン情報・シンドロームも通る', () => {
  for (let v = 1; v <= 10; v++) {
    for (const len of [capacityBytes(v), v === 1 ? 1 : capacityBytes(v - 1) + 1]) {
      let text = '';
      for (let i = 0; text.length < len; i++) text += String.fromCharCode(33 + ((i * 7 + v) % 90));
      const q = encode(text);
      const r = readMatrix(q.modules);
      assert.equal(r.version, v);
      assert.equal(r.text, text, `v${v} 長さ ${len}`);
      assert.equal(r.mask, q.mask);
    }
  }
  const jp = pairUri({ host: 'mac-mini.local', port: 47600, token: hex(64) }) + '&memo=' + encodeURIComponent('日本語');
  assert.equal(readMatrix(encode(jp).modules).text, jp);
  const raw = 'こんにちは godra 日本語 → QR'; // エンコードせずにそのまま UTF-8 で入れる
  assert.equal(readMatrix(encode(raw).modules).text, raw);
  const base = pairUri({ host: '100.101.102.103', port: 47600, token: hex(64) });
  for (let k = 0; k < 8; k++) { // マスクを固定しても、読み戻せる
    const r = readMatrix(encode(base, { mask: k }).modules);
    assert.equal(r.mask, k); assert.equal(r.text, base);
  }
});

test('マスクは 8 種を試して、ペナルティが最小のものを選ぶ', () => {
  const uri = pairUri({ host: '100.101.102.103', port: 47600, token: hex(64) });
  const best = encode(uri);
  const all = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => encode(uri, { mask: k }));
  assert.equal(best.penalty, Math.min(...all.map((q) => q.penalty)));
  assert.equal(best.penalty, penalty(best.modules));
  assert.ok(new Set(all.map((q) => q.penalty)).size > 1, 'マスクによってペナルティが違う');
  // ペナルティの規則 3 つの例: 全部明の 5x5 は、規則 1（同色 5 連続）と規則 2（2x2）が数えられる。規則 4: 割合が 50% から離れるほど増える
  const flat = Array.from({ length: 21 }, () => new Uint8Array(21));
  assert.ok(penalty(flat) > 1000);
});

test('端末の描画: 上下 2 段を 1 文字で。余白 4 モジュールを含み、暗いモジュールは描かず（背景）、明るい側を明るいブロックで描く', () => {
  const q = encode(pairUri({ host: '127.0.0.1', port: 47600, token: hex(64) }));
  const plain = renderTerminal(q, { color: false });
  assert.equal(plain.width, 2 + q.size + 8);
  assert.equal(plain.lines.length, Math.ceil((q.size + 8) / 2));
  assert.ok(plain.lines.every((l) => [...l].length === plain.width), '幅が揃う');
  assert.ok(!plain.lines.join('').includes('\u001b'), 'color: false なら、エスケープなし');
  assert.ok(/^[ █▀▄]+$/.test(plain.lines.join('')), '使う文字は █ ▀ ▄ とスペースだけ');
  // 上の余白（4 モジュール = 2 行）と左右の余白は、すべて明るい（█）
  assert.equal(plain.lines[0], `  ${'█'.repeat(q.size + 8)}`);
  assert.equal(plain.lines[1], plain.lines[0]);
  for (const l of plain.lines) assert.ok(l.slice(2).startsWith('████') && l.endsWith('████'));
  // 左上のファインダーの外周（暗）は、描かれない（スペース）。モジュール (0,0) は、セル行 2・桁 4（上下とも暗）
  assert.equal([...plain.lines[2]][2 + 4], ' ');
  // 色あり: 前景を白・背景を黒に明示（端末のテーマに左右されない）。行ごとに戻す
  const colored = renderTerminal(q, { color: true });
  assert.ok(colored.lines.every((l) => l.includes('\u001b[97;40m') && l.endsWith('\u001b[0m')));
  assert.deepEqual(colored.lines.map((l) => l.replace(/\u001b\[[0-9;]*m/g, '')), plain.lines);
  // 描いた文字から行列を戻すと、同じになる（明暗が反転していない）
  const back = matrixFromTerminal(plain.lines);
  assert.deepEqual(back.map((r) => [...r]), q.modules.map((r) => [...r]));
  assert.equal(readMatrix(back).text, pairUri({ host: '127.0.0.1', port: 47600, token: hex(64) }));
});

// ------------------------------------------------------------ 単体: ペアリング URI と表示

test('ペアリング URI: host（アドレス:ポート 全体）と token を URL エンコードする。IPv6 は [...] で囲む', () => {
  assert.equal(pairUri({ host: '100.101.102.103', port: 47600, token: 'abc' }), 'godra-egg://pair?host=100.101.102.103%3A47600&token=abc');
  assert.equal(pairUri({ host: '::1', port: 47600, token: 'abc' }), 'godra-egg://pair?host=%5B%3A%3A1%5D%3A47600&token=abc');
  assert.equal(pairUri({ host: 'fe80::1%en0', port: 1, token: 'abc' }), 'godra-egg://pair?host=%5Bfe80%3A%3A1%25en0%5D%3A1&token=abc');
  assert.equal(pairUri({ host: 'マック.local', port: 47600, token: 'abc' }), `godra-egg://pair?host=${encodeURIComponent('マック.local:47600')}&token=abc`);
  assert.equal(pairUri({ host: '127.0.0.1', port: 1, token: 'a b&c=d/日本' }), `godra-egg://pair?host=127.0.0.1%3A1&token=${encodeURIComponent('a b&c=d/日本')}`);
  // 戻せる
  const u = new URL(pairUri({ host: '::1', port: 47600, token: 'a b&c=d/日本' }));
  assert.equal(u.protocol, 'godra-egg:'); assert.equal(u.host, 'pair');
  assert.equal(u.searchParams.get('host'), '[::1]:47600'); assert.equal(u.searchParams.get('token'), 'a b&c=d/日本');
  // 64 文字（hex）のトークンで、約 110 文字・バージョン 7 以内
  const uri = pairUri({ host: '100.101.102.103', port: 47600, token: hex(64) });
  assert.ok(uri.length >= 105 && uri.length <= 125, `長さ ${uri.length}`);
  assert.ok(encode(uri).version <= 7);
});

test('pairingLines: 非 TTY は何も出さない（--show-uri のときだけ、省いた旨を 1 行）。トークンも URI も入らない', () => {
  const uri = pairUri({ host: '127.0.0.1', port: 47600, token: hex(64) });
  assert.deepEqual(pairingLines({ uri, isTTY: false, columns: 200 }), []);
  assert.deepEqual(pairingLines({ uri, isTTY: false, columns: 200, noQr: false }), []);
  const note = pairingLines({ uri, isTTY: false, showUri: true });
  assert.equal(note.length, 1);
  assert.ok(!note[0].includes('godra-egg://') && !note[0].includes(hex(64)) && !note[0].includes('█'));
});

test('pairingLines: TTY の既定は QR だけ（URI の文字は出さない）。--show-uri で QR の下に URI を 1 行。--no-qr で QR なし', () => {
  const uri = pairUri({ host: '127.0.0.1', port: 47600, token: hex(64) });
  const def = pairingLines({ uri, isTTY: true, columns: 100, color: false });
  const text = def.join('\n');
  assert.ok(text.includes('█'));
  assert.ok(!text.includes('godra-egg://') && !text.includes(hex(64)) && !text.includes('%3A'), '既定では、URI もトークンも文字では出ない');
  assert.ok(def[0].includes('QR にはトークンが入っています'));
  // 出した QR を読み戻すと、URI と一致する
  assert.equal(readMatrix(matrixFromTerminal(def.slice(1))).text, uri);

  const withUri = pairingLines({ uri, isTTY: true, columns: 100, color: false, showUri: true });
  assert.equal(withUri.at(-1), `  ${uri}`);
  assert.deepEqual(withUri.slice(0, -1), def);

  const none = pairingLines({ uri, isTTY: true, columns: 100, noQr: true });
  assert.deepEqual(none, []);
  assert.deepEqual(pairingLines({ uri, isTTY: true, columns: 100, noQr: true, showUri: true }), [`  ${uri}`]);
});

test('pairingLines: 幅が足りないときは、QR を省いて理由を出す（--show-uri なら URI は出す）。幅が分からないときは 80 桁とみなす', () => {
  const uri = pairUri({ host: '127.0.0.1', port: 47600, token: hex(64) });
  const need = renderTerminal(encode(uri), { color: false }).width;
  const narrow = pairingLines({ uri, isTTY: true, columns: need - 1, color: false });
  assert.equal(narrow.length, 1);
  assert.ok(narrow[0].includes('端末の幅が足りないので QR を省きました') && narrow[0].includes('--no-qr') && narrow[0].includes(String(need)));
  assert.ok(!narrow.join('').includes('█') && !narrow.join('').includes('godra-egg://'));
  const narrowUri = pairingLines({ uri, isTTY: true, columns: 20, color: false, showUri: true });
  assert.equal(narrowUri.length, 2);
  assert.equal(narrowUri[1], `  ${uri}`);
  assert.ok(pairingLines({ uri, isTTY: true, columns: need, color: false }).join('').includes('█'), 'ちょうどなら出す');
  assert.ok(pairingLines({ uri, isTTY: true, columns: undefined, color: false }).join('').includes('█'), '幅が分からない: 80 桁');
  assert.ok(pairingLines({ uri, isTTY: true, columns: 0, color: false }).join('').includes('█'));
  const big = pairingLines({ uri: pairUri({ host: '127.0.0.1', port: 1, token: hex(150) }), isTTY: true, columns: 60, color: false });
  assert.ok(big[0].includes('端末の幅が足りない'), 'バージョン 10（幅 67 桁）は、60 桁に入らない');
});

test('pairingLines: トークンが長すぎて QR にできないときは、警告を出して QR を省く（URI は --show-uri で）', () => {
  const uri = pairUri({ host: '100.101.102.103', port: 47600, token: 'x'.repeat(256) });
  const lines = pairingLines({ uri, isTTY: true, columns: 200, color: false });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes('長すぎて QR にできません') && lines[0].includes('--show-uri'));
  assert.ok(!lines.join('').includes('█') && !lines.join('').includes('x'.repeat(10)));
  const withUri = pairingLines({ uri, isTTY: true, columns: 200, color: false, showUri: true });
  assert.equal(withUri.at(-1), `  ${uri}`);
});

test('pairingLines: --host が 0.0.0.0 / :: のままだと、端末から届かないと知らせる', () => {
  const uri = pairUri({ host: '0.0.0.0', port: 47600, token: hex(64) });
  assert.ok(pairingLines({ uri, isTTY: true, columns: 100, color: false, wildcard: true }).some((l) => l.includes('0.0.0.0')));
  assert.ok(!pairingLines({ uri, isTTY: true, columns: 100, color: false }).some((l) => l.includes('端末から届く')));
});

// ------------------------------------------------------------ CLI

test('--json: result.pairUri にペアリング URI が入る（QR は描かない）。指定したトークンも入るが、token の項目には出ない。--no-qr なら pairUri なし', async () => {
  // 生成したトークン
  const a = await serve({ args: ['--json'] });
  try {
    const info = JSON.parse(a.out.split('\n')[0]).result;
    assert.equal(info.pairUri, pairUri({ host: '127.0.0.1', port: info.port, token: info.token, ...extras() }));
    assert.match(info.pairUri, /^godra-egg:\/\/pair\?host=127\.0\.0\.1%3A\d+&token=[0-9a-f]{64}(&name=[^&]+)?&id=[0-9a-f]{32}$/);
    assert.ok(!a.out.includes('█') && !a.out.includes('▀') && !a.out.includes('\u001b'), 'QR は描かない');
    assert.equal(a.out.trim().split('\n').length, 1, 'stdout は JSON の 1 行');
  } finally { await a.stop(); }

  // 指定したトークン（環境変数）: token の項目は出ない（従来どおり）が、pairUri には入る
  const given = 'Given-Token_0123456789abcdef!';
  const b = await serve({ args: ['--json'], env: { GODRA_TOKEN: given } });
  try {
    const info = JSON.parse(b.out.split('\n')[0]).result;
    assert.equal(info.token, undefined);
    assert.equal(info.tokenSource, 'env');
    assert.equal(info.pairUri, pairUri({ host: '127.0.0.1', port: info.port, token: given, ...extras() }));
    assert.equal(new URL(info.pairUri).searchParams.get('token'), given);
    assert.equal(new URL(info.pairUri).searchParams.get('host'), `127.0.0.1:${info.port}`);
  } finally { await b.stop(); }

  // GODRA_FORMAT=json も同じ
  const c = await serve({ args: [], env: { GODRA_FORMAT: 'json', GODRA_TOKEN: given } });
  try {
    assert.ok(JSON.parse(c.out.split('\n')[0]).result.pairUri.includes(encodeURIComponent(given)));
  } finally { await c.stop(); }

  // --no-qr: ペアリングの情報を出さない
  const d = await serve({ args: ['--json', '--no-qr'] });
  try {
    const info = JSON.parse(d.out.split('\n')[0]).result;
    assert.equal(info.pairUri, undefined);
    assert.ok(!d.out.includes('godra-egg://'));
  } finally { await d.stop(); }
});

test('非 TTY（パイプ）の text 出力には、QR も URI も出ない。--show-uri を付けても出ない。従来どおり、生成したトークンだけは表示される', async () => {
  const s = await serve({ args: [] });
  try {
    assert.ok(!s.out.includes('█') && !s.out.includes('godra-egg://') && !s.out.includes('\u001b'));
    assert.match(s.out, /トークン: [0-9a-f]{64}/); // 従来の表示
    assert.ok(!s.out.includes('QR'));
  } finally { await s.stop(); }

  const given = 'Pipe-Token_0123456789abcdef!';
  const t = await serve({ args: ['--show-uri'], env: { GODRA_TOKEN: given } });
  try {
    assert.ok(!t.out.includes('█') && !t.out.includes('godra-egg://'));
    assert.ok(!t.out.includes(given) && !t.out.includes(encodeURIComponent(given)), '指定したトークンは画面に出ない');
    assert.ok(t.out.includes('標準出力が端末ではないので、QR と接続用の URI は出しません'));
  } finally { await t.stop(); }
});

test('TTY: 既定は QR（URI の文字は出さない）。端末に出た QR を読み戻すと、接続先とトークンが入っている。指定したトークンも入る', { skip: skipTty }, async () => {
  const given = 'Tty-Token_0123456789abcdef!';
  const s = await serve({ tty: true, env: { GODRA_TOKEN: given } });
  try {
    const text = s.text();
    assert.ok(text.includes('端末のカメラで読み取ると'));
    assert.ok(!text.includes('godra-egg://') && !text.includes(given) && !text.includes(encodeURIComponent(given)), '文字としては、URI もトークンも出ない');
    const lines = text.split('\n');
    const first = lines.findIndex((l) => l.includes('端末のカメラ')) + 1;
    const qr = lines.slice(first).filter((l) => /^ {2}[ █▀▄]+$/.test(l));
    assert.ok(qr.length >= 20, `QR の行 ${qr.length}`);
    const port = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(text)[1];
    const read = readMatrix(matrixFromTerminal(qr));
    assert.equal(read.text, pairUri({ host: '127.0.0.1', port: Number(port), token: given, ...extras() }));
    assert.equal(new URL(read.text).searchParams.get('token'), given);
    assert.equal(new URL(read.text).searchParams.get('host'), `127.0.0.1:${port}`);
  } finally { await s.stop(); }
});

test('TTY: --show-uri で QR の下に URI。--no-qr で QR なし。幅が足りなければ QR を省く。色ありなら、前景白・背景黒を明示する', { skip: skipTty }, async () => {
  const given = 'Tty2-Token_0123456789abcdef!';
  const a = await serve({ tty: true, args: ['--show-uri'], env: { GODRA_TOKEN: given } });
  try {
    const lines = a.text().split('\n').filter((l) => l !== '');
    const last = lines.at(-1);
    assert.ok(last.startsWith('  godra-egg://pair?host=127.0.0.1%3A') && last.includes(`&token=${encodeURIComponent(given)}`) && /&id=[0-9a-f]{32}$/.test(last), last);
    assert.ok(a.text().includes('█'));
  } finally { await a.stop(); }

  const b = await serve({ tty: true, args: ['--no-qr'], env: { GODRA_TOKEN: given } });
  try { assert.ok(!b.text().includes('█') && !b.text().includes('godra-egg://') && !b.text().includes('端末のカメラ')); } finally { await b.stop(); }

  const c = await serve({ tty: true, cols: 40, args: ['--show-uri'], env: { GODRA_TOKEN: given } });
  try {
    const t = c.text();
    assert.ok(t.includes('端末の幅が足りないので QR を省きました') && t.includes('現在: 40 桁') && t.includes('--no-qr で止められます'), t);
    assert.ok(!t.includes('█'));
    assert.ok(t.includes(`&token=${encodeURIComponent(given)}`), '--show-uri なら、URI は出る');
  } finally { await c.stop(); }

  const d = await serve({ tty: true, env: { GODRA_TOKEN: given, NO_COLOR: undefined, TERM: 'xterm-256color' } });
  try {
    assert.ok(d.text().includes('\u001b[97;40m') && d.text().includes('█'));
    const qr = d.text().split('\n').filter((l) => l.includes('\u001b[97;40m'));
    assert.equal(readMatrix(matrixFromTerminal(qr)).text, pairUri({ host: '127.0.0.1', port: Number(/ws:\/\/127\.0\.0\.1:(\d+)/.exec(d.text())[1]), token: given, ...extras() }));
  } finally { await d.stop(); }
});

// トークンと URI が、ps・セッションのファイル・ログ・bundle のどこにも残っていないことを確かめる（servers は、起動済みの egg serve）
async function assertNoLeak(servers, given) {
  const enc = encodeURIComponent(given);
  const hits = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.isFile()) { const b = fs.readFileSync(p); if (b.includes(given) || b.includes(enc) || b.includes('godra-egg://')) hits.push(p); }
    }
  };
  walk(state);
  assert.deepEqual(hits, [], 'トークンか URI がファイルに残っている');
  for (const x of servers) assert.ok(!fs.readdirSync(path.join(state, 'sessions', x.id)).some((f) => /^start-/.test(f)), '起動のパラメータのファイルは消えている');
  const ps = await godra(['ps', '--json']);
  assert.ok(!ps.out.includes(given) && !ps.out.includes(enc) && !ps.out.includes('godra-egg://'));
  const zipFile = path.join(root, `bundle-${servers[0].id}.zip`);
  const bundle = await godra(['bundle', '-o', zipFile, '-s', servers[0].id, '--no-shot']);
  assert.equal(bundle.code, 0, bundle.err);
  assertBundleClean(zipFile, [given, enc], { label: 'bundle' }); // zip を読めない・空のときは、検査ごと失敗する
  for (const x of servers) assert.ok(!x.err.includes(given), 'stderr に出ていない');
}

// 端末ではない（--json と、パイプ先の text）。疑似端末が要らないので、すべての OS で動かす
test('トークン（と URI）が、ps・セッションのファイル・ログ・bundle のどこにも出ていない（--json と、端末ではない text。全 OS）', async () => {
  const given = 'Leak-Token_0123456789abcdef!';
  const enc = encodeURIComponent(given);
  const j = await serve({ args: ['--json'], env: { GODRA_TOKEN: given } });
  const t = await serve({ args: ['--show-uri'], env: { GODRA_TOKEN: given } });
  try {
    assert.ok(j.out.includes(enc), '--json の 1 行には pairUri が出ている（確認）');
    assert.ok(!t.out.includes(given) && !t.out.includes(enc) && !t.out.includes('godra-egg://'), '端末ではない text には、トークンも URI も出ない');
    await assertNoLeak([j, t], given);
  } finally { await j.stop(); await t.stop(); }
});

// 端末（TTY）。QR と URI を画面に出したあとも、残らない。疑似端末（script）が要る
test('トークン（と URI）が、ps・セッションのファイル・ログ・bundle のどこにも出ていない（端末に QR・URI を出したあとも）', { skip: skipTty }, async () => {
  const given = 'Leak-Token_0123456789abcdef!';
  const enc = encodeURIComponent(given);
  const s = await serve({ tty: true, args: ['--show-uri'], env: { GODRA_TOKEN: given } });
  try {
    assert.ok(s.text().includes(enc), '端末には URI が出ている（確認）');
    await assertNoLeak([s], given);
  } finally { await s.stop(); }
});

test('help に --no-qr / --show-uri と、pairUri がトークンを含むことが書かれている', async () => {
  const r = await godra(['egg', '--help']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes('--no-qr') && r.out.includes('--show-uri') && r.out.includes('result.pairUri'));
  assert.ok(r.out.includes('トークンを含む') && r.out.includes('ログに残さないこと'));
});
