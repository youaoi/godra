// m57: テストの安全弁（test/helpers/gate.mjs）。機械全体の枠・死んだ持ち主の回収・期限・負荷待ち・無効化・scaled。
// 実際に 2 つのプロセスで、枠 1 のとき直列になること、SIGKILL した持ち主の枠が回収されることも確かめる。
// あわせて、失敗ファイルの再実行つきのランナー（scripts/test.mjs）: 不安定の一覧・終了コード・統計の 1 行。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dropFlags, gateBanner, gateFlags, reporterFlags, splitArgs, summarizeStats } from '../scripts/test.mjs';
import { acquireGate, acquireSlot, freeMemory, gateConfig, loadFactor, parseMinFree, pidAlive, procStart, scaled, waitForLoad } from './helpers/gate.mjs';

await acquireGate();

const HOLD = path.resolve('test/fixtures/gate/hold.mjs');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m57-')));
let n = 0;
const newDir = () => { const d = path.join(root, `gate-${n++}`); return d; }; // 実際の枠（<tmpdir>/godra-test-gate-<uid>）には触らない
const quiet = () => { const msgs = []; const log = (m) => msgs.push(m); log.msgs = msgs; return log; };
// 仮想の時計: sleep が時計を進める（実時間を待たずに、期限を試せる）
const fakeTime = () => { const t = { now: Date.now() }; return { now: () => t.now, sleep: async (ms) => { t.now += ms; }, t }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { ms = scaled(60_000), step = 50, what = '条件' } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`${what} が ${ms}ms 以内に満たされませんでした`);
    await sleep(step);
  }
}

before(() => { fs.mkdirSync(root, { recursive: true }); });
after(() => fs.rmSync(root, { recursive: true, force: true }));

// ---- 設定 ----

test('gateConfig: 既定（枠は CPU の半分で最低 1、負荷のしきい値は CPU × 1.5、期限は 20 分と 10 分、空きメモリは 10%）と、環境変数', () => {
  const d = gateConfig({}, 8);
  assert.deepEqual([d.enabled, d.slots, d.maxLoad, d.waitMs, d.loadWaitMs, d.minFree], [true, 4, 12, 20 * 60_000, 10 * 60_000, { ratio: 0.1 }]);
  assert.equal(gateConfig({}, 1).slots, 1, '最低 1');
  assert.equal(gateConfig({}, 3).slots, 1);
  assert.match(d.dir, /godra-test-gate-/);
  const e = gateConfig({ GODRA_TEST_GATE: '0', GODRA_TEST_SLOTS: '2', GODRA_TEST_GATE_WAIT: '90', GODRA_TEST_MAX_LOAD: '5', GODRA_TEST_LOAD_WAIT: '2m', GODRA_TEST_MIN_FREE_MEM: '2G', GODRA_TEST_GATE_DIR: '/x/y' }, 8);
  assert.deepEqual([e.enabled, e.slots, e.waitMs, e.maxLoad, e.loadWaitMs, e.minFree, e.dir], [false, 2, 90_000, 5, 120_000, { bytes: 2 * 1024 ** 3 }, '/x/y']);
  assert.equal(gateConfig({ GODRA_TEST_SLOTS: '0' }, 8).slots, 1, '0 でも最低 1');
});

test('parseMinFree: 割合・バイト数・0（見ない）。読めなければ既定', () => {
  assert.deepEqual(parseMinFree('10%'), { ratio: 0.1 });
  assert.deepEqual(parseMinFree('512M'), { bytes: 512 * 1024 ** 2 });
  assert.equal(parseMinFree('0'), null);
  assert.equal(parseMinFree('0%'), null);
  assert.deepEqual(parseMinFree(undefined), { ratio: 0.1 });
});

// ---- scaled（待ち時間の自動調整）----

