// M55: 再監査（core / supervisor / リリース / userdir）の修正。Godot の要らないもの（単体）
//  S14: userdir の検証 — 状態フォルダ（GODRA_HOME）の中と親は断る。--data shared は Godot の user:// の置き場だけ（project.godot の custom_user_dir_name も）
//  M2 : 利用者向けでない文書（docs/features/audit-core.md）をパッケージに入れない
//  S12: 個人のローカルパスの検出は汎用（/Users/<名>・/home/<名>・C:\Users\<名>）。リポジトリに実ユーザー名を残さない
//  S13: release.yml の npm 更新は --ignore-scripts、action.yml のシナリオ引数の前に --
//  C7 : lock.js は link が使えない FS で wx にフォールバック。acquireLock の失敗も、結果ファイルに構造化エラーを残す
//  C8 : GUI の貸出ロックは、持ち主を確かめてから消す（取り直されたロックを消さない）
//  C9 : runImport の spawn 失敗で、Promise が解決しないことも fd が漏れることもない。import.log は 0600
//  M1 : （保存の一時名・minimize の一時ファイルは、実 Godot の m56 で確かめる）
//  S15: godra doctor は、状態フォルダの権限が緩い・他人の所有なら警告する（止めない）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m55-')));
const state = path.join(root, 'state');
process.env.GODRA_HOME = state; // 単体のテストが、本物の状態ディレクトリに書かないように
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { USERDIR_ALLOW_ENV, allowedRoots, checkUserDir, customUserDirName } = await import('../src/core/userdir-guard.js');
const { dataHome } = await import('../src/core/paths.js');

// ------------------------------------------------------------ S14: userdir の検証

const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return d; };

test('S14: 状態フォルダの中と、その親は、許可の設定（--data・GODRA_USERDIR_ALLOW）があっても断る。自セッションの隔離データだけは通る', () => {
  const id = 'aaaa1111';
  const home = mk(dataHome(id), 'Library', 'Application Support', 'Godot', 'app_userdata', 'p');
  assert.ok(checkUserDir(home, { data: 'isolated', id, env: {} }), '自セッションの隔離データは通る');
  // 状態フォルダの中（egg-token・config.json・exec.log がある）
  fs.writeFileSync(path.join(state, 'egg-token'), 'x'.repeat(64));
  mk(state, 'sessions', id);
  const other = mk(state, 'data', 'bbbb2222', 'home');
  for (const bad of [state, path.join(state, 'sessions', id), path.join(state, 'egg-token'), other, path.join(state, 'data'), path.join(state, 'data', id)]) {
    assert.equal(checkUserDir(bad, { data: 'isolated', id, env: {} }), null, `isolated: ${bad}`);
    assert.equal(checkUserDir(bad, { data: state, id, env: {} }), null, `--data <状態フォルダ>: ${bad}`);
    assert.equal(checkUserDir(bad, { data: 'isolated', id, env: { [USERDIR_ALLOW_ENV]: state } }), null, `GODRA_USERDIR_ALLOW: ${bad}`);
  }
  // 親（状態フォルダを含む場所）も断る。許可で親を指定しても同じ
  for (const bad of [root, path.dirname(root), os.homedir(), '/']) {
    assert.equal(checkUserDir(bad, { data: root, id, env: {} }), null, `--data が親: ${bad}`);
    assert.equal(checkUserDir(bad, { data: 'isolated', id, env: { [USERDIR_ALLOW_ENV]: root } }), null, `ALLOW が親: ${bad}`);
  }
  // 状態フォルダの外の兄弟は、ふつうに通る（--data <パス>）
  const sibling = mk(root, 'sibling-data', 'x');
  assert.ok(checkUserDir(sibling, { data: path.join(root, 'sibling-data'), id, env: {} }));
  // 状態フォルダが symlink 越しでも、実体で比べる
  const viaLink = path.join(root, 'link-to-state');
  fs.symlinkSync(state, viaLink);
  assert.equal(checkUserDir(path.join(viaLink, 'sessions'), { data: 'isolated', id, env: { [USERDIR_ALLOW_ENV]: root } }), null);
});

