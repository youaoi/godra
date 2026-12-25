// M12: godra expect（式の表明・ノード検査）と、shot --compare（画像の比較）
// 画像の比較は、窓を開かずに、Node で作った PNG で確かめる。expect は実 Godot（headless）で確かめる。
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { decodePng, encodePng, PngError } from '../src/core/png.js';
import { compareImages, parseMask } from '../src/core/imgdiff.js';
import { finishCompare, readCompareOptions } from '../src/core/shotcompare.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/expect');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m12-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, cwd = A, extraEnv = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const M = 'get_tree().current_scene';
const ticks = () => Number(godra(['exec', `${M}.ticks`]).out);
const execLog = () => {
  const dir = path.join(state, 'sessions');
  const f = fs.existsSync(dir) ? fs.readdirSync(dir).map((d) => path.join(dir, d, 'exec.log')).find((x) => fs.existsSync(x)) : undefined;
  return f ? fs.readFileSync(f, 'utf8') : '';
};

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ---------------------------------------------------------------- PNG と画像の比較（Godot も窓も使わない）

// width x height の RGBA 画像。fn(x, y) → [r, g, b, a]
function img(width, height, fn = () => [10, 20, 30, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(fn(x, y), (y * width + x) * 4);
  return { width, height, data };
}

// 指定したフィルタで PNG を作る（デコーダの 5 種類のフィルタを確かめるため）
function pngWithFilter(image, filter, bpp = 4) {
  const { width, height, data } = image;
  const stride = width * bpp;
  const px = Buffer.alloc(height * stride);
  for (let i = 0; i < width * height; i++) for (let c = 0; c < bpp; c++) px[i * bpp + c] = data[i * 4 + c];
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const v = px[y * stride + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      raw[y * (stride + 1) + 1 + x] = (v - pred) & 255;
    }
  }
  // encodePng と同じ作りの外枠に、自前の画素データを入れる
  const ref = encodePng(image, { alpha: bpp === 4 });
  const ihdr = ref.subarray(8, 8 + 12 + 13);
  const idat = zlib.deflateSync(raw);
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0); out.write(type, 4, 'latin1'); body.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  return Buffer.concat([ref.subarray(0, 8), ihdr, chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

test('png: RGBA と RGB を書いて読み戻せる（RGB は不透明な RGBA として読む）', () => {
  const src = img(7, 5, (x, y) => [x * 30, y * 40, (x + y) * 10, 200 + x]);
  const back = decodePng(encodePng(src));
  assert.deepEqual([back.width, back.height, back.hasAlpha], [7, 5, true]);
  assert.deepEqual(Array.from(back.data), Array.from(src.data));
  const rgb = decodePng(encodePng(src, { alpha: false }));
  assert.equal(rgb.hasAlpha, false);
  assert.equal(rgb.data[3], 255);
  assert.deepEqual([rgb.data[0], rgb.data[1], rgb.data[2]], [src.data[0], src.data[1], src.data[2]]);
});

test('png: 5 種類のフィルタ（None / Sub / Up / Average / Paeth）を、RGBA と RGB で正しく戻す', () => {
  const src = img(9, 6, (x, y) => [(x * 37 + y * 11) & 255, (x * 5 + y * 71) & 255, (x * y * 13) & 255, 255]);
  for (const f of [0, 1, 2, 3, 4]) {
    const rgba = decodePng(pngWithFilter(src, f, 4));
    assert.deepEqual(Array.from(rgba.data), Array.from(src.data), `RGBA フィルタ ${f}`);
    const rgb = decodePng(pngWithFilter(src, f, 3));
    assert.deepEqual(Array.from(rgb.data), Array.from(src.data), `RGB フィルタ ${f}`);
  }
});

test('png: 壊れた PNG は PngError（シグネチャ・CRC・途中切れ・非対応の形式・大きすぎる画像）', () => {
  const good = encodePng(img(4, 4));
  assert.throws(() => decodePng(Buffer.from('not a png')), PngError);
  const badCrc = Buffer.from(good); badCrc[badCrc.length - 20] ^= 0xff;
  assert.throws(() => decodePng(badCrc), /CRC|展開/);
  assert.throws(() => decodePng(good.subarray(0, good.length - 7)), /途中で切れ/);
  assert.throws(() => decodePng(good.subarray(0, 20)), PngError);
  // 非対応: 16bit
  const ihdr = Buffer.from(good); ihdr[24] = 16;
  assert.throws(() => decodePng(ihdr), /CRC|対応していません/);
  assert.throws(() => decodePng(good, { maxPixels: 4 }), /大きすぎます/);
});

test('imgdiff: 同じ画像は一致。閾値内の色差は無視し、閾値を超える色差は数える', () => {
  const base = img(10, 10);
  assert.equal(compareImages(img(10, 10), base).match, true);
  // 1 ピクセルあたりの許容（既定 2）以内の差は、違うピクセルに数えない
  const near = img(10, 10, (x, y) => (x === 0 && y === 0 ? [12, 20, 30, 255] : [10, 20, 30, 255]));
  const rn = compareImages(near, base);
  assert.equal(rn.diffPixels, 0);
  assert.equal(rn.maxDiff, 2);
  assert.equal(rn.match, true);
  // 3 以上の差は違うピクセル。割合 1/100 = 0.01 は、既定の許容（0.01）ちょうどなので一致
  const one = img(10, 10, (x, y) => (x === 0 && y === 0 ? [40, 20, 30, 255] : [10, 20, 30, 255]));
  const r1 = compareImages(one, base);
  assert.equal(r1.diffPixels, 1);
  assert.equal(r1.maxDiff, 30);
  assert.equal(r1.ratio, 0.01);
  assert.equal(r1.match, true);
  assert.equal(compareImages(one, base, { tolerance: 0.005 }).match, false);
  assert.equal(compareImages(one, base, { pixelTolerance: 30, tolerance: 0 }).match, true);
  assert.equal(compareImages(one, base, { pixelTolerance: 29, tolerance: 0 }).match, false);
  // 閾値を大きく超える差
  const many = img(10, 10, (x) => (x < 5 ? [200, 20, 30, 255] : [10, 20, 30, 255]));
  const rm = compareImages(many, base);
  assert.equal(rm.match, false);
  assert.equal(rm.diffPixels, 50);
  assert.equal(rm.ratio, 0.5);
  assert.equal(rm.maxDiff, 190);
  // アルファの差も見る
  assert.equal(compareImages(img(10, 10, () => [10, 20, 30, 100]), base).match, false);
});

test('imgdiff: マスクの中は比べず、割合の分母からも除く。範囲外にはみ出しても落ちない', () => {
  const base = img(10, 10);
  const changed = img(10, 10, (x, y) => (x < 4 && y < 4 ? [255, 0, 0, 255] : [10, 20, 30, 255]));
  assert.equal(compareImages(changed, base).diffPixels, 16);
  const masked = compareImages(changed, base, { masks: [parseMask('0,0,4,4')], tolerance: 0 });
  assert.equal(masked.match, true);
  assert.equal(masked.masked, 16);
  assert.equal(masked.total, 84);
  // 複数のマスクと、はみ出し
  const m2 = compareImages(changed, base, { masks: [parseMask('0,0,2,10'), parseMask('2,0,8,4'), parseMask('-5,-5,100,100')], tolerance: 0 });
  assert.equal(m2.total, 0);
  assert.equal(m2.match, true);
  assert.throws(() => parseMask('1,2,3'), /--mask/);
  assert.throws(() => parseMask('1,2,0,3'), /--mask/);
  assert.throws(() => parseMask('a,b,c,d'), /--mask/);
});

test('imgdiff: 大きさが違えば不一致（理由つき）。差分画像は、違うピクセルだけを赤で塗る', () => {
  const r = compareImages(img(10, 10), img(10, 12));
  assert.equal(r.match, false);
  assert.equal(r.sizeMismatch, true);
  assert.match(r.reason, /基準 10x12.*実際 10x10/);
  assert.equal(r.diff, undefined);
  const actual = img(4, 4, (x, y) => (x === 1 && y === 2 ? [0, 255, 0, 255] : [10, 20, 30, 255]));
  const d = compareImages(actual, img(4, 4)).diff;
  const at = (x, y) => Array.from(d.data.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
  assert.deepEqual(at(1, 2), [255, 0, 0, 255]);
  assert.deepEqual(at(0, 0), [10, 20, 30, 255]);
});

// ---- shot --compare の本体（撮ったあとの処理）を、PNG ファイルで確かめる

const compareDir = path.join(root, 'cmp');
const opts = (extra = {}) => readCompareOptions({ compare: path.join(compareDir, 'base.png'), ...extra });
const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };

test('shot --compare: 基準が無いと BASELINE_MISSING（hint は --update）。--update で作り、次は一致する', () => {
  fs.mkdirSync(compareDir, { recursive: true });
  const actual = path.join(compareDir, 'actual.png');
  fs.writeFileSync(actual, encodePng(img(8, 8)));
  const e = err(() => finishCompare(opts(), actual));
  assert.equal(e.code, 'BASELINE_MISSING');
  assert.equal(e.exit, 1);
  assert.match(e.hint, /--update/);
  const u = finishCompare(opts({ update: true }), actual);
  assert.deepEqual([u.data.updated, u.data.created], [true, true]);
  assert.ok(fs.existsSync(path.join(compareDir, 'base.png')));
  const ok = finishCompare(opts(), actual);
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.diffPixels, 0);
  // 既にある基準を --update すると、更新になる
  fs.writeFileSync(actual, encodePng(img(8, 8, () => [200, 0, 0, 255])));
  const u2 = finishCompare(opts({ update: true }), actual);
  assert.deepEqual([u2.data.updated, u2.data.created], [true, false]);
  assert.equal(finishCompare(opts(), actual).data.ok, true);
});

test('shot --compare: 不一致は SHOT_MISMATCH（割合と最大の差）。--diff-out に差分画像を書く。マスクと許容で一致にできる', () => {
  const actual = path.join(compareDir, 'actual2.png');
  const base = path.join(compareDir, 'base.png');
  fs.writeFileSync(base, encodePng(img(10, 10)));
  fs.writeFileSync(actual, encodePng(img(10, 10, (x, y) => (x < 5 && y < 2 ? [255, 255, 255, 255] : [10, 20, 30, 255]))));
  const diffOut = path.join(compareDir, 'sub', 'diff.png');
  const e = err(() => finishCompare(opts({ 'diff-out': diffOut }), actual));
  assert.equal(e.code, 'SHOT_MISMATCH');
  assert.equal(e.exit, 1);
  assert.match(e.message, /10 \/ 100/);
  assert.match(e.message, /10\.00%/);
  assert.match(e.message, /最大の差: 245\/255/);
  const d = decodePng(fs.readFileSync(diffOut));
  assert.deepEqual(Array.from(d.data.subarray(0, 4)), [255, 0, 0, 255]);
  assert.deepEqual(Array.from(d.data.subarray(9 * 40, 9 * 40 + 4)), [10, 20, 30, 255]);
  assert.equal(finishCompare(opts({ mask: ['0,0,5,2'] }), actual).data.ok, true);
  assert.equal(finishCompare(opts({ tolerance: '0.1' }), actual).data.ok, true);
  assert.equal(err(() => finishCompare(opts({ tolerance: '0.09' }), actual)).code, 'SHOT_MISMATCH');
  assert.equal(finishCompare(opts({ 'pixel-tolerance': '250' }), actual).data.ok, true);
});

test('shot --compare: 大きさが違えば SHOT_MISMATCH（大きさを理由に）。壊れた基準は BASELINE_INVALID（USAGE ではない）', () => {
  const actual = path.join(compareDir, 'actual3.png');
  const base = path.join(compareDir, 'base.png');
  fs.writeFileSync(actual, encodePng(img(10, 10)));
  fs.writeFileSync(base, encodePng(img(12, 10)));
  const e = err(() => finishCompare(opts(), actual));
  assert.equal(e.code, 'SHOT_MISMATCH');
  assert.match(e.message, /大きさが違います/);
  fs.writeFileSync(base, 'これは PNG ではありません');
  const bad = err(() => finishCompare(opts(), actual));
  assert.equal(bad.code, 'BASELINE_INVALID');
  assert.equal(bad.exit, 1);
  assert.match(bad.hint, /--update/);
  fs.writeFileSync(base, encodePng(img(10, 10)).subarray(0, 40));
  assert.equal(err(() => finishCompare(opts(), actual)).code, 'BASELINE_INVALID');
  fs.rmSync(base);
  fs.mkdirSync(base); // ディレクトリが基準
  assert.equal(err(() => finishCompare(opts(), actual)).code, 'BASELINE_INVALID');
  fs.rmdirSync(base);
});

test('shot --compare: フラグの誤りは、撮る前に exit 2（セッションが無くても）', () => {
  for (const args of [['--tolerance', '0.1'], ['--update'], ['--mask', '0,0,1,1'], ['--diff-out', 'd.png'], ['--pixel-tolerance', '3']]) {
    const r = godra(['shot', ...args]);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, /--compare と一緒に/);
  }
  assert.equal(godra(['shot', '--compare', 'b.png', '--tolerance', '2']).code, 2);
  assert.equal(godra(['shot', '--compare', 'b.png', '--tolerance', 'abc']).code, 2);
  assert.equal(godra(['shot', '--compare', 'b.png', '--pixel-tolerance', '300']).code, 2);
  assert.equal(godra(['shot', '--compare', 'b.png', '--mask', '1,2,3']).code, 2);
  assert.equal(godra(['shot', '--compare', 'b.png', '--update', '--diff-out', 'd.png']).code, 2);
  assert.match(godra(['shot', '--help']).out, /--compare/);
});

