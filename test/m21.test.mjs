// M21: 画面まわり（crop / annotate / color / film / matrix / textcheck / demo / store）。GUI が要るものは、最後の 1 本だけ（GODRA_SKIP_GUI=1 で飛ばす）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { encodeGif } from '../src/core/shotkit-gif.js';
import { decodePng } from '../src/core/png.js';
import { splitStep, shotOutput } from '../src/core/shotkit-run.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const skipGui = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;
const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m21-')));
const env = { ...process.env, GODRA_HOME: path.join(root, 'state'), NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, extraEnv = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 400_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const J = (args, extraEnv) => {
  const r = godra([...args, '--json'], extraEnv);
  return { ...r, data: r.code === 0 ? JSON.parse(r.out).result : null, error: r.code !== 0 && r.err ? JSON.parse(r.err.split('\n').pop()).error : null };
};
const ok = (args, extraEnv) => {
  const r = J(args, extraEnv);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.err || r.out}`);
  return r.data;
};
const png = (f) => decodePng(fs.readFileSync(f));
const at = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];

before(() => {
  fs.cpSync(path.resolve('test/fixtures/shotkit'), A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// GIF を復号して、各フレームを合成した RGB の画面にする（テスト用の最小実装）
function decodeGif(buf) {
  assert.equal(buf.toString('latin1', 0, 6), 'GIF89a');
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const n = 1 << ((buf[10] & 7) + 1);
  const palette = buf.subarray(13, 13 + n * 3);
  let p = 13 + n * 3;
  const canvas = new Uint8Array(width * height * 3);
  const frames = [];
  let delay = 0;
  const blocks = () => {
    const parts = [];
    while (buf[p]) { parts.push(buf.subarray(p + 1, p + 1 + buf[p])); p += buf[p] + 1; }
    p++;
    return Buffer.concat(parts);
  };
  while (buf[p] !== 0x3b) {
    if (buf[p] === 0x21) {
      const label = buf[p + 1];
      p += 2;
      if (label === 0xf9) delay = buf.readUInt16LE(p + 2);
      blocks();
      continue;
    }
    assert.equal(buf[p], 0x2c);
    const [x, y, w, h] = [1, 3, 5, 7].map((o) => buf.readUInt16LE(p + o));
    const min = buf[p + 10];
    p += 11;
    const data = blocks();
    const clear = 1 << min;
    let size = min + 1;
    let table = [];
    const reset = () => { table = Array.from({ length: clear + 2 }, (_, i) => [i]); size = min + 1; };
    reset();
    let cur = 0;
    let bits = 0;
    let q = 0;
    let prev = null;
    const out = [];
    for (;;) {
      while (bits < size) { assert.ok(q < data.length, 'LZW が途中で切れています'); cur |= data[q++] << bits; bits += 8; }
      const code = cur & ((1 << size) - 1);
      cur >>>= size;
      bits -= size;
      if (code === clear) { reset(); prev = null; continue; }
      if (code === clear + 1) break;
      const entry = code < table.length ? table[code] : [...prev, prev[0]];
      assert.ok(code <= table.length, '表に無い符号です');
      for (const v of entry) out.push(v);
      if (prev && table.length < 4096) {
        table.push([...prev, entry[0]]);
        if (table.length === (1 << size) && size < 12) size++;
      }
      prev = entry;
    }
    assert.equal(out.length, w * h);
    for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) canvas.set(palette.subarray(out[yy * w + xx] * 3, out[yy * w + xx] * 3 + 3), ((y + yy) * width + x + xx) * 3);
    frames.push({ delay, rgb: Uint8Array.from(canvas), rect: [x, y, w, h] });
  }
  return { width, height, frames };
}

test('GIF: 書いたものを復号すると元の画素に戻る（LZW の表のリセットを含む）。同じ画面は時間をまとめ、変わった矩形だけを書く', () => {
  const W = 200;
  const H = 150;
  const colors = Array.from({ length: 200 }, (_, i) => [i, (i * 7) % 256, 255 - i]);
  let seed = 1;
  const rnd = () => (seed = (seed * 48271) % 2147483647);
  const noise = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) noise.set([...colors[rnd() % colors.length], 255], i * 4);
  const changed = new Uint8Array(noise);
  for (let y = 10; y < 20; y++) for (let x = 30; x < 50; x++) changed.set([...colors[0], 255], (y * W + x) * 4);
  const images = [noise, noise, changed].map((data) => ({ width: W, height: H, data }));
  const g = encodeGif({ count: 3, load: (i) => images[i], delaysMs: [100, 200, 300] });
  const d = decodeGif(g.buffer);
  assert.deepEqual([d.width, d.height, d.frames.length], [W, H, 2]);
  assert.deepEqual(d.frames.map((f) => f.delay), [30, 30]);
  assert.ok(d.frames[1].rect[2] <= 20 && d.frames[1].rect[3] <= 10, `差分の矩形: ${d.frames[1].rect}`);
  for (const [i, src] of [[0, noise], [1, changed]]) {
    for (let k = 0; k < W * H; k++) for (let c = 0; c < 3; c++) assert.equal(d.frames[i].rgb[k * 3 + c], src[k * 4 + c]);
  }
});

test('シナリオの step の分割と、shot の -o の読み取り', () => {
  assert.deepEqual(splitStep(['step', '12']), { before: null, frames: 12 });
  assert.deepEqual(splitStep(['step']), { before: null, frames: 1 });
  assert.deepEqual(splitStep(['input', 'key', 'Space', '--then-step', '6']), { before: ['input', 'key', 'Space'], frames: 6 });
  assert.deepEqual(splitStep(['input', 'key', 'Space', '--then-step=6f']), { before: ['input', 'key', 'Space'], frames: 6 });
  assert.equal(splitStep(['step', '--ms', '100']).frames, 0);
  assert.equal(splitStep(['expect', 'true']).frames, 0);
  assert.equal(shotOutput(['shot', '-o', 'a.png']), 'a.png');
  assert.equal(shotOutput(['shot', '--o=b.png']), 'b.png');
  assert.equal(shotOutput(['shot']), null);
});

test('headless: textcheck が、切れ・行の欠け・画面外・重なりを見つける。組み合わせを変えても、元に戻る', () => {
  ok(['start', '--frozen']);
  const r = ok(['textcheck']);
  const issues = r.runs[0].issues;
  const has = (kind, node, level) => issues.some((i) => i.kind === kind && i.path === `/root/Main/${node}` && i.level === level);
  assert.ok(has('truncated_width', 'Cut', 'error'));
  assert.ok(has('truncated_lines', 'Lines', 'error'));
  assert.ok(has('offscreen', 'Off', 'error'));
  assert.ok(has('overlap', 'OverA', 'warn'));
  assert.equal(issues.find((i) => i.kind === 'overlap').other, '/root/Main/OverB');
  assert.ok(!issues.some((i) => i.path === '/root/Main/Ok' || i.path === '/root/Main/Btn'), JSON.stringify(issues));
  assert.equal(r.ok, false);

  assert.equal(godra(['textcheck', '--fail-on-issue']).code, 1);
  assert.equal(J(['textcheck', '--fail-on-issue']).error.code, 'TEXT_ISSUES');
  assert.equal(ok(['textcheck', '--within', '/root/Main/Ok', '--fail-on-issue']).ok, true);

  const multi = ok(['textcheck', '--locales', 'ja,en', '--safe-area', '40,0,0,0']);
  assert.deepEqual(multi.runs.map((x) => x.locale), ['ja', 'en']);
  assert.ok(multi.runs[0].issues.some((i) => i.text === 'こんにちは' && i.kind === 'outside_safe_area'));
  assert.equal(godra(['exec', 'TranslationServer.get_locale()']).out, 'en');
  assert.equal(godra(['exec', 'get_tree().root.has_meta("godra_safe_area")']).out, 'false');
});

test('headless: annotate --wireframe は SVG を書く。撮影するコマンドは exit 4、引数の誤りは exit 2', () => {
  const svg = path.join(root, 'w.svg');
  const r = ok(['annotate', '--node', '/root/Main/Btn', '--node', '/root/Main/Dot', '--wireframe', svg]);
  assert.deepEqual(r.nodes.map((n) => n.rect), [[500, 10, 100, 40], [280, 80, 40, 40]]);
  assert.match(fs.readFileSync(svg, 'utf8'), /<rect x="500" y="10" width="100" height="40"/);
  for (const args of [['crop', '/root/Main/Red'], ['annotate'], ['color', '1,1'], ['film', '--frames', '2', '-o', path.join(root, 'f.gif')], ['matrix', '--sizes', '100x100', '-o', path.join(root, 'm')], ['demo', 'demo.scenario.json', '-o', path.join(root, 'd.gif'), '--no-exec']]) {
    const x = J(args);
    // demo は自分で起動しようとして、既に起動中なので失敗する（exit 1）
    assert.equal(x.code, args[0] === 'demo' ? 1 : 4, `${args[0]}: ${x.err}`);
  }
  for (const args of [['matrix', '-o', 'm'], ['matrix', '--sizes', '10x10', '-o', 'm'], ['matrix', '--themes', '/etc/x.tres', '-o', 'm'], ['textcheck', '--locales', '../x'], ['film', '-o', 'x.gif'], ['film', '--frames', '2', '-o', 'x.avi'], ['store', 'demo.scenario.json', '-o', 's']]) {
    assert.equal(godra(args).code, 2, args.join(' '));
  }
  assert.equal(J(['textcheck', '--themes', 'res://nothing.tres']).error.code, 'THEME_NOT_FOUND');
  godra(['stop']);
});

test('MCP: 画面の tool が公開される', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: A, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const line = new Promise((resolve) => {
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(JSON.parse(buf.split('\n')[0])); });
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const names = (await line).result.tools.map((t) => t.name);
  child.stdin.end();
  for (const n of ['godra_crop', 'godra_annotate', 'godra_color', 'godra_film', 'godra_matrix', 'godra_textcheck', 'godra_demo', 'godra_store']) assert.ok(names.includes(n), n);
});

test('--gui: crop / color / annotate / film / matrix / demo / store', { skip: skipGui }, () => {
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  ok(['start', '--gui', '--frozen', '--resolution', '640x360']);
  try {
    const c = ok(['crop', '/root/Main/Red', '-o', path.join(out, 'c.png')]);
    assert.deepEqual([c.x, c.y, c.width, c.height], [10, 10, 100, 50]);
    assert.deepEqual(at(png(c.path), 0, 0), [255, 0, 0]);
    assert.deepEqual(at(png(c.path), 99, 49), [255, 0, 0]);
    assert.equal(ok(['color', '/root/Main/Red']).averageHex, '#ff0000');
    assert.equal(ok(['color', '300,100']).hex, '#00ffff');

    const ann = ok(['annotate', '-o', path.join(out, 'a.png')]);
    assert.ok(ann.nodes.some((n) => n.path === '/root/Main/Btn'));
    assert.notDeepEqual(at(png(ann.path), 500, 30), at(png(c.path), 0, 0)); // 枠が描かれている
    assert.notDeepEqual(at(png(ann.path), 500, 30), [0, 0, 51]);
    assert.equal(godra(['exec', 'get_tree().root.get_children().filter(func(n): return n is CanvasLayer).size()']).out, '0'); // 重ねた描画は残らない

    const gif = ok(['film', '--frames', '4', '--interval', '6f', '-o', path.join(out, 'f.gif')]);
    assert.equal(gif.durationMs, 400);
    const d = decodeGif(fs.readFileSync(gif.path));
    assert.equal(d.frames.length, 4); // 動くノードがあるので、4 枚とも違う
    const seq = ok(['film', '1,2', '-o', path.join(out, 'seq')]);
    assert.equal(seq.files.length, 3);
    const noff = ok(['film', '--frames', '2', '-o', path.join(out, 'n.mp4')], { PATH: '/usr/bin:/bin' });
    assert.equal(noff.format, 'gif');
    assert.match(noff.notice, /ffmpeg/);
    assert.equal(fs.readdirSync(noff.framesDir).length, 2);
    if (spawnSync('ffmpeg', ['-version']).status === 0) {
      const mp4 = ok(['film', '--frames', '3', '-o', path.join(out, 'v.mp4')]);
      assert.equal(fs.readFileSync(mp4.path).toString('latin1', 4, 8), 'ftyp');
    }

    const m = ok(['matrix', '--sizes', '390x844,1600x1200', '--locales', 'ja', '--themes', 'default,res://alt.tres', '--safe-area', '100,0,60,0', '--show-safe-area', '-o', path.join(out, 'm')]);
    assert.deepEqual(m.shots.map((s) => path.basename(s.path)), ['390x844_ja_default.png', '390x844_ja_alt.png', '1600x1200_ja_default.png', '1600x1200_ja_alt.png']);
    for (const s of m.shots) {
      const img = png(s.path);
      assert.deepEqual([img.width, img.height], s.size, s.path);
      assert.equal(s.warning, undefined);
    }
    const tall = png(m.shots[0].path);
    assert.deepEqual(at(tall, 5, 5), [127, 0, 0]); // 黒帯 ＋ セーフエリアの外の赤
    assert.deepEqual(at(tall, 5, 200), [0, 0, 0]); // 黒帯
    assert.ok(fs.existsSync(path.join(out, 'm', 'index.json')));
    // 元に戻る
    const back = ok(['color', '/root/Main/Red']);
    assert.deepEqual([back.width, back.height], [100, 50]);
    assert.equal(godra(['exec', 'TranslationServer.get_locale()']).out, 'en');
    assert.equal(godra(['exec', 'get_tree().root.theme == null']).out, 'true');
  } finally {
    godra(['stop']);
  }

  const demo = ok(['demo', 'demo.scenario.json', '-o', path.join(out, 'demo.gif'), '--no-exec']);
  assert.ok(decodeGif(fs.readFileSync(demo.path)).frames.length >= 4);
  assert.equal(godra(['ps']).out, '(no sessions)');

  const store = ok(['store', 'demo.scenario.json', '--locales', 'ja,en', '--sizes', '390x844', '-o', path.join(out, 'store')]);
  assert.deepEqual(store.shots.map((s) => path.relative(path.join(out, 'store'), s.path)), ['ja/390x844/title.png', 'ja/390x844/title-2.png', 'en/390x844/title.png', 'en/390x844/title-2.png']);
  for (const s of store.shots) assert.deepEqual([png(s.path).width, png(s.path).height], [390, 844]);
  assert.notDeepEqual(png(store.shots[0].path).data, png(store.shots[2].path).data); // 言語で画面が違う
  assert.equal(godra(['ps']).out, '(no sessions)');
  assert.equal(godra(['gui', 'ls']).out, '(GUI は空いています)');
});
