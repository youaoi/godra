// M48: 共通のプリミティブ（fsutil / bytes / subproc）の単体と、置き換えた各所のファイル権限
// 外部監査の保守性 M2: 原子的な書き込み・バイト数の読み取り・CLI の子プロセス呼び出しの、コピペ重複を 1 か所にまとめた
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m48-')));
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });
process.env.GODRA_HOME = home; // 本物の ~/.local/state/godra は使わない
const SRC = path.resolve('src');
const mode = (f) => fs.statSync(f).mode & 0o777;
const tmps = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
const fresh = (name) => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };

const fsu = await import('../src/core/fsutil.js');
const { parseByteSize, parseBytes, bytesOf } = await import('../src/core/bytes.js');
const { runGodra, plain, godraBin } = await import('../src/core/subproc.js');

after(() => fs.rmSync(root, { recursive: true, force: true }));

// ---------------------------------------------------------------- fsutil

test('writeAtomic: mode 0600 を指定どおりにする。指定がなければ、writeFileSync の既定（umask に従う）', () => {
  const d = fresh('fs-mode');
  fsu.writeAtomic(path.join(d, 'secret'), 'x', { mode: 0o600 });
  assert.equal(mode(path.join(d, 'secret')), 0o600);
  fsu.writeAtomic(path.join(d, 'plain'), 'x');
  fs.writeFileSync(path.join(d, 'ref'), 'x');
  assert.equal(mode(path.join(d, 'plain')), mode(path.join(d, 'ref')), '既定は、普通に書いたファイルと同じ');
  assert.deepEqual(tmps(d), []);
});

test('writeAtomic: chmod: true は umask に関係なく mode ちょうど。なければ umask に従う', () => {
  const d = fresh('fs-chmod');
  const old = process.umask(0o077);
  try {
    fsu.writeAtomic(path.join(d, 'a'), 'x', { mode: 0o644 });
    fsu.writeAtomic(path.join(d, 'b'), 'x', { mode: 0o644, chmod: true });
  } finally { process.umask(old); }
  assert.equal(mode(path.join(d, 'a')), 0o600, 'umask で削られる');
  assert.equal(mode(path.join(d, 'b')), 0o644, 'chmod で、指定どおり');
});

test('writeAtomic: 既にあるものを、置き換える（権限も、新しいもの）', () => {
  const d = fresh('fs-replace');
  const f = path.join(d, 'f');
  fs.writeFileSync(f, 'old', { mode: 0o666 });
  fsu.writeAtomic(f, 'new', { mode: 0o600 });
  assert.equal(fs.readFileSync(f, 'utf8'), 'new');
  assert.equal(mode(f), 0o600);
  assert.deepEqual(tmps(d), []);
});

test('writeAtomic: 置き先がシンボリックリンクなら、リンクごと置き換える（リンク先には書かない）', () => {
  const d = fresh('fs-symlink');
  const target = path.join(d, 'outside');
  fs.writeFileSync(target, 'keep');
  const link = path.join(d, 'link');
  fs.symlinkSync(target, link);
  fsu.writeAtomic(link, 'new', { mode: 0o600 });
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(link, 'utf8'), 'new');
});

test('writeAtomic: 親フォルダが無ければ ENOENT（一時ファイルも残らない）。mkdir を渡せば作る（数値ならその権限で）', () => {
  const d = fresh('fs-nodir');
  assert.throws(() => fsu.writeAtomic(path.join(d, 'no', 'such', 'f'), 'x'), { code: 'ENOENT' });
  assert.deepEqual(fs.readdirSync(d), []);
  fsu.writeAtomic(path.join(d, 'a', 'b', 'f'), 'x', { mkdir: true });
  assert.equal(fs.readFileSync(path.join(d, 'a', 'b', 'f'), 'utf8'), 'x');
  fsu.writeAtomic(path.join(d, 'priv', 'f'), 'x', { mkdir: 0o700, mode: 0o600 });
  assert.equal(mode(path.join(d, 'priv')), 0o700);
});