test('S14: --data shared は、OS ごとの Godot の user:// の置き場（Godot/app_userdata）だけ。アプリデータ全体・ほかのアプリは通らない', () => {
  const id = 'aaaa1111';
  const home = mk(root, 'h1');
  const sh = (platform, env = {}, projectDir) => ({ data: 'shared', id, env, home, platform, projectDir });

  // macOS
  const mac = path.join(home, 'Library', 'Application Support');
  mk(mac, 'Godot', 'app_userdata', 'Game');
  mk(mac, 'Google', 'Chrome');
  assert.ok(checkUserDir(path.join(mac, 'Godot', 'app_userdata', 'Game'), sh('darwin')));
  assert.ok(checkUserDir(path.join(mac, 'Godot', 'app_userdata', 'まだ無い'), sh('darwin')), '無い場所でも、置き場の下なら通る');
  for (const bad of [path.join(mac, 'Godot'), path.join(mac, 'Godot', 'app_userdata', '..', '..', 'Google'), path.join(mac, 'Godot', 'app_userdata', '..'), home]) {
    assert.equal(checkUserDir(bad, sh('darwin')), null, bad);
  }
  assert.equal(checkUserDir(mac, sh('darwin')), null, 'Application Support 全体は通らない');
  assert.equal(checkUserDir(path.join(mac, 'Google', 'Chrome'), sh('darwin')), null, '他アプリのデータは通らない');
  assert.equal(checkUserDir(path.join(home, '.local', 'share', 'godot', 'app_userdata', 'p'), sh('darwin')), null, 'macOS で Linux の置き場は見ない');

  // Linux: $XDG_DATA_HOME（絶対パスのとき）か ~/.local/share
  const share = path.join(home, '.local', 'share');
  mk(share, 'keyrings');
  assert.ok(checkUserDir(path.join(share, 'godot', 'app_userdata', 'p'), sh('linux')));
  assert.equal(checkUserDir(path.join(share, 'keyrings'), sh('linux')), null, '他アプリのデータは通らない');
  assert.equal(checkUserDir(share, sh('linux')), null);
  const xdg = mk(root, 'xdg-data');
  assert.ok(checkUserDir(path.join(xdg, 'godot', 'app_userdata', 'p'), sh('linux', { XDG_DATA_HOME: xdg })));
  assert.equal(checkUserDir(path.join(share, 'godot', 'app_userdata', 'p'), sh('linux', { XDG_DATA_HOME: xdg })), null, 'XDG_DATA_HOME があれば、そちらだけ');
  assert.ok(checkUserDir(path.join(share, 'godot', 'app_userdata', 'p'), sh('linux', { XDG_DATA_HOME: 'relative/xdg' })), '相対パスの XDG_DATA_HOME は Godot も使わない');

  // Windows: %APPDATA%/Godot/app_userdata
  const appdata = mk(root, 'appdata');
  assert.ok(checkUserDir(path.join(appdata, 'Godot', 'app_userdata', 'p'), sh('win32', { APPDATA: appdata })));
  assert.equal(checkUserDir(path.join(appdata, 'Mozilla'), sh('win32', { APPDATA: appdata })), null);
  assert.equal(allowedRoots(sh('win32')).length, 0, 'APPDATA が無ければ、許す場所は無い');

  // 置き場を変えている人は、GODRA_USERDIR_ALLOW で足せる（従来どおり）
  const extra = mk(root, 'extra-allowed');
  assert.equal(checkUserDir(path.join(extra, 'g'), sh('darwin')), null);
  assert.ok(checkUserDir(path.join(extra, 'g'), sh('darwin', { [USERDIR_ALLOW_ENV]: extra })));
});