test('scaled: 負荷係数は max(1, 1 分の負荷平均 / CPU 数) で上限 4。平常時は 1 倍。GODRA_TEST_SCALE で固定、GODRA_TEST_GATE=0 で無効', () => {
  assert.equal(loadFactor({ load: 0.5, cpus: 8 }), 1);
  assert.equal(loadFactor({ load: 8, cpus: 8 }), 1);
  assert.equal(loadFactor({ load: 12, cpus: 8 }), 1.5);
  assert.equal(loadFactor({ load: 100, cpus: 8 }), 4, '上限 4');
  assert.equal(scaled(1000, { GODRA_TEST_SCALE: '2.5' }), 2500);
  assert.equal(scaled(1000, { GODRA_TEST_SCALE: '1' }), 1000);
  assert.equal(scaled(1000, { GODRA_TEST_GATE: '0', GODRA_TEST_SCALE: '3' }), 1000, '無効のときは、延ばさない');
  const v = scaled(1000, {});
  assert.ok(v >= 1000 && v <= 4000, String(v));
  assert.equal(scaled(0, { GODRA_TEST_SCALE: '3' }), 0);
});

// ---- 空きメモリ ----

test('freeMemory: 取れれば 0 < free <= total。取れないときは null（待たない）', () => {
  const m = freeMemory();
  if (m !== null) {
    assert.ok(m.total > 0 && m.free > 0 && m.free <= m.total, JSON.stringify(m));
    if (process.platform === 'darwin') assert.ok(m.free >= os.freemem() * 0.5, 'vm_stat は os.freemem() より実態に近い（キャッシュ分を空きに数える）');
  }
});

// ---- 負荷待ち（負荷は注入）----

test('waitForLoad: 下回っていれば待たない。超えている間は待ち、下がったら進む', async () => {
  const f = fakeTime();
  const r0 = await waitForLoad({ maxLoad: 12, waitMs: 60_000, load: () => 3, free: () => null, ...f, log: quiet() });
  assert.deepEqual([r0.waited, r0.timedOut], [false, false]);
  const loads = [30, 25, 20, 11];
  let polls = 0;
  const log = quiet();
  const r1 = await waitForLoad({ maxLoad: 12, waitMs: 600_000, pollMs: 1000, load: () => loads[Math.min(polls++, loads.length - 1)], free: () => null, ...f, log });
  assert.deepEqual([r1.waited, r1.timedOut, polls], [true, false, 4]);
  assert.ok(r1.waitedMs >= 3000, String(r1.waitedMs));
  assert.equal(log.msgs.length, 1, '待ち始めに 1 行だけ');
  assert.match(log.msgs[0], /負荷平均/);
});

test('waitForLoad: 下がらなければ、期限（既定 10 分）で警告して進む（永久に待たない）', async () => {
  const f = fakeTime();
  const log = quiet();
  const r = await waitForLoad({ maxLoad: 12, waitMs: 10 * 60_000, pollMs: 5000, load: () => 99, free: () => null, ...f, log });
  assert.deepEqual([r.waited, r.timedOut], [true, true]);
  assert.equal(r.waitedMs, 10 * 60_000);
  assert.equal(log.msgs.length, 2);
  assert.match(log.msgs[1], /そのまま進みます/);
});

test('waitForLoad: 空きメモリが下限を下回る間も待つ。メモリが分からない（null）ときは待たない', async () => {
  const f = fakeTime();
  const total = 32 * 1024 ** 3;
  const frees = [0.05, 0.08, 0.2];
  let i = 0;
  const r = await waitForLoad({ maxLoad: 12, minFree: { ratio: 0.1 }, waitMs: 60_000, pollMs: 1000, load: () => 1, free: () => ({ free: total * frees[Math.min(i++, 2)], total }), ...f, log: quiet() });
  assert.deepEqual([r.waited, r.timedOut, i], [true, false, 3]);
  const log = quiet();
  const r2 = await waitForLoad({ maxLoad: 12, minFree: { ratio: 0.1 }, waitMs: 60_000, load: () => 1, free: () => null, ...f, log });
  assert.equal(r2.waited, false, 'vm_stat が読めなくても、誤って待たない');
  const r3 = await waitForLoad({ maxLoad: 12, minFree: { bytes: 4 * 1024 ** 3 }, waitMs: 3000, pollMs: 1000, load: () => 1, free: () => ({ free: 1024 ** 3, total }), ...f, log: quiet() });
  assert.deepEqual([r3.waited, r3.timedOut], [true, true], 'バイト数の下限');
  const r4 = await waitForLoad({ maxLoad: 12, minFree: null, waitMs: 3000, load: () => 1, free: () => ({ free: 0, total }), ...f, log: quiet() });
  assert.equal(r4.waited, false, 'null（0 の指定）ならメモリは見ない');
});

