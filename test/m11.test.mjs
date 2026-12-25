// M11: シナリオの記録と再生（godra run / godra record、godra_run / godra_record）
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { loadScenario, runScenario } from '../src/core/scenario.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/scenario');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m11-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const P = path.join(root, 'proj');
const godra = (args, cwd = P) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const json = (r) => JSON.parse(r.out);
const live = () => godra(['ps', '--json']);

before(() => {
  fs.cpSync(FIXTURE, P, { recursive: true });
  execFileSync('git', ['-C', P, 'init', '-q', '-b', 'main']);
});
afterEach(() => {
  if (godra(['record', 'status', '--json']).out.includes('"recording":true')) {
    fs.rmSync(path.join(root, 'discard.json'), { force: true });
    godra(['record', 'stop', path.join(root, 'discard.json'), '--force']);
  }
  godra(['stop', '--all', '--force']);
});
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

const write = (name, body) => {
  const f = path.join(root, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
  return f;
};
const noSession = () => assert.deepEqual(json(live()).result, [], '起動したセッションは、終わりに止まっている');

test('正常なシナリオ: start → 各 step → stop。各 step の出力が残り、終わりにセッションが残らない', () => {
  const r = godra(['run', 'scenarios/smoke.scenario.json', '--json']);
  assert.equal(r.code, 0, r.err);
  const res = json(r).result;
  assert.equal(res.ok, true);
  assert.equal(res.name, 'smoke');
  assert.equal(res.steps.length, 3);
  assert.deepEqual(res.steps.map((s) => s.index), [0, 1, 2]);
  assert.equal(res.steps[1].name, 'jumps を読む');
  assert.equal(res.steps[1].out, '1');
  assert.match(res.steps[2].out, /jumps=1/);
  assert.ok(res.steps.every((s) => s.ok && s.code === 0 && typeof s.durationMs === 'number'));
  assert.equal(res.start.ok, true);
  assert.equal(res.stop.ok, true);
  noSession();
  // 人間向けの出力
  const t = godra(['run', 'scenarios/smoke.scenario.json']);
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /✓ \[1\] jumps を読む/);
  assert.match(t.out, /OK: 3 step/);
});

test('途中で失敗する step: そこで止まり（後ろは実行しない）、終わりに stop され、artifacts が残る。exit 1', () => {
  const art = path.join(root, 'art');
  const r = godra(['run', 'scenarios/fail.scenario.json', '--artifacts', art, '--json']);
  assert.equal(r.code, 1);
  const res = json(r).result;
  assert.equal(res.ok, false);
  assert.equal(res.steps.length, 2, '3 つ目は実行しない');
  const bad = res.steps[1];
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 1);
  assert.deepEqual(bad.argv, ['state', '/root/Missing']);
  assert.match(bad.err, /NODE_NOT_FOUND/);
  assert.equal(res.stop.ok, true, '失敗しても stop する');
  noSession();
  for (const f of ['logs-errors.txt', 'logs-tail.txt', 'ps.txt', 'state.txt']) assert.ok(fs.existsSync(path.join(art, f)), f);
  assert.deepEqual(res.artifacts.map((a) => path.basename(a)).sort(), ['logs-errors.txt', 'logs-tail.txt', 'ps.txt', 'state.txt']);
  assert.match(fs.readFileSync(path.join(art, 'ps.txt'), 'utf8'), /proj/, 'ps は、失敗した時点（まだ生きている）のセッションを写す');
  // 人間向けの出力は、失敗した step の argv・終了コード・出力を出す
  const t = godra(['run', 'scenarios/fail.scenario.json']);
  assert.equal(t.code, 1);
  assert.match(t.out, /✗ \[1\] 存在しないノード/);
  assert.match(t.out, /argv: godra state \/root\/Missing/);
  assert.match(t.out, /exit: 1/);
  assert.match(t.out, /NODE_NOT_FOUND/);
  assert.match(t.err, /SCENARIO_FAILED/);
  noSession();
});

test('allowFail: 失敗しても止まらず、全体は成功（exit 0）。失敗は結果に残る', () => {
  const r = godra(['run', 'scenarios/allowfail.scenario.json', '--json']);
  assert.equal(r.code, 0, r.err);
  const res = json(r).result;
  assert.equal(res.ok, true);
  assert.equal(res.steps.length, 2);
  assert.equal(res.steps[0].ok, false);
  assert.equal(res.steps[0].allowFail, true);
  assert.equal(res.steps[1].out, '5');
  noSession();
});

