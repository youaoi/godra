// M24: MCP の強化 — 権限の 3 段階、出力の予算、act / each / ab / save_scenario / more、resources、prompts、exec のサンドボックス（窓は開かない）
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/mcp-plus');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m24-')));
const state = path.join(root, 'state');
const baseEnv = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(baseEnv)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete baseEnv[k];
const A = path.join(root, 'a');
const B = path.join(root, 'b');
const godra = (args, { cwd = A, env = {} } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 300_000, input: '' });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};

const clients = new Set();
function mcp(extraEnv = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: root, env: { ...baseEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  child.on('close', (code) => { for (const p of pending.values()) p.reject(new Error(`MCP サーバが終了しました（exit ${code}）`)); });
  child.stdin.on('error', () => {});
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
    const id = ++n;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const raw = (name, args = {}) => rpc('tools/call', { name, arguments: { cwd: A, ...args } }).then((m) => m.result);
  const c = {
    rpc, raw,
    // 成功を確かめて、結果の JSON を返す
    ok: async (name, args) => { const r = await raw(name, args); assert.ok(!r.isError, `${name}: ${r.content[0].text}`); return JSON.parse(r.content[0].text); },
    // 失敗を確かめて、文（JSON なら中身）を返す
    err: async (name, args) => { const r = await raw(name, args); assert.equal(r.isError, true, `${name}: ${r.content[0].text}`); try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; } },
    tools: async () => Object.fromEntries((await rpc('tools/list', {})).result.tools.map((t) => [t.name, t])),
    close: () => { clients.delete(c); child.stdin.end(); },
  };
  clients.add(c);
  return c;
}
const prop = async (c, p, name) => (await c.ok('godra_state', { path: p, fields: name, depth: 0 })).node.props[name];

