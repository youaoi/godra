// M29: デバッグ 2・運用（profile / leaks / hang-check / log-query / node / bundle / prune / ローテーション）。GUI は開かない
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync, execFileSync } from 'node:child_process';

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/ops2');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m29-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args, extra) => {
  const r = godra(args, extra);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.err || r.out}`);
  return r;
};
const json = (args, extra) => JSON.parse(ok([...args, '--json'], extra).out).result;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sdir = () => path.join(state, 'sessions', fs.readdirSync(path.join(state, 'sessions'))[0]);
const scene = 'get_tree().current_scene';

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// zip の中身を読む（中央ディレクトリから）。テスト用の最小の実装
function unzip(file) {
  const b = fs.readFileSync(file);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const out = {};
  let p = b.readUInt32LE(end + 16);
  for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
    const method = b.readUInt16LE(p + 10);
    const size = b.readUInt32LE(p + 20);
    const n = b.readUInt16LE(p + 28);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + n);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const body = b.subarray(start, start + size);
    out[name] = method === 8 ? zlib.inflateRawSync(body) : body;
    p += 46 + n + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}

test('log-query: レベル・発生元・フレーム番号と、--level / --grep / --frame / --since', () => {
  ok(['start']);
  const all = json(['log-query']);
  assert.equal(all.source, 'jsonl');
  const printed = all.entries.find((e) => e.msg === 'ready から print');
  assert.equal(printed.level, 'info');
  assert.equal(typeof printed.frame, 'number');
  const warn = json(['log-query', '--level', 'warn']).entries;
  assert.deepEqual(warn.map((e) => [e.level, e.msg, e.file, e.func]), [['warn', 'テストの警告', 'res://main.gd', '_ready']]);
  ok(['exec', `${scene}.spin if false else 0`]);
  assert.equal(godra(['exec', `${scene}.boom()`]).code, 1);
  const err = json(['log-query', '--level', 'error', '--grep', 'テストのエラー']).entries;
  assert.equal(err.length, 1);
  assert.equal(err[0].func, 'boom');
  const f = err[0].frame;
  assert.deepEqual(json(['log-query', '--frame', `${f}..${f}`, '--level', 'error']).entries.map((e) => e.msg), ['テストのエラー']);
  assert.equal(json(['log-query', '--frame', `${f + 100000}..`]).total, 0);
  assert.equal(json(['log-query', '--since', '1m', '--grep', 'print']).total, 1);
  assert.equal(godra(['log-query', '--level', 'fatal']).code, 2);
  // 既存の logs の出力は変わらない
  assert.match(ok(['logs']).out, /ready から print[\s\S]*# mark=\d+/);
});

test('node add / set / rm: 型の変換と、任意コードにあたるものの拒否（--no-exec でも使える）', () => {
  ok(['start', '--no-exec']);
  assert.equal(json(['node', 'add', '/root/Main', 'Sprite2D', '--name', 'S1', '--set', 'position=5,6']).path, '/root/Main/S1');
  const c = json(['node', 'set', '/root/Main/S1', 'position:x=9', 'rotation=1.5', 'visible=false', 'modulate=#ff0000']).changed;
  assert.deepEqual(c['position:x'], { before: 5, after: 9 });
  assert.equal(c.visible.after, false);
  assert.equal(c.modulate.after, 'ff0000ff');
  for (const [kv, code] of [['script=x', 'PROP_FORBIDDEN'], ['texture=res://x.png', 'PROP_FORBIDDEN'], ['script:source_code=x', 'PROP_FORBIDDEN'], ['nothing=1', 'NO_PROPERTY'], ['rotation=abc', 'BAD_VALUE']]) {
    const r = godra(['node', 'set', '/root/Main/S1', kv]);
    assert.notEqual(r.code, 0, kv);
    assert.match(r.err, new RegExp(code), kv);
  }
  // 1 つでも駄目なら、何も変えない
  assert.notEqual(godra(['node', 'set', '/root/Main/S1', 'rotation=3', 'script=x']).code, 0);
  assert.equal(json(['state', '/root/Main/S1', '--fields', 'rotation']).node.props.rotation, 1.5);
  assert.match(godra(['node', 'add', '/root/Main', 'RefCounted']).err, /BAD_TYPE/);
  assert.match(godra(['node', 'rm', '/root/Main']).err, /NODE_PROTECTED/);
  assert.match(godra(['node', 'rm', '/root/GodraBridge', '--force']).err, /NODE_PROTECTED/);
  assert.match(godra(['node', 'set', '/root/Main/None', 'visible=true']).err, /NODE_NOT_FOUND/);
  assert.equal(json(['node', 'rm', '/root/Main/S1']).nodes, 1);
  assert.match(godra(['state', '/root/Main/S1']).err, /NOT_FOUND|ありません/);
});

test('leaks: 現在の孤立ノード、--watch の増え続けるクラス、止めたあとの終了時の警告', async () => {
  ok(['start']);
  const clean = json(['leaks']);
  assert.equal(clean.orphans, 0);
  ok(['exec', `${scene}.set("leaking", true)`]);
  const w = json(['leaks', '--watch', '3s']);
  const growing = w.growing.map((g) => `${g.where}:${g.class}`);
  assert.ok(growing.includes('tree:Timer'), growing.join());
  assert.ok(growing.includes('orphan:Node2D'), growing.join());
  assert.equal(w.counters.orphans.growing, true);
  assert.equal(godra(['leaks', '--fail']).code, 1);
  assert.ok(json(['leaks']).orphanList.length > 0);
  ok(['stop']);
  const exit = json(['leaks']);
  assert.equal(exit.mode, 'exit');
  assert.ok(exit.objects > 0, JSON.stringify(exit));
});

test('profile: 監視値の統計と、launch で起動したときの関数ごとの時間', async () => {
  ok(['start']);
  const plain = json(['profile', 'run', '1s']);
  assert.ok(plain.frames > 0);
  assert.equal(plain.functions, null);
  assert.ok(plain.unavailable.functions);
  ok(['profile', 'launch', '--restart']);
  ok(['profile', 'start']);
  await sleep(1000);
  const r = json(['profile', 'stop']);
  const busy = r.functions.find((f) => f.function === '_busy');
  assert.ok(busy && busy.calls > 0 && busy.selfMs > 0 && busy.script === 'res://main.gd', JSON.stringify(r.functions));
  assert.ok(r.engine.script.totalMs > 0);
  assert.equal(json(['profile', 'report', '--top', '1', '--sort', 'calls']).functions.length, 1);
  assert.equal(godra(['profile', 'stop']).code, 1, '計測していないのに stop');
});

test('hang-check: SIGSTOP と、メインスレッドの固まりを見分ける。ゲームは止めない', async () => {
  ok(['start', '--hang-after', '0']);
  assert.equal(json(['hang-check']).verdict, 'ok');
  const { godotPid } = JSON.parse(fs.readFileSync(path.join(sdir(), 'session.json'), 'utf8'));
  process.kill(godotPid, 'SIGSTOP');
  try {
    const r = godra(['hang-check', '--no-sample', '--json']);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).result.verdict, 'stopped');
    const t = godra(['state', '--timeout', '1s']);
    assert.equal(t.code, 5);
    assert.match(t.err, /停止しています/);
  } finally {
    process.kill(godotPid, 'SIGCONT');
  }
  await sleep(1000);
  assert.equal(json(['hang-check']).verdict, 'ok');
  assert.equal(godra(['exec', `${scene}.spin()`, '--timeout', '1s']).code, 5);
  await sleep(2500);
  const stuck = godra(['hang-check', '--json']);
  assert.equal(stuck.code, 1);
  const s = JSON.parse(stuck.out).result;
  assert.equal(s.verdict, 'main_thread_stalled');
  if (process.platform === 'darwin') assert.ok(s.mainThread.frames.length > 0 && fs.existsSync(s.stackFile));
});

test('固まりの判定は従来どおりで、レポートにネイティブのスタックが足される', () => {
  ok(['start', '--hang-after', '6s']);
  const r = godra(['exec', `${scene}.spin()`, '--timeout', '30s']);
  assert.equal(r.code, 6, r.err);
  assert.match(r.err, /HUNG[\s\S]*spin/);
  const report = fs.readFileSync(path.join(sdir(), 'hang-report.txt'), 'utf8');
  assert.match(report, /^HUNG: /);
  if (process.platform === 'darwin') assert.match(report, /--- native stack/);
});

test('bundle: 打った文字と user:// は既定で入れず、--include-userdata で入れる', () => {
  ok(['start']);
  ok(['input', 'click_node', '/root/Main/Name']);
  ok(['input', 'text', 'himitsu']);
  ok(['exec', 'var f = FileAccess.open("user://save.txt", FileAccess.WRITE)\nf.store_string("USERSECRET")\nf.close()\nreturn 1']);
  assert.equal(json(['state', '/root/Main/Name', '--fields', 'text']).node.props.text, 'himitsu');
  const out = path.join(root, 'bug.zip');
  ok(['bundle', '-o', out]);
  const z = unzip(out);
  for (const n of ['manifest.json', 'environment.json', 'ps.json', 'state.json', 'input/input.json', 'logs/godot.log', 'logs/log.jsonl']) assert.ok(z[n], n);
  const all = Buffer.concat(Object.values(z)).toString('utf8');
  assert.doesNotMatch(all, /himitsu|USERSECRET/);
  assert.ok(!all.includes(os.homedir()), 'ホームのパスは伏せる');
  assert.ok(!Object.keys(z).some((n) => n.startsWith('userdata/') || n.includes('exec.log')));
  assert.equal(godra(['bundle', '-o', out]).code, 7);
  ok(['bundle', '-o', out, '--include-userdata', '--force']);
  const full = unzip(out);
  const save = Object.keys(full).find((n) => n.startsWith('userdata/') && n.endsWith('save.txt'));
  assert.equal(full[save].toString(), 'USERSECRET');
  assert.ok(full['logs/exec.log']);
  if (spawnSync('unzip', ['-v']).status === 0) execFileSync('unzip', ['-tq', out]);
  // 止めたあとでも、ログは集められる
  ok(['stop']);
  ok(['bundle', '-o', out, '--force']);
  assert.ok(unzip(out)['logs/godot.log']);
});

test('godot.log は上限で godot.log.1 に切り替わる', async () => {
  ok(['start'], { GODRA_LOG_MAX: '3k' });
  ok(['exec', 'for i in 1000:\n\tprint("spam ", i)']);
  await sleep(3000);
  assert.ok(fs.statSync(path.join(sdir(), 'godot.log.1')).size > 3000);
  assert.ok(fs.statSync(path.join(sdir(), 'godot.log')).size < 3000);
  ok(['exec', 'print("after rotate")']);
  await sleep(500);
  assert.match(ok(['logs']).out, /after rotate/);
  assert.doesNotMatch(fs.readFileSync(path.join(sdir(), 'godot.log'), 'utf8'), /\0/);
});

test('prune: 止まったセッションの古いものだけを消し、exec.log・セーブ・起動中は残す', () => {
  ok(['start']);
  ok(['exec', '1']);
  const dir = sdir();
  const old = new Date(Date.now() - 100 * 86_400_000);
  const make = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); if (!fs.existsSync(p)) fs.writeFileSync(p, 'x'); fs.utimesSync(p, old, old); return p; };
  const gone = [make(path.join(state, 'snapshots', path.basename(dir), 'a.json')), make(path.join(dir, 'shots', 'a.png'))];
  const save = make(path.join(state, 'saves', path.basename(dir), 's', 'meta.json'));
  // 起動中のセッションには触らない
  assert.equal(json(['prune']).removed.length, 0);
  ok(['stop']);
  gone.push(make(path.join(dir, 'godot.log')));
  const exec = make(path.join(dir, 'exec.log'));
  const dry = json(['prune', '--dry-run']);
  assert.equal(dry.removed.length, 3);
  for (const f of gone) assert.ok(fs.existsSync(f));
  assert.equal(json(['prune']).removed.length, 3);
  for (const f of gone) assert.ok(!fs.existsSync(f), f);
  assert.ok(fs.existsSync(exec) && fs.existsSync(save));
  // start のあとの自動掃除。既定は無効で、GODRA_AUTO_CLEAN=1 のときだけ動く
  const again = make(path.join(dir, 'shots', 'b.png'));
  fs.rmSync(path.join(state, 'auto-clean.json'), { force: true });
  const other = path.join(root, 'b');
  fs.cpSync(FIXTURE, other, { recursive: true });
  const start = (extra) => {
    const r = spawnSync(process.execPath, [BIN, 'start', '--restart'], { cwd: other, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
  };
  start({});
  assert.ok(fs.existsSync(again), '既定では自動で消さない');
  start({ GODRA_AUTO_CLEAN: '1' });
  for (let i = 0; i < 50 && fs.existsSync(again); i++) spawnSync('sleep', ['0.1']);
  assert.ok(!fs.existsSync(again));
});

test('MCP: node の tool は exec の権限があるときだけ、ほかは使える', async () => {
  const list = async (extra) => {
    const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: A, env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    for (let i = 0; i < 200 && !out.includes('"id":2'); i++) await sleep(50);
    child.kill();
    return out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2).result.tools.map((t) => t.name);
  };
  const mine = ['godra_profile', 'godra_leaks', 'godra_hang_check', 'godra_log_query', 'godra_bundle'];
  const normal = await list({});
  for (const n of mine) assert.ok(normal.includes(n), n);
  assert.ok(!normal.includes('godra_node'));
  assert.ok((await list({ GODRA_MCP_ALLOW_EXEC: '1' })).includes('godra_node'));
  const read = await list({ GODRA_MCP_PERMISSION: 'read' });
  assert.ok(read.includes('godra_log_query') && !read.includes('godra_profile') && !read.includes('godra_bundle'));
});