test('shot --compare: headless のセッションでは、比べる前に WRONG_MODE（exit 4）', () => {
  assert.equal(godra(['start']).code, 0);
  const r = godra(['shot', '--compare', path.join(compareDir, 'nope.png')]);
  assert.equal(r.code, 4);
  assert.match(r.err, /WRONG_MODE/);
});

// ---------------------------------------------------------------- expect（実 Godot、headless）

test('expect: 真なら exit 0、偽なら exit 1（ASSERT_FAILED。式と評価値と --message を出す）', () => {
  assert.equal(godra(['start']).code, 0);
  const ok = godra(['expect', `${M}.hp == 3`]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /^OK: /);
  const no = godra(['expect', `${M}.hp == 4`, '--message', 'HP が 4 のはず']);
  assert.equal(no.code, 1);
  assert.match(no.err, /ASSERT_FAILED/);
  assert.match(no.err, /表明に失敗しました: get_tree\(\)\.current_scene\.hp == 4/);
  assert.match(no.err, /式の評価値: false/);
  assert.match(no.err, /メッセージ: HP が 4 のはず/);
  // 真偽以外の値も、GDScript の bool() で見る（null・0・空文字は偽）
  assert.equal(godra(['expect', `${M}.hp`]).code, 0);
  assert.equal(godra(['expect', '0']).code, 1);
  assert.equal(godra(['expect', 'null']).code, 1);
  // --json の結果
  const j = JSON.parse(godra(['expect', `${M}.title == "Hello"`, '--json']).out);
  assert.equal(j.ok, true);
  assert.equal(j.result.ok, true);
  assert.equal(j.result.value, true);
  const jf = JSON.parse(godra(['expect', 'false', '--json']).err);
  assert.equal(jf.ok, false);
  assert.equal(jf.error.code, 'ASSERT_FAILED');
});

