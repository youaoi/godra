// M38: 外部監査（コアの安全性と正しさ）— シェル引用・プロトタイプ汚染・伏せ字の計算量・ソケットの長さ・session.json のロック ほか
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m38-')));
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });
process.env.GODRA_HOME = home; // この単体テストの中の stateDir() 用（子プロセスには個別に渡す）
const GODOT = process.env.GODRA_GODOT || '/Applications/Godot.app/Contents/MacOS/Godot';
const HAVE_GODOT = fs.existsSync(GODOT);

const { sq } = await import('../src/core/shellquote.js');
const { prepareLaunch } = await import('../src/core/debug-launch.js');
const { hubFile } = await import('../src/core/debug-hub.js');
const { loadProjectConfig } = await import('../src/core/dx-project.js');
const { SETTINGS, inheritConfigFile } = await import('../src/core/config.js');
const { redactText, redactLines, MASK } = await import('../src/core/redact.js');
const { socketPath, sessionDir, projectId } = await import('../src/core/paths.js');
const { writeSession, readSession, withFileLock } = await import('../src/core/session.js');
const { ctlRequest, isOwn } = await import('../src/core/ctl.js');
const { prune } = await import('../src/core/ops2-prune.js');

after(() => fs.rmSync(root, { recursive: true, force: true }));

const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, ...opts });

// ---------------------------------------------------------------- S1: シェル引用

const NASTY = ['plain', 'a b', 'a$b', 'a"b', 'a`b', 'a\\b', "a'b", '$(touch X)', '`touch X`', 'a\nb', '', '"$(x)"\'`\\ '];

test('S1: sq は、$ " ` \\ \' 空白・改行を、そのまま 1 つの文字列として渡す（コマンド置換が起きない）', () => {
  for (const s of NASTY) {
    const r = sh('sh', ['-c', `printf %s ${sq(s)}`], { cwd: root });
    assert.equal(r.stdout, s, JSON.stringify(s));
  }
  assert.equal(fs.existsSync(path.join(root, 'X')), false);
});

test('S1: シェル引用の実装は 1 か所（shellquote.js）にまとまっている', () => {
  for (const f of ['debug-launch', 'ops2-profile', 'testkit-covrun']) {
    const text = fs.readFileSync(path.resolve('src/core', `${f}.js`), 'utf8');
    assert.match(text, /import \{ sq \} from '\.\/shellquote\.js'/, f);
    assert.doesNotMatch(text, /const sq =/, f);
  }
});

// 引数をそのまま 1 行ずつ出す、にせの Godot
function fakeGodot(dir) {
  const f = path.join(dir, 'godot');
  fs.writeFileSync(f, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
  return f;
}

test('S1: godot-debug.sh は、$ " ` \\ 空白を含む Godot のパスでも動き、コマンド置換を実行しない', async () => {
  const bad = path.join(root, 'we ird $(touch PWNED) "q" `touch PWNED2` \\ dir');
  fs.mkdirSync(bad, { recursive: true });
  const fake = fakeGodot(bad);
  const marker = (n) => path.join(root, n);
  // --version / --import は、そのまま本物（ここではにせもの）に通る
  const id = 'abcd0001';
  const file = prepareLaunch(id, fake, {});
  const v = sh(file, ['--version'], { cwd: root });
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stdout.trim(), '--version');
  // それ以外は、hub を起こして、--remote-debug を足してから exec する（eval の通り道）
  const r = sh(file, ['--headless', 'a b', '$(touch PWNED3)'], { cwd: root, env: { ...process.env, GODRA_HOME: home } });
  try {
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines[0], '--remote-debug');
    assert.match(lines[1], /^tcp:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(lines.slice(-3), ['--headless', 'a b', '$(touch PWNED3)']);
  } finally {
    try { process.kill(JSON.parse(fs.readFileSync(hubFile(id), 'utf8')).pid, 'SIGTERM'); } catch { /* いない */ }
  }
  for (const n of ['PWNED', 'PWNED2', 'PWNED3']) {
    assert.equal(fs.existsSync(marker(n)) || fs.existsSync(path.join(bad, n)) || fs.existsSync(n), false, n);
  }
});