// ---- 枠（同じプロセスの中）----

test('acquireSlot: 枠の数だけ取れ、ファイルは 0600・フォルダは 0700。解放すると次の者が取れる。release は 2 回呼んでもよい', async () => {
  const dir = newDir();
  const f = fakeTime();
  const o = { dir, slots: 2, waitMs: 5000, pollMs: 100, ...f, log: quiet() };
  const a = await acquireSlot(o);
  const b = await acquireSlot(o);
  assert.deepEqual([a.slot, b.slot], [0, 1]);
  assert.deepEqual([a.waited, b.waited], [false, false]);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'slot-0')).mode & 0o777, 0o600);
  const owner = JSON.parse(fs.readFileSync(path.join(dir, 'slot-0'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.ok(owner.token && owner.since, JSON.stringify(owner));
  if (procStart(process.pid)) assert.equal(owner.start, procStart(process.pid), '開始時刻も記録する');
  assert.deepEqual(fs.readdirSync(dir).filter((x) => x.endsWith('.tmp')), [], '一時ファイルは残らない');
  a.release(); a.release();
  assert.equal(fs.existsSync(path.join(dir, 'slot-0')), false);
  const c = await acquireSlot(o);
  assert.equal(c.slot, 0, '空いた枠を取る');
  b.release(); c.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('acquireSlot: 枠が全部埋まっていれば待ち、期限（既定 20 分）で警告して枠なしで進む。その release は他人の枠を消さない', async () => {
  const dir = newDir();
  const f = fakeTime();
  const log = quiet();
  const held = await acquireSlot({ dir, slots: 1, waitMs: 1000, ...f, log: quiet() });
  const r = await acquireSlot({ dir, slots: 1, waitMs: 20 * 60_000, pollMs: 500, ...f, log });
  assert.deepEqual([r.slot, r.waited, r.timedOut], [null, true, true]);
  assert.ok(r.waitedMs >= 20 * 60_000, String(r.waitedMs));
  assert.ok(log.msgs.some((m) => /待っています/.test(m)) && log.msgs.some((m) => /枠なしで進みます/.test(m)), log.msgs.join('\n'));
  r.release();
  assert.ok(fs.existsSync(path.join(dir, 'slot-0')), '枠なしで進んだ者の release は、他人の枠を消さない');
  held.release();
});

test('acquireSlot: 枠の取り合い（同じ時間に 8 本が枠 2 つを取り合う）で、同時に持つ数は 2 を超えない', async () => {
  const dir = newDir();
  let nowHeld = 0; let maxHeld = 0;
  const one = async () => {
    const s = await acquireSlot({ dir, slots: 2, waitMs: 60_000, pollMs: 5, log: quiet() });
    assert.equal(s.timedOut, false);
    nowHeld++; maxHeld = Math.max(maxHeld, nowHeld);
    await sleep(15);
    nowHeld--; s.release();
  };
  await Promise.all(Array.from({ length: 8 }, one));
  assert.equal(maxHeld, 2);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('回収: 死んだ持ち主の枠は、待たずに取れる。壊れた枠は、古ければ回収し、新しければ（作っている途中かもしれないので）待つ', async () => {
  const dir = newDir();
  fs.mkdirSync(dir, { mode: 0o700 });
  const dead = await new Promise((res) => { const c = spawn(process.execPath, ['-e', '0']); c.on('exit', () => res(c.pid)); });
  assert.equal(pidAlive(dead), false);
  fs.writeFileSync(path.join(dir, 'slot-0'), JSON.stringify({ v: 1, pid: dead, start: 'x', token: 'dead0' }));
  const f = fakeTime();
  const a = await acquireSlot({ dir, slots: 1, waitMs: 1000, ...f, log: quiet() });
  assert.deepEqual([a.slot, a.waited], [0, false], '死んだ持ち主の枠は、その場で回収');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'slot-0'), 'utf8')).pid, process.pid);
  a.release();
  // 壊れた枠（新しい）→ 待つ
  fs.writeFileSync(path.join(dir, 'slot-0'), '');
  const b = await acquireSlot({ dir, slots: 1, waitMs: 1000, pollMs: 100, ...fakeTime(), log: quiet() });
  assert.equal(b.timedOut, true, '作りかけに見える枠は、すぐには回収しない');
  // 壊れた枠（古い）→ 回収
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, 'slot-0'), old, old);
  const c = await acquireSlot({ dir, slots: 1, waitMs: 1000, ...f, log: quiet() });
  assert.deepEqual([c.slot, c.timedOut], [0, false]);
  c.release();
});