test('expect: 文法エラーは COMPILE_ERROR（exit 1、行番号つき）。実行時のエラーは RUNTIME_ERROR', () => {
  assert.equal(godra(['start']).code, 0);
  const c = godra(['expect', 'hp ==== 4']);
  assert.equal(c.code, 1);
  assert.match(c.err, /COMPILE_ERROR/);
  assert.match(c.err, /1 行目/);
  const r = godra(['expect', 'get_tree().root.get_node("Nope").x']);
  assert.equal(r.code, 1);
  assert.match(r.err, /RUNTIME_ERROR/);
});

test('expect: 使い方の誤りは exit 2（式が無い、ノード検査のフラグだけ、検査が 0 個や 2 個）', () => {
  assert.equal(godra(['expect']).code, 2);
  assert.equal(godra(['expect', 'true', '--exists']).code, 2);
  assert.equal(godra(['expect', 'node', '/root/Main']).code, 2);
  assert.equal(godra(['expect', 'node', '/root/Main', '--exists', '--visible']).code, 2);
  assert.equal(godra(['expect', 'node', '/root/Main', '--prop', 'hp']).code, 2);
  assert.equal(godra(['expect', 'node', '/root/Main', '--count', '2']).code, 2);
  assert.equal(godra(['expect', 'node', 'Main', '--exists']).code, 2, 'パスは / から');
  assert.equal(godra(['expect', 'true', '--timeout', 'abc']).code, 2);
  assert.equal(godra(['expect', 'true', '--frames', '0']).code, 2);
  assert.match(godra(['expect', '--help']).out, /expect node/);
});