test('S1: 実物の Godot も、記号だらけのパス（symlink）から --version が通る', { skip: !HAVE_GODOT }, () => {
  const bad = path.join(root, 'real $(touch PWNED4) "x" `y` \\ z');
  fs.mkdirSync(bad, { recursive: true });
  const link = path.join(bad, 'Godot');
  fs.symlinkSync(GODOT, link);
  const file = prepareLaunch('abcd0002', link, {});
  const r = sh(file, ['--version'], { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^4\.\d/);
  assert.equal(fs.existsSync(path.join(root, 'PWNED4')), false);
});

// ---------------------------------------------------------------- S2: プロトタイプ汚染

const toml = (text) => {
  const dir = fs.mkdtempSync(path.join(root, 'p-'));
  fs.writeFileSync(path.join(dir, 'godra.toml'), text);
  return dir;
};

test('S2: [profile.__proto__] / constructor / prototype は、エラー（exit 2）にして、Object.prototype を汚さない', () => {
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    const dir = toml(`[profile.${name}]\nttl = "1m"\nexec.disable = false\n`);
    assert.throws(() => loadProjectConfig(dir, SETTINGS), (e) => e.code === 'CONFIG' && e.exit === 2 && e.message.includes(name), name);
    assert.equal(({}).ttl, undefined);
    assert.equal(({})['exec.disable'], undefined);
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
  }
  // 引用符つきのキーでも同じ
  const dir = toml('[profile."__proto__"]\nttl = "1m"\n');
  assert.throws(() => loadProjectConfig(dir, SETTINGS), /__proto__/);
  assert.equal(({}).ttl, undefined);
});

test('S2: 設定とプロファイルは、プロトタイプのない入れ物で、継承されたキーを「ある」と見なさない', () => {
  const dir = toml('ttl = "7m"\n[profile.ci]\nttl = "3m"\n');
  const c = loadProjectConfig(dir, SETTINGS);
  assert.equal(Object.getPrototypeOf(c.settings), null);
  assert.equal(Object.getPrototypeOf(c.profiles), null);
  assert.equal(Object.getPrototypeOf(c.profiles.ci), null);
  assert.equal(c.settings.toString, undefined);
  assert.equal(c.profiles.constructor, undefined);
  assert.equal(c.settings.ttl.value, '7m');
  assert.equal(c.profiles.ci.ttl.value, '3m');
  const none = loadProjectConfig(path.join(root, 'nothing'), SETTINGS);
  assert.equal(Object.getPrototypeOf(none.settings), null);
  // 設定名にも、__proto__ や toString は通らない
  assert.throws(() => loadProjectConfig(toml('toString = 1\n'), SETTINGS), /未知のキー/);
  assert.throws(() => loadProjectConfig(toml('__proto__ = 1\n'), SETTINGS), /未知のキー/);
});

test('S2: CLI でも、godra.toml の [profile.__proto__] は exit 2 で、メッセージに場所が出る', () => {
  const dir = toml('[profile.__proto__]\nttl = "1m"\n');
  spawnSync('git', ['-C', dir, 'init', '-q']);
  fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n');
  const r = sh(process.execPath, [BIN, 'config'], { cwd: dir, env: { ...process.env, GODRA_HOME: home, NO_COLOR: '1' } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /godra\.toml:\d+/);
});

// ---------------------------------------------------------------- S4: 伏せ字の計算量

const took = (fn) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };

test('S4: 長い英数字の文字列でも、伏せ字は線形の時間で終わる（10 万・100 万文字）', () => {
  const inputs = [
    'a'.repeat(100_000), 'a'.repeat(1_000_000), 'key'.repeat(33_333), 'key'.repeat(333_333),
    'api-'.repeat(250_000), 'a=b '.repeat(100_000), 'key='.repeat(100_000), `key=Bearer${' '.repeat(500_000)}`,
    `x\n${'token'.repeat(100_000)}`,
  ];
  for (const s of inputs) {
    const ms = took(() => redactText(s));
    assert.ok(ms < 1000, `${s.slice(0, 12)}… (${s.length} 文字) が ${ms.toFixed(0)}ms`);
  }
  assert.ok(took(() => redactLines(['a'.repeat(1_000_000)])) < 1000);
});