test('writeAtomic: rename に失敗しても、一時ファイルを残さない（置き先が空でないフォルダ）', () => {
  const d = fresh('fs-fail');
  fs.mkdirSync(path.join(d, 'target'));
  fs.writeFileSync(path.join(d, 'target', 'inside'), 'x');
  assert.throws(() => fsu.writeAtomic(path.join(d, 'target'), 'x'));
  assert.deepEqual(tmps(d), []);
  assert.equal(fs.readFileSync(path.join(d, 'target', 'inside'), 'utf8'), 'x', 'もとのものは壊れない');
});

test('writeTemp: 失敗しても、一時ファイルを残さない（データが書けない）', () => {
  const d = fresh('fs-temp-fail');
  assert.throws(() => fsu.writeTemp(path.join(d, 'f'), { not: 'a string' }));
  assert.deepEqual(fs.readdirSync(d), []);
});

test('tempPathFor: 同じフォルダの中で、衝突しない（pid だけに頼らない）。tag は名前に入る', () => {
  const f = path.join(root, 'x', 'override.cfg');
  const names = new Set(Array.from({ length: 2000 }, () => fsu.tempPathFor(f)));
  assert.equal(names.size, 2000);
  for (const n of names) {
    assert.equal(path.dirname(n), path.dirname(f));
    assert.match(path.basename(n), /^override\.cfg\.\d+-[0-9a-f]{8}\.tmp$/);
  }
  // inject の .git/info/exclude の絞り込み（override.cfg.godra-*.tmp）に当たる
  assert.match(path.basename(fsu.tempPathFor(f, { tag: 'godra-' })), /^override\.cfg\.godra-\d+-[0-9a-f]{8}\.tmp$/);
});