test('expect: --timeout / --frames で、満たされるまで待つ。満たされなければ ASSERT_FAILED（実時間）', () => {
  assert.equal(godra(['start']).code, 0);
  const t0 = ticks();
  // 満たされるまで待つ（ゲームは動いているので、ticks が増える）
  const ok = godra(['expect', `${M}.ticks > ${t0 + 200}`, '--timeout', '10s']);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(godra(['expect', `${M}.ticks > ${t0 + 400}`, '--frames', '3000']).code, 0);
  // 満たされない: --timeout
  const t = Date.now();
  const no = godra(['expect', `${M}.ticks < 0`, '--timeout', '600ms']);
  assert.equal(no.code, 1);
  assert.match(no.err, /ASSERT_FAILED/);
  assert.match(no.err, /上限（600ms）まで待ちましたが、満たされませんでした/);
  assert.ok(Date.now() - t >= 600, '期限まで待った');
  // 満たされない: --frames
  const nf = godra(['expect', `${M}.ticks < 0`, '--frames', '20']);
  assert.equal(nf.code, 1);
  assert.match(nf.err, /20 フレーム/);
  // 待っている間のエラー（ノードがまだ無い）は、最後の評価エラーとして残る
  const late = godra(['expect', 'get_tree().root.get_node("Nope").x', '--timeout', '300ms']);
  assert.equal(late.code, 1);
  assert.match(late.err, /最後の評価エラー/);
  assert.match(godra(['expect', 'hp ==== 4', '--timeout', '1s']).err, /COMPILE_ERROR/, '文法エラーは待たずに返す');
});