test('S4: 伏せ字になるものは、今までと同じ', () => {
  const cases = [
    ['api_key=abc123', `api_key=${MASK}`],
    ['password: hunter2', `password: ${MASK}`],
    ['x my-token=zzz y', `x my-token=${MASK} y`],
    ['{"auth":"abc"}', `{"auth":"${MASK}"}`],
    ['foo=bar=key=secret', `foo=bar=key=${MASK}`],
    ['Authorization: Bearer abc.def', `Authorization: ${MASK}`],
    ['Unknown key: jump', 'Unknown key: jump'],
    ['"secret": "v"', `"secret": ${MASK}`],
    ['plain text', 'plain text'],
  ];
  for (const [input, want] of cases) {
    const got = redactText(input);
    assert.ok(got.includes(MASK) === want.includes(MASK), `${input} → ${got}`);
    assert.doesNotMatch(got, /abc123|hunter2|zzz|secret$|abc\.def/);
  }
  assert.equal(redactText('api_key=abc123'), `api_key=${MASK}`);
  assert.equal(redactText('x my-token=zzz y'), `x my-token=${MASK} y`);
  assert.equal(redactText('foo=bar=key=secret'), `foo=bar=key=${MASK}`);
  assert.equal(redactText('Unknown key: jump'), 'Unknown key: jump');
});

// ---------------------------------------------------------------- C1: ソケットの長さ

// macOS の TMPDIR は長いので、ソケットの長さを測るテストは、短い /tmp 直下に置く
const shortRoot = () => fs.realpathSync(fs.mkdtempSync('/tmp/g38-'));
// ctl.sock のパスが、ちょうど target バイトになる GODRA_HOME
const homeOf = (base, id, target) => {
  const fixed = Buffer.byteLength(path.join(base, 'x', 'sessions', id, 'ctl.sock')) - 1;
  assert.ok(target - fixed >= 1, '土台が長すぎます');
  return path.join(base, 'L'.repeat(target - fixed));
};

