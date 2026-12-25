// M20: 観測 2 — perf / physics / audio / userdir / loads（すべて headless）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/perf');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m20-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, input) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: A, env, encoding: 'utf8', timeout: 300_000, input });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const ok = (args) => {
  const r = godra(args);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
  return r.out;
};
const json = (args) => JSON.parse(ok([...args, '--json'])).result;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
  ok(['start']);
  await sleep(2500); // fps / process の値は、約 1 秒ごとの更新
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

test('perf: headless では描画の値を null にして理由を出し、ほかは実数。孤立ノードを数える', () => {
  const r = json(['perf']);
  assert.equal(r.headless, true);
  for (const k of ['draw_calls', 'objects_drawn', 'primitives', 'video_mem_bytes', 'texture_mem_bytes']) {
    assert.equal(r.values[k], null, k);
    assert.match(r.unavailable[k], /headless/);
  }
  assert.ok(r.values.fps > 0, `fps=${r.values.fps}`);
  assert.ok(r.values.process_ms > 0);
  assert.ok(r.values.frame_ms > 0);
  assert.ok(r.values.nodes >= 10);
  assert.ok(r.values.memory_static_bytes > 1024 * 1024);
  assert.ok(r.values.orphan_nodes >= 1);
  const before = r.values.orphan_nodes;
  ok(['exec', 'get_tree().current_scene.free_orphan()']);
  assert.equal(json(['perf']).values.orphan_nodes, before - 1);
  const text = ok(['perf']);
  assert.match(text, /取れません: draw_calls/);
  assert.doesNotMatch(text, /^draw_calls\s+0$/m);
});

test('perf --watch: 最小・平均・最大を返す。凍結中の時間の値は取れないと言う', () => {
  const r = json(['perf', '--watch', '1500ms']);
  assert.ok(r.watchMs >= 1500 && r.frames > 0);
  const f = r.stats.frame_ms;
  assert.ok(f.min <= f.avg && f.avg <= f.max && f.samples > 1);
  assert.equal(r.stats.draw_calls, null);
  ok(['freeze']);
  try {
    const one = json(['perf']);
    assert.equal(one.values.fps, null);
    assert.equal(one.values.process_ms, null);
    assert.match(one.unavailable.fps, /凍結/);
    assert.ok(one.values.nodes > 0);
    const w = json(['perf', '--watch', '500ms']);
    assert.equal(w.stats.frame_ms, null);
    assert.ok(w.stats.nodes.max > 0);
  } finally {
    ok(['thaw']);
  }
  // 解凍した直後は、待機の時間が混ざるので出さない
  assert.equal(json(['perf']).values.process_ms, null);
  assert.equal(godra(['perf', '--watch', '0s']).code, 2);
});

test('physics: 衝突の組（contact と query）、RigidBody の速度、Area の重なり', () => {
  const r = json(['physics']);
  const pair = (a, b) => r.pairs.find((p) => p.a === `/root/Main/${a}` && p.b === `/root/Main/${b}`);
  assert.ok(pair('Ball', 'Floor')?.by.includes('contact'), JSON.stringify(r.pairs));
  assert.ok(pair('Floor', 'Quiet')?.by.includes('query'), JSON.stringify(r.pairs));
  const flyer = r.rigid_bodies.find((b) => b.path === '/root/Main/Flyer');
  assert.deepEqual(flyer.linear_velocity, [30, 0]);
  assert.equal(flyer.speed, 30);
  const zone = r.areas.find((a) => a.path === '/root/Main/Zone');
  assert.ok(zone.bodies.includes('/root/Main/Ball'), JSON.stringify(zone));
  const off = r.areas.find((a) => a.path === '/root/Main/Off');
  assert.equal(off.bodies, null);
  assert.match(ok(['physics']), /Ball ↔ \/root\/Main\/Floor/);
});

test('audio: バスの音量・ミュートと、再生中の player（--all で止まっているものも）', async () => {
  const a = json(['audio']);
  const music = a.buses.find((b) => b.name === 'Music');
  assert.equal(music.mute, true);
  assert.equal(music.volume_db, -6);
  assert.equal(music.send, 'Master');
  assert.equal(a.players.length, 1);
  assert.equal(a.player_nodes, 2);
  const p = a.players[0];
  assert.equal(p.path, '/root/Main/Music');
  assert.equal(p.playing, true);
  assert.equal(p.bus, 'Music');
  assert.equal(p.length, 60);
  assert.equal(p.stream, '(AudioStreamWAV)');
  await sleep(500);
  assert.ok(json(['audio']).players[0].position > p.position, '再生位置が進む');
  assert.equal(json(['audio', '--all']).players.length, 2);
  assert.match(ok(['audio']), /Music -6dB MUTE/);
});