test('expect: 凍結中は step で 1 フレームずつ進めて見る（--frames の分だけ進み、成立した時点で止まる）', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  assert.equal(ticks(), 0);
  // Late は ticks==20 のフレームで現れる。凍結中は、まだ無い
  assert.equal(godra(['expect', 'node', '/root/Main/Late', '--exists']).code, 1);
  assert.equal(godra(['expect', 'node', '/root/Main/Late', '--missing']).code, 0);
  assert.equal(ticks(), 0, '待たない expect は、時間を進めない');
  const late = godra(['expect', 'node', '/root/Main/Late', '--text', 'arrived', '--frames', '100']);
  assert.equal(late.code, 0, late.err);
  assert.match(late.out, /凍結中なので \d+ フレーム進めました/);
  const t1 = ticks();
  assert.ok(t1 >= 20 && t1 <= 21, `Late が現れたところで止まる（ticks=${t1}）`);
  assert.match(godra(['state', '/', '--depth', '0']).out, /frozen/, '凍結のまま');
  // 式: 10 フレーム進めば成立
  const ok = godra(['expect', `${M}.ticks >= ${t1 + 10}`, '--frames', '30']);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /凍結中なので 10 フレーム進めました/);
  assert.equal(ticks(), t1 + 10, '成立した 10 フレーム目で止まる');
  // 満たされないときは、上限のフレーム数だけ進める
  const no = godra(['expect', `${M}.ticks < 0`, '--frames', '7']);
  assert.equal(no.code, 1);
  assert.match(no.err, /凍結中なので 7 フレーム進めました/);
  assert.equal(ticks(), t1 + 17);
  // --timeout は、凍結中はゲームの時間（60fps なら 100ms = 6 フレーム）で進める
  const nt = godra(['expect', `${M}.ticks < 0`, '--timeout', '100ms']);
  assert.equal(nt.code, 1);
  assert.equal(ticks(), t1 + 23);
  // 待っている途中の評価エラーでは、step は止まらずに最後まで進む
  const er = godra(['expect', 'get_tree().root.get_node("Nope").x', '--frames', '5']);
  assert.equal(er.code, 1);
  assert.match(er.err, /最後の評価エラー/);
  assert.equal(ticks(), t1 + 28);
});

