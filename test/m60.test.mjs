// M60: shot の inline（ファイルに保存せず base64 で返す）・format（png / jpeg）・quality・view・drawn・frozen
// ・Godot なし: supervisor の shot が、inline の引数をそのままブリッジへ渡す（path なし）／remote と headless は WRONG_MODE
// ・headless の実 Godot: inline でも WRONG_MODE（画像は撮れない）
// ・窓つきの実 Godot（GODRA_SKIP_GUI=1 で飛ばす。2 本だけ）: JPEG / PNG の中身・大きさ・view・quality の丸め・drawn / frozen・今までの shot（path 保存）が変わらないこと・失敗の応答に絶対パスが入らないこと
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate, scaled } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/shot-inline');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m60-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k]; // 親の GODRA_* を持ち込まない
process.env.GODRA_HOME = state; // src/ を直接 import しても、同じ場所を使う
const { ctlRequest } = await import('../src/core/ctl.js');
const { createCommands } = await import('../src/supervisor/ctl-handlers.js');
const { decodePng } = await import('../src/core/png.js');

const skipGui = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;
const godra = (args, cwd) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const mkProject = (name) => {
  const dir = path.join(root, name);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  return dir;
};
const sockOf = (startOut) => {
  const id = JSON.parse(startOut).result.id;
  return JSON.parse(fs.readFileSync(path.join(state, 'sessions', id, 'session.json'), 'utf8')).sock;
};
// 失敗を、{code, message, hint} で受ける
const failure = (p) => p.then(() => assert.fail('失敗するはずが成功した'), (e) => e);