test('C1: socketPath は、実際のファイル名の長さで判定し、長いときは /tmp/godra-<uid>/ に置く', async () => {
  const base = shortRoot();
  const sockDir = path.join(base, 'socks');
  fs.mkdirSync(sockDir, { mode: 0o700 });
  process.env.GODRA_SOCK_DIR = sockDir;
  const saved = process.env.GODRA_HOME;
  try {
    // ctl.sock なら収まる（100 バイト）が、d<pid>.sock だと超える長さ
    const id = 'deadbeef';
    process.env.GODRA_HOME = homeOf(base, id, 100);
    const ctl = socketPath(id);
    const hub = socketPath(id, 'd1234567.sock');
    assert.equal(Buffer.byteLength(ctl), 100);
    assert.ok(ctl.startsWith(process.env.GODRA_HOME), '短いほうは、セッションのフォルダ');
    assert.ok(hub.startsWith(sockDir), '長いほうは、退避先');
    assert.ok(Buffer.byteLength(hub) <= 100, hub);
    assert.notEqual(path.basename(hub), path.basename(ctl), '退避先でも、ctl とぶつからない');
    // 実際に listen できる
    const server = net.createServer();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(hub, resolve); });
    await new Promise((r) => server.close(r));
    // 短い GODRA_HOME なら、どちらもセッションのフォルダ
    process.env.GODRA_HOME = path.join(base, 'h');
    assert.ok(socketPath(id, 'd1234567.sock').startsWith(process.env.GODRA_HOME));
  } finally {
    process.env.GODRA_HOME = saved;
    delete process.env.GODRA_SOCK_DIR;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('C1: 長い GODRA_HOME でも godra debug start が動く（実際の Godot）', { skip: !HAVE_GODOT }, () => {
  const base = shortRoot();
  const proj = path.join(base, 'p');
  fs.cpSync(path.resolve('test/fixtures/debug'), proj, { recursive: true });
  const long = homeOf(base, projectId(proj), 100); // debug-hub の d<pid>.sock は、これより長くなる
  fs.mkdirSync(long, { recursive: true });
  const socks = path.join(base, 's');
  fs.mkdirSync(socks, { mode: 0o700 });
  const env = { ...process.env, GODRA_HOME: long, GODRA_SOCK_DIR: socks, NO_COLOR: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT', 'GODRA_SOCK_DIR'].includes(k)) delete env[k];
  const run = (args) => sh(process.execPath, [BIN, ...args], { cwd: proj, env, timeout: 120_000 });
  try {
    const r = run(['debug', 'start', '--frozen', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const ps = JSON.parse(run(['ps', '--json']).stdout).result;
    assert.equal(ps.length, 1);
    assert.equal(ps[0].status, 'ready');
    assert.ok(fs.readdirSync(socks).some((n) => /\.d\d+\.sock$/.test(n)), 'hub のソケットは、退避先にある');
  } finally {
    run(['stop', '--all', '--force']);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- C2: session.json のロック

const modUrl = (f) => pathToFileURL(path.resolve('src/core', f)).href;

test('C2: 複数のプロセスが同時に writeSession しても、更新が消えない', async () => {
  const id = 'lock0001';
  fs.mkdirSync(sessionDir(id), { recursive: true });
  writeSession(id, { base: true });
  const N = 6;
  const K = 25;
  const code = `
    import { writeSession } from ${JSON.stringify(modUrl('session.js'))};
    const i = process.argv[1];
    for (let k = 0; k < ${K}; k++) writeSession(${JSON.stringify(id)}, { ['p' + i + '_' + k]: k });
  `;
  const kids = Array.from({ length: N }, (_, i) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code, String(i)], { env: { ...process.env, GODRA_HOME: home }, stdio: 'inherit' });
    c.on('exit', (s) => (s === 0 ? resolve() : reject(new Error(`child ${i} exit ${s}`))));
  }));
  await Promise.all(kids);
  const s = readSession(id);
  const keys = Object.keys(s).filter((k) => k.startsWith('p'));
  assert.equal(keys.length, N * K, `消えた更新: ${N * K - keys.length} 件`);
  assert.equal(s.base, true);
  assert.equal(fs.existsSync(path.join(sessionDir(id), 'session.json.lock')), false, 'ロックを残さない');
});

test('C2: 持ち主が死んだロック・古すぎるロック・居座るロックは、掃除して進む（永久に待たない）', () => {
  const id = 'lock0002';
  fs.mkdirSync(sessionDir(id), { recursive: true });
  const lock = path.join(sessionDir(id), 'session.json.lock');
  // 1) 持ち主が死んでいる（存在しない pid）
  fs.writeFileSync(lock, '999999:0:dead');
  let ms = took(() => writeSession(id, { a: 1 }));
  assert.ok(ms < 1000, `${ms}ms`);
  // 2) 壊れた中身（pid が読めない）でも、待ちの上限で奪う
  fs.writeFileSync(lock, 'garbage');
  ms = took(() => withFileLock(path.join(sessionDir(id), 'session.json'), () => fs.writeFileSync(path.join(sessionDir(id), 'session.json'), JSON.stringify({ ...readSession(id), b: 2 })), { waitMs: 300 }));
  assert.ok(ms < 3000, `${ms}ms`);
  // 3) 生きている持ち主（このプロセス）が居座っても、上限で奪う
  fs.writeFileSync(lock, `${process.pid}:0:alive`);
  ms = took(() => withFileLock(path.join(sessionDir(id), 'session.json'), () => 1, { waitMs: 300 }));
  assert.ok(ms >= 250 && ms < 3000, `${ms}ms`);
  assert.deepEqual([readSession(id).a, readSession(id).b], [1, 2]);
  assert.equal(fs.existsSync(lock), false);
});

test('C2: セッションのフォルダが無くても、writeSession は従来どおりのエラーで終わる（ロックで固まらない）', () => {
  assert.throws(() => writeSession('nodir0001', { a: 1 }), (e) => e.code === 'ENOENT');
});

// ---------------------------------------------------------------- C3: isOwn

test('C3: isOwn は、継承されたキーを「ある」と見なさない', () => {
  const handlers = { ping: () => 1 };
  assert.equal(isOwn(handlers, 'ping'), true);
  for (const k of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) assert.equal(isOwn(handlers, k), false, k);
  assert.equal(isOwn(handlers, undefined), false);
  assert.equal(isOwn(handlers, 5), false);
  assert.equal(isOwn(null, 'ping'), false);
  assert.equal(isOwn(Object.create(null, { x: { value: 1, enumerable: true } }), 'x'), true);
});

// ---------------------------------------------------------------- C5: determinism が config.json を引き継ぐ

test('C5: inheritConfigFile は、利用者の config.json を使い捨ての置き場へ写す（無ければ何もしない）', () => {
  const dest = fs.mkdtempSync(path.join(root, 'det-'));
  inheritConfigFile(dest);
  assert.equal(fs.existsSync(path.join(dest, 'config.json')), false);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ exec: { disable: true } }));
  try {
    inheritConfigFile(dest);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest, 'config.json'), 'utf8')), { exec: { disable: true } });
  } finally { fs.rmSync(path.join(home, 'config.json')); }
});