test('expect: --no-exec のセッションでは、式の expect を拒否（EXEC_DISABLED、exit 4）。expect node は使える', () => {
  const logBefore = execLog().length;
  assert.equal(godra(['start', '--no-exec']).code, 0);
  const r = godra(['expect', 'true']);
  assert.equal(r.code, 4);
  assert.match(r.err, /EXEC_DISABLED/);
  assert.equal(godra(['expect', 'true', '--timeout', '1s']).code, 4);
  assert.equal(godra(['expect', 'node', '/root/Main', '--exists']).code, 0);
  assert.equal(godra(['expect', 'node', '/root/Main', '--prop', 'hp', '--eq', '3']).code, 0);
  assert.doesNotMatch(execLog().slice(logBefore), /expect/, '拒否されたものは exec.log に残らない（実行していない）');
});

test('expect: 式の expect は exec.log に記録される。expect node は記録しない（式を評価しないため）', () => {
  assert.equal(godra(['start']).code, 0);
  const logBefore = execLog().length;
  godra(['expect', `${M}.hp == 3`]);
  godra(['expect', 'node', '/root/Main', '--exists']);
  const log = execLog().slice(logBefore);
  assert.match(log, /expect .*hp == 3/);
  assert.doesNotMatch(log, /expect_node/);
});

