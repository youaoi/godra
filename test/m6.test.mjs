// M6: 再監査（neon）の指摘と、「安全側が既定、明示して外せる」設定のテスト
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const skipGui = process.env.GODRA_SKIP_GUI === '1' ? 'GODRA_SKIP_GUI=1' : false;
const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/counter');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m6-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1', GODRA_GUI_MIN_EXPECT: '1s' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GUI_MIN_EXPECT', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const A = path.join(root, 'a');
const B = path.join(root, 'b');
const godra = (args, cwd = A, extraEnv = {}, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...extraEnv }, encoding: 'utf8', timeout: 400_000, input });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const git = (cwd, args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]).toString().trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mcpClient(extraEnv = {}, nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, BIN, 'mcp'], { cwd: root, env: { ...baseEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let gone = null;
  // サーバが落ちたら、応答を待ち続けず、その場で失敗にする（後続のテストまで取り消されないように）
  child.on('close', (code, sig) => {
    gone = new Error(`MCP サーバが終了しました（exit ${code ?? sig}）`);
    for (const p of pending.values()) p.reject(gone);
    pending.clear();
  });
  child.stdin.on('error', () => { /* 終了は close で扱う */ });
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(m.id)?.resolve(m);
      pending.delete(m.id);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (gone) return reject(gone);
    const id = ++n;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { rpc, call: (name, args) => rpc('tools/call', { name, arguments: { cwd: A, ...args } }).then((m) => m.result), close: () => child.stdin.end() };
}

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  git(A, ['init', '-q', '-b', 'main']);
  git(A, ['add', '-A']);
  git(A, ['commit', '-qm', 'init']);
  git(A, ['worktree', 'add', '-q', '-b', 'b', B]);
  assert.equal(godra(['start']).code, 0);
  godra(['stop']);
});
afterEach(() => {
  godra(['stop', '--all', '--force']); // 失敗したテストのセッションを、次に持ち越さない
  for (const f of ['override.cfg']) { try { if (fs.lstatSync(path.join(A, f)).isSymbolicLink()) fs.rmSync(path.join(A, f)); } catch { /* 無い */ } }
});
after(() => {
  godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('--scene は Godot のオプションに化けない（- で始まる値は exit 2）', () => {
  for (const bad of ['--dump-extension-api', '--version', '-h', '-x.tscn', 'main.txt']) {
    const r = godra(['start', `--scene=${bad}`, '--no-exec']);
    assert.equal(r.code, 2, `${bad}: ${r.err}`);
  }
  assert.equal(fs.existsSync(path.join(A, 'extension_api.json')), false);
  assert.equal(godra(['start', '--scene=res://main.tscn']).code, 0);
  assert.equal(godra(['stop']).code, 0);
});

test('--godot に存在しないパスを渡したら、別の Godot に切り替えず exit 2', () => {
  const r = godra(['start', '--godot', '/no/such/godot']);
  assert.equal(r.code, 2);
  assert.match(r.err, /NO_GODOT/);
});

test('--scenario の名前を検証する（__proto__ や制御文字は exit 2）', { skip: skipGui }, () => {
  for (const bad of ['__proto__', 'a/b', '', '..', 'x\ny']) assert.equal(godra(['start', '--gui', `--scenario=${bad}`]).code, 2, JSON.stringify(bad));
});

test('起動のパラメータ（ゲームへの引数）は ps に見えない', () => {
  assert.equal(godra(['start', '--', '--secret-arg-9f3a']).code, 0);
  const lines = execFileSync('ps', ['axww', '-o', 'args=']).toString().split('\n');
  assert.ok(lines.some((l) => /godra\.js __supervise/.test(l)), 'supervisor が見つからない');
  assert.deepEqual(lines.filter((l) => /godra\.js __supervise/.test(l) && l.includes('secret-arg-9f3a')), []);
  assert.equal(godra(['stop']).code, 0);
});

test('logs: -n 0 は空、不正な --since / -n は exit 2、--all で全体、--max-bytes で末尾だけ', () => {
  assert.equal(godra(['start']).code, 0);
  godra(['exec', 'print("marker-line-1")']);
  const zero = godra(['logs', '-n', '0']);
  assert.equal(zero.code, 0);
  assert.doesNotMatch(zero.out, /marker-line-1/);
  assert.equal(godra(['logs', '--since=-5']).code, 2);
  assert.equal(godra(['logs', '--since', 'abc']).code, 2);
  assert.equal(godra(['logs', '-n', 'x']).code, 2);
  assert.match(godra(['logs', '--all', '-n', '500']).out, /marker-line-1/);
  assert.doesNotMatch(godra(['logs', '--max-bytes', '5', '-n', '500']).out.split('\n').slice(0, -1).join('\n'), /Godot Engine v/);
  assert.equal(godra(['stop']).code, 0);
});

test('数値のオプションは検証する（--depth abc は exit 2）', () => {
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['state', '--depth', 'abc']).code, 2);
  assert.equal(godra(['state', '--max', '-1']).code, 2);
  assert.equal(godra(['find', '*', '--max', 'x']).code, 2);
  assert.equal(godra(['stop']).code, 0);
});

