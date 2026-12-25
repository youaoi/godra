// M25: worktree と並列 — ps の拡張、ラベル、.godot の複製、worktree new / rm、上限と待ち行列、GUI の複数枠
// GUI の窓は開かない（貸出と配置は、関数を直接呼んで確かめる）
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m25-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const REPO = path.join(root, 'game');
const godra = (args, cwd = REPO, extra = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const json = (args, cwd, extra) => {
  const r = godra([...args, '--json'], cwd, extra);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
  return JSON.parse(r.out).result;
};
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function png(file, size, seed) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let i = 0; i < raw.length; i++) if (i % (size * 4 + 1) !== 0) raw[i] = (i * 31 + seed * 97) % 256;
  const chunk = (type, data) => {
    const b = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(b));
    return Buffer.concat([len, b, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8;
  head[9] = 6;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

const imported = (dir) => Object.fromEntries(fs.readdirSync(path.join(dir, '.godot', 'imported')).filter((f) => f.endsWith('.ctex')).map((f) => [f.split('.png-')[0], fs.statSync(path.join(dir, '.godot', 'imported', f)).mtimeMs]));

before(() => {
  fs.cpSync(FIXTURE, REPO, { recursive: true });
  fs.writeFileSync(path.join(REPO, '.gitignore'), '.godot/\n');
  for (let i = 0; i < 3; i++) png(path.join(REPO, `tex${i}.png`), 128, i);
  git(REPO, 'init', '-q', '-b', 'main');
  // 実プロジェクトと同じく、.import と .uid はコミットする（一度 import してから）
  const r = godra(['start']);
  assert.equal(r.code, 0, r.err);
  assert.equal(godra(['stop']).code, 0);
  git(REPO, 'add', '-A');
  git(REPO, 'commit', '-qm', 'init');
  assert.equal(git(REPO, 'status', '--porcelain'), '');
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('ps: ブランチ・コミット・経過・CPU・メモリ・ラベルを足し、既存の項目は変えない。--label で絞る', () => {
  assert.equal(godra(['start', '--label', 'owner=alice', '--label', 'kind=e2e']).code, 0);
  const [row] = json(['ps']);
  for (const k of ['id', 'name', 'mode', 'status', 'startedAt', 'project', 'pid', 'godotPid']) assert.ok(row[k] !== undefined, k);
  assert.equal(row.branch, 'main');
  assert.equal(row.commit, git(REPO, 'rev-parse', '--short', 'HEAD'));
  assert.equal(row.startCommit, row.commit);
  assert.ok(row.uptimeMs >= 0 && row.memBytes > 10 * 1024 ** 2 && typeof row.cpu === 'number', JSON.stringify(row));
  assert.deepEqual(row.labels, { owner: 'alice', kind: 'e2e' });
  assert.match(godra(['ps']).out, /main@[0-9a-f]+ cpu=[\d.]+% mem=\d+M owner=alice kind=e2e/);

  assert.equal(json(['ps', '--label', 'owner=alice']).length, 1);
  assert.equal(json(['ps', '--label', 'owner']).length, 1);
  assert.equal(json(['ps', '--label', 'owner=bob']).length, 0);
  assert.equal(json(['ps', '--label', 'owner=alice', '--label', 'none']).length, 0);
  assert.equal(godra(['ps', '--label', 'owner=bob']).out, '(no sessions)');

  assert.deepEqual(json(['label', 'owner=bob', '--rm', 'kind']).labels, { owner: 'bob' });
  assert.equal(godra(['label']).out, 'owner=bob');
  assert.equal(godra(['label', 'bad key=1']).code, 2);
  // ラベルは再起動をまたいで残る
  assert.equal(godra(['stop']).code, 0);
  assert.equal(godra(['start', '--name', 'custom']).code, 0);
  const [again] = json(['ps']);
  assert.equal(again.name, 'custom');
  assert.deepEqual(again.labels, { owner: 'bob' });
  assert.equal(json(['label', '-s', 'custom']).labels.owner, 'bob');
});

test('start --share-cache: .godot を複製して、差分だけ import する。上書きはしない', () => {
  const B = path.join(root, 'copyb');
  fs.cpSync(REPO, B, { recursive: true, filter: (s) => !['.godot', '.git'].includes(path.basename(s)) });
  png(path.join(B, 'extra.png'), 64, 9);
  const before = imported(REPO);
  const r = json(['start', '--share-cache', REPO], B);
  assert.equal(r.cache.copied, true, JSON.stringify(r.cache));
  if (process.platform === 'darwin') assert.equal(r.cache.method, 'clone');
  assert.equal(godra(['stop'], B).code, 0);
  const now = imported(B);
  assert.ok(now.extra, 'キャッシュに無い素材は import される');
  // Linux のコピーは mtime のミリ秒未満を丸めるので、1ms の差は許す（import し直したなら、秒単位で変わる）
  for (const [name, mtime] of Object.entries(before)) assert.ok(Math.abs(now[name] - mtime) < 2, `${name} は import し直していない（${mtime} → ${now[name]}）`);
  assert.deepEqual(fs.readdirSync(B).filter((n) => n.startsWith('.godot.godra-')), []);

  // 既にあるときは、何もしない
  assert.equal(json(['start', '--share-cache', REPO], B).cache.copied, false);
  assert.equal(godra(['stop'], B).code, 0);

  const C = path.join(root, 'copyc');
  fs.cpSync(FIXTURE, C, { recursive: true });
  assert.match(godra(['start', '--share-cache', C], C).err, /自身/);
  assert.match(godra(['start', '--share-cache', C], B).err, /\.godot\/ がありません/);
  assert.equal(godra(['start', '--share-cache', path.join(root, 'nope')], C).code, 2);
});

test('worktree new → ps → rm: 作って起動し、変更があれば消さず、--force で消す。ブランチは残す', () => {
  const r = json(['worktree', 'new', 'feat/x', '--label', 'task=1']);
  const wt = path.join(root, 'game-worktrees', 'feat-x');
  assert.equal(r.path, wt);
  assert.equal(r.createdBranch, true);
  assert.equal(r.cache.copied, true, JSON.stringify(r.cache));
  assert.ok(r.session.id);
  const row = json(['ps']).find((s) => s.project === wt);
  assert.equal(row.branch, 'feat/x');
  assert.equal(row.labels.task, '1');
  assert.equal(git(wt, 'status', '--porcelain'), '', 'worktree を汚さない');

  fs.writeFileSync(path.join(wt, 'note.txt'), 'x');
  const refused = godra(['worktree', 'rm', 'feat/x']);
  assert.equal(refused.code, 7);
  assert.match(refused.err, /DIRTY/);
  assert.match(refused.err, /note\.txt/);
  assert.ok(fs.existsSync(wt));
  assert.ok(json(['ps']).some((s) => s.project === wt), '断ったときは、セッションを止めない');

  const done = json(['worktree', 'rm', 'feat/x', '--force']);
  assert.deepEqual(done.stopped, [r.session.id]);
  assert.ok(!fs.existsSync(wt));
  assert.equal(json(['ps']).length, 0);
  assert.match(git(REPO, 'branch', '--list', 'feat/x'), /feat\/x/);

  // 既にあるブランチは、そのまま使う。変更が無ければ --force なしで消せる
  const again = json(['worktree', 'new', 'feat/x', '--no-start']);
  assert.equal(again.createdBranch, false);
  assert.equal(again.session, null);
  assert.ok(fs.existsSync(path.join(wt, '.godot', 'imported')));
  assert.equal(godra(['worktree', 'rm', wt]).code, 0);
});

test('worktree new: 置き場所の変更、サブフォルダのプロジェクト、誤りの扱い', () => {
  const dir = path.join(root, 'elsewhere');
  const r = json(['worktree', 'new', 'by-env', '--no-start'], REPO, { GODRA_WORKTREE_DIR: dir });
  assert.equal(r.path, path.join(dir, 'game', 'by-env'));
  assert.equal(godra(['worktree', 'rm', 'by-env']).code, 0);

  assert.equal(godra(['worktree', 'new', '--no-start', '--', '-bad']).code, 2);
  assert.match(godra(['worktree', 'new', 'direct', '--path', path.join(REPO, 'direct'), '--no-start']).err, /直下/);
  assert.match(godra(['worktree', 'new', 'main', '--base', 'HEAD', '--no-start']).err, /BRANCH_EXISTS/);
  assert.match(godra(['worktree', 'rm', 'main']).err, /主 worktree/);
  assert.match(godra(['worktree', 'rm', 'nothing']).err, /見つかりません/);

  // プロジェクトの中の下の階層に作るときは .gdignore を置く
  const inner = json(['worktree', 'new', 'inner', '--path', path.join(REPO, '.worktrees', 'inner'), '--no-start']);
  assert.ok(fs.existsSync(path.join(REPO, '.worktrees', '.gdignore')));
  assert.equal(godra(['worktree', 'rm', inner.path]).code, 0);
  fs.rmSync(path.join(REPO, '.worktrees'), { recursive: true, force: true });

  const mono = path.join(root, 'mono');
  fs.cpSync(FIXTURE, path.join(mono, 'app'), { recursive: true });
  fs.writeFileSync(path.join(mono, '.gitignore'), '.godot/\n');
  git(mono, 'init', '-q', '-b', 'main');
  git(mono, 'add', '-A');
  git(mono, 'commit', '-qm', 'init');
  const sub = json(['worktree', 'new', 'sub-a'], path.join(mono, 'app'));
  assert.equal(sub.project, path.join(root, 'mono-worktrees', 'sub-a', 'app'));
  assert.equal(sub.session.name, 'sub-a');
  assert.equal(sub.cache.copied, false); // 元に .godot/ が無い
  // 未追跡の .uid は Godot が作る。コミットしていないプロジェクトでは --force が要る
  assert.equal(godra(['worktree', 'rm', 'sub-a', '--force'], path.join(mono, 'app')).code, 0);
});

test('上限: 無制限が既定。超えた start は待ち行列に入り、空いたら起動する', async () => {
  const B = path.join(root, 'limit-b');
  fs.cpSync(REPO, B, { recursive: true, filter: (s) => path.basename(s) !== '.git' });
  assert.equal(godra(['start']).code, 0);
  assert.ok(!fs.existsSync(path.join(state, 'fleet')), '無制限のときは、何も書かない');
  const one = { GODRA_MAX_SESSIONS: '1' };
  const busy = godra(['start', '--wait', '0s'], B, one);
  assert.equal(busy.code, 7);
  assert.match(busy.err, /LIMIT: 同時セッション数が上限です（1\/1）/);
  assert.equal(json(['limits'], REPO, one).usage.sessions, 1);
  // --restart は、自分の枠を使い直せる
  assert.equal(godra(['start', '--restart', '--wait', '0s'], REPO, one).code, 0);

  const child = spawn(process.execPath, [BIN, 'start', '--wait', '60s'], { cwd: B, env: { ...env, ...one } });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const exit = new Promise((r) => child.on('close', r));
  let queue = [];
  for (let i = 0; i < 100 && !queue.length; i++) { await sleep(100); queue = json(['limits'], REPO, one).queue; }
  assert.equal(queue.length, 1);
  assert.equal(queue[0].name, 'limit-b');
  assert.equal(json(['ps']).length, 1);
  assert.equal(godra(['stop']).code, 0);
  assert.equal(await exit, 0, err);
  assert.match(err, /空くまで待ちます/);
  assert.deepEqual(json(['ps']).map((s) => s.name), ['limit-b']);
  assert.deepEqual(json(['limits'], REPO, one).queue, []);

  // メモリの上限: 1 件も無ければ起動し、超えていれば待つ
  const mem = { GODRA_MAX_MEMORY: '1M' };
  const m = godra(['start', '--wait', '0s'], REPO, mem);
  assert.equal(m.code, 7);
  assert.match(m.err, /メモリ使用量が上限/);
  assert.equal(godra(['stop', '--all']).code, 0);
  assert.equal(godra(['start', '--wait', '0s'], REPO, mem).code, 0);
  // CPU の上限（凍結していない headless は CPU を使う）
  await sleep(1500);
  assert.match(godra(['start', '--wait', '0s'], B, { GODRA_MAX_CPU: '1' }).err, /CPU 使用率が上限/);
  assert.equal(godra(['start', '--wait', '0s'], B, { GODRA_MAX_SESSIONS: 'x' }).code, 2);
  assert.equal(godra(['start', '--wait', '0s'], B, { GODRA_MAX_MEMORY: 'lots' }).code, 2);
});

test('GUI の複数枠: GODRA_MAX_GUI ぶんだけ貸し、slot を分ける（窓は開かない）', async () => {
  const home = path.join(root, 'gui-home');
  const saved = { ...process.env };
  process.env.GODRA_HOME = home;
  delete process.env.GODRA_MAX_GUI;
  try {
    const gui = await import('../src/core/gui.js');
    const take = (id, extra = {}) => gui.acquire({ proj: { id, name: id, dir: root }, grace: 1.2, waitMs: 0, ...extra });
    assert.equal((await take('a')).slot, 0);
    await assert.rejects(take('b'), { code: 'GUI_BUSY' }); // 既定は 1
    process.env.GODRA_MAX_GUI = '2';
    assert.equal((await take('b')).slot, 1);
    await assert.rejects(take('c'), { code: 'GUI_BUSY' });
    assert.ok(fs.existsSync(path.join(home, 'gui', 'lease.json')) && fs.existsSync(path.join(home, 'gui', 'lease-1.json')));
    assert.equal((await take('b')).slot, 1, '借り直しは同じ slot');
    const ls = JSON.parse(spawnSync(process.execPath, [BIN, 'gui', 'ls', '--json'], { env: { ...env, GODRA_HOME: home, GODRA_MAX_GUI: '2' }, encoding: 'utf8' }).stdout).result;
    assert.deepEqual([ls.lease.holder, ls.leases.map((l) => l.holder), ls.max], ['a', ['a', 'b'], 2]);
    assert.equal(gui.extend('b', 60_000).slot, 1);
    // 枠が埋まっていて、片方が奪える時刻を過ぎていれば、その slot を奪う
    const f = path.join(home, 'gui', 'lease-1.json');
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), stealableAt: Date.now() - 1 }));
    assert.equal((await take('c')).slot, 1);
    assert.deepEqual(gui.currentLeases().map((l) => l.holder), ['a', 'c']);
    gui.release('a');
    assert.deepEqual(gui.currentLeases().map((l) => l.holder), ['c']);
    assert.equal((await take('d')).slot, 0);
    gui.release('c');
    gui.release('d');
    assert.equal(gui.currentLease(), null);
    process.env.GODRA_MAX_GUI = '99';
    await assert.rejects(take('e'), { code: 'USAGE' });
  } finally {
    for (const k of ['GODRA_HOME', 'GODRA_MAX_GUI']) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

test('ウィンドウの自動配置: 同時に開く数の範囲で、重ならず画面に収まる', async () => {
  const { placeWindow } = await import('../src/core/fleet-layout.js');
  for (const max of [2, 3, 4, 6, 9, 16]) {
    const rects = Array.from({ length: max }, (_, slot) => {
      const p = placeWindow({ slot, max, screen: '1920x1080' });
      assert.equal(p.warning, undefined);
      const [x, y] = p.position.split(',').map(Number);
      const [w, h] = p.resolution.split('x').map(Number);
      return { x, y, w, h: h + 40 }; // タイトルバーぶん
    });
    for (const [i, a] of rects.entries()) {
      assert.ok(a.x + a.w <= 1920 && a.y + a.h <= 1080, `max=${max} slot=${i} が画面の外`);
      for (const b of rects.slice(i + 1)) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `max=${max} が重なる`);
    }
  }
  assert.ok(placeWindow({ slot: 0, max: 4, screen: '1920x1080', resolution: '1600x900' }).warning);
});

test('MCP: 一覧・ラベル・上限・worktree の tool。消すものは既定で出さない', async () => {
  const { TOOLS } = await import('../src/mcp/server.js');
  for (const n of ['godra_sessions', 'godra_label', 'godra_limits', 'godra_worktree_new']) assert.ok(TOOLS[n] && !TOOLS[n].gated, n);
  assert.equal(TOOLS.godra_worktree_rm.gated, true);
  const lines = [
    { id: 1, method: 'initialize', params: {} },
    { id: 2, method: 'tools/call', params: { name: 'godra_label', arguments: { cwd: REPO, set: ['via=mcp'] } } },
    { id: 3, method: 'tools/call', params: { name: 'godra_worktree_new', arguments: { cwd: REPO, branch: 'mcp-wt', noStart: true } } },
    { id: 4, method: 'tools/call', params: { name: 'godra_worktree_rm', arguments: { cwd: REPO, target: 'mcp-wt' } } },
  ];
  const rows = (allow) => {
    const r = spawnSync(process.execPath, [BIN, 'mcp'], { env: { ...env, ...(allow ? { GODRA_MCP_ALLOW_EXEC: '1' } : {}) }, encoding: 'utf8', input: `${(allow ? [lines[0], lines[3]] : lines).map((l) => JSON.stringify({ jsonrpc: '2.0', ...l })).join('\n')}\n`, timeout: 120_000 });
    return Object.fromEntries(r.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m.result]));
  };
  const closed = rows(false);
  assert.match(closed[2].content[0].text, /"via": "mcp"/);
  assert.ok(!closed[3].isError, closed[3].content[0].text);
  assert.equal(closed[4].isError, true);
  assert.match(closed[4].content[0].text, /無効です/);
  const open = rows(true);
  assert.ok(!open[4].isError, open[4].content[0].text);
});