test('C5: godra determinism の内側の Godot の起動環境に、利用者の config.json が引き継がれる（実際の Godot）', { skip: !HAVE_GODOT }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(root, 'det-')));
  const proj = path.join(base, 'proj');
  fs.cpSync(path.resolve('test/fixtures/determinism'), proj, { recursive: true });
  const h = path.join(base, 'home');
  fs.mkdirSync(h, { recursive: true });
  const seen = path.join(base, 'seen.json');
  // 本物の Godot を呼ぶ前に、そのときの GODRA_HOME（内側の使い捨ての置き場）にある config.json を写し取る
  const spy = path.join(base, 'godot-spy');
  fs.writeFileSync(spy, `#!/bin/sh\n[ -f "$GODRA_HOME/config.json" ] && cp "$GODRA_HOME/config.json" ${sq(seen)}\nexec ${sq(GODOT)} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, GODRA_HOME: h, NO_COLOR: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
  const seq = path.join(base, 'seq.json');
  fs.writeFileSync(seq, JSON.stringify([{ kind: 'key', key: 'Space', at: '5f' }]));
  fs.writeFileSync(path.join(h, 'config.json'), JSON.stringify({ exec: { disable: true } }));
  const r = sh(process.execPath, [BIN, 'determinism', '--steps', seq, '--godot', spy, '--json', '--rng-seed', '42', '--clock', '2026-12-31T23:59:58'], { cwd: proj, env, timeout: 240_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(seen), '内側の起動に config.json が無い');
  assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { exec: { disable: true } });
  sh(process.execPath, [BIN, 'stop', '--all', '--force'], { cwd: proj, env });
});

// ---------------------------------------------------------------- C6: ctl の壊れた行

test('C6: ctlRequest は、壊れた応答の行で落ちず、DEAD で reject する', async () => {
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g38c-')), 's.sock');
  const cases = ['not json\n', '{"ok":true,\n', '[1,2\n', 'null\n', '{"ok":false}\n'];
  for (const line of cases) {
    const server = net.createServer((c) => { c.on('data', () => c.write(line)); });
    await new Promise((r) => server.listen(sock, r));
    try {
      await assert.rejects(ctlRequest(sock, 'ping', {}, 3000), (e) => e.code === 'DEAD' || e.code === 'ERROR', JSON.stringify(line));
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(sock, { force: true });
    }
  }
  // 正しい応答は、今までどおり
  const server = net.createServer((c) => { c.on('data', () => c.write('{"id":1,"ok":true,"result":{"v":1}}\n')); });
  await new Promise((r) => server.listen(sock, r));
  try { assert.deepEqual(await ctlRequest(sock, 'ping', {}, 3000), { v: 1 }); } finally { server.close(); }
});

// ---------------------------------------------------------------- C8: prune

test('C8: prune は、ログを直接 lstat して数える（古いログは消し、新しいものは残す）', () => {
  const id = 'prune001';
  const dir = sessionDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'godot.log');
  const fresh = path.join(dir, 'supervisor.log');
  fs.writeFileSync(old, 'x'.repeat(10));
  fs.writeFileSync(fresh, 'y');
  const past = (Date.now() - 100 * 86_400_000) / 1000;
  fs.utimesSync(old, past, past);
  const r = prune({ dryRun: true, days: 30 });
  const paths = r.removed.map((x) => x.path);
  assert.ok(paths.includes(old), JSON.stringify(r.removed));
  assert.ok(!paths.includes(fresh));
  assert.ok(fs.existsSync(old), 'dryRun は消さない');
  prune({ days: 30 });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
});