test('writeAtomic: 読む側は、書き込みの途中（空・半端な内容）を見ない（別プロセスが書き続ける間に読む）', async () => {
  const d = fresh('fs-atomic');
  const f = path.join(d, 'f');
  const A = 'a'.repeat(300_000);
  const B = 'b'.repeat(300_000);
  fsu.writeAtomic(f, A);
  const writer = `
    import { writeAtomic } from ${JSON.stringify(path.join(SRC, 'core', 'fsutil.js'))};
    const A = 'a'.repeat(300000), B = 'b'.repeat(300000);
    for (let i = 0; i < 300; i++) writeAtomic(${JSON.stringify(f)}, i % 2 ? A : B, { mode: 0o600 });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', writer], { stdio: 'ignore' });
  const done = new Promise((r) => child.on('close', r));
  let reads = 0;
  let finished = false;
  done.then(() => { finished = true; });
  while (!finished) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(text === A || text === B, `途中の内容を見た（長さ ${text.length}）`);
    reads++;
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(await done, 0);
  assert.ok(reads > 5, `読めた回数 ${reads}`);
  assert.deepEqual(tmps(d), []);
});

test('writeAtomic: 同時に書いても壊れない（4 プロセスが同じファイルへ。一時ファイルは衝突せず、残らない）', async () => {
  const d = fresh('fs-concurrent');
  const f = path.join(d, 'f');
  const code = (c) => `
    import { writeJsonAtomic } from ${JSON.stringify(path.join(SRC, 'core', 'fsutil.js'))};
    for (let i = 0; i < 150; i++) writeJsonAtomic(${JSON.stringify(f)}, { who: ${c}, i, pad: 'x'.repeat(5000) }, { mode: 0o600 });
  `;
  const codes = await Promise.all([0, 1, 2, 3].map((c) => new Promise((r) => spawn(process.execPath, ['--input-type=module', '-e', code(c)], { stdio: 'ignore' }).on('close', r))));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  const v = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(v.i, 149);
  assert.equal(mode(f), 0o600);
  assert.deepEqual(tmps(d), []);
});

test('writeJsonAtomic: 既定は 2 スペースの整形（末尾の改行なし）、space: 0 なら 1 行', () => {
  const d = fresh('fs-json');
  fsu.writeJsonAtomic(path.join(d, 'a.json'), { a: [1] });
  assert.equal(fs.readFileSync(path.join(d, 'a.json'), 'utf8'), JSON.stringify({ a: [1] }, null, 2));
  fsu.writeJsonAtomic(path.join(d, 'b.json'), { a: [1] }, { space: 0, mode: 0o600 });
  assert.equal(fs.readFileSync(path.join(d, 'b.json'), 'utf8'), '{"a":[1]}');
  assert.equal(mode(path.join(d, 'b.json')), 0o600);
});

test('writeFileExclusive: 既にあれば EEXIST で、中身を変えない。force なら上書き。mode / chmod', () => {
  const d = fresh('fs-excl');
  const f = path.join(d, 'f');
  fsu.writeFileExclusive(f, 'one', { mode: 0o600 });
  assert.equal(mode(f), 0o600);
  assert.throws(() => fsu.writeFileExclusive(f, 'two', { mode: 0o600 }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(f, 'utf8'), 'one');
  fs.chmodSync(f, 0o666);
  fsu.writeFileExclusive(f, 'three', { mode: 0o600, force: true, chmod: true });
  assert.equal(fs.readFileSync(f, 'utf8'), 'three');
  assert.equal(mode(f), 0o600, '既存のファイルの緩い権限も、0600 に直す');
  assert.throws(() => fsu.writeFileExclusive(path.join(d, 'no', 'f'), 'x'), { code: 'ENOENT' });
});

test('linkNoReplace: linked / exists。置き換えない', () => {
  const d = fresh('fs-link');
  fs.writeFileSync(path.join(d, 'src'), 'mine');
  fs.writeFileSync(path.join(d, 'taken'), 'theirs');
  assert.equal(fsu.linkNoReplace(path.join(d, 'src'), path.join(d, 'new')), 'linked');
  assert.equal(fsu.linkNoReplace(path.join(d, 'src'), path.join(d, 'taken')), 'exists');
  assert.equal(fs.readFileSync(path.join(d, 'taken'), 'utf8'), 'theirs');
  assert.throws(() => fsu.linkNoReplace(path.join(d, 'missing'), path.join(d, 'x')), { code: 'ENOENT' });
});

test('readJson: 無い・壊れているときは fallback（既定 null）', () => {
  const d = fresh('fs-read');
  fs.writeFileSync(path.join(d, 'ok.json'), '{"a":1}');
  fs.writeFileSync(path.join(d, 'bad.json'), '{');
  assert.deepEqual(fsu.readJson(path.join(d, 'ok.json')), { a: 1 });
  assert.equal(fsu.readJson(path.join(d, 'bad.json')), null);
  assert.deepEqual(fsu.readJson(path.join(d, 'none.json'), []), []);
});

// ---------------------------------------------------------------- bytes

test('bytes: 1k / 1KB / 1.5m / 512M / 4G / 100 / 20MiB を同じに読む。互換の再エクスポートも同じ関数', async () => {
  const cases = { '1k': 1024, '1K': 1024, '1KB': 1024, '1kb': 1024, '1KiB': 1024, '1.5m': 1572864, '512M': 536870912, '512MB': 536870912, '4G': 4294967296, '100': 100, '0': 0, ' 2g ': 2147483648, '20 M': 20971520, '0.5K': 512, 20: 20 };
  for (const [text, want] of Object.entries(cases)) {
    assert.equal(parseByteSize(text), want, text);
    assert.equal(parseBytes(text, '--x'), want, text);
    assert.equal(bytesOf(text, -1), want, text);
  }
  assert.equal(parseByteSize(20 * 1024 ** 2), 20 * 1024 ** 2, '数値');
  const lim = await import('../src/core/fleet-limits.js');
  const pr = await import('../src/core/ops2-prune.js');
  assert.equal(lim.parseBytes, parseBytes);
  assert.equal(pr.bytesOf, bytesOf);
});

test('bytes: 読めないものは、parseBytes が USAGE（文言はそのまま）、bytesOf が fallback、parseByteSize が null', () => {
  for (const bad of ['', 'abc', '-1', '1T', '1.5.2M', 'M', '12 34', '1MBB', 'NaN', null, undefined]) {
    assert.equal(parseByteSize(bad), null, String(bad));
    assert.equal(bytesOf(bad, 'fb'), 'fb', String(bad));
  }
  assert.throws(() => parseBytes('12x', 'GODRA_MAX_MEMORY'), (e) => e.code === 'USAGE' && e.exit === 2 && e.message === 'GODRA_MAX_MEMORY は 512M や 4G の形で指定してください（指定: "12x"）');
});

// ---------------------------------------------------------------- subproc

test('subproc: godra を呼んで { code, out, err } を返す。投げない', async () => {
  const r = await runGodra(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.out, JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
  assert.equal(r.err, '');
  assert.equal(r.timedOut, false);
  assert.equal(r.error, undefined);
  assert.ok(r.durationMs >= 0);
  const bad = await runGodra(['no-such-command']);
  assert.notEqual(bad.code, 0);
  assert.ok(bad.err.length > 0);
  assert.deepEqual(Object.keys(plain(bad)).sort(), ['code', 'err', 'out']);
  assert.ok(fs.existsSync(godraBin()));
});

const script = (name, body) => { const f = path.join(root, name); fs.writeFileSync(f, body); return f; };

test('subproc: cwd と env を渡す。stdin を渡せる。前後の空白は除く', async () => {
  const bin = script('echo.mjs', "let s=''; process.stdin.on('data',d=>s+=d).on('end',()=>console.log(`  ${process.cwd()}|${process.env.M48_X}|${s}  `));");
  const d = fresh('sp-cwd');
  const r = await runGodra([], { bin, cwd: d, env: { ...process.env, M48_X: 'yes' }, stdin: 'hello' });
  assert.equal(r.code, 0);
  assert.equal(r.out, `${fs.realpathSync(d)}|yes|hello`);
});

test('subproc: stdin を読まずに終わる子でも、EPIPE で落ちない', async () => {
  const bin = script('noread.mjs', 'process.exit(3);');
  const r = await runGodra([], { bin, stdin: 'x'.repeat(5_000_000) });
  assert.equal(r.code, 3);
});

test('subproc: timeoutMs で SIGKILL し、timedOut と signal を返す', async () => {
  const bin = script('hang.mjs', 'setInterval(() => {}, 1000);');
  const t0 = Date.now();
  const r = await runGodra([], { bin, timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.equal(r.signal, 'SIGKILL');
  assert.equal(r.code, null);
  assert.ok(Date.now() - t0 < 5000);
});

test('subproc: AbortSignal で止められる', async () => {
  const bin = script('hang2.mjs', 'setInterval(() => {}, 1000);');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const r = await runGodra([], { bin, signal: ac.signal });
  assert.equal(r.signal, 'SIGKILL');
  assert.equal(r.timedOut, false);
});

test('subproc: 起動できなければ code 1 と error（投げない）。plain は err に原因を入れる', async () => {
  const r = await runGodra(['--version'], { cwd: path.join(root, 'no', 'such', 'dir') });
  assert.equal(r.code, 1);
  assert.ok(r.error instanceof Error);
  assert.equal(plain(r).err, r.error.message);
});

test('subproc: captureLimit を超えた出力は溜めない（暴走した出力で、メモリを使い切らない）', async () => {
  const bin = script('flood.mjs', "const chunk = 'x'.repeat(65536); let n = 0; const go = () => { while (n++ < 400) { if (!process.stdout.write(chunk)) return process.stdout.once('drain', go); } }; go();");
  const r = await runGodra([], { bin, captureLimit: 100_000 });
  assert.equal(r.code, 0);
  assert.ok(r.out.length >= 100_000 && r.out.length <= 100_000 + 65536 * 2, `長さ ${r.out.length}`);
});

test('subproc: 多バイト文字が、チャンクの境目で割れても壊れない', async () => {
  const bin = script('mb.mjs', "const s = 'あ'.repeat(100000); process.stdout.write(Buffer.from(s).subarray(0, 100001)); setTimeout(() => process.stdout.write(Buffer.from(s).subarray(100001)), 50);");
  const r = await runGodra([], { bin });
  assert.equal(r.out, 'あ'.repeat(100000));
});

// ---------------------------------------------------------------- 置き換えた各所のファイル権限（置き換え前と同じ）

test('権限の一覧: session.json / result / labels / snapshot / journal / hub.json / egg-token / egg-id / .godraegg ほか', async () => {
  const state = path.join(home, 'sessions');
  const sid = 'm48aaaa1';
  const sdir = path.join(state, sid);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const old = process.umask(0o022);
  try {
    const session = await import('../src/core/session.js');
    session.writeSession(sid, { id: sid, remote: { token: 'secret' } });
    assert.equal(mode(path.join(sdir, 'session.json')), 0o600);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8')).remote.token, 'secret');
    assert.equal(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'), JSON.stringify({ id: sid, remote: { token: 'secret' } }, null, 2), '整形は 2 スペース（今までどおり）');
    session.writeJsonAtomic(path.join(sdir, 'result-abc.json'), { ok: true });
    assert.equal(mode(path.join(sdir, 'result-abc.json')), 0o600, 'start-<nonce> の結果');

    const fleet = await import('../src/core/fleet.js');
    fleet.updateLabels(sid, [['a', 'b']]);
    assert.equal(mode(path.join(sdir, 'labels.json')), 0o600);
    assert.equal(fs.readFileSync(path.join(sdir, 'labels.json'), 'utf8'), '{"a":"b"}', '1 行');

    const snaps = await import('../src/core/snapshots.js');
    snaps.save(sid, 'one', { a: 1 });
    assert.equal(mode(snaps.savedPath(sid, 'one')), 0o600);
    assert.throws(() => snaps.save(sid, 'one', { a: 2 }), { code: 'EXISTS' });
    snaps.save(sid, 'one', { a: 2 }, { force: true });
    assert.deepEqual(snaps.read(sid, 'one'), { a: 2 });

    const hub = await import('../src/core/debug-hub.js');
    hub.writeJson(path.join(sdir, 'hub.json'), { port: 1 });
    assert.equal(mode(path.join(sdir, 'hub.json')), 0o600);
    assert.equal(fs.readFileSync(path.join(sdir, 'hub.json'), 'utf8'), '{"port":1}');

    const cov = await import('../src/core/testkit-covrun.js');
    cov.writeAtomic(path.join(sdir, 'cov.json'), '{}');
    assert.equal(mode(path.join(sdir, 'cov.json')), 0o600);
    const prof = await import('../src/core/ops2-profile.js');
    prof.writeAtomic(path.join(sdir, 'prof.json'), '{}');
    assert.equal(mode(path.join(sdir, 'prof.json')), 0o600);
    assert.deepEqual(cov.readJson(path.join(sdir, 'cov.json')), {});
    assert.equal(prof.readJson(path.join(sdir, 'none.json')), null);

    // override.cfg: 新規は 0644、元があれば元の権限、退避は 0600、journal は 0600（以前は 0644。秘密ではないが、セッションの記録）
    const inj = await import('../src/core/inject.js');
    const proj = path.join(root, 'proj');
    const bridge = path.join(root, 'bridge');
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(bridge, { recursive: true });
    execFileSync('git', ['-C', proj, 'init', '-q']);
    const jf = path.join(sdir, 'journal.json');
    fs.writeFileSync(path.join(proj, 'override.cfg'), '[a]\nb=1\n', { mode: 0o640 });
    fs.chmodSync(path.join(proj, 'override.cfg'), 0o640);
    inj.inject({ projectDir: proj, bridgeDir: bridge, sessionId: sid, journalFile: jf, mergeOverride: true });
    assert.equal(mode(jf), 0o600);
    assert.equal(mode(`${jf}.override.orig`), 0o600);
    assert.equal(mode(path.join(proj, 'override.cfg')), 0o640, '元の権限を引き継ぐ');
    assert.deepEqual(tmps(proj), []);
    inj.retract(jf);
    assert.equal(fs.readFileSync(path.join(proj, 'override.cfg'), 'utf8'), '[a]\nb=1\n', '元に戻る');
    assert.equal(mode(path.join(proj, 'override.cfg')), 0o640);
    fs.rmSync(path.join(proj, 'override.cfg'));
    inj.inject({ projectDir: proj, bridgeDir: bridge, sessionId: sid, journalFile: jf });
    assert.equal(mode(path.join(proj, 'override.cfg')), 0o644);
    inj.retract(jf);
    assert.deepEqual(tmps(proj), []);
    assert.deepEqual(tmps(sdir), []);

    // egg: トークン・ID・.godraegg は、umask に関係なく 0600
    process.umask(0o000);
    const tok = await import('../src/core/egg-token.js');
    const t = tok.loadOrCreateToken();
    assert.equal(mode(tok.tokenPath()), 0o600);
    assert.match(t.token, /^[0-9a-f]{64}$/);
    assert.equal(tok.loadOrCreateToken().token, t.token, '2 回目は同じ');
    const rotated = tok.loadOrCreateToken({ rotate: true });
    assert.notEqual(rotated.token, t.token);
    assert.equal(mode(tok.tokenPath()), 0o600);
    const eid = await import('../src/core/egg-id.js');
    const id = eid.loadOrCreateId();
    assert.equal(mode(eid.idPath()), 0o600);
    assert.equal(eid.loadOrCreateId().id, id.id);
    const pf = await import('../src/core/egg-pairfile.js');
    const pd = path.join(root, 'pf');
    const w = pf.writePairFile(pd, 'godraegg://x');
    assert.equal(mode(w.file), 0o600);
    assert.throws(() => pf.writePairFile(pd, 'godraegg://y'), { code: 'EXISTS' });
    fs.chmodSync(w.file, 0o666);
    pf.writePairFile(pd, 'godraegg://y', { force: true });
    assert.equal(mode(w.file), 0o600, '--force は、緩い既存のファイルも 0600 にする');
    assert.equal(fs.readFileSync(w.file, 'utf8'), 'godraegg://y');
    assert.deepEqual(tmps(home), []);
  } finally { process.umask(old); }
});

test('成果物（スクリーンショットなど）は、今までどおり既定の権限。親フォルダは作る', async () => {
  const sk = await import('../src/core/shotkit.js');
  const old = process.umask(0o022);
  try {
    sk.writeFile(path.join(root, 'out', 'deep', 'a.png'), Buffer.from('x'));
    assert.equal(mode(path.join(root, 'out', 'deep', 'a.png')), 0o644);
    assert.deepEqual(tmps(path.join(root, 'out', 'deep')), []);
  } finally { process.umask(old); }
});

test('home に、一時ファイルが残っていない', () => {
  const left = [];
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.lstatSync(p).isDirectory()) walk(p); else if (n.endsWith('.tmp')) left.push(p);
    }
  })(root);
  assert.deepEqual(left, []);
});

// ---------------------------------------------------------------- 重複が戻らないための確認

test('重複が戻らない: renameSync(tmp, …) の手書き・godra.js を呼ぶ spawn は、共通の道具だけ', () => {
  const files = [];
  (function walk(d) { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } })(SRC);
  const own = new Set(['core/fsutil.js', 'core/subproc.js'].map((f) => path.join(SRC, f)));
  // 例外: egg-id.js は、writeTemp の一時ファイルを link（無ければ作る）→ だめなら rename（置き換える）で公開する（fsutil の部品の組み合わせ）。
  // fleet-cache.js（コピー中の .godot）と savestate.js（保存中のフォルダ）は、ファイルでなくフォルダを rename で公開する。名前の pid で残骸を掃除する別の仕組み
  const dirOrLink = new Set(['core/egg-id.js', 'core/fleet-cache.js', 'core/savestate.js'].map((x) => path.join(SRC, x)));
  for (const f of files) {
    if (own.has(f) || f.startsWith(path.join(SRC, 'supervisor'))) continue; // supervisor は別の担当
    const text = fs.readFileSync(f, 'utf8');
    const rel = path.relative(SRC, f);
    if (!dirOrLink.has(f)) {
      assert.doesNotMatch(text, /\$\{process\.pid\}\.tmp/, `${rel}: 一時ファイル名の手書き（fsutil を使う）`);
      assert.doesNotMatch(text, /renameSync\(tmp,/, `${rel}: rename での公開の手書き（fsutil を使う）`);
    }
    assert.doesNotMatch(text, /'bin', 'godra\.js'/, `${rel}: godra の呼び出しの手書き（subproc を使う）`);
    if (f !== path.join(SRC, 'core', 'time.js')) assert.doesNotMatch(text, /Atomics\.wait\(new Int32Array/, `${rel}: 同期の待ちの手書き（time.js の sleepSync）`);
  }
});