test('回収: pid の使い回し（持ち主の pid は生きているが、開始時刻が違う）は回収する。開始時刻が同じなら、生きている持ち主として待つ', async () => {
  const start = procStart(process.pid);
  if (!start) return; // ps が使えない環境では、見分けられない
  const dir = newDir();
  fs.mkdirSync(dir, { mode: 0o700 });
  const f = fakeTime();
  fs.writeFileSync(path.join(dir, 'slot-0'), JSON.stringify({ v: 1, pid: process.pid, start: 'Mon Jan  1 00:00:00 2001', token: 'reused' }));
  const a = await acquireSlot({ dir, slots: 1, waitMs: 1000, ...f, log: quiet() });
  assert.deepEqual([a.slot, a.timedOut], [0, false], '開始時刻が違えば別のプロセス');
  a.release();
  fs.writeFileSync(path.join(dir, 'slot-0'), JSON.stringify({ v: 1, pid: process.pid, start, token: 'alive' }));
  const b = await acquireSlot({ dir, slots: 1, waitMs: 1000, pollMs: 100, ...f, log: quiet() });
  assert.equal(b.timedOut, true, '同じ開始時刻なら、生きている持ち主');
  assert.ok(fs.existsSync(path.join(dir, 'slot-0')));
});

test('回収: 3 本が続けて、死んだ持ち主の枠を取りに行っても、取るのは 1 本だけ（回収のロックが残らない）', async () => {
  for (let round = 0; round < 5; round++) {
    const dir = newDir();
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'slot-0'), JSON.stringify({ v: 1, pid: 2 ** 22 + 12345, start: 'x', token: 'dead' }));
    const got = await Promise.all([1, 2, 3].map(() => acquireSlot({ dir, slots: 1, waitMs: 0, log: quiet() })));
    assert.equal(got.filter((g) => g.slot === 0).length, 1, JSON.stringify(got.map((g) => g.slot)));
    assert.equal(fs.existsSync(path.join(dir, 'reap.lock')), false, 'ロックは残らない');
    got.forEach((g) => g.release());
  }
});

test('回収: 放置された古い回収ロック（持ち主が回収の途中で死んだ）は外され、そのあと回収できる', async () => {
  const dir = newDir();
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'slot-0'), JSON.stringify({ v: 1, pid: 2 ** 22 + 777, start: 'x', token: 'dead' }));
  fs.mkdirSync(path.join(dir, 'reap.lock'));
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(dir, 'reap.lock'), old, old);
  const f = fakeTime();
  const a = await acquireSlot({ dir, slots: 1, waitMs: 60_000, pollMs: 100, ...f, log: quiet() });
  assert.equal(a.timedOut, false);
  assert.equal(fs.existsSync(path.join(dir, 'reap.lock')), false);
  a.release();
});

test('枠のフォルダが使えない（ファイルが置いてある）ときは、警告して枠なしで進む', async () => {
  const dir = newDir();
  fs.writeFileSync(dir, 'x');
  const log = quiet();
  const r = await acquireSlot({ dir, slots: 1, waitMs: 1000, log });
  assert.deepEqual([r.slot, r.timedOut], [null, false]);
  assert.match(log.msgs[0], /枠なしで進みます/);
});

// ---- acquireGate（入口）----