before(() => {
  for (const d of [A, B]) {
    fs.cpSync(FIXTURE, d, { recursive: true });
    execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']);
  }
  // B は「変更後」: 速さが違う
  fs.writeFileSync(path.join(B, 'main.gd'), fs.readFileSync(path.join(B, 'main.gd'), 'utf8').replace('SPEED := 2.0', 'SPEED := 3.0'));
  for (const cwd of [A, B]) { assert.equal(godra(['start'], { cwd }).code, 0); godra(['stop'], { cwd }); } // 最初の import
});
afterEach(() => {
  for (const c of [...clients]) c.close();
  godra(['stop', '--all', '--force']);
});
after(() => {
  godra(['stop', '--all', '--force']);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 権限

test('権限の組み合わせ: 新しい指定と以前の ALLOW_EXEC は、狭いほうが勝つ', async () => {
  const { permission } = await import('../src/core/mcpperm.js');
  const saved = { ...process.env };
  process.env.GODRA_HOME = path.join(root, 'perm-state');
  const level = (p, old) => {
    for (const [k, v] of [['GODRA_MCP_PERMISSION', p], ['GODRA_MCP_ALLOW_EXEC', old]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    return permission();
  };
  try {
    for (const [p, old, want] of [
      [undefined, undefined, 'input'], [undefined, '0', 'input'], [undefined, '1', 'exec'],
      ['read', '1', 'read'], ['input', '1', 'input'], ['exec', undefined, 'exec'], ['exec', '1', 'exec'], ['exec', '0', 'input'], ['', '1', 'exec'],
    ]) assert.equal(level(p, old), want, `${p} + ${old}`);
    assert.throws(() => level('admin'), /read \| input \| exec/);
    // config.json でも同じ
    fs.mkdirSync(process.env.GODRA_HOME, { recursive: true });
    fs.writeFileSync(path.join(process.env.GODRA_HOME, 'config.json'), JSON.stringify({ mcp: { permission: 'read', allowExec: true } }));
    assert.equal(level(), 'read');
    assert.equal(level('exec'), 'exec', '環境変数は config.json より優先');
  } finally {
    for (const k of Object.keys(process.env)) if (!Object.hasOwn(saved, k)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('権限の値が読めなければ、MCP サーバは起動しない（exit 2）', () => {
  const r = godra(['mcp'], { env: { GODRA_MCP_PERMISSION: 'readonly' } });
  assert.equal(r.code, 2);
  assert.match(r.err, /GODRA_MCP_PERMISSION/);
});

test('read: 見る tool だけが一覧に出て、呼んでも起動・入力・書き込みはできない', async () => {
  assert.equal(godra(['start', '--frozen']).code, 0); // read では起動できないので、利用者が起動したものを見る
  const c = mcp({ GODRA_MCP_PERMISSION: 'read', GODRA_MCP_ALLOW_EXEC: '1' });
  const t = await c.tools();
  for (const n of ['godra_state', 'godra_ui', 'godra_why', 'godra_logs', 'godra_shot', 'godra_more', 'godra_each']) assert.ok(t[n], n);
  for (const n of ['godra_start', 'godra_stop', 'godra_input', 'godra_act', 'godra_step', 'godra_run', 'godra_save_scenario', 'godra_ab', 'godra_exec', 'godra_call']) assert.ok(!t[n], n);
  // 引数と値の単位でも効く
  assert.ok(!('update' in t.godra_shot.inputSchema.properties) && 'compare' in t.godra_shot.inputSchema.properties);
  assert.deepEqual(t.godra_snapshot.inputSchema.properties.action.enum, ['ls', 'show']); // save は状態フォルダに書くので input から（m51 S9）
  assert.ok(!('timeout' in t.godra_expect.inputSchema.properties));
  assert.equal((await c.ok('godra_ui')).controls.length, 7);
  for (const [name, args] of [
    ['godra_input', { kind: 'key', value: 'Space' }], ['godra_stop', {}], ['godra_step', { n: 1 }], ['godra_snapshot', { action: 'rm', name: 'x' }], ['godra_snapshot', { action: 'save', name: 'x' }],
    ['godra_shot', { compare: 'a.png', update: true }], ['godra_expect', { node: '/root/Main', exists: true, timeout: '1s' }],
  ]) assert.match(await c.err(name, args), /input の権限が必要/, name);
  assert.match(await c.err('godra_exec', { code: '1' }), /GODRA_MCP_PERMISSION=exec/);
  // まとめて呼ぶ tool からも、すり抜けられない
  const each = await c.ok('godra_each', { cwds: [A], tool: 'stop' });
  assert.equal(each.ok, false);
  assert.match(each.results[0].error.message, /input の権限が必要/);
  assert.equal(godra(['state']).code, 0, 'ゲームは止まっていない');
});

test('分類していない tool は read では使えない。perm: read と書けば使える', async () => {
  const { denied, visible } = await import('../src/core/mcpperm.js');
  process.env.GODRA_MCP_PERMISSION = 'read';
  try {
    assert.equal(visible('godra_brand_new', { props: {} }), null);
    assert.match(denied('godra_brand_new', { props: {} }), /input の権限/);
    assert.equal(denied('godra_brand_new', { props: {}, perm: 'read' }), null);
  } finally { delete process.env.GODRA_MCP_PERMISSION; }
});

test('input: シナリオの途中で start し直しても、任意コードは動かない', async () => {
  fs.writeFileSync(path.join(A, 'hole.scenario.json'), JSON.stringify({ godra: 1, start: [], steps: [['start', '--restart'], ['expect', 'get_tree().root.get_node("GameState").add_score(1) == 8']] }));
  for (const env of [{}, { GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' }]) assert.match(await mcp(env).err('godra_run', { file: 'hole.scenario.json' }), /EXEC_DISABLED|任意のコードを実行する step|MCP の input 以下/); // 事前に断る（0.2.x）。起動してから supervisor が断る、より前
});

test('PERMISSION=exec: 以前の環境変数なしで、任意の GDScript が使える', async () => {
  const c = mcp({ GODRA_MCP_PERMISSION: 'exec' });
  await c.ok('godra_start', { frozen: true });
  assert.equal((await c.ok('godra_exec', { code: 'var x = 20\nreturn x * 2 + 2' })).value, 42);
  assert.equal((await c.ok('godra_call', { path: '/root/GameState', method: 'add_score', args: ['3'] })).value, 10);
});

// ---------------------------------------------------------------- サンドボックス

test('サンドボックス: 値は読めるが、変更・ファイル・外部の実行・迂回は、どれもできない', async () => {
  const c = mcp({ GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' });
  const t = await c.tools();
  assert.match(t.godra_exec.description, /サンドボックス/);
  for (const n of ['godra_call', 'godra_emit', 'godra_test']) assert.ok(!t[n], n);
  assert.ok(!('until' in t.godra_step.inputSchema.properties));
  await c.ok('godra_start', { frozen: true });
  for (const [code, want] of [
    ['1 + 2 * 3', 7], ['GameState.score', 7], ['scene.get_node("Game/Player").position.x > 10 and not false', true], ['"a" if scene.presses == 0 else "b"', 'a'],
    ['scene.get_node("Title/Play").text', '遊ぶ'], ['scene.get_node("Many").get_children().size()', 120], ['{"a": [1, 2]}["a"][1]', 2], ['max(1, 5) + len("abc")', 8],
    ['get_node("/root/Main/Title/Play").is_visible_in_tree()', true], ['"x" not in ["y"]', true], ['-3 % 2', -1],
  ]) assert.deepEqual((await c.ok('godra_exec', { code })).value, want, code);
  const marker = path.join(root, 'pwned');
  for (const code of [
    'FileAccess.open("user://x", 2)', 'DirAccess.remove_absolute("/x")', `OS.execute("touch", ["${marker}"])`, 'load("res://main.gd")', 'ClassDB.instantiate("Node")',
    'Engine.get_singleton("OS")', 'scene.call("queue_free")', 'scene.queue_free()', 'scene.set("presses", 9)', 'scene.script.new()', 'scene.get_script().new()', 'tree.quit()',
    'scene.get_node("Title/Play").pressed.emit()', 'GameState.add_score(1)', 'GameState.add_score.call(1)', '[1].map(GameState.add_score)', 'str_to_var("x")', 'Callable(scene, "queue_free")', 'GDScript.new()',
  ]) assert.match(await c.err('godra_exec', { code }), /SANDBOX_DENIED|RUNTIME_ERROR/, code);
  for (const code of ['scene.presses = 9', 'var x = 1', 'for i in 3: pass', 'func(): return 1', 'scene.presses += 1', '1; 2', '(1', '"abc', `${'('.repeat(200)}1${')'.repeat(200)}`, '1'.repeat(5000)]) {
    assert.match(await c.err('godra_exec', { code }), /SANDBOX_(SYNTAX|DENIED)/, code.slice(0, 30));
  }
  assert.match(await c.err('godra_exec', { code: '1 + "a"' }), /RUNTIME_ERROR/);
  assert.match(await c.err('godra_exec', { code: '"%99999999d" % 1' }), /SANDBOX_DENIED/);
  // ほかの入口も閉じている
  assert.match(await c.err('godra_step', { until: 'true' }), /サンドボックス/);
  assert.match(await c.err('godra_wait_for', { expr: 'true' }), /サンドボックス/);
  assert.match(await c.err('godra_expect', { code: 'true' }), /サンドボックス/);
  assert.match(await c.err('godra_call', { path: '/root/GameState', method: 'get_score' }), /サンドボックス/);
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await c.ok('godra_exec', { code: 'GameState.score + scene.presses' })).value, 7, '何も変わっていない');
  // supervisor の exec.log に残る
  const id = JSON.parse(godra(['ps', '--json']).out).result[0].id;
  assert.match(fs.readFileSync(path.join(state, 'sessions', id, 'exec.log'), 'utf8'), /sandbox_eval .*GameState\.score/);
});

test('サンドボックス: SANDBOX_ALLOW で自分のメソッドを足せる。何でもできるメソッドは、書いても許さない', async () => {
  const c = mcp({ GODRA_MCP_ALLOW_EXEC: '1', GODRA_MCP_SANDBOX: '1', GODRA_MCP_SANDBOX_ALLOW: 'Node.get_score, Node.queue_free,Node.call' });
  await c.ok('godra_start', { frozen: true });
  assert.equal((await c.ok('godra_exec', { code: 'GameState.get_score() * 2' })).value, 14);
  for (const code of ['GameState.add_score(1)', 'scene.queue_free()', 'GameState.call("add_score", 1)']) assert.match(await c.err('godra_exec', { code }), /SANDBOX_DENIED/, code);
});

test('サンドボックスの式は、--no-exec のセッションでも通る。素の exec は、supervisor が断る（0.2.x: 起動系の tool は、サンドボックスでも --no-exec を付ける）', async () => {
  assert.equal(godra(['start', '--no-exec', '--frozen']).code, 0);
  const c = mcp({ GODRA_MCP_PERMISSION: 'exec', GODRA_MCP_SANDBOX: '1' });
  assert.equal((await c.ok('godra_exec', { code: '1 + 1' })).value, 2);
  assert.match(godra(['exec', '1']).err, /EXEC_DISABLED|--no-exec/);
});

// ---------------------------------------------------------------- act

test('act: do の文を読む（決まった形だけ）', async () => {
  const { parseDo } = await import('../src/mcp/tools/agent.js');
  assert.deepEqual(parseDo('遊ぶを押す'), { action: 'press', target: '遊ぶ' });
  assert.deepEqual(parseDo('「遊ぶ」ボタンをクリックする。'), { action: 'press', target: '遊ぶ', role: 'button' });
  assert.deepEqual(parseDo('名前に「たろう」と入力'), { action: 'type', target: '名前', value: 'たろう' });
  assert.deepEqual(parseDo('遊ぶを長押し'), { action: 'long_press', target: '遊ぶ' });
  assert.deepEqual(parseDo('press "Start Game"'), { action: 'press', target: 'Start Game' });
  assert.deepEqual(parseDo('type bob into Name field'), { action: 'type', target: 'Name', value: 'bob', role: 'textbox' });
  assert.equal(parseDo('いい感じにして'), null);
});

test('act: 表示テキストで押す・入力する。画面の変化が返り、ゲームに届いている', async () => {
  const c = mcp();
  await c.ok('godra_start', { frozen: true });
  const typed = await c.ok('godra_act', { do: '名前にたろうと入力' });
  assert.deepEqual(typed.changes.changed.find((x) => x.path.endsWith('/Name')).text, ['', 'たろう']);
  assert.equal(await prop(c, '/root/Main', 'player_name'), 'たろう');
  // 「友だちと遊ぶ」もあるが、完全一致の「遊ぶ」が勝つ
  const r = await c.ok('godra_act', { do: '遊ぶを押す' });
  assert.equal(r.target.path, '/root/Main/Title/Play');
  assert.deepEqual(r.changes.appeared.map((x) => x.text), ['もどる']);
  assert.ok(r.changes.disappeared.includes('/root/Main/Title/Play'));
  assert.equal(await prop(c, '/root/Main', 'presses'), 1);
});

test('act: 曖昧なら操作せずに候補を返し、index で選べる。役割だけでも指せる', async () => {
  const c = mcp();
  await c.ok('godra_start', { frozen: true });
  const amb = await c.err('godra_act', { target: 'ok' });
  assert.equal(amb.code, 'AMBIGUOUS');
  assert.deepEqual(amb.candidates.map((x) => [x.index, x.path]), [[0, '/root/Main/Title/OkA'], [1, '/root/Main/Title/OkB']]);
  assert.deepEqual(amb.candidates[0].center, [380, 225]);
  assert.equal((await c.ok('godra_state', {})).frames >= 0, true);
  assert.equal((await c.ok('godra_act', { target: 'ok', index: 1 })).target.path, '/root/Main/Title/OkB');
  assert.equal((await c.err('godra_act', { target: 'ok', index: 5 })).code, 'BAD_INDEX');
  const mute = await c.ok('godra_act', { role: 'checkbox' });
  assert.equal(mute.target.text, '消音');
  assert.equal((await c.ok('godra_act', { target: '/root/Main/Title/OkA', action: 'long_press' })).stepped, 33);
});

test('act: 押せない・見つからないときは、理由と、見えているものを返す', async () => {
  const c = mcp();
  await c.ok('godra_start', { frozen: true });
  const dis = await c.err('godra_act', { do: '続きからを押す' });
  assert.equal(dis.code, 'DISABLED');
  const cov = await c.err('godra_act', { target: 'かくれ' });
  assert.equal(cov.code, 'NOT_CLICKABLE');
  assert.equal(cov.reasons[0].code, 'COVERED');
  assert.equal(cov.reasons[0].node, '/root/Main/Title/Cover');
  const none = await c.err('godra_act', { target: 'ありません' });
  assert.equal(none.code, 'NOT_FOUND');
  assert.ok(none.visible.some((x) => x.text === '遊ぶ'));
  assert.equal((await c.err('godra_act', { do: 'いい感じにして' })).code, 'DO_UNREADABLE');
  assert.equal((await c.err('godra_act', {})).code, 'USAGE');
  assert.equal(await prop(c, '/root/Main', 'presses'), 0);
});

test('act: 凍結していないゲームでも届く', async () => {
  const c = mcp();
  await c.ok('godra_start', {});
  const r = await c.ok('godra_act', { do: 'press 遊ぶ' });
  assert.equal(r.stepped, undefined);
  assert.equal(await prop(c, '/root/Main', 'presses'), 1);
});

// ---------------------------------------------------------------- 出力の予算

test('予算: fit は JSON のまま縮め、切った場所が元の値を指す。要約と差分', async () => {
  const { fit, at, page, summarize, changes } = await import('../src/mcp/budget.js');
  const v = { a: [{ small: 1 }, { items: Array.from({ length: 200 }, (_, i) => ({ path: `/n${i}`, type: 'Node', hp: i })) }], note: 'x' };
  const r = fit(v, 1000);
  assert.ok(JSON.stringify(r.value).length <= 1000);
  assert.equal(r.value.a.length, 2, '大きな要素が 1 つあるだけの配列は、要素を捨てない');
  const o = r.omitted.find((x) => x.at === '/a/1/items');
  assert.equal(o.total, 200);
  assert.deepEqual(r.value.a[1].items, at(v, o.at).slice(o.from, o.to));
  assert.equal(v.a[1].items.length, 200, '元の値は変えない');
  // 続きをたどると、欠けも重なりもなく全部そろう
  const got = [...r.value.a[1].items];
  for (let next = { at: o.at, offset: o.to }; next;) { const p = page(v, { id: 'r1', ...next, limit: 900 }); got.push(...p.items); next = p.next; }
  assert.deepEqual(got, v.a[1].items);
  const tail = fit({ lines: Array.from({ length: 100 }, (_, i) => `line ${i}`) }, 300, { tail: '/lines' });
  assert.equal(tail.value.lines.at(-1), 'line 99');
  assert.equal(fit({ s: 'あ'.repeat(5000) }, 600).omitted[0].kind, 'string');
  assert.deepEqual(summarize(v.a[1]).items.types, { Node: 200 });
  const d = changes({ frames: 1, l: [{ path: '/a', hp: 1 }, { path: '/b' }] }, { frames: 2, l: [{ path: '/c', type: 'T' }, { path: '/a', hp: 2 }] });
  assert.deepEqual(d, { same: false, now: { frames: 2 }, added: [{ path: '/c', type: 'T' }], removed: [{ path: '/b' }], changed: [{ path: '/a', key: 'hp', before: 1, after: 2 }] });
});

test('予算: 上限を超えると、切った場所と続きの取り方が付き、godra_more で全部読める', async () => {
  const c = mcp({ GODRA_MCP_MAX_CHARS: '3000' });
  await c.ok('godra_start', { frozen: true });
  const q = { path: '/root/Main/Many', depth: 1, max: 500 };
  const r = await c.raw('godra_state', q);
  assert.equal(r.content.length, 2);
  assert.ok(r.content[0].text.length <= 3000);
  const shown = JSON.parse(r.content[0].text).node.children;
  const notice = JSON.parse(r.content[1].text);
  assert.equal(notice.truncated, true);
  assert.equal(notice.omitted[0].total, 120);
  assert.match(notice.hint, /depth/);
  await c.ok('godra_step', { n: 5 }); // ゲームが進んでも、続きはずれない
  const all = [...shown];
  for (let more = notice.omitted[0].more; more;) {
    const p = await c.ok(more.tool ?? 'godra_more', more.arguments ?? more);
    all.push(...p.items);
    more = p.next;
  }
  assert.deepEqual(all.map((x) => x.path), Array.from({ length: 120 }, (_, i) => `/root/Main/Many/Item${String(i).padStart(3, '0')}`));
  // その 1 回だけ、上限を外せる
  const full = await c.raw('godra_state', { ...q, maxChars: 0 });
  assert.equal(full.content.length, 1);
  assert.equal(JSON.parse(full.content[0].text).node.children.length, 120);
  assert.equal((await c.err('godra_more', { id: 'r999' })).code, 'EXPIRED');
});

test('予算: output の summary は件数と見本、changes は前回との差分だけ', async () => {
  const c = mcp();
  await c.ok('godra_start', { frozen: true });
  const q = { path: '/root/Main', depth: 2, max: 500 };
  const s = await c.ok('godra_state', { ...q, output: 'summary' });
  assert.equal(s.node.children[0].children.count, 120);
  assert.deepEqual(s.node.children[0].children.types, { Node2D: 120 });
  await c.ok('godra_act', { do: '遊ぶを押す' });
  const text = (await c.raw('godra_state', { ...q, output: 'changes' })).content[0].text;
  assert.ok(text.length < 3000, `差分だけなので短い（${text.length}）`);
  const d = JSON.parse(text);
  assert.ok(d.changed.some((x) => x.path === '/root/Main' && x.key === 'props.presses' && x.before === 0 && x.after === 1), text);
  assert.ok(d.changed.some((x) => x.path === '/root/Main/Game/Player' && x.key === 'props.position'));
  assert.equal((await c.ok('godra_state', { ...q, output: 'changes' })).same, true);
  const base = await c.raw('godra_ui', { output: 'changes' });
  assert.equal(JSON.parse(base.content[1].text).baseline, true, '前回が無ければ、全体を返して、そう知らせる');
});

// ---------------------------------------------------------------- 操作 → シナリオ

test('save_scenario: MCP での操作が、そのまま再生できるシナリオになる（まとめ入力と確認も入る）', async () => {
  const c = mcp();
  await c.ok('godra_start', { frozen: true, restart: true });
  await c.err('godra_act', { target: 'ありません' }); // 失敗は入らない
  await c.ok('godra_input_seq', { events: [{ kind: 'mouse_move', x: 10, y: 10 }, { kind: 'key', key: 'A', at: '2f' }], thenStep: '5f' });
  await c.ok('godra_act', { do: '遊ぶを押す' });
  await c.ok('godra_state', {}); // 読み取りは入らない
  await c.ok('godra_expect', { node: '/root/Main', prop: 'presses', eq: '1' });
  const r = await c.ok('godra_save_scenario', { name: 'play', description: '遊ぶ', out: path.join(A, 'tests', 'play.scenario.json') });
  assert.deepEqual(r.scenario.start, ['--frozen', '--no-exec']);
  assert.deepEqual(r.scenario.steps.map((s) => s[0]), ['input', 'input', 'step', 'expect']);
  assert.deepEqual(r.scenario.steps[1], ['input', 'click_node', '/root/Main/Title/Play']);
  assert.deepEqual(r.warnings, []);
  assert.ok(fs.existsSync(path.join(A, 'tests', 'play.seq-1.json')));
  await c.ok('godra_stop');
  const run = await c.ok('godra_run', { file: 'tests/play.scenario.json' });
  assert.equal(run.ok, true);
  assert.equal(run.steps.length, 4);
  // 上書き・場所・名前の確認
  assert.match(await c.err('godra_save_scenario', { name: 'play', out: 'tests/play.scenario.json' }), /EXISTS/);
  await c.ok('godra_save_scenario', { name: 'play', out: 'tests/play.scenario.json', force: true });
  assert.match(await c.err('godra_save_scenario', { name: 'x', out: '../x.scenario.json' }), /プロジェクトの中/);
  assert.match(await c.err('godra_save_scenario', { name: 'x', out: 'project.godot', force: true }), /\.scenario\.json/);
  fs.symlinkSync(root, path.join(A, 'outside'));
  assert.match(await c.err('godra_save_scenario', { name: 'x', out: 'outside/x.scenario.json' }), /プロジェクトの中/);
  assert.match(await c.err('godra_save_scenario', { cwd: B, name: 'x' }), /NOTHING_RECORDED/);
});

test('save_scenario: MCP で起動していない・凍結していないときは、警告する', async () => {
  assert.equal(godra(['start']).code, 0);
  const c = mcp();
  await c.ok('godra_press', { text: '遊ぶ' });
  const r = await c.ok('godra_save_scenario', { name: 'warn', force: true });
  assert.equal(r.scenario.start, undefined);
  assert.equal(r.warnings.length, 2, r.warnings.join('\n'));
});

// ---------------------------------------------------------------- 複数セッション・A/B

test('each: 複数の worktree に、同じ tool をまとめて行う', async () => {
  const c = mcp();
  assert.equal((await c.ok('godra_each', { cwds: [A, B], tool: 'start', args: { frozen: true } })).ok, true);
  const r = await c.ok('godra_each', { cwds: [A, B], tool: 'godra_press', args: { text: '遊ぶ', thenStep: '10f' } });
  assert.deepEqual(r.results.map((x) => [x.cwd, x.ok]), [[A, true], [B, true]]);
  await c.ok('godra_stop', { cwd: B });
  const part = await c.ok('godra_each', { cwds: [A, B], tool: 'state' });
  assert.equal(part.ok, false);
  assert.deepEqual(part.results.map((x) => x.ok), [true, false]);
  assert.equal(part.results[1].error.code, 'NO_SESSION');
  assert.equal((await c.err('godra_each', { cwds: [A], tool: 'each', args: {} })).code, 'USAGE');
  assert.equal((await c.err('godra_each', { cwds: [A, A], tool: 'state' })).code, 'USAGE');
});

test('ab: 同じ操作を流して、差分と、初めて差が出た手を返す。終わったら止まる', async () => {
  const c = mcp();
  const r = await c.ok('godra_ab', { a: A, b: B, steps: [{ kind: 'key', key: 'Space', frames: 3 }, { tool: 'act', args: { do: '遊ぶを押す' } }, { tool: 'step', args: { n: 10 } }] });
  assert.equal(r.same, false);
  assert.equal(r.steps, 3);
  assert.equal(r.firstDivergence.step, 2);
  assert.deepEqual(r.diff.changed.map((x) => x.path), ['/root/Main/Game/Player']);
  const [p] = r.diff.changed[0].props;
  assert.equal((p.b[0] - 50) / (p.a[0] - 50), 1.5, 'B の速さは A の 1.5 倍'); // 同じフレーム数だけ動いた
  assert.deepEqual(r.a.errors, []);
  assert.equal(godra(['ps']).out, '(no sessions)');
  const same = await c.ok('godra_ab', { a: A, b: B, steps: [{ tool: 'act', args: { do: '遊ぶを押す' } }], ignore: ['position'] });
  assert.equal(same.same, true, JSON.stringify(same.diff));
});

test('ab: 動いているものを使える。失敗した手で止まる。エラーのログも返す', async () => {
  const c = mcp();
  await c.ok('godra_each', { cwds: [A, B], tool: 'start', args: { frozen: true } });
  // ps の並びはセッションの id（パスのハッシュ）の順なので、順序に頼らない。pid が同じなら、止めても起動し直してもいない
  const running = () => JSON.parse(godra(['ps', '--json']).out).result.map((s) => `${s.name}:${s.godotPid}`).sort();
  const before = running();
  assert.deepEqual(before.map((x) => x.split(':')[0]), ['a', 'b']);
  assert.equal((await c.err('godra_ab', { a: A, b: B, steps: [] })).code, 'START_FAILED');
  assert.deepEqual(running(), before, '自分で起動していないものは止めない');
  await c.ok('godra_act', { cwd: B, do: '遊ぶを押す' }); // B だけ画面が違う
  const r = await c.ok('godra_ab', { a: A, b: B, start: false, steps: [{ kind: 'action', action: 'ui_cancel', frames: 3 }, { tool: 'press', args: { text: 'もどる' } }, { tool: 'step', args: { n: 1 } }] });
  assert.equal(r.firstDivergence.step, 0);
  assert.equal(r.steps, 2);
  assert.equal(r.failedStep.a.error.code, 'NOT_FOUND');
  assert.equal(r.failedStep.b.ok, true);
  assert.match(r.a.errors.join('\n'), /cancel pressed/);
  assert.deepEqual(running(), before);
  assert.equal((await c.err('godra_ab', { a: A, b: A })).code, 'USAGE');
  assert.equal((await c.err('godra_ab', { a: A, b: B, steps: [{ tool: 'stop' }] })).code, 'USAGE');
});

// ---------------------------------------------------------------- resources / prompts / shot

test('resources: 一覧・テンプレート・ログ・ツリーを読める。外のファイルと、無いものは読めない', async () => {
  const c = mcp({ GODRA_MCP_PERMISSION: 'read' });
  const init = (await c.rpc('initialize', {})).result;
  assert.deepEqual(init.capabilities, { tools: {}, resources: {}, prompts: {} });
  assert.deepEqual((await c.rpc('resources/list', {})).result.resources.map((r) => r.uri), ['godra://sessions']);
  assert.equal(godra(['start', '--frozen']).code, 0);
  const id = JSON.parse(godra(['ps', '--json']).out).result[0].id;
  // 撮ってある画像（ここでは、置いただけの PNG）
  const shots = path.join(state, 'sessions', id, 'shots');
  fs.mkdirSync(shots, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(shots, 'one.png'), png);
  fs.symlinkSync(path.join(A, 'project.godot'), path.join(shots, 'link.png'));
  const base = `godra://session/${id}`;
  const uris = (await c.rpc('resources/list', {})).result.resources.map((r) => r.uri);
  assert.deepEqual(uris, ['godra://sessions', `${base}/log`, `${base}/tree`, `${base}/shots/one.png`], 'headless では screenshot を出さない。symlink も出さない');
  assert.equal((await c.rpc('resources/templates/list', {})).result.resourceTemplates.length, 4);
  const read = async (uri) => (await c.rpc('resources/read', { uri }));
  const text = async (uri) => (await read(uri)).result.contents[0].text;
  assert.equal(JSON.parse(await text('godra://sessions'))[0].id, id);
  assert.match(await text(`${base}/log`), /Godot Engine v[\s\S]*# mark=\d+/);
  const tree = JSON.parse(await text(`${base}/tree?path=/root/Main/Title&depth=1`));
  assert.ok(tree.node.children.some((n) => n.props.text === '遊ぶ'));
  assert.deepEqual(Buffer.from((await read(`${base}/shots/one.png`)).result.contents[0].blob, 'base64'), png);
  for (const uri of [`${base}/shots/link.png`, `${base}/shots/..%2Fsession.json`, `${base}/shots/%2e%2e%2f%2e%2e%2fx.png`, `${base}/nope`, 'godra://session/00000000/log', 'godra://session/../log', 'file:///etc/passwd', `${base}/screenshot`]) {
    assert.equal((await read(uri)).error?.code, -32002, uri);
  }
  for (const uri of [`${base}/log?x=1`, 'not a uri', undefined]) assert.equal((await read(uri)).error?.code, -32602, String(uri));
});

test('prompts: 一覧と、引数を入れた本文。使っている tool は、すべて実在する', async () => {
  const c = mcp();
  const { prompts } = (await c.rpc('prompts/list', {})).result;
  assert.deepEqual(prompts.map((p) => p.name), ['reproduce_bug', 'verify_screen', 'compare_worktrees', 'write_scenario']);
  const names = Object.keys(await c.tools());
  for (const p of prompts) {
    const args = Object.fromEntries(p.arguments.map((a) => [a.name, `<${a.name}>`]));
    const { result } = await c.rpc('prompts/get', { name: p.name, arguments: args });
    const { text } = result.messages[0].content;
    for (const a of p.arguments) assert.ok(text.includes(`<${a.name}>`), `${p.name}: ${a.name}`);
    for (const t of text.match(/godra_[a-z_]+/g)) assert.ok(names.includes(t), `${p.name}: ${t}`);
  }
  const code = async (params) => (await c.rpc('prompts/get', params)).error?.code;
  assert.equal(await code({ name: 'reproduce_bug' }), -32602, '必須の引数が無い');
  assert.equal(await code({ name: 'toString' }), -32602);
  assert.equal(await code({ name: 'verify_screen', arguments: { expectations: 'x', y: 'z' } }), -32602);
  const r = mcp({ GODRA_MCP_PERMISSION: 'read' });
  assert.match((await r.rpc('prompts/get', { name: 'reproduce_bug', arguments: { symptom: 'x' } })).result.messages[0].content.text, /権限は read なので/);
});

test('shot: 縮小と返し方の引数（窓が要るので、CLI への引数と、画像の入れ方だけを確かめる）', async () => {
  const { TOOLS } = await import('../src/mcp/server.js');
  const { imageContent, MAX_IMAGE_BYTES } = await import('../src/mcp/helpers.js');
  const argv = TOOLS.godra_shot.argv;
  assert.deepEqual(argv({}, '/t.png'), ['shot', '--o=/t.png', '--max-width=1568']);
  assert.deepEqual(argv({ maxWidth: 400, return: 'path' }, null), ['shot', '--max-width=400']);
  assert.deepEqual(argv({ maxWidth: 0 }, '/t.png'), ['shot', '--o=/t.png'], '0 は縮小しない');
  assert.deepEqual(argv({ compare: 'b.png' }, '/t.png'), ['shot', '--o=/t.png', '--compare=b.png'], '比べるときは、勝手に縮小しない');
  const file = path.join(root, 'i.png');
  fs.writeFileSync(file, 'png');
  assert.deepEqual(imageContent(file).content, { type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' });
  fs.writeFileSync(file, Buffer.alloc(MAX_IMAGE_BYTES + 1));
  assert.match(imageContent(file).note, /maxWidth/);
  const c = mcp();
  await c.ok('godra_start', {});
  assert.match(await c.err('godra_shot', { return: 'both' }), /WRONG_MODE/);
});
