// M3: --gui / shot / GUI の貸出（実際に窓を開く。窓が出せない環境では GODRA_SKIP_GUI=1 で飛ばす）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const skip = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;
const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m3-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1', GODRA_GUI_MIN_EXPECT: '1s' };
const A = path.join(root, 'a');
const B = path.join(root, 'b');
const godra = (args, cwd = A, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 400_000, input });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scenarios = () => JSON.parse(fs.readFileSync(path.join(state, 'scenarios.json'), 'utf8'));

// 最小の PNG デコーダ（8bit、非インターレース）。ピクセルの色を確かめるため
function decodePng(buf) {
  let off = 8, w, h, ct; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const bpp = ct === 6 ? 4 : 3; const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat)); const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0; const b = y ? px[(y - 1) * stride + x] : 0; const c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      px[y * stride + x] = (v + [0, a, b, (a + b) >> 1, paeth][f]) & 255;
    }
  }
  return { w, h, at: (x, y) => [px[y * stride + x * bpp], px[y * stride + x * bpp + 1], px[y * stride + x * bpp + 2]] };
}

before(() => {
  if (skip) return;
  for (const d of [A]) {
    fs.cpSync(FIXTURE, d, { recursive: true });
  }
  const git = (cwd, a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  git(A, ['init', '-q', '-b', 'main']); git(A, ['add', '-A']); git(A, ['commit', '-qm', 'init']);
  git(A, ['worktree', 'add', '-q', '-b', 'b', B]);
});
after(() => { if (!skip) { godra(['stop', '--force'], A); godra(['stop', '--force'], B); } fs.rmSync(root, { recursive: true, force: true }); });

test('--grace が範囲外なら exit 2', { skip }, () => {
  assert.equal(godra(['start', '--gui', '--grace', '5']).code, 2);
  assert.equal(godra(['start', '--gui', '--grace', '0.5']).code, 2);
});

test('headless のセッションでは shot が exit 4', { skip }, () => {
  assert.equal(godra(['start']).code, 0);
  const r = godra(['shot']);
  assert.equal(r.code, 4);
  assert.match(r.err, /WRONG_MODE/);
  assert.equal(godra(['stop']).code, 0);
});

test('--gui で起動して shot を撮る。画面の色が合っていて、--max-width で縮む', { skip }, () => {
  const r = godra(['start', '--gui', '--frozen', '--scenario', 'shot-scn', '--expect', '30s', '--resolution', '640x360']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /gui lease: 想定 30s/);
  assert.match(godra(['ps']).out, /gui ready/);
  const out = path.join(root, 'full.png');
  const s = godra(['shot', '-o', out]);
  assert.equal(s.code, 0, s.err);
  const img = decodePng(fs.readFileSync(out));
  assert.ok(img.w >= 640, `幅: ${img.w}`);
  const [r1, g1, b1] = img.at(Math.floor(img.w * 0.03), Math.floor(img.h * 0.03));
  assert.ok(r1 > 150 && g1 < 80 && b1 < 80, `赤い四角の色が違う: ${r1},${g1},${b1}`);
  const [r2, g2, b2] = img.at(Math.floor(img.w * 0.8), Math.floor(img.h * 0.8));
  assert.ok(Math.abs(r2 - g2) < 20 && Math.abs(g2 - b2) < 20, `背景は灰色のはず: ${r2},${g2},${b2}`);
  const small = path.join(root, 'small.png');
  assert.equal(godra(['shot', '-o', small, '--max-width', '200']).code, 0);
  assert.equal(decodePng(fs.readFileSync(small)).w, 200);
  const node = path.join(root, 'node.png');
  const n = godra(['shot', '-o', node, '--node', '/root/Main/Bg']);
  assert.equal(n.code, 0, n.err);
  const nd = decodePng(fs.readFileSync(node));
  assert.ok(nd.w <= img.w / 2 && nd.w >= 50, `Bg の幅: ${nd.w}`);
  assert.equal(godra(['stop']).code, 0);
});

test('正常に stop するとシナリオの実行時間が記録され、次回の想定になる', { skip }, async () => {
  assert.equal(godra(['start', '--gui', '--scenario', 'rec-scn', '--expect', '1s']).code, 0);
  await sleep(2500);
  assert.equal(godra(['stop']).code, 0);
  const rec = scenarios()['rec-scn'];
  assert.ok(rec.last_ms >= 2500 && rec.last_ms < 9000, `記録: ${rec.last_ms}`);
  const again = JSON.parse(godra(['start', '--gui', '--scenario', 'rec-scn', '--json']).out).result;
  assert.ok(again.lease.expectedMs >= rec.last_ms, '想定が実績より短い');
  const longer = godra(['stop']);
  assert.equal(longer.code, 0);
  // 申告のほうが大きければ申告が使われる
  const decl = JSON.parse(godra(['start', '--gui', '--scenario', 'rec-scn', '--expect', '45s', '--json']).out).result;
  assert.equal(decl.lease.expectedMs, 45_000);
  godra(['stop']);
});

test('想定時間 × 倍率の前は奪えず（exit 7）、過ぎたあとは奪える。奪われた側は exit 6', { skip }, async () => {
  assert.equal(godra(['start', '--gui', '--scenario', 'steal-scn', '--expect', '5s', '--grace', '1.0'], A).code, 0);
  const t0 = Date.now();
  const busy = godra(['start', '--gui', '--wait', '0s'], B);
  assert.equal(busy.code, 7, busy.err);
  assert.match(busy.err, /GUI_BUSY/);
  assert.match(busy.err, /steal-scn/);
  assert.match(godra(['gui', 'ls'], B).out, /steal-scn/);
  const taken = godra(['start', '--gui', '--wait', '20s'], B);
  assert.equal(taken.code, 0, taken.err);
  assert.ok(Date.now() - t0 >= 4800, '想定時間より前に奪われた');
  const lost = godra(['state'], A);
  assert.equal(lost.code, 6);
  assert.match(lost.err, /LEASE_TAKEN/);
  assert.equal(godra(['state'], A).code, 3);
  const rec = scenarios()['steal-scn'];
  assert.ok(rec && rec.last_ms >= 4800, `奪われた時点までの時間が記録される: ${JSON.stringify(rec)}`);
  assert.equal(godra(['stop'], B).code, 0);
});

test('固まった／落ちた貸出は、想定時間の前でも次の人が借りられる。延長もできる', { skip }, async () => {
  assert.equal(godra(['start', '--gui', '--expect', '60s'], A).code, 0);
  const ext = godra(['gui', 'extend', '30s'], A);
  assert.equal(ext.code, 0, ext.err);
  assert.match(ext.out, /想定 1:30/);
  const info = JSON.parse(fs.readFileSync(path.join(state, 'sessions', fs.readdirSync(path.join(state, 'sessions')).find((d) => fs.existsSync(path.join(state, 'sessions', d, 'session.json'))), 'session.json'), 'utf8'));
  process.kill(info.pid, 'SIGKILL');
  await sleep(500);
  const next = godra(['start', '--gui', '--wait', '0s'], B);
  assert.equal(next.code, 0, next.err);
  assert.equal(godra(['stop'], B).code, 0);
});