test('acquireGate: GODRA_TEST_GATE=0 相当（enabled: false）なら、枠を取らない。有効なら、枠と負荷待ちを通り、統計を書く', async () => {
  const dir = newDir();
  const statsFile = path.join(root, 'stats.jsonl');
  const off = await acquireGate({ enabled: false, dir, hooks: false });
  assert.equal(off.enabled, false);
  assert.equal(fs.existsSync(dir), false, '無効のときは、フォルダも作らない');
  const base = { enabled: true, dir, slots: 1, hooks: false, statsFile, maxLoad: 1e9, minFree: null, slotOpts: { log: quiet() }, loadOpts: { log: quiet() } };
  const on = await acquireGate(base);
  assert.deepEqual([on.enabled, on.slot, on.stats.gateWaited, on.stats.loadWaited], [true, 0, false, false]);
  assert.ok(fs.existsSync(path.join(dir, 'slot-0')));
  on.release();
  assert.equal(fs.existsSync(path.join(dir, 'slot-0')), false);
  // 負荷が高いまま → 負荷待ちの期限で進む。枠は持ったまま待つ
  const f = fakeTime();
  const busy = await acquireGate({ ...base, maxLoad: 0.5, loadWaitMs: 3000, loadPollMs: 1000, loadOpts: { load: () => 5, free: () => null, ...f, log: quiet() } });
  assert.deepEqual([busy.stats.loadWaited, busy.stats.loadTimedOut], [true, true]);
  busy.release();
  const lines = fs.readFileSync(statsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual([lines[0].loadWaited, lines[1].loadWaited, lines[1].loadTimedOut], [false, true, true]);
});

// ---- 本物の 2 プロセス ----

const childEnv = (dir, extra = {}) => {
  const env = { ...process.env, NO_COLOR: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('GODRA_TEST_')) delete env[k];
  return { ...env, GODRA_TEST_GATE_DIR: dir, GODRA_TEST_SLOTS: '1', GODRA_TEST_MAX_LOAD: '1e9', GODRA_TEST_MIN_FREE_MEM: '0', GODRA_TEST_GATE_WAIT: '120', ...extra };
};
function runChild(dir, extra = {}) {
  const log = path.join(root, `log-${n++}.txt`);
  const stats = `${log}.stats`;
  const c = spawn(process.execPath, [HOLD], { env: childEnv(dir, { GATE_LOG: log, GODRA_TEST_GATE_STATS: stats, ...extra }), stdio: ['pipe', 'pipe', 'pipe'] });
  const r = { c, out: '', err: '', code: undefined, signal: undefined, log, stats };
  c.stdout.on('data', (d) => { r.out += d; });
  c.stderr.on('data', (d) => { r.err += d; });
  r.closed = new Promise((res) => c.on('close', (code, signal) => { r.code = code; r.signal = signal; res(); }));
  r.ready = () => until(() => r.out.includes('READY') || r.code !== undefined, { what: '子が枠を取ること' }).then(() => r.out.includes('READY'));
  r.events = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => { const [what, pid, t] = l.split(' '); return { what, pid: Number(pid), t: Number(t) }; }) : []);
  r.stat = () => (fs.existsSync(stats) ? JSON.parse(fs.readFileSync(stats, 'utf8').trim().split('\n').at(-1)) : null);
  return r;
}

test('2 つのプロセス（枠 1）: 先が持っている間、後は待ち、先が放してから取る（直列になる）', { timeout: 180_000 }, async () => {
  const dir = newDir();
  const a = runChild(dir, { STAY: '1' });
  assert.equal(await a.ready(), true, a.err);
  const b = runChild(dir, { HOLD_MS: '100' });
  await until(() => b.events().some((e) => e.what === 'wait') || b.code !== undefined, { what: '後の者が枠を待ち始めること' });
  assert.equal(b.events().some((e) => e.what === 'acq'), false, '先が持っている間は、後は取れない');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'slot-0'), 'utf8')).pid, a.c.pid);
  a.c.stdin.end(); // 先が放す
  await Promise.all([a.closed, b.closed]);
  assert.deepEqual([a.code, b.code], [0, 0], `${a.err}\n${b.err}`);
  const at = (r, w) => r.events().find((e) => e.what === w).t;
  assert.ok(at(b, 'acq') >= at(a, 'rel'), `後の取得（${at(b, 'acq')}）は、先の解放（${at(a, 'rel')}）のあと`);
  assert.ok(at(a, 'acq') <= at(a, 'rel') && at(b, 'acq') <= at(b, 'rel'));
  assert.equal(a.stat().gateWaited, false);
  assert.equal(b.stat().gateWaited, true, '後の者は、枠で待った');
  assert.ok(b.stat().gateWaitMs > 0);
  assert.deepEqual(fs.readdirSync(dir), [], '終わったら枠は残らない');
});