test('S14: project.godot の use_custom_user_dir=true と custom_user_dir_name があるときだけ、その 1 フォルダを足す', () => {
  const proj = (body) => { const d = mk(root, `proj-${Math.random().toString(36).slice(2)}`); fs.writeFileSync(path.join(d, 'project.godot'), `config_version=5\n\n[application]\n\nconfig/name="x"\n${body}\n`); return d; };
  const custom = proj('config/use_custom_user_dir=true\nconfig/custom_user_dir_name="Acme/My Game"');
  assert.equal(customUserDirName(custom), 'Acme/My Game');
  assert.equal(customUserDirName(proj('config/custom_user_dir_name="Acme"')), null, 'use_custom_user_dir が無ければ使わない');
  assert.equal(customUserDirName(proj('config/use_custom_user_dir=false\nconfig/custom_user_dir_name="Acme"')), null);
  assert.equal(customUserDirName(proj('config/use_custom_user_dir=true')), null, '名前が無ければ使わない');
  for (const bad of ['..', '../Google', 'a/../../b', '/etc', 'C:\\Windows', '.', '']) {
    assert.equal(customUserDirName(proj(`config/use_custom_user_dir=true\nconfig/custom_user_dir_name="${bad.replace(/\\/g, '\\\\')}"`)), null, `名前 ${bad}`);
  }
  // [application] の外の同名のキーは読まない
  const d = mk(root, 'proj-other-section');
  fs.writeFileSync(path.join(d, 'project.godot'), 'config_version=5\n[display]\nconfig/use_custom_user_dir=true\nconfig/custom_user_dir_name="Evil"\n');
  assert.equal(customUserDirName(d), null);
  assert.equal(customUserDirName(path.join(root, 'no-such-project')), null);
  assert.equal(customUserDirName(undefined), null);

  const home = mk(root, 'h2');
  const mac = path.join(home, 'Library', 'Application Support');
  const opt = { data: 'shared', id: 'aaaa1111', env: {}, home, platform: 'darwin', projectDir: custom };
  assert.ok(checkUserDir(path.join(mac, 'Acme', 'My Game'), opt), '指定の 1 フォルダは通る');
  assert.ok(checkUserDir(path.join(mac, 'Acme', 'My Game', 'saves'), opt));
  assert.ok(checkUserDir(path.join(mac, 'Godot', 'app_userdata', 'x'), opt), '既定の置き場も通る');
  assert.equal(checkUserDir(path.join(mac, 'Acme'), opt), null, '1 つ上は通らない');
  assert.equal(checkUserDir(path.join(mac, 'Acme', 'Other'), opt), null, '兄弟は通らない');
  assert.equal(checkUserDir(path.join(mac, 'Google', 'Chrome'), opt), null);
  assert.equal(checkUserDir(path.join(mac, 'Acme', 'My Game'), { ...opt, projectDir: undefined }), null, 'project.godot が無ければ足さない');
  // Linux / Windows でも、そのデータ置き場の下の 1 フォルダ
  assert.ok(checkUserDir(path.join(home, '.local', 'share', 'Acme', 'My Game'), { ...opt, platform: 'linux' }));
  const appdata = mk(root, 'appdata2');
  assert.ok(checkUserDir(path.join(appdata, 'Acme', 'My Game'), { ...opt, platform: 'win32', env: { APPDATA: appdata } }));
});

// ------------------------------------------------------------ M2 / S12 / S13: リリースまわり

test('M2: 利用者向けでない文書は、公開パッケージに入らない（npm pack を確かめる scripts/check-pack.mjs が通る）', () => {
  assert.ok(!fs.existsSync('docs/features/audit-core.md'), '内部の監査メモは docs/dev/ にある');
  assert.ok(fs.existsSync('docs/dev/audit-core.md'));
  const r = spawnSync(process.execPath, ['scripts/check-pack.mjs'], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const files = JSON.parse(spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', timeout: 120_000 }).stdout)[0].files.map((f) => f.path);
  assert.ok(!files.some((f) => /audit/.test(f)), files.filter((f) => /audit/.test(f)).join(', '));
  // 将来、同じ種類の文書が docs/features に戻っても、check-pack が止める
  assert.match(fs.readFileSync('scripts/check-pack.mjs', 'utf8'), /docs\\\/features\\\/audit-/);
});

// check-pack.mjs の LOCAL_PATH を、ソースから取り出して使う（実行しない）
const LOCAL_PATH = new Function(`${/const PLACEHOLDER[^\n]*\nconst LOCAL_PATH[^\n]*/.exec(fs.readFileSync('scripts/check-pack.mjs', 'utf8'))[0]}; return LOCAL_PATH;`)();
const U = 'Users'; // このファイルにも、実在のユーザー名のパスを書かない

test('S12: 個人のローカルパスの検出は汎用。説明用の仮名は許す。check-pack.mjs に実ユーザー名を書かない', () => {
  for (const hit of [`/${U}/alice/x`, `/${U}/a.b-c_1/Library`, '/home/bob/.config', `C:\\${U}\\Carol\\AppData`, `d:\\${U.toLowerCase()}\\dave`, `see /${U}/zed.`]) assert.ok(LOCAL_PATH.test(hit), hit);
  for (const ok of [`/${U}/you/.local/state/godra`, `/${U}/<name>/x`, '/home/runner/work/p', '/home/user/p', `C:\\${U}\\you\\x`, `/${U}/example`, '/homework', '/Library/Application Support']) assert.equal(LOCAL_PATH.test(ok), false, ok);
  assert.doesNotMatch(fs.readFileSync('scripts/check-pack.mjs', 'utf8'), /\/Users\/[a-z]/i, '説明用の仮名（/Users/you）以外の実パスを書かない');
});

test('S12: リポジトリ（git で追跡しているテキスト）に、実ユーザー名のローカルパスが残っていない', () => {
  const ls = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8' });
  assert.equal(ls.status, 0, ls.stderr);
  const hits = [];
  for (const f of ls.stdout.split('\0').filter(Boolean)) {
    if (/\.(png|jpg|gif|ico|zip|tres|res|import|ttf|wav|ogg)$/i.test(f) || f === 'test/m55.test.mjs') continue;
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    // テストの中の、偽のパスの例（/Users/someone/…）は仮名として許す
    const m = text.match(new RegExp(LOCAL_PATH.source, 'g'))?.filter((x) => !/\/someone\b/.test(x));
    if (m?.length) hits.push(`${f}: ${m[0]}`);
  }
  assert.deepEqual(hits, []);
});

test('S13: release.yml は npm の更新に --ignore-scripts。action.yml は、シナリオ引数の前に -- を置く（godra test が -- を受ける）', () => {
  const rel = fs.readFileSync('.github/workflows/release.yml', 'utf8');
  assert.match(rel, /npm install -g --ignore-scripts npm@11\.6\.2/);
  assert.doesNotMatch(rel, /npm install -g npm@/);
  const act = fs.readFileSync('action.yml', 'utf8');
  assert.match(act, /add_words "\$EXTRA_ARGS"\n[^\n]*\n\s+args\+=\(--\)\n\s+add_words "\$SCENARIOS"\n\s+godra "\$\{args\[@\]\}"/, 'EXTRA_ARGS のあと、SCENARIOS の直前に --');
});

// ------------------------------------------------------------ C7: lock

const { acquireLock } = await import('../src/supervisor/lock.js');

function withLinkBroken(code, fn) {
  const orig = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error(`link: ${code}`), { code }); };
  try { return fn(); } finally { fs.linkSync = orig; }
}