test('expect node: --exists / --missing / --visible / --hidden', () => {
  assert.equal(godra(['start']).code, 0);
  const n = (...a) => godra(['expect', 'node', ...a]);
  assert.equal(n('/root/Main/Title', '--exists').code, 0);
  assert.equal(n('/root/Main/Title', '--missing').code, 1);
  assert.equal(n('/root/Main/Nope', '--missing').code, 0);
  const ne = n('/root/Main/Nope', '--exists');
  assert.equal(ne.code, 1);
  assert.match(ne.err, /ASSERT_FAILED/);
  assert.match(ne.err, /ノードが見つかりません: \/root\/Main\/Nope/);
  assert.equal(n('/root/Main/Shown', '--visible').code, 0);
  assert.equal(n('/root/Main/Shown', '--hidden').code, 1);
  assert.equal(n('/root/Main/Hid', '--hidden').code, 0);
  const hv = n('/root/Main/Hid', '--visible');
  assert.equal(hv.code, 1);
  assert.match(hv.err, /自分の visible=false/);
  // 自分は visible でも、親が隠れていれば表示されていない
  const pc = n('/root/Main/Panel/Child', '--visible');
  assert.equal(pc.code, 1);
  assert.match(pc.err, /自分の visible=true、親を含めた表示=false/);
  assert.equal(n('/root/Main/Panel/Child', '--hidden').code, 0);
  // 表示の概念が無いノード（Node）
  assert.match(n('/root/Main', '--visible').err, /表示 \/ 非表示の概念がありません/);
  assert.equal(n('/root/Main/Nope', '--visible').code, 1);
});

test('expect node: --prop --eq（数値・真偽・文字列・Vector2・入れ子のプロパティ・--approx）', () => {
  assert.equal(godra(['start']).code, 0);
  const n = (...a) => godra(['expect', 'node', ...a]);
  assert.equal(n('/root/Main', '--prop', 'hp', '--eq', '3').code, 0);
  const bad = n('/root/Main', '--prop', 'hp', '--eq', '4');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /\/root\/Main の hp は 3 でした（期待: 4）/);
  assert.equal(n('/root/Main', '--prop', 'speed', '--eq', '1.5').code, 0);
  assert.equal(n('/root/Main', '--prop', 'speed', '--eq', '1.6').code, 1);
  assert.equal(n('/root/Main', '--prop', 'speed', '--eq', '1.6', '--approx', '0.2').code, 0);
  assert.equal(n('/root/Main', '--prop', 'title', '--eq', 'Hello').code, 0);
  assert.equal(n('/root/Main', '--prop', 'title', '--eq', 'hello').code, 1);
  assert.equal(n('/root/Main/Hid', '--prop', 'visible', '--eq', 'false').code, 0);
  assert.equal(n('/root/Main/Hid', '--prop', 'visible', '--eq', 'true').code, 1);
  assert.equal(n('/root/Main/Player', '--prop', 'position', '--eq', '10,20').code, 0);
  assert.equal(n('/root/Main/Player', '--prop', 'position', '--eq', '[10, 20]').code, 0);
  assert.equal(n('/root/Main/Player', '--prop', 'position', '--eq', '10,21').code, 1);
  assert.equal(n('/root/Main/Player', '--prop', 'position:x', '--eq', '10').code, 0);
  assert.equal(n('/root/Main/Player', '--prop', 'position', '--eq=-1,-1').code, 1);
  const nop = n('/root/Main/Player', '--prop', 'nonexist', '--eq', '1');
  assert.equal(nop.code, 1);
  assert.match(nop.err, /プロパティ nonexist がありません/);
  assert.equal(n('/root/Main/Nope', '--prop', 'hp', '--eq', '1').code, 1);
});

test('expect node: --text と --count --group（<path> の下だけ数える。path 省略は /root）', () => {
  assert.equal(godra(['start']).code, 0);
  const n = (...a) => godra(['expect', 'node', ...a]);
  assert.equal(n('/root/Main/Title', '--text', 'Hello').code, 0);
  const bad = n('/root/Main/Title', '--text', 'World');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /text は "Hello" でした（期待: "World"）/);
  assert.match(n('/root/Main/Player', '--text', 'x').err, /text がありません/);
  assert.equal(n('--group', 'enemies', '--count', '3').code, 0);
  assert.equal(n('/root', '--group', 'enemies', '--count', '3').code, 0);
  const c2 = n('--group', 'enemies', '--count', '2');
  assert.equal(c2.code, 1);
  assert.match(c2.err, /グループ enemies のノードは 3 個でした（期待: 2 個/);
  assert.equal(n('/root/Main/Box', '--group', 'enemies', '--count', '1').code, 0);
  assert.equal(n('--group', 'nogroup', '--count', '0').code, 0);
  assert.equal(n('/root/Main/Nope', '--group', 'enemies', '--count', '0').code, 1);
});