before(() => { fs.mkdirSync(state, { recursive: true }); });
after(() => {
  for (const d of ['gui', 'headless']) { const dir = path.join(root, d); if (fs.existsSync(dir)) godra(['stop', '--all', '--force'], dir); }
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- 画像のバイト列の確認（デコーダは持たないので、JPEG は先頭・末尾・SOF の大きさで確かめる）
const jpegDims = (buf) => {
  for (let i = 2; i + 9 < buf.length;) {
    assert.equal(buf[i], 0xff, `JPEG のマーカーが壊れています（${i}）`);
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { precision: buf[i + 4], height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), components: buf[i + 9] };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return assert.fail('JPEG に SOF が見つかりません');
};
const isJpeg = (buf) => buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const b64 = (s) => {
  assert.equal(typeof s, 'string');
  assert.match(s, /^[A-Za-z0-9+/]+=*$/, 'base64 だけで、改行も入っていません');
  return Buffer.from(s, 'base64');
};

// ---------------------------------------------------------------- Godot なし
test('supervisor の shot: inline の引数は、path なしでそのままブリッジへ渡る。remote と headless は WRONG_MODE', async () => {
  const sent = [];
  const mkCtx = (extra = {}) => {
    const ctx = {
      p: { gui: true, id: 'x', hangAfterMs: 0 }, remote: false, pending: new Map(), nextId: 1, hangPromise: null, bridge: null, lastCmd: null,
      ...extra,
    };
    ctx.bridge = {
      readyState: 1,
      send(m) { // ブリッジの代わり: 受け取った要求を、そのまま返す
        const req = JSON.parse(m);
        sent.push(req);
        const { resolve, timer } = ctx.pending.get(req.id);
        clearTimeout(timer);
        ctx.pending.delete(req.id);
        resolve({ echo: req });
      },
    };
    return ctx;
  };
  const args = { inline: true, format: 'jpeg', quality: 0.7, maxWidth: 320, node: '/root/Main/Box' };
  const local = createCommands(mkCtx())('shot');
  const r = await local({ ...args, timeoutMs: 5000 }, { noExec: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cmd, 'shot');
  assert.deepEqual(sent[0].args, args, 'inline / format / quality / maxWidth / node を落とさず、timeoutMs だけを外して渡す。path は要らない');
  assert.deepEqual(r.echo.args, args);
  // 今までの形（path 保存）も、そのまま
  await local({ path: '/tmp/x.png', maxWidth: 0 }, { noExec: false });
  assert.deepEqual(sent[1].args, { path: '/tmp/x.png', maxWidth: 0 });
  // headless（p.gui でない）: 撮れない。ブリッジへは送らない
  const n = sent.length;
  const hl = createCommands(mkCtx({ p: { gui: false, id: 'x' } }))('shot');
  const e1 = await failure(hl(args, { noExec: false }));
  assert.equal(e1.code, 'WRONG_MODE');
  assert.equal(e1.exit, 4);
  // remote（egg serve 自身）: 今までどおり WRONG_MODE
  const rm = createCommands(mkCtx({ remote: true }))('shot');
  const e2 = await failure(rm(args, { noExec: false }));
  assert.equal(e2.code, 'WRONG_MODE');
  assert.equal(sent.length, n, '拒否したものは、ブリッジへ送らない');
});

// ---------------------------------------------------------------- headless の実 Godot
test('headless のセッションでは、inline の shot も WRONG_MODE（今の shot と同じ）', async () => {
  const dir = mkProject('headless');
  const st = godra(['start', '--json'], dir);
  assert.equal(st.code, 0, st.err);
  const sock = sockOf(st.out);
  for (const a of [{ inline: true, format: 'jpeg', maxWidth: 320 }, { inline: true }, { path: path.join(root, 'no.png'), maxWidth: 0 }]) {
    const e = await failure(ctlRequest(sock, 'shot', a, scaled(15_000)));
    assert.equal(e.code, 'WRONG_MODE', JSON.stringify(a));
    assert.equal(e.exit, 4);
    assert.ok(!e.message.includes(root) && !(e.hint ?? '').includes(root), '失敗の応答に、一時フォルダの絶対パスを入れない');
  }
  assert.ok(!fs.existsSync(path.join(root, 'no.png')));
  godra(['stop', '--all', '--force'], dir);
});

// ---------------------------------------------------------------- 窓つきの実 Godot（1 つのセッションを 2 本のテストで使う）
let gui = null;
async function guiSession() {
  if (gui) return gui;
  const dir = mkProject('gui');
  // 960x720 の窓、基準の大きさ 640x480（stretch=canvas_items）: 画像は 960x720、view は 640x480 になる
  const st = godra(['start', '--gui', '--resolution', '960x720', '--json'], dir);
  assert.equal(st.code, 0, st.err);
  const sock = sockOf(st.out);
  gui = { dir, sock, shot: (a) => ctlRequest(sock, 'shot', a, scaled(20_000)) };
  return gui;
}

test('inline: JPEG と PNG の中身・大きさ・view（縮小しても変わらない・node で変わる）・quality の丸め・失敗の応答', { skip: skipGui }, async () => {
  const g = await guiSession();

  // (a) JPEG
  const j = await g.shot({ inline: true, format: 'jpeg', quality: 0.7, maxWidth: 320 });
  assert.deepEqual(Object.keys(j).sort(), ['data', 'drawn', 'format', 'frozen', 'height', 'view', 'width']);
  assert.equal(j.format, 'jpeg');
  const jb = b64(j.data);
  assert.ok(isJpeg(jb), 'JPEG の先頭は FF D8、最後は FF D9');
  assert.deepEqual([j.width, j.height], [320, 240], 'maxWidth に収まる（縦横比は保つ）');
  assert.deepEqual(jpegDims(jb), { precision: 8, height: 240, width: 320, components: 3 }, '中身の大きさと、返した width / height が合う。アルファは無い（3 成分）');

  // (b) PNG（format の既定）。maxWidth なしは縮めない（inline の上限 1920 の内側）
  const p = await g.shot({ inline: true });
  assert.equal(p.format, 'png');
  const pb = b64(p.data);
  assert.ok(pb.subarray(0, 8).equals(PNG_SIG), 'PNG のシグネチャ');
  const img = decodePng(pb);
  assert.deepEqual([img.width, img.height], [960, 720]);
  assert.deepEqual([p.width, p.height], [960, 720]);
  // 色: 左上の赤い箱（基準の 20..120 x 30..80 → 画像の 30..180 x 45..120）と、緑（基準の 300..600 x 200..440）
  const px = (x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];
  assert.deepEqual(px(100, 80), [255, 0, 0]);
  assert.deepEqual(px(700, 500), [0, 204, 51]);

  // (c) view は、縮小前の座標系（godra input の既定 = 画面座標 640x480）。縮小しても変わらない
  assert.deepEqual(p.view, { x: 0, y: 0, width: 640, height: 480 });
  assert.deepEqual(j.view, p.view, '縮小しても view は変わらない');
  const half = await g.shot({ inline: true, maxWidth: 480 });
  assert.deepEqual([half.width, half.height], [480, 360]);
  assert.deepEqual(half.view, p.view);
  const wide = await g.shot({ inline: true, maxWidth: 5000 });
  assert.deepEqual([wide.width, wide.height], [960, 720], '拡大はしない');
  // node 指定: その Control の範囲（画面座標）。画像は切り出した大きさ
  const box = await g.shot({ inline: true, node: '/root/Main/Box' });
  assert.deepEqual(box.view, { x: 20, y: 30, width: 100, height: 50 });
  assert.deepEqual([box.width, box.height], [150, 75], '画像は 1.5 倍（窓 960 / 基準 640）');
  const boxImg = decodePng(b64(box.data));
  assert.deepEqual([...boxImg.data.subarray(0, 3)], [255, 0, 0]);
  const boxSmall = await g.shot({ inline: true, node: '/root/Main/Box', format: 'jpeg', maxWidth: 75 });
  assert.deepEqual([boxSmall.width, boxSmall.height], [75, 38]);
  assert.deepEqual(boxSmall.view, box.view, 'node でも、縮小しても view は変わらない');
  assert.deepEqual(jpegDims(b64(boxSmall.data)), { precision: 8, height: 38, width: 75, components: 3 });
  const green = await g.shot({ inline: true, node: '/root/Main/Green', maxWidth: 100 });
  assert.deepEqual(green.view, { x: 300, y: 200, width: 300, height: 240 });

  // quality: 0.3〜0.95 に丸める（範囲外は端と同じ結果）。既定は 0.7
  const q = async (quality) => (await g.shot({ inline: true, format: 'jpeg', maxWidth: 480, ...(quality === undefined ? {} : { quality }) })).data;
  const [qLow, qMin, qHigh, qMax, qDef, q7, qStr] = [await q(0.01), await q(0.3), await q(5), await q(0.95), await q(), await q(0.7), await q('high')];
  assert.equal(qLow, qMin, '0.3 未満は 0.3');
  assert.equal(qHigh, qMax, '0.95 超は 0.95');
  assert.equal(qDef, q7, '既定は 0.7');
  assert.equal(qStr, q7, '数でない quality は既定');
  assert.notEqual(qMin, qMax);
  assert.ok(b64(qMin).length < b64(qMax).length, 'quality が高いほど大きい');
  // PNG には quality を使わない
  const pq = await g.shot({ inline: true, maxWidth: 200, quality: 0.3 });
  assert.equal(pq.data, (await g.shot({ inline: true, maxWidth: 200 })).data);

  // (g) 失敗の応答に、絶対パス（一時フォルダ・プロジェクト）を入れない。inline でも path を渡されたら、保存しない
  const leak = path.join(root, 'leak.png');
  for (const [a, code] of [
    [{ inline: true, node: '/root/Main/Nope' }, 'NODE_NOT_FOUND'],
    [{ inline: true, node: '/root/Main/Plain' }, 'NODE_NOT_SUPPORTED'],
    [{ inline: true, format: 'gif', path: leak }, 'BAD_ARGS'],
  ]) {
    const e = await failure(g.shot(a));
    assert.equal(e.code, code, JSON.stringify(a));
    const text = `${e.message} ${e.hint ?? ''}`;
    assert.ok(!text.includes(root) && !text.includes(g.dir) && !text.includes(state), `絶対パスが入っています: ${text}`);
  }
  // node / path が null（文字列でない）: 指定なしとして扱う（str(null) の "<null>" というパスを探したり、"<null>" というファイルに保存したりしない）
  const nullNode = await g.shot({ inline: true, node: null, maxWidth: 100 });
  assert.deepEqual([nullNode.width, nullNode.view], [100, { x: 0, y: 0, width: 640, height: 480 }], 'node: null は全画面');
  const nullPath = await failure(g.shot({ path: null }));
  assert.equal(nullPath.code, 'BAD_ARGS', 'path が文字列でない保存は、BAD_ARGS');
  assert.ok(!fs.existsSync(path.join(g.dir, '<null>')) && !fs.existsSync('<null>'), '"<null>" というファイルを作らない');
  const ok = await g.shot({ inline: true, maxWidth: 100, path: leak });
  assert.equal(ok.format, 'png');
  assert.ok(!fs.existsSync(leak), 'inline のときは、path があっても保存しない');
  const shotsDir = (id) => path.join(state, 'sessions', id, 'shots');
  const saved = fs.readdirSync(path.join(state, 'sessions')).flatMap((id) => (fs.existsSync(shotsDir(id)) ? fs.readdirSync(shotsDir(id)) : []));
  assert.deepEqual(saved, [], 'セッションの shots/ にも、何も保存しない');
});

test('inline: drawn はフレームごとに増え、frozen は freeze / thaw に従う。inline なしの shot（path に保存）は今までと同じ', { skip: skipGui }, async () => {
  const g = await guiSession();
  const call = (cmd, a = {}) => ctlRequest(g.sock, cmd, a, scaled(15_000));

  // (d) drawn は、撮るたびに増える。frozen はツリーが止まっているか
  assert.equal((await g.shot({ inline: true, maxWidth: 100 })).frozen, false);
  const d1 = await g.shot({ inline: true, maxWidth: 100 });
  const d2 = await g.shot({ inline: true, maxWidth: 100 });
  assert.ok(Number.isInteger(d1.drawn) && d1.drawn > 0, `drawn は整数: ${d1.drawn}`);
  assert.ok(d2.drawn > d1.drawn, `drawn が増える: ${d1.drawn} → ${d2.drawn}`);
  assert.equal(d2.frozen, false);
  assert.deepEqual(await call('freeze'), { frozen: true });
  const f1 = await g.shot({ inline: true, maxWidth: 100 });
  const f2 = await g.shot({ inline: true, format: 'jpeg', maxWidth: 100 });
  assert.equal(f1.frozen, true);
  assert.equal(f2.frozen, true);
  assert.ok(f2.drawn > f1.drawn, `凍結中も、描画は進むので drawn は増える: ${f1.drawn} → ${f2.drawn}`);
  assert.deepEqual(await call('thaw'), { frozen: false });
  assert.equal((await g.shot({ inline: true, maxWidth: 100 })).frozen, false);

  // (e) inline なし: 今と同じ。{path, width, height} だけ。PNG を path に保存する
  const out = path.join(root, 'legacy.png');
  const r = await g.shot({ path: out, maxWidth: 0 });
  assert.deepEqual(Object.keys(r).sort(), ['height', 'path', 'width']);
  assert.deepEqual(r, { path: out, width: 960, height: 720 });
  const saved = fs.readFileSync(out);
  assert.ok(saved.subarray(0, 8).equals(PNG_SIG));
  assert.deepEqual([decodePng(saved).width, decodePng(saved).height], [960, 720]);
  const rs = await g.shot({ path: path.join(root, 'small.png'), maxWidth: 480, node: '/root/Main/Box' });
  assert.deepEqual(rs, { path: path.join(root, 'small.png'), width: 150, height: 75 });
  assert.equal((await g.shot({ path: path.join(root, 'small2.png'), maxWidth: 100 })).width, 100);
  // inline: false は、inline なしと同じ
  const r2 = await g.shot({ inline: false, path: path.join(root, 'legacy2.png'), maxWidth: 0 });
  assert.deepEqual(Object.keys(r2).sort(), ['height', 'path', 'width']);
  // 今までの CLI（godra shot）も同じ。PNG のパスを 1 行で出す
  const cli = godra(['shot', '-o', path.join(root, 'cli.png'), '--max-width', '480'], g.dir);
  assert.equal(cli.code, 0, cli.err);
  assert.equal(cli.out, path.join(root, 'cli.png'));
  assert.equal(decodePng(fs.readFileSync(cli.out)).width, 480);
  // inline でなくても format:"jpeg" なら JPEG で保存してよい（応答の形は同じ）
  const jp = await g.shot({ path: path.join(root, 'save.jpg'), format: 'jpeg', quality: 0.5, maxWidth: 320 });
  assert.deepEqual(Object.keys(jp).sort(), ['height', 'path', 'width']);
  assert.ok(isJpeg(fs.readFileSync(jp.path)));
  assert.deepEqual(jpegDims(fs.readFileSync(jp.path)), { precision: 8, height: 240, width: 320, components: 3 });
});