test('doctor は override.cfg がディレクトリへの symlink でも落ちない', () => {
  fs.symlinkSync(root, path.join(A, 'override.cfg'));
  const r = godra(['doctor']);
  assert.ok(r.code === 0 || r.code === 1, r.err);
  assert.doesNotMatch(r.err, /EISDIR/);
  fs.rmSync(path.join(A, 'override.cfg'));
});

// ---- 設定: 既定は安全、明示して外せる ----

test('設定: exec.disable（config.json / 環境変数）で、既定を --no-exec にできる。--allow-exec でその起動だけ外せる', () => {
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ exec: { disable: true } }));
  try {
    assert.equal(godra(['start']).code, 0);
    assert.equal(godra(['exec', '1 + 1']).code, 4);
    assert.equal(godra(['stop']).code, 0);
    assert.equal(godra(['start', '--allow-exec']).code, 0);
    assert.equal(godra(['exec', '1 + 1']).out, '2');
    assert.equal(godra(['stop']).code, 0);
  } finally {
    fs.rmSync(path.join(state, 'config.json'));
  }
  assert.equal(godra(['start'], A, { GODRA_NO_EXEC: '1' }).code, 0);
  assert.equal(godra(['exec', '1 + 1']).code, 4);
  assert.equal(godra(['stop']).code, 0);
});

test('設定: 環境変数が config.json より優先される', () => {
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ exec: { disable: true } }));
  try {
    assert.equal(godra(['start'], A, { GODRA_NO_EXEC: '0' }).code, 0);
    assert.equal(godra(['exec', '1 + 1']).out, '2');
    assert.equal(godra(['stop']).code, 0);
  } finally {
    fs.rmSync(path.join(state, 'config.json'));
  }
});

test('設定: shot -o の親フォルダは既定では作らない。--mkdir と GODRA_SHOT_MKDIR で作れる', { skip: skipGui }, () => {
  assert.equal(godra(['start', '--gui']).code, 0);
  const out = path.join(root, 'new-dir', 'a.png');
  assert.equal(godra(['shot', '-o', out]).code, 2);
  assert.equal(godra(['shot', '-o', out, '--mkdir']).code, 0, 'フラグで作れる');
  assert.ok(fs.existsSync(out));
  const out2 = path.join(root, 'new-dir-2', 'b.png');
  assert.equal(godra(['shot', '-o', out2], A, { GODRA_SHOT_MKDIR: '1' }).code, 0);
  assert.equal(godra(['stop']).code, 0);
});

test('設定: GODRA_MERGE_OVERRIDE=1 で、毎回 --merge-override を付けなくても退避して起動できる', () => {
  const ov = path.join(A, 'override.cfg');
  fs.writeFileSync(ov, '[display]\n');
  assert.equal(godra(['start']).code, 7);
  assert.equal(godra(['start'], A, { GODRA_MERGE_OVERRIDE: '1' }).code, 0);
  assert.equal(godra(['stop']).code, 0);
  assert.equal(fs.readFileSync(ov, 'utf8'), '[display]\n');
  fs.rmSync(ov);
});

test('設定: GODRA_TTL / GODRA_HANG_AFTER の既定を環境変数で変えられる', async () => {
  assert.equal(godra(['start'], A, { GODRA_TTL: '2s' }).code, 0);
  await sleep(6000);
  const r = godra(['state']);
  assert.equal(r.code, 6, r.err);
  assert.match(r.err, /IDLE_TTL/);
});

test('設定: --no-steal で、想定時間 × 倍率を過ぎても GUI を奪われない', { skip: skipGui }, async () => {
  assert.equal(godra(['start', '--gui', '--expect', '1s', '--grace', '1.0', '--no-steal'], A).code, 0);
  await sleep(2500);
  const r = godra(['start', '--gui', '--wait', '0s'], B);
  assert.equal(r.code, 7, r.err);
  assert.equal(godra(['stop'], A).code, 0);
});

// ---- MCP ----