test('expect node: --timeout で、ノードが現れるのを待つ（実時間）。現れなければ、実際の値つきで失敗', () => {
  assert.equal(godra(['start']).code, 0);
  // Late は起動後 20 フレームで現れる
  assert.equal(godra(['expect', 'node', '/root/Main/Late', '--text', 'arrived', '--timeout', '10s']).code, 0);
  const no = godra(['expect', 'node', '/root/Main/Late', '--text', 'other', '--timeout', '300ms']);
  assert.equal(no.code, 1);
  assert.match(no.err, /text は "arrived" でした/);
  assert.match(no.err, /上限（300ms）まで待ちましたが/);
  assert.equal(godra(['expect', 'node', '/root/Main/Never', '--exists', '--frames', '5']).code, 1);
});

// ---------------------------------------------------------------- MCP

function mcpClient(extraEnv = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(m.id)?.(m);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++n;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { rpc, call: (name, args) => rpc('tools/call', { name, arguments: { cwd: A, ...args } }).then((m) => m.result), close: () => child.stdin.end() };
}

test('MCP: godra_expect は、code だけが gated（既定では出ない）。node 形式は常に使える。godra_shot に compare / update が増えた', async () => {
  const c = mcpClient();
  try {
    const list = (await c.rpc('tools/list', {})).result.tools;
    const ex = list.find((t) => t.name === 'godra_expect');
    assert.ok(ex, 'godra_expect は一覧に出る');
    assert.ok(!('code' in ex.inputSchema.properties), 'code は既定では出ない');
    assert.ok('node' in ex.inputSchema.properties && 'prop' in ex.inputSchema.properties);
    const shot = list.find((t) => t.name === 'godra_shot');
    for (const k of ['compare', 'tolerance', 'update', 'mask', 'diffOut', 'pixelTolerance']) assert.ok(k in shot.inputSchema.properties, k);
    let r = await c.call('godra_expect', { code: 'true' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /GODRA_MCP_ALLOW_EXEC/);
    assert.ok(!(await c.call('godra_start', {})).isError);
    r = await c.call('godra_expect', { node: '/root/Main', prop: 'hp', eq: '3' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(JSON.parse(r.content[0].text).ok, true);
    r = await c.call('godra_expect', { node: '/root/Main/Title', text: 'nope' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /ASSERT_FAILED/);
    r = await c.call('godra_expect', { group: 'enemies', count: 3 });
    assert.ok(!r.isError, JSON.stringify(r));
    r = await c.call('godra_expect', { node: '/root/Main/Nope', exists: true, timeout: '300ms' });
    assert.equal(r.isError, true);
    await c.call('godra_stop', {});
  } finally {
    c.close();
    godra(['stop']);
  }
});

test('MCP: GODRA_MCP_ALLOW_EXEC=1 なら、godra_expect の code が使える', async () => {
  const c = mcpClient({ GODRA_MCP_ALLOW_EXEC: '1' });
  try {
    const ex = (await c.rpc('tools/list', {})).result.tools.find((t) => t.name === 'godra_expect');
    assert.ok('code' in ex.inputSchema.properties);
    assert.ok(!(await c.call('godra_start', {})).isError);
    let r = await c.call('godra_expect', { code: `${M}.hp == 3` });
    assert.ok(!r.isError, JSON.stringify(r));
    r = await c.call('godra_expect', { code: `${M}.hp == 9`, message: 'だめ' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /ASSERT_FAILED/);
    assert.match(r.content[0].text, /だめ/);
    await c.call('godra_stop', {});
  } finally {
    c.close();
    godra(['stop']);
  }
});