test('相対パスの基準は、シナリオのあるフォルダ（cwd が別でも、exec -f probe.gd が読める）', () => {
  const r = godra(['run', 'relative.scenario.json', '--json'], path.join(P, 'scenarios'));
  assert.equal(r.code, 0, r.err);
  assert.equal(json(r).result.steps[1].out, 'probe:1');
  // プロジェクトの根からでも同じ（file は cwd 基準、step はシナリオのフォルダ基準）
  const r2 = godra(['run', 'scenarios/relative.scenario.json', '--json'], P);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(json(r2).result.steps[1].out, 'probe:1');
  // プロジェクトの外に置いたシナリオは、始める前に知らせて失敗する（何も起動しない）
  const out = write('outside/x.scenario.json', { godra: 1, start: [], steps: [['ps']] });
  const bad = godra(['run', out], root);
  assert.equal(bad.code, 1);
  assert.match(bad.out + bad.err, /project\.godot/);
  noSession();
});

test('--keep: 終わりに stop しない。シナリオに start が無ければ、既存のセッションを使い、止めない', () => {
  const r = godra(['run', 'scenarios/smoke.scenario.json', '--keep', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(json(r).result.stop, null);
  assert.equal(json(live()).result.length, 1);
  const s = write('proj/scenarios/attach.scenario.json', { godra: 1, steps: [['exec', '1 + 2']] });
  const a = godra(['run', s, '--json']);
  assert.equal(a.code, 0, a.err);
  assert.equal(json(a).result.steps[0].out, '3');
  assert.equal(json(live()).result.length, 1, 'start が無いシナリオは、既存のセッションを止めない');
  // 既に動いているところへの start は、自分のものではないので失敗し、止めない
  const c = godra(['run', 'scenarios/smoke.scenario.json', '--json']);
  assert.equal(c.code, 1);
  assert.match(json(c).result.start.err, /ALREADY_RUNNING/);
  assert.equal(json(live()).result.length, 1);
});

test('--no-exec: exec 系の step を拒否し、start に --no-exec を足す', () => {
  const x = godra(['run', 'scenarios/exec.scenario.json', '--no-exec', '--json']);
  assert.equal(x.code, 1);
  assert.match(json(x).result.error, /exec/);
  noSession();
  const ok = godra(['run', 'scenarios/noexec.scenario.json', '--no-exec', '--json']);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(json(ok).result.start.argv, ['start', '--frozen', '--no-exec']);
  // start が無いシナリオは、既存のセッションが --no-exec か確かめられないので拒否
  const s = write('proj/scenarios/attach2.scenario.json', { godra: 1, steps: [['ps']] });
  assert.equal(godra(['run', s, '--no-exec']).code, 1);
});

test('loadScenario の検証: 不正な形は GodraError(USAGE)、正しい形は step をそろえて返す', () => {
  const bad = (body, re) => {
    const f = write(`bad/${Math.random().toString(36).slice(2)}.json`, body);
    assert.throws(() => loadScenario(f), (e) => e.code === 'USAGE' && e.exit === 2 && re.test(e.message), `${JSON.stringify(body)} → ${re}`);
  };
  assert.throws(() => loadScenario(path.join(root, 'no-such.json')), (e) => e.code === 'USAGE');
  bad('{ not json', /JSON/);
  bad('[]', /オブジェクト/);
  bad({ steps: [] }, /"godra": 1/);
  bad({ godra: 2, steps: [] }, /"godra": 1/);
  bad({ godra: 1 }, /steps/);
  bad({ godra: 1, steps: 'x' }, /steps/);
  bad({ godra: 1, steps: [], typo: 1 }, /未知のキー: typo/);
  bad({ godra: 1, steps: [[]] }, /steps\[0\].*argv/);
  bad({ godra: 1, steps: [['input', 3]] }, /steps\[0\].*argv/);
  bad({ godra: 1, steps: [['--json', 'ps']] }, /コマンド名から/);
  bad({ godra: 1, steps: [['ps'], { argv: 'ps' }] }, /steps\[1\].*argv/);
  bad({ godra: 1, steps: [{ argv: ['ps'], allow_fail: true }] }, /未知のキー: allow_fail/);
  bad({ godra: 1, steps: [{ argv: ['ps'], allowFail: 'yes' }] }, /allowFail/);
  bad({ godra: 1, steps: [{ argv: ['ps'], name: 5 }] }, /name/);
  bad({ godra: 1, steps: [['run', 'x.json']] }, /run を呼べません/);
  bad({ godra: 1, steps: [['mcp']] }, /mcp を呼べません/);
  bad({ godra: 1, start: 'seed', steps: [] }, /start/);
  bad({ godra: 1, start: [1], steps: [] }, /start/);
  bad({ godra: 1, stop: 'yes', steps: [] }, /stop/);
  bad({ godra: 1, name: '', steps: [] }, /name/);
  const f = write('good/x.scenario.json', { godra: 1, start: ['--seed', 'seed'], steps: [['ps'], { argv: ['state'], allowFail: true, name: 'n' }] });
  const sc = loadScenario(f);
  assert.equal(sc.name, 'x', '名前が無ければファイル名から');
  assert.equal(sc.stop, true, 'start があって stop が無ければ、終わりに止める');
  assert.deepEqual(sc.steps, [{ name: undefined, argv: ['ps'], allowFail: false }, { name: 'n', argv: ['state'], allowFail: true }]);
  assert.equal(loadScenario(write('good/y.json', { godra: 1, steps: [] })).stop, false, 'start が無ければ止めない');
  // CLI からは exit 2
  const r = godra(['run', write('bad/cli.json', { godra: 1 })]);
  assert.equal(r.code, 2);
  assert.match(r.err, /steps/);
  assert.equal(godra(['run']).code, 2);
});

test('runScenario（API）: 契約の形で返す。GODRA_HOME は env で渡せる', async () => {
  const r = await runScenario('scenarios/smoke.scenario.json', { cwd: P, env, artifactsDir: path.join(root, 'api-art'), timeoutMs: 120_000 });
  assert.equal(r.ok, true);
  assert.equal(r.name, 'smoke');
  assert.equal(r.file, path.join(P, 'scenarios', 'smoke.scenario.json'));
  assert.equal(typeof r.durationMs, 'number');
  assert.equal(r.steps.length, 3);
  for (const s of r.steps) for (const k of ['index', 'name', 'argv', 'ok', 'code', 'out', 'err', 'durationMs']) assert.ok(k in s, k);
  assert.deepEqual(r.artifacts, [], '成功したときは、artifacts を残さない');
  noSession();
});

test('record の往復: start → input / step → stop → 出た JSON を run で再生して、同じ結果になる。読み取りコマンドは記録しない', () => {
  assert.equal(godra(['record', 'status']).out, '(記録していません)');
  const r0 = godra(['record', 'start', '--name', 'rt']);
  assert.equal(r0.code, 0, r0.err);
  assert.match(r0.out, /exec の式/, 'exec の本文が残ることを知らせる');
  const jsonl = path.join(state, 'sessions', fs.readdirSync(path.join(state, 'sessions'))[0], 'record.jsonl');
  assert.equal(fs.statSync(jsonl).mode & 0o777, 0o600, '記録ファイルは 0600');
  assert.equal(godra(['record', 'start']).code, 7, '二重に始めない');

  assert.equal(godra(['start', '--frozen']).code, 0);
  assert.equal(godra(['input', 'action', 'jump', '--then-step', '3']).code, 0);
  assert.equal(godra(['state', '/root/Main']).code, 0);
  assert.equal(godra(['find', '*Main*']).code, 0);
  assert.equal(godra(['logs', '-n', '3']).code, 0);
  assert.equal(godra(['ps']).code, 0);
  assert.equal(godra(['step', '2']).code, 0);
  const live1 = godra(['exec', 'get_tree().current_scene.jumps']);
  assert.equal(live1.out, '1');
  assert.notEqual(godra(['state', '/root/Missing']).code, 0, '失敗したコマンドは記録しない');
  assert.notEqual(godra(['input', 'bogus', 'x']).code, 0);
  fs.writeFileSync(path.join(P, 'body.gd'), 'return "from-file"');
  assert.equal(godra(['exec', '-f', 'body.gd']).out, 'from-file');
  const stdinExec = spawnSync(process.execPath, [BIN, 'exec', '-'], { cwd: P, env, input: 'return 9', encoding: 'utf8' });
  assert.equal(stdinExec.stdout.trim(), '9');
  assert.match(stdinExec.stderr, /標準入力から読んだ exec は記録できません/);
  const st = godra(['record', 'status', '--json']);
  assert.equal(json(st).result.steps, 4);
  assert.equal(godra(['stop']).code, 0);

  const out = path.join(P, 'rt.scenario.json');
  const w = godra(['record', 'stop']);
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /exec の本文/, '警告');
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const sc = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(sc, {
    godra: 1,
    name: 'rt',
    start: ['--frozen'],
    steps: [
      ['input', 'action', 'jump', '--then-step', '3'],
      ['step', '2'],
      ['exec', 'get_tree().current_scene.jumps'],
      ['exec', 'return "from-file"'],
    ],
    stop: true,
  });
  assert.equal(godra(['record', 'status']).out, '(記録していません)');
  assert.ok(!fs.existsSync(jsonl), '記録ファイルは書き出したら消える');

  const rr = godra(['run', 'rt.scenario.json', '--json']);
  assert.equal(rr.code, 0, rr.err);
  const res = json(rr).result;
  assert.equal(res.steps.length, 4);
  assert.equal(res.steps[2].out, live1.out, '記録したときと同じ結果');
  assert.equal(res.steps[3].out, 'from-file');
  noSession();
});

test('record stop: 既存のファイルは --force なしでは上書きしない（記録は残り、出力先を変えてやり直せる）。出力先と名前の指定', () => {
  assert.equal(godra(['record', 'start', '--name', 'ow']).code, 0);
  assert.equal(godra(['start', '--frozen']).code, 0);
  assert.equal(godra(['freeze']).code, 0);
  assert.equal(godra(['exec', '1 + 1']).code, 0);
  assert.equal(godra(['stop']).code, 0);
  const out = write('proj/exists.scenario.json', 'KEEP');
  const refused = godra(['record', 'stop', out]);
  assert.equal(refused.code, 7);
  assert.match(refused.err, /EXISTS/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'KEEP');
  assert.equal(json(godra(['record', 'status', '--json'])).result.recording, true, '拒否しても記録は残る');
  const elsewhere = path.join(root, 'elsewhere', 'a', 'b.json');
  const ok = godra(['record', 'stop', elsewhere]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(elsewhere, 'utf8')).steps, [['freeze'], ['exec', '1 + 1']]);
  // --force で上書き。既定の出力先は ./<名前>.scenario.json
  assert.equal(godra(['record', 'start', '--name', 'dflt']).code, 0);
  assert.equal(godra(['record', 'stop']).code, 0);
  assert.equal(godra(['record', 'start', '--name', 'dflt']).code, 0);
  assert.equal(godra(['record', 'stop']).code, 7, './dflt.scenario.json があるので拒否');
  assert.equal(godra(['record', 'stop', '--force']).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(P, 'dflt.scenario.json'), 'utf8')), { godra: 1, name: 'dflt', steps: [] });
  assert.equal(godra(['record', 'start', '--name', '../evil']).code, 2, '名前にパスは使えない');
  assert.equal(godra(['record', 'bogus']).code, 2);
});