test('枠 2 なら、2 つのプロセスは同時に持てる（枠が 1 のときだけ直列になる）', { timeout: 180_000 }, async () => {
  const dir = newDir();
  const a = runChild(dir, { STAY: '1', GODRA_TEST_SLOTS: '2' });
  assert.equal(await a.ready(), true, a.err);
  const b = runChild(dir, { STAY: '1', GODRA_TEST_SLOTS: '2' });
  assert.equal(await b.ready(), true, b.err);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['slot-0', 'slot-1']);
  assert.equal(b.events().some((e) => e.what === 'wait'), false);
  a.c.stdin.end(); b.c.stdin.end();
  await Promise.all([a.closed, b.closed]);
  assert.deepEqual([a.code, b.code], [0, 0]);
  assert.equal(b.stat().gateWaited, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('SIGKILL された持ち主の枠は、次の者が回収して取る（待たない）', { timeout: 180_000 }, async () => {
  const dir = newDir();
  const a = runChild(dir, { STAY: '1' });
  assert.equal(await a.ready(), true, a.err);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'slot-0'), 'utf8')).pid, a.c.pid);
  a.c.kill('SIGKILL');
  await a.closed;
  assert.equal(a.signal, 'SIGKILL');
  assert.ok(fs.existsSync(path.join(dir, 'slot-0')), 'SIGKILL では、枠が残る（これを回収する）');
  const b = runChild(dir, { HOLD_MS: '50' });
  await b.closed;
  assert.equal(b.code, 0, b.err);
  assert.equal(b.stat().gateWaited, false, '死んだ持ち主なので、待たずに回収');
  assert.ok(b.events().some((e) => e.what === 'acq'));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('終了・SIGTERM・例外では、枠を放して終わる（release を呼ばなくても）', { timeout: 120_000 }, async () => {
  const dir = newDir();
  // 1) release を呼ばずに、そのまま終わる
  const a = runChild(dir, { HOLD_MS: '50', NO_RELEASE: '1' });
  await a.closed;
  assert.equal(a.code, 0, a.err);
  assert.deepEqual(fs.readdirSync(dir), [], 'exit で放される');
  // 2) 例外で落ちる
  const b = runChild(dir, { THROW: '1' });
  await b.closed;
  assert.notEqual(b.code, 0);
  assert.deepEqual(fs.readdirSync(dir), [], '例外で落ちても放される');
  // 3) SIGTERM（Ctrl-C の SIGINT も同じ処理）
  for (const sig of ['SIGTERM', 'SIGINT']) {
    const c = runChild(dir, { STAY: '1' });
    assert.equal(await c.ready(), true, c.err);
    c.c.kill(sig);
    await c.closed;
    assert.equal(c.signal, sig, `${sig} で終わる（既定の動作に戻して再送）`);
    assert.deepEqual(fs.readdirSync(dir), [], `${sig} で放される`);
  }
});

test('GODRA_TEST_GATE=0: 枠を作らず、待たずに進む', { timeout: 60_000 }, async () => {
  const dir = newDir();
  const a = runChild(dir, { STAY: '1' });
  assert.equal(await a.ready(), true, a.err);
  const b = runChild(dir, { HOLD_MS: '50', GODRA_TEST_GATE: '0' });
  await b.closed;
  assert.equal(b.code, 0, b.err);
  assert.equal(fs.existsSync(path.join(dir, 'slot-1')), false);
  assert.equal(b.stat(), null, '無効のときは、統計も書かない');
  a.c.stdin.end();
  await a.closed;
});

// ---- 再実行つきのランナー（scripts/test.mjs）----