test('userdir: 基準のあとの追加・変更・削除と、テキストの差分。symlink はたどらない', () => {
  assert.equal(godra(['userdir', '--diff']).code, 2);
  assert.equal(godra(['userdir']).code, 2);
  const snap = json(['userdir', '--snapshot']);
  assert.ok(snap.dir.startsWith(state), `隔離した user:// のはず: ${snap.dir}`);
  assert.equal(snap.files, 3);
  assert.equal((fs.statSync(path.join(state, 'userdir', fs.readdirSync(path.join(state, 'userdir'))[0], 'baseline.json')).mode & 0o777), 0o600);
  const same = json(['userdir', '--diff']);
  assert.deepEqual([same.added, same.changed, same.removed], [[], [], []]);

  ok(['exec', 'get_tree().current_scene.save_game()']);
  const secret = path.join(root, 'secret.txt');
  fs.writeFileSync(secret, 'OUTSIDE-SECRET\n');
  fs.symlinkSync(secret, path.join(snap.dir, 'link.txt'));
  const d = json(['userdir', '--diff']);
  assert.deepEqual(d.added.map((e) => e.path), ['user://blob.bin', 'user://link.txt', 'user://new/slot.json']);
  assert.equal(d.added[0].size, 4);
  assert.equal(d.added[0].content, undefined);
  assert.equal(d.added[1].symlink, true);
  assert.ok(d.added[2].content.lines.includes('+  "gold": 5'));
  assert.deepEqual(d.changed.map((e) => e.path), ['user://save.cfg']);
  assert.deepEqual(d.changed[0].content.lines, ['-score=1', '+score=2']);
  assert.deepEqual(d.removed.map((e) => e.path), ['user://old.json']);
  assert.doesNotMatch(JSON.stringify(d), /OUTSIDE-SECRET/);
  assert.match(ok(['userdir', '--diff']), /~ user:\/\/save\.cfg/);
});

test('loads: --start のあとの読み込みを記録する。始める前は NOT_RECORDING', () => {
  const none = godra(['loads', '--log']);
  assert.notEqual(none.code, 0);
  assert.match(none.err, /NOT_RECORDING/);
  ok(['loads', '--start']);
  assert.deepEqual(json(['loads', '--log']).loads, []);
  ok(['exec', 'get_tree().current_scene.load_late()']);
  const r = json(['loads', '--log']);
  const late = r.loads.find((l) => l.path === 'res://late.tres');
  assert.ok(late, JSON.stringify(r.loads));
  assert.equal(late.cached, true);
  assert.ok(late.after_frames >= 0);
  assert.ok(r.limits.length > 0);
  assert.equal(json(['loads', '--stop']).recording, false);
  assert.ok(json(['loads', '--log']).loads.some((l) => l.path === 'res://late.tres'));
});

test('MCP: 5 つの tool が gated でなく公開され、呼べる', () => {
  const req = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'godra_physics', arguments: { cwd: A } } },
  ];
  const r = godra(['mcp'], `${req.map((x) => JSON.stringify(x)).join('\n')}\n`);
  const msgs = r.out.split('\n').map((l) => JSON.parse(l));
  const names = msgs.find((m) => m.id === 2).result.tools.map((t) => t.name);
  for (const n of ['godra_perf', 'godra_physics', 'godra_audio', 'godra_userdir', 'godra_loads']) assert.ok(names.includes(n), n);
  const call = msgs.find((m) => m.id === 3).result;
  assert.ok(!call.isError, call.content[0].text);
  assert.match(call.content[0].text, /rigid_bodies/);
});

test('userdir --diff は、止めたあとも基準と比べられる', () => {
  ok(['stop']);
  const d = json(['userdir', '--diff']);
  assert.ok(d.added.some((e) => e.path === 'user://new/slot.json'));
  assert.match(d.notes.join('\n'), /動いていません/);
});