test('C7: lock は、link が使えない FS（ENOTSUP など）では wx にフォールバックする。持ち主が生きていれば、取れない', async () => {
  const dir = mk(root, 'lock-fallback');
  const lock = path.join(dir, 'lock');
  assert.equal(withLinkBroken('ENOTSUP', () => acquireLock(lock)), true);
  const held = JSON.parse(fs.readFileSync(lock, 'utf8'));
  assert.equal(held.pid, process.pid);
  if (process.platform !== 'win32') assert.equal(fs.statSync(lock).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['lock'], '一時ファイルが残らない');
  // 持ち主（別の生きたプロセス）がいるとき
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: child.pid, at: Date.now() }));
    assert.equal(withLinkBroken('ENOTSUP', () => acquireLock(lock)), false, 'フォールバックでも二重起動は止まる');
    assert.equal(withLinkBroken('EPERM', () => acquireLock(lock)), false);
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, child.pid, '生きている持ち主のロックは消さない');
  } finally { child.kill('SIGKILL'); }
  await new Promise((r) => child.once('exit', r));
  assert.equal(withLinkBroken('ENOTSUP', () => acquireLock(lock)), true, '持ち主が死んでいれば、取り直せる');
  // 書き込み中（できたばかり・空）のロックは、残骸とみなして消さない。古い空のロックは取り直す
  fs.writeFileSync(lock, '');
  assert.equal(acquireLock(lock), false, 'できたばかりの空のロックは、相手が書いている途中かもしれない');
  assert.ok(fs.existsSync(lock));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(acquireLock(lock), true, '古い空のロックは残骸');
});