test('runner: 引数の分け方（node --test と同じ引数）、再実行で外すフラグ、reporter の補い方', () => {
  assert.deepEqual(splitArgs(['--test-concurrency=3', 'test/a.test.mjs', '--test-name-pattern', 'x y', 'test/b.test.mjs']), { flags: ['--test-concurrency=3', '--test-name-pattern', 'x y'], files: ['test/a.test.mjs', 'test/b.test.mjs'] });
  assert.deepEqual(splitArgs(['--test-concurrency', '2', 'a']), { flags: ['--test-concurrency', '2'], files: ['a'] });
  assert.deepEqual(dropFlags(['--test-concurrency=3', '--test-shard=1/2', '--test-name-pattern', 'x'], ['--test-concurrency', '--test-shard']), ['--test-name-pattern', 'x']);
  assert.deepEqual(dropFlags(['--test-concurrency', '3', '--only'], ['--test-concurrency']), ['--only']);
  assert.deepEqual(reporterFlags(['--x'], {}), ['--x'], '自前の reporter を足さなければ、そのまま');
  const withExtra = reporterFlags([], { extra: '/f.json', tty: true });
  assert.deepEqual(withExtra.slice(0, 2), ['--test-reporter=spec', '--test-reporter-destination=stdout']);
  assert.match(withExtra[2], /^--test-reporter=.*test-reporter\.mjs$/);
  assert.equal(withExtra[3], '--test-reporter-destination=/f.json');
  assert.equal(reporterFlags([], { extra: '/f', tty: false, major: 20 })[0], '--test-reporter=tap', 'Node 20 の非 TTY の既定は tap');
  assert.equal(reporterFlags([], { extra: '/f', tty: false, major: 24 })[0], '--test-reporter=spec');
  assert.deepEqual(reporterFlags(['--test-reporter=dot'], { extra: '/f' }).slice(0, 2), ['--test-reporter=dot', '--test-reporter-destination=stdout'], '利用者の reporter に destination が無ければ stdout を補う');
});

test('runner: 統計の 1 行（枠で待った回数と合計時間、負荷待ちの回数）', () => {
  const rows = [
    { gateWaited: true, gateWaitMs: 1500, loadWaited: false },
    { gateWaited: true, gateWaitMs: 2500, loadWaited: true, loadWaitMs: 4000 },
    { gateWaited: false, gateWaitMs: 0, loadWaited: false, gateTimedOut: false },
  ].map((r) => JSON.stringify(r)).join('\n');
  const t = summarizeStats(rows);
  assert.deepEqual([t.files, t.gateWaits, t.gateWaitMs, t.loadWaits, t.loadWaitMs], [3, 2, 4000, 1, 4000]);
  assert.equal(t.line, '枠で待った: 2 回（合計 4.0 秒） / 負荷待ち: 1 回（合計 4.0 秒） / 枠を通ったファイル: 3');
  assert.match(summarizeStats('').line, /記録なし/);
});

const RUNNER = path.resolve('scripts/test.mjs');
const FX = path.resolve('test/fixtures/gate/runner');
function runRunner(files, extraEnv = {}, extraArgs = []) {
  const id = n++;
  const dir = path.join(root, `gate-run-${id}`);
  const env = childEnv(dir, { FLAKY_MARK: path.join(root, `flaky-mark-${id}`), GODRA_TEST_SLOTS: '4', ...extraEnv });
  delete env.NODE_TEST_CONTEXT; // node:test の子プロセスの印。残すと、ランナーの node --test が「テストの中からの再帰」と見なして、ファイルを走らせない
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [RUNNER, '--test-concurrency=3', ...extraArgs, ...files.map((f) => path.join(FX, f))], { env, cwd: path.resolve('.'), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, out, err, text: out + err, dir }));
  });
}

test('runner: 全部通れば 0。再実行も、不安定の一覧も出ない。統計の 1 行は出る', { timeout: 300_000 }, async () => {
  const r = await runRunner(['pass.test.mjs']);
  assert.equal(r.code, 0, r.text);
  assert.doesNotMatch(r.text, /再実行します|不安定（flaky）/);
  assert.match(r.err, /\[godra-test\] 枠で待った: 0 回.*負荷待ち: 0 回.*枠を通ったファイル: 1/);
});

test('runner: 落ちたファイルだけを、ほかが終わってから 1 回再実行する。通れば「不安定」と出して、終了コードは 1（GODRA_TEST_RETRY_OK=1 で 0）', { timeout: 300_000 }, async () => {
  const r = await runRunner(['pass.test.mjs', 'flaky.test.mjs']);
  assert.equal(r.code, 1, r.text);
  assert.match(r.err, /落ちたファイル 1 件を、ほかが終わったので、単独で 1 回だけ再実行します: .*flaky\.test\.mjs/);
  assert.match(r.err, /不安定（flaky）: 落ちたが、再実行で通った 1 件\n\s+- .*flaky\.test\.mjs/);
  assert.doesNotMatch(r.err.split('不安定')[1] ?? '', /pass\.test\.mjs/);
  assert.doesNotMatch(r.err, /失敗: 再実行でも/);
  assert.match(r.err, /終了コード 1 にします/);
  const ok = await runRunner(['pass.test.mjs', 'flaky.test.mjs'], { GODRA_TEST_RETRY_OK: '1' });
  assert.equal(ok.code, 0, ok.text);
  assert.match(ok.err, /不安定（flaky）/, '終了コードが 0 でも、不安定の一覧は出す');
  assert.match(ok.err, /GODRA_TEST_RETRY_OK=1 なので/);
});