test('MCP: 既定では exec 系が無効（tool が一覧に出ず、start は --no-exec、step の式も拒否）', async () => {
  const c = mcpClient();
  try {
    const list = (await c.rpc('tools/list', {})).result.tools;
    const names = list.map((t) => t.name);
    assert.ok(!names.includes('godra_exec'));
    const step = list.find((t) => t.name === 'godra_step');
    assert.ok(!('until' in step.inputSchema.properties) && !('report' in step.inputSchema.properties));
    assert.ok(names.includes('godra_input_seq') && names.includes('godra_gui_ls'));
    assert.match(JSON.stringify(list), /"additionalProperties":false/);
    assert.doesNotMatch(JSON.stringify(list), /gated/);
    let r = await c.call('godra_exec', { code: '1 + 1' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /GODRA_MCP_ALLOW_EXEC/);
    r = await c.call('godra_start', { frozen: true });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(godra(['exec', '1 + 1']).code, 4, 'MCP から起動したセッションは --no-exec');
    r = await c.call('godra_step', { n: 1, report: ['1 + 2'] });
    assert.equal(r.isError, true);
    r = await c.call('godra_step', { n: 1 });
    assert.ok(!r.isError, JSON.stringify(r));
    r = await c.call('godra_gui_ls', {});
    assert.ok(!r.isError, JSON.stringify(r));
    r = await c.call('godra_input_seq', { events: [{ kind: 'key', key: 'Space', at: '1f' }], thenStep: '3f' });
    assert.ok(!r.isError, JSON.stringify(r));
    r = await c.call('toString', {});
    assert.equal(r.isError, true);
    r = await c.call('godra_state', { toString: 1 });
    assert.match(r.content[0].text, /未知の引数/);
    r = await c.call('godra_stop', {});
    assert.ok(!r.isError, JSON.stringify(r));
  } finally {
    c.close();
    godra(['stop']);
  }
});

test('MCP: GODRA_MCP_ALLOW_EXEC=1 で exec が使え、start は exec 有効のまま', async () => {
  const c = mcpClient({ GODRA_MCP_ALLOW_EXEC: '1' });
  try {
    const names = (await c.rpc('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(names.includes('godra_exec'));
    assert.ok(!(await c.call('godra_start', {})).isError);
    const r = await c.call('godra_exec', { code: '6 * 7' });
    assert.match(r.content[0].text, /42/);
    await c.call('godra_stop', {});
  } finally {
    c.close();
    godra(['stop']);
  }
});

test('MCP: 相対 cwd は既定で拒否。GODRA_MCP_ALLOW_RELATIVE_CWD=1 で MCP サーバの cwd 基準に解決する', async () => {
  const rel = path.relative(root, A);
  let c = mcpClient();
  try {
    const r = await c.rpc('tools/call', { name: 'godra_ps', arguments: { cwd: rel } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /GODRA_MCP_ALLOW_RELATIVE_CWD/);
  } finally { c.close(); }
  c = mcpClient({ GODRA_MCP_ALLOW_RELATIVE_CWD: '1' });
  try {
    const r = await c.rpc('tools/call', { name: 'godra_ps', arguments: { cwd: rel } });
    assert.ok(!r.result.isError, JSON.stringify(r));
  } finally { c.close(); }
});

test('MCP: CLI が stdin を読まずに先に終わっても、サーバは落ちない（EPIPE）', async () => {
  // 混んだ CI では、spawn のあと stdin を閉じる前に、CLI が終わることがある。spawn の直後に待たせて、毎回その順にする
  const preload = path.join(root, 'slow-after-spawn.mjs');
  fs.writeFileSync(preload, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { spawn } = cp;
cp.spawn = (...args) => {
  const child = spawn(...args);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  return child;
};
syncBuiltinESMExports();
`);
  const c = mcpClient({}, ['--import', pathToFileURL(preload).href]);
  try {
    for (let i = 0; i < 2; i++) {
      const r = await c.call('godra_ps', {});
      assert.ok(!r.isError, JSON.stringify(r));
    }
    // stdin で渡す tool でも、CLI が読む前に失敗して終わることがある（ここはセッションが無い）
    const seq = await c.call('godra_input_seq', { events: [{ kind: 'key', key: 'Space' }] });
    assert.equal(seq.isError, true, JSON.stringify(seq));
    assert.match(seq.content[0].text, /exit 3/);
    assert.deepEqual((await c.rpc('ping', {})).result, {});
  } finally { c.close(); }
});

test('godra config: 設定の一覧に、既定と環境変数名が出る。変更したものが分かる', () => {
  const rows = JSON.parse(godra(['config', '--json']).out).result;
  assert.ok(rows.find((r) => r.key === 'mcp.allowExec' && r.value === false));
  const changed = JSON.parse(godra(['config', '--json'], A, { GODRA_TTL: '5m' }).out).result.find((r) => r.key === 'ttl');
  assert.equal(changed.value, '5m');
  assert.match(godra(['config'], A, { GODRA_TTL: '5m' }).out, /ttl\s+5m\s+.*変更済み/);
});