test('C7: acquireLock が（ENOTSUP 以外で）失敗しても、supervisor は結果ファイルに構造化エラーを残して終わる（原因不明の DEAD にならない）', async () => {
  const gh = mk(root, 'sup-state');
  const preload = path.join(root, 'break-link.mjs');
  fs.writeFileSync(preload, "import fs from 'node:fs';\nfs.linkSync = () => { throw Object.assign(new Error('link は使えません（テスト）'), { code: 'EIO' }); };\n");
  const main = path.resolve('src/supervisor/main.js');
  const p = { id: 'c7c7c7c7', name: 'c7', nonce: 'n55', projectDir: root, data: 'isolated' };
  const r = spawnSync(process.execPath, ['--import', preload, '-e', `import(${JSON.stringify(main)}).then((m) => m.supervise(${JSON.stringify(p)}))`], { env: { ...baseEnv, GODRA_HOME: gh }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(fs.readFileSync(path.join(gh, 'sessions', p.id, `result-${p.nonce}.json`), 'utf8'));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'EIO');
  assert.match(result.error.message, /lock/);
  assert.ok(result.error.hint);
});

// ------------------------------------------------------------ C8: GUI のロック

test('C8: GUI のロックは、持ち主を確かめてから消す。他のプロセスが取り直したロックは消さない。link が使えない FS でも動く', async () => {
  const { withLock } = await import('../src/core/gui.js');
  const lock = path.join(state, 'gui', 'lock');
  assert.equal(withLock(() => { assert.ok(fs.existsSync(lock)); return 7; }), 7);
  assert.ok(!fs.existsSync(lock), '終われば消える');
  assert.match((() => { let t; withLock(() => { t = fs.readFileSync(lock, 'utf8'); }); return t; })(), /^\d+:[0-9a-f]{16}$/, '<pid>:<乱数>');
  // 処理の途中で、別のプロセスがロックを奪って取り直した（古いロックとして回収された）状況
  const theirs = '999999:feedfacefeedface';
  withLock(() => { fs.rmSync(lock); fs.writeFileSync(lock, theirs); });
  assert.equal(fs.readFileSync(lock, 'utf8'), theirs, '自分のものでないロックは消さない');
  // 持ち主が死んでいるロックは、回収して取れる（従来の PID だけの形式も）
  assert.equal(withLock(() => 1), 1);
  fs.writeFileSync(lock, '999999');
  assert.equal(withLock(() => 2), 2);
  fs.writeFileSync(lock, theirs);
  assert.equal(withLock(() => 3), 3);
  assert.ok(!fs.existsSync(lock));
  // link が使えない FS
  assert.equal(withLinkBroken('ENOTSUP', () => withLock(() => { assert.ok(fs.existsSync(lock)); return 4; })), 4);
  assert.ok(!fs.existsSync(lock));
  assert.deepEqual(fs.readdirSync(path.join(state, 'gui')).filter((n) => n.startsWith('lock')), [], '一時ファイルが残らない');
});

// ------------------------------------------------------------ C9: runImport

test('C9: runImport は、spawn が失敗しても Promise が解決しないことも、fd が漏れることもなく、IMPORT_FAILED で断る。import.log は 0600', async () => {
  const { runImport } = await import('../src/core/godot.js');
  const log = path.join(root, 'import-fail.log');
  const fdCount = () => (fs.existsSync('/dev/fd') ? fs.readdirSync('/dev/fd').length : 0);
  const before = fdCount();
  for (const bin of [path.join(root, 'no-such-godot'), root /* ディレクトリ（EACCES） */]) {
    await assert.rejects(runImport(bin, root, process.env, log), (e) => e.code === 'IMPORT_FAILED' && /起動できませんでした/.test(e.message) && e.hint.includes(log), bin);
  }
  assert.ok(fdCount() <= before + 1, `fd が漏れている（${before} → ${fdCount()}）`);
  if (process.platform !== 'win32') assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  // 正常系（終了コード 0）と、失敗（0 以外）
  const ok = path.join(root, 'fake-ok.sh');
  fs.writeFileSync(ok, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await runImport(ok, root, process.env, path.join(root, 'import-ok.log'));
  const bad = path.join(root, 'fake-bad.sh');
  fs.writeFileSync(bad, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  await assert.rejects(runImport(bad, root, process.env, path.join(root, 'import-bad.log')), (e) => e.code === 'IMPORT_FAILED' && /code=3/.test(e.message));
});

// ------------------------------------------------------------ S15: doctor

test('S15: godra doctor は、状態フォルダの権限が緩いと警告する（止めない）。0700 なら警告しない', { skip: process.platform === 'win32' }, () => {
  const run = (home) => spawnSync(process.execPath, [BIN, 'doctor', '--json'], { env: { ...baseEnv, GODRA_HOME: home }, encoding: 'utf8', timeout: 60_000 });
  const loose = path.join(root, 'state-loose');
  fs.mkdirSync(loose, { mode: 0o755 });
  fs.chmodSync(loose, 0o755);
  const r = run(loose);
  const checks = JSON.parse(r.stdout).result.checks;
  const w = checks.find((c) => c.name === 'state perms');
  assert.ok(w, r.stdout);
  assert.equal(w.warn, true);
  assert.match(w.detail, /権限が緩いです（755/);
  assert.match(w.hint, /chmod 700/);
  assert.equal(JSON.parse(r.stdout).result.ok, true, '警告は doctor の成否を変えない');
  assert.equal(fs.statSync(loose).mode & 0o777, 0o755, 'doctor は権限を勝手に変えない');
  // 人が読む形（WARN）
  const t = spawnSync(process.execPath, [BIN, 'doctor'], { env: { ...baseEnv, GODRA_HOME: loose }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(t.status, 0);
  assert.match(t.stdout, /WARN\s+state perms/);
  // 0700（stateDir が作る既定）は警告しない
  const tight = path.join(root, 'state-tight');
  assert.ok(!JSON.parse(run(tight).stdout).result.checks.some((c) => c.name === 'state perms'));
  assert.equal(fs.statSync(tight).mode & 0o777, 0o700);
});