test('runner: 再実行でも落ちたものは、そのまま失敗（不安定とは別に出す）。GODRA_TEST_RETRY_OK=1 でも 0 にしない', { timeout: 300_000 }, async () => {
  for (const extra of [{}, { GODRA_TEST_RETRY_OK: '1' }]) {
    const r = await runRunner(['flaky.test.mjs', 'bad.test.mjs'], extra);
    assert.equal(r.code, 1, r.text);
    assert.match(r.err, /不安定（flaky）: .* 1 件\n\s+- .*flaky\.test\.mjs/);
    assert.match(r.err, /失敗: 再実行でも落ちた 1 件\n\s+- .*bad\.test\.mjs/);
  }
});

test('runner: GODRA_TEST_RETRY=0 なら再実行しない（失敗はそのまま）', { timeout: 300_000 }, async () => {
  const r = await runRunner(['flaky.test.mjs'], { GODRA_TEST_RETRY: '0' });
  assert.equal(r.code, 1, r.text);
  assert.match(r.err, /再実行しません/);
  assert.doesNotMatch(r.err, /不安定（flaky）/);
});

test('runner: 枠が埋まっている間、ファイルは待つ。待った回数と時間が、統計の 1 行に出る', { timeout: 300_000 }, async () => {
  const dir = path.join(root, `gate-run-${n}`); // runRunner が次に使うフォルダ
  const mark = path.join(root, 'wait-mark');
  const held = await acquireSlot({ dir, slots: 1, waitMs: 1000, log: quiet() });
  assert.equal(held.timedOut, false);
  const done = runRunner(['pass.test.mjs'], { GODRA_TEST_SLOTS: '1', WAIT_MARK: mark });
  await until(() => fs.existsSync(mark), { what: 'ファイルが枠を待ち始めること' });
  held.release();
  const r = await done;
  assert.equal(r.code, 0, r.text);
  assert.match(r.err, /枠で待った: 1 回（合計 [\d.]+ 秒）/);
});

test('runner: 安全弁のフラグは環境変数になり、node --test に渡す引数からは除かれる', () => {
  const env = {};
  const { rest, errors } = gateFlags(['--slots', '2', '--max-load=40', '--min-free-mem=0', '--no-retry', '--retry-ok', '--test-concurrency=3', 'test/a.test.mjs'], env);
  assert.deepEqual(errors, []);
  assert.deepEqual(rest, ['--test-concurrency=3', 'test/a.test.mjs']);
  assert.deepEqual(env, { GODRA_TEST_SLOTS: '2', GODRA_TEST_MAX_LOAD: '40', GODRA_TEST_MIN_FREE_MEM: '0', GODRA_TEST_RETRY: '0', GODRA_TEST_RETRY_OK: '1' });
  const off = {};
  gateFlags(['--no-gate'], off);
  assert.equal(off.GODRA_TEST_GATE, '0');
});

test('runner: 値のない安全弁フラグはエラーにし、別のフラグを値として食わない', () => {
  const env = {};
  const { errors, rest } = gateFlags(['--slots', '--no-retry', 'a'], env);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /--slots には値が要ります/);
  assert.equal(env.GODRA_TEST_SLOTS, undefined);
  assert.equal(env.GODRA_TEST_RETRY, '0');
  assert.deepEqual(rest, ['a']);
});

test('runner: 起動時の 1 行が、有効な安全弁の値を示す', () => {
  assert.match(gateBanner({ GODRA_TEST_GATE: '0' }), /無効/);
  const line = gateBanner({ GODRA_TEST_SLOTS: '3', GODRA_TEST_MAX_LOAD: '20', GODRA_TEST_MIN_FREE_MEM: '0', GODRA_TEST_RETRY: '0' });
  assert.match(line, /枠 3 \/ 負荷しきい値 20 \/ 空きメモリ下限 見ない \/ 再実行 しない/);
});