test('record: 起動済みのセッションに途中から入ると、start は入れず、警告する', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  assert.equal(godra(['record', 'start', '--name', 'mid']).code, 0);
  assert.equal(godra(['exec', '2 * 2']).code, 0);
  const out = path.join(root, 'mid.json');
  const w = godra(['record', 'stop', out]);
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /start は記録していません/);
  const sc = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(sc.start, undefined);
  assert.equal(sc.stop, undefined);
  assert.deepEqual(sc.steps, [['exec', '2 * 2']]);
});

test('MCP: godra_run / godra_record が公開され、cwd のプロジェクトで動く。exec 系は既定で拒否', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: P, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      pending.get(m.id)?.(m);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++n;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const list = (await rpc('tools/list', {})).result.tools;
    const names = list.map((t) => t.name);
    assert.ok(names.includes('godra_run') && names.includes('godra_record'));
    assert.deepEqual(list.find((t) => t.name === 'godra_record').inputSchema.properties.action.enum, ['start', 'stop', 'status']);
    const text = (r) => r.result.content[0].text;
    const ok = await rpc('tools/call', { name: 'godra_run', arguments: { file: 'scenarios/noexec.scenario.json', cwd: P } });
    assert.ok(!ok.result.isError, text(ok));
    assert.equal(JSON.parse(text(ok)).ok, true);
    const denied = await rpc('tools/call', { name: 'godra_run', arguments: { file: 'scenarios/smoke.scenario.json', cwd: P } });
    assert.equal(denied.result.isError, true);
    assert.match(text(denied), /exec/);
    noSession();
    const failed = await rpc('tools/call', { name: 'godra_run', arguments: { file: 'scenarios/nofail.scenario.json', cwd: P } });
    assert.equal(failed.result.isError, true);
    assert.match(text(failed), /NODE_NOT_FOUND|存在しないノード/, '失敗した step の出力を返す');
    const rec = await rpc('tools/call', { name: 'godra_record', arguments: { action: 'start', name: 'mcp', cwd: P } });
    assert.ok(!rec.result.isError, text(rec));
    const st = await rpc('tools/call', { name: 'godra_record', arguments: { action: 'status', cwd: P } });
    assert.equal(JSON.parse(text(st)).recording, true);
    const out = path.join(root, 'mcp-out.json');
    const stop = await rpc('tools/call', { name: 'godra_record', arguments: { action: 'stop', out, cwd: P } });
    assert.ok(!stop.result.isError, text(stop));
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).name, 'mcp');
  } finally {
    child.stdin.end();
    child.kill();
  }
});
