// M15: 状態のスナップショットと差分（snapshot / diff / state --diff）、UI のダンプ（ui / why）
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { commonScope, compileIgnore, diffTrees, flatten, formatDiff, globToRegExp } from '../src/core/treediff.js';
import { checkName } from '../src/core/snapshots.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const BIN = path.resolve('bin/godra.js');
const FIXTURE = path.resolve('test/fixtures/snapshot');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m15-')));
const state = path.join(root, 'state');
const env = { ...process.env, GODRA_HOME: state, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GODRA_') && !['GODRA_HOME', 'GODRA_GODOT'].includes(k)) delete env[k];
const A = path.join(root, 'a');
const godra = (args, cwd = A) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const json = (args) => {
  const r = godra([...args, '--json']);
  return { ...r, j: r.out ? JSON.parse(r.out).result : undefined };
};
const exec = (code) => godra(['exec', code]);
const pressed = () => JSON.parse(exec('get_tree().current_scene.pressed').out);
const row = (rows, p) => rows.find((r) => r.path === p);

before(() => {
  fs.cpSync(FIXTURE, A, { recursive: true });
  execFileSync('git', ['-C', A, 'init', '-q', '-b', 'main']);
});
afterEach(() => godra(['stop', '--all', '--force']));
after(() => { godra(['stop', '--all', '--force']); fs.rmSync(root, { recursive: true, force: true }); });

// ------------------------------------------------------------ treediff（純粋関数）

const T = (props = {}, children = [], extra = {}) => ({ path: '/root/M', type: 'Node', props, children, ...extra });
const tree = () => ({
  path: '/root', type: 'Window', props: { size: [10, 10] },
  children: [
    { path: '/root/M', type: 'Node', props: { hp: 3, name_tag: 'a' }, children: [
      { path: '/root/M/P', type: 'Node2D', props: { position: [1, 2], visible: true } },
      { path: '/root/M/Gone', type: 'Node', props: {} },
      { path: '/root/M/Fx', type: 'Node', props: { t: 1 }, groups: ['fx'] },
    ] },
  ],
});

test('treediff: 追加・削除・変更（前 → 後）、型の変化、groups', () => {
  const a = tree();
  const b = tree();
  b.children[0].props.hp = 2;
  b.children[0].children[0].props.position = [5, 2];
  b.children[0].children.splice(1, 1); // Gone を削除
  b.children[0].children.push({ path: '/root/M/New', type: 'Label', props: { text: 'x' } });
  b.children[0].children[1].type = 'Node3D'; // Fx の型
  b.children[0].children[1].groups = ['fx', 'hot'];
  const d = diffTrees(a, b);
  assert.equal(d.same, false);
  assert.deepEqual(d.added, [{ path: '/root/M/New', type: 'Label' }]);
  assert.deepEqual(d.removed, [{ path: '/root/M/Gone', type: 'Node' }]);
  assert.deepEqual(d.changed.map((c) => c.path), ['/root/M', '/root/M/Fx', '/root/M/P']);
  assert.deepEqual(d.changed[0].props, [{ name: 'hp', before: 3, after: 2 }]);
  assert.deepEqual(d.changed[2].props, [{ name: 'position', before: [1, 2], after: [5, 2] }]);
  const fx = d.changed[1].props.map((p) => p.name);
  assert.deepEqual(fx, ['@type', '@groups']);
  assert.deepEqual(d.summary, { added: 1, removed: 1, changed: 3, props: 4 });
  const text = formatDiff(d);
  assert.match(text, /^差分: 追加 1、削除 1、変更 3 ノード/);
  assert.match(text, /\+ \/root\/M\/New \(Label\)/);
  assert.match(text, /- \/root\/M\/Gone \(Node\)/);
  assert.match(text, /hp: 3 → 2/);
  assert.match(text, /position: \[1,2\] → \[5,2\]/);
});

test('treediff: 同じなら same。プロパティの片側だけの追加・削除も差分', () => {
  assert.equal(diffTrees(tree(), tree()).same, true);
  assert.match(formatDiff(diffTrees(tree(), tree())), /差分はありません/);
  const b = tree();
  delete b.children[0].props.name_tag;
  b.children[0].props.extra = 1;
  const d = diffTrees(tree(), b);
  assert.deepEqual(d.changed[0].props, [{ name: 'extra', after: 1 }, { name: 'name_tag', before: 'a' }]);
});

test('treediff: --ignore（プロパティ名のグロブ / ノード:プロパティ / ノードごと）と --only-props', () => {
  const a = tree();
  const b = tree();
  b.children[0].props.hp = 2;
  b.children[0].children[0].props.position = [5, 2];
  b.children[0].children[0].props.visible = false;
  b.children[0].children[2].props.t = 9;
  b.children[0].children.push({ path: '/root/M/Fx/Spark', type: 'Node', props: {} });
  const names = (d) => d.changed.flatMap((c) => c.props.map((p) => `${c.path}:${p.name}`));
  assert.deepEqual(names(diffTrees(a, b, { ignore: ['position'] })), ['/root/M:hp', '/root/M/Fx:t', '/root/M/P:visible']);
  assert.deepEqual(names(diffTrees(a, b, { ignore: ['pos*', 'vis?ble'] })), ['/root/M:hp', '/root/M/Fx:t']);
  assert.deepEqual(names(diffTrees(a, b, { ignore: ['/root/M/P:*'] })), ['/root/M:hp', '/root/M/Fx:t']);
  assert.deepEqual(names(diffTrees(a, b, { ignore: ['/root/M/P:position'] })), ['/root/M:hp', '/root/M/Fx:t', '/root/M/P:visible']);
  // ノードごと（配下も）
  const d = diffTrees(a, b, { ignore: ['/root/M/Fx'] });
  assert.deepEqual(d.added, []);
  assert.deepEqual(names(d), ['/root/M:hp', '/root/M/P:position', '/root/M/P:visible']);
  assert.deepEqual(names(diffTrees(a, b, { onlyProps: ['hp'] })), ['/root/M:hp']);
  assert.deepEqual(names(diffTrees(a, b, { onlyProps: ['p*', 't'] })), ['/root/M/Fx:t', '/root/M/P:position']);
  assert.ok(globToRegExp('/root/*/P').test('/root/M/P'));
  assert.ok(!globToRegExp('a.b').test('aXb'));
  assert.equal(compileIgnore(['', '  ']).prop('/x', 'y'), false);
});

test('treediff: 範囲（root / 段数）と、2 つのスナップショットの共通範囲', () => {
  const b = tree();
  b.children[0].children[0].props.position = [5, 2];
  b.children[0].children.push({ path: '/root/M/New', type: 'Node', props: {} });
  assert.equal(diffTrees(tree(), b, { root: '/root/M/Fx' }).same, true);
  assert.equal(diffTrees(tree(), b, { root: '/root/M/P' }).changed.length, 1);
  assert.equal(diffTrees(tree(), b, { maxSegs: 2 }).same, true, '3 段目の変化は範囲の外');
  assert.equal(flatten(tree()).size, 5);
  assert.deepEqual(commonScope({ root: '/root', depth: 32 }, { root: '/root/M', depth: 2 }), { root: '/root/M', maxSegs: 4 });
  assert.equal(commonScope({ root: '/root/A', depth: 1 }, { root: '/root/B', depth: 1 }), null);
  assert.ok(T);
});

test('名前の検証: 英数字で始まり、英数字と . _ - の 64 文字まで。current と、パスの区切り・.. は不可', () => {
  for (const ok of ['a', 'before', 'v1.2_x-y', 'A'.repeat(64), '0']) assert.equal(checkName(ok), ok);
  for (const bad of ['', '.hidden', '-x', '_x', 'a/b', '../x', 'a b', 'a'.repeat(65), 'current', 'あ', 'a\n', 'a..b/']) {
    assert.throws(() => checkName(bad), /名前が正しくありません/, JSON.stringify(bad));
  }
});

// ------------------------------------------------------------ snapshot / diff（Godot で動かす）

test('snapshot: 保存・ls・show・rm の往復。権限は 0600 / 0700。名前の検証。上書きは --force', () => {
  const s = godra(['start']);
  assert.equal(s.code, 0, s.err);
  const sv = json(['snapshot', 'save', 'base']);
  assert.equal(sv.code, 0, sv.err);
  assert.equal(sv.j.name, 'base');
  assert.equal(sv.j.root, '/root');
  assert.ok(sv.j.nodes >= 23, `ノード数 ${sv.j.nodes}`);
  assert.equal(sv.j.truncated, false);
  const file = sv.j.path;
  assert.ok(file.startsWith(path.join(state, 'snapshots')), file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  // 中身: ノードツリーと、多めのプロパティ（state の既定より多い）
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(body.kind, 'snapshot');
  assert.equal(body.tree.path, '/root');
  const flat = flatten(body.tree);
  assert.ok(flat.has('/root/Main/Btn'));
  assert.equal(flat.get('/root/Main/Btn').props.text, 'Go');
  assert.equal(flat.get('/root/Main').props.hp, 3);
  assert.ok(Object.keys(flat.get('/root/Main/Btn').props).length > 20, 'プロパティが多め');
  assert.deepEqual(flat.get('/root/Main').props.script, 'res://main.gd');
  assert.ok(![...flat.keys()].some((p) => /GodraBridge|godra/i.test(p)), 'godra 自身のノードは含めない');

  assert.match(godra(['snapshot', 'ls']).out, /^base /);
  assert.equal(json(['snapshot', 'ls']).j[0].name, 'base');
  const show = godra(['snapshot', 'show', 'base', '--limit', '0']);
  assert.equal(show.code, 0);
  assert.match(show.out, /\/root\/Main\/Btn Button/);
  // 上書きは --force
  const dup = godra(['snapshot', 'save', 'base']);
  assert.equal(dup.code, 7);
  assert.match(dup.err, /EXISTS/);
  assert.equal(godra(['snapshot', 'save', 'base', '--force']).code, 0);
  // 名前の検証（exit 2）
  for (const bad of ['../x', 'current', '.x', 'a b', 'x'.repeat(65)]) {
    const r = godra(['snapshot', 'save', bad]);
    assert.equal(r.code, 2, `${bad}: ${r.err}`);
  }
  assert.equal(godra(['snapshot', 'save']).code, 2);
  assert.equal(godra(['snapshot', 'wat']).code, 2);
  assert.equal(godra(['snapshot', 'show', 'nope']).code, 2);
  assert.equal(godra(['snapshot', 'rm', 'nope']).code, 2);
  // セッションを止めても、保存したものは読める
  assert.equal(godra(['stop']).code, 0);
  assert.match(godra(['snapshot', 'ls']).out, /^base /);
  assert.equal(godra(['snapshot', 'rm', 'base']).code, 0);
  assert.match(godra(['snapshot', 'ls']).out, /スナップショットはありません/);
});

test('snapshot: 範囲（path）・--depth・--max・--fields。無いノードは NODE_NOT_FOUND。起動していなければ NO_SESSION', () => {
  assert.equal(godra(['snapshot', 'save', 'x']).code, 3);
  assert.equal(godra(['start']).code, 0);
  const sub = json(['snapshot', 'save', 'main', '/root/Main', '--depth', '1']);
  assert.equal(sub.code, 0, sub.err);
  assert.equal(sub.j.root, '/root/Main');
  assert.equal(sub.j.nodes, 1 + 15, '直下の子だけ（Main + 15）');
  const small = json(['snapshot', 'save', 'small', '--max', '5']);
  assert.equal(small.j.truncated, true);
  assert.equal(small.j.nodes, 5);
  const f = json(['snapshot', 'save', 'fld', '/root/Main/Btn', '--fields', 'text,disabled']);
  const body = JSON.parse(fs.readFileSync(f.j.path, 'utf8'));
  assert.deepEqual(body.tree.props, { text: 'Go', disabled: false });
  const miss = godra(['snapshot', 'save', 'nope', '/root/Nope']);
  assert.equal(miss.code, 1);
  assert.match(miss.err, /NODE_NOT_FOUND/);
  assert.equal(godra(['snapshot', 'save', 'deep', '--depth', '999']).code, 2);
  assert.equal(godra(['snapshot', 'save', 'deep', '--max', '0']).code, 2);
});

test('diff: 追加・削除・プロパティの変化。--ignore / --only-props / --fail-on-diff / --json。state --diff', () => {
  assert.equal(godra(['start']).code, 0);
  assert.equal(godra(['snapshot', 'save', 'before']).code, 0);
  // 何も変えなければ差分なし（exit 0、--fail-on-diff でも 0）
  const none = godra(['diff', 'before', 'current', '--fail-on-diff']);
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /差分はありません/);

  const c = exec(`var m = get_tree().current_scene
m.get_node("Player").position = Vector2(15, 20)
m.get_node("Gone").free()
var x = Node.new()
x.name = "Extra"
m.add_child(x)
m.hp = 2
m.get_node("Top/Modal").visible = true
return 1`);
  assert.equal(c.code, 0, c.err);
  assert.equal(godra(['snapshot', 'save', 'after']).code, 0);

  const d = godra(['diff', 'before', 'after']);
  assert.equal(d.code, 0, '差分があっても既定は exit 0');
  assert.match(d.out, /差分: 追加 1、削除 1、変更 3 ノード（プロパティ 3 件）/);
  assert.match(d.out, /\+ \/root\/Main\/Extra \(Node\)/);
  assert.match(d.out, /- \/root\/Main\/Gone \(Node\)/);
  assert.match(d.out, /hp: 3 → 2/);
  assert.match(d.out, /position: \[10,20\] → \[15,20\]/);
  assert.match(d.out, /visible: false → true/);

  const j = json(['diff', 'before', 'after']);
  assert.equal(j.j.same, false);
  assert.deepEqual(j.j.summary, { added: 1, removed: 1, changed: 3, props: 3 });
  assert.deepEqual(j.j.changed.find((x) => x.path === '/root/Main/Player').props, [{ name: 'position', before: [10, 20], after: [15, 20] }]);
  assert.equal(j.j.a.name, 'before');
  assert.equal(j.j.b.name, 'after');

  // 揺れるプロパティを除く
  const ig = godra(['diff', 'before', 'after', '--ignore', 'position', '--ignore', '/root/Main/Top/Modal:visible']);
  assert.match(ig.out, /変更 1 ノード（プロパティ 1 件）/);
  assert.doesNotMatch(ig.out, /position/);
  const only = godra(['diff', 'before', 'after', '--only-props', 'hp']);
  assert.match(only.out, /変更 1 ノード/);
  assert.match(only.out, /hp: 3 → 2/);
  assert.doesNotMatch(only.out, /position/);
  const node = godra(['diff', 'before', 'after', '--ignore', '/root/Main/Gone', '--ignore', '/root/Main/Extra']);
  assert.match(node.out, /追加 0、削除 0/);

  // --fail-on-diff
  const bad = godra(['diff', 'before', 'after', '--fail-on-diff']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /DIFF/);
  assert.match(bad.out, /差分:/);
  const badJson = godra(['diff', 'before', 'after', '--fail-on-diff', '--json']);
  assert.equal(badJson.code, 1);
  assert.equal(JSON.parse(badJson.out).result.code, 'DIFF');
  // 除いて差分が無くなれば 0
  assert.equal(godra(['diff', 'before', 'after', '--fail-on-diff', '--ignore', '/root/Main/*', '--ignore', '/root/Main']).code, 0);

  // current との比較（どちら向きでも）と、state --diff
  const cur = godra(['diff', 'before', 'current']);
  assert.match(cur.out, /差分: 追加 1、削除 1、変更 3/);
  const rev = godra(['diff', 'current', 'before']);
  assert.match(rev.out, /\+ \/root\/Main\/Gone/);
  const st = godra(['state', '/root/Main', '--diff', 'before']);
  assert.equal(st.code, 0, st.err);
  assert.match(st.out, /範囲: \/root\/Main/);
  assert.match(st.out, /hp: 3 → 2/);
  assert.equal(godra(['state', '/root/Main', '--diff', 'before', '--fail-on-diff']).code, 1);
  assert.equal(godra(['state', '/root/Main/Btn', '--diff', 'before', '--fail-on-diff']).code, 0, 'Btn 配下に変化は無い');
  assert.equal(godra(['state', '--diff', 'nope']).code, 2);

  // 引数の誤りと、範囲が重ならないもの
  assert.equal(godra(['diff', 'before']).code, 2);
  assert.equal(godra(['diff', 'current', 'current']).code, 2);
  assert.equal(godra(['diff', 'before', 'nope']).code, 2);
  assert.equal(godra(['diff', '../x', 'before']).code, 2);
  assert.equal(godra(['snapshot', 'save', 'btn', '/root/Main/Btn']).code, 0);
  assert.equal(godra(['snapshot', 'save', 'off', '/root/Main/Off']).code, 0);
  const scope = godra(['diff', 'btn', 'off']);
  assert.equal(scope.code, 2);
  assert.match(scope.err, /SCOPE/);
  // 深い方を浅い方の範囲に合わせて比べる（Btn のスナップショットは、全体の中の Btn と比べられる）
  assert.match(godra(['diff', 'btn', 'before']).out, /範囲: \/root\/Main\/Btn/);
  assert.match(godra(['diff', 'btn', 'before', '--fail-on-diff']).out, /差分はありません/);

  // セッションを止めても、保存した 2 つの比較はできる。current は NO_SESSION
  assert.equal(godra(['stop']).code, 0);
  assert.match(godra(['diff', 'before', 'after']).out, /追加 1、削除 1/);
  assert.equal(godra(['diff', 'before', 'current']).code, 3);
});

// ------------------------------------------------------------ ui / why

test('ui: 操作できる Control の一覧。座標は画面座標（stretch で拡大されていても、その点を押せる）', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  const r = json(['ui']);
  assert.equal(r.code, 0, r.err);
  const rows = r.j.controls;
  const paths = rows.map((x) => x.path);
  // 押せるもの
  for (const p of ['Btn', 'Off', 'Line', 'Layer/LayerBtn', 'Sub/Port/SubBtn']) assert.ok(paths.includes(`/root/Main/${p}`), `${p} が一覧にある: ${paths}`);
  // 押せないもの（非表示・IGNORE・大きさ 0・画面外・上に重なる・clip・モーダルの中の非表示）
  for (const p of ['Hid', 'Ghost', 'Zero', 'Far', 'Under', 'Box/Clipped', 'Top/Modal/Ok']) assert.ok(!paths.includes(`/root/Main/${p}`), `${p} は既定の一覧に無い`);
  assert.ok(!paths.includes('/root/Main/Sub'), 'SubViewportContainer は一覧に出さない');

  const btn = row(rows, '/root/Main/Btn');
  assert.equal(btn.type, 'Button');
  assert.equal(btn.text, 'Go');
  assert.deepEqual(btn.center, [500, 350]);
  assert.deepEqual(btn.size, [200, 100]);
  assert.deepEqual(btn.rect, [400, 300, 200, 100]);
  assert.equal(btn.disabled, false);
  assert.equal(btn.clickable, true);
  assert.equal(btn.blocked_by, null);
  assert.equal(btn.in_subviewport, false);
  assert.equal(row(rows, '/root/Main/Off').disabled, true);
  const line = row(rows, '/root/Main/Line');
  assert.equal(line.type, 'LineEdit');
  assert.equal(line.placeholder, 'name');
  assert.deepEqual(line.center, [250, 520]);
  // CanvasLayer の offset（100,50）を含めた画面座標
  assert.deepEqual(row(rows, '/root/Main/Layer/LayerBtn').center, [400, 700]);
  // SubViewport の中: フラグつきで含め、座標は変換しない（SubViewport 内の座標）
  const sub = row(rows, '/root/Main/Sub/Port/SubBtn');
  assert.equal(sub.in_subviewport, true);
  assert.deepEqual(sub.center, [60, 35]);

  // 一覧の座標を押すと、そのボタンが押される（stretch の拡大を通っても届く）
  const click = (p) => godra(['input', 'click', `${p.center[0]},${p.center[1]}`, '--then-step', '3']);
  assert.equal(click(btn).code, 0);
  assert.equal(pressed().Btn, 1);
  assert.equal(click(row(rows, '/root/Main/Layer/LayerBtn')).code, 0);
  assert.equal(pressed().LayerBtn, 1);
  // click_node と同じ点
  const cn = godra(['input', 'click_node', '/root/Main/Btn', '--then-step', '3']);
  assert.equal(cn.code, 0, cn.err);
  assert.equal(pressed().Btn, 2);

  // 隠れているもの・押せないものの数と、止めているノード
  assert.equal(r.j.hidden, 2, 'Under（Cover の下）と Clipped（clip の外）');
  assert.deepEqual(r.j.blocked_by, [{ path: '/root/Main/Cover', count: 1 }]);
  const text = godra(['ui']).out;
  assert.match(text, /\/root\/Main\/Btn Button "Go" 中心\(500,350\) 200x100/);
  assert.match(text, /\/root\/Main\/Cover が 1 件の入力を止めています/);
});

test('ui --all: 隠れているもの・非表示・画面外・IGNORE・大きさ 0 も、理由のフラグつきで出る。--within で絞る', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  const rows = json(['ui', '--all']).j.controls;
  const by = (p) => row(rows, `/root/Main/${p}`);
  assert.equal(by('Under').hidden, true);
  assert.equal(by('Under').blocked_by, '/root/Main/Cover');
  assert.equal(by('Under').clickable, false);
  assert.equal(by('Hid').visible, false);
  assert.equal(by('Far').onscreen, false);
  assert.equal(by('Ghost').mouse_filter, 'ignore');
  assert.deepEqual(by('Zero').size, [0, 0]);
  assert.equal(by('Box/Clipped').clipped_by, '/root/Main/Box');
  assert.equal(by('Top/Modal/Ok').visible, false);
  assert.match(godra(['ui', '--all']).out, /隠れ:\/root\/Main\/Cover/);
  // Under の「隠れている」を、実際に押して確かめる（押されない）
  const u = by('Under').center;
  assert.equal(godra(['input', 'click', `${u[0]},${u[1]}`, '--then-step', '3']).code, 0);
  assert.equal(pressed().Under, undefined, 'Cover に止められて、Under は押されない');
  // --within
  const w = json(['ui', '--all', '--within', '/root/Main/Layer']).j.controls.map((x) => x.path);
  assert.deepEqual(w, ['/root/Main/Layer/LayerBtn']);
  assert.match(godra(['ui', '--within', '/root/Nope']).err, /NODE_NOT_FOUND/);
  assert.equal(json(['ui', '--max', '2']).j.listed, 2);
  assert.equal(json(['ui', '--max', '2']).j.truncated, true);
  assert.equal(godra(['ui', '--max', '0']).code, 2);
});

test('ui: 上に重なるモーダル（CanvasLayer の上）で、下の Control が blocked_by になる。モーダルの中のものは押せる', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  assert.equal(exec('get_tree().current_scene.get_node("Top/Modal").visible = true').code, 0);
  const r = json(['ui']);
  const rows = r.j.controls;
  const paths = rows.map((x) => x.path);
  assert.ok(paths.includes('/root/Main/Top/Modal/Ok'), 'モーダルの中の OK は押せる');
  assert.ok(!paths.includes('/root/Main/Btn'), '下の Btn は隠れる');
  assert.ok(r.j.hidden >= 5);
  assert.equal(r.j.blocked_by.length, 1);
  assert.equal(r.j.blocked_by[0].path, '/root/Main/Top/Modal');
  const all = json(['ui', '--all']).j.controls;
  assert.equal(row(all, '/root/Main/Btn').blocked_by, '/root/Main/Top/Modal');
  assert.equal(row(all, '/root/Main/Layer/LayerBtn').blocked_by, '/root/Main/Top/Modal');
  assert.equal(row(all, '/root/Main/Top/Modal/Ok').blocked_by, null);
  assert.deepEqual(row(all, '/root/Main/Top/Modal/Ok').center, [900, 750]);
  // 止められた Btn は、押しても反応しない。モーダルの中の OK は押せる
  assert.equal(godra(['input', 'click', '500,350', '--then-step', '3']).code, 0);
  assert.equal(pressed().Btn, undefined);
  assert.equal(godra(['input', 'click', '900,750', '--then-step', '3']).code, 0);
  assert.equal(pressed().Ok, 1);
  const why = godra(['why', '/root/Main/Btn']);
  assert.match(why.out, /\[COVERED\].*\/root\/Main\/Top\/Modal（ColorRect/);
  // モーダルを閉じれば戻る
  assert.equal(exec('get_tree().current_scene.get_node("Top/Modal").visible = false').code, 0);
  assert.ok(json(['ui']).j.controls.some((x) => x.path === '/root/Main/Btn'));
});

test('ui: 埋め込みのモーダル Window（AcceptDialog）は、下のすべてを止める。中の OK は、Window 内の座標と原点つきで出る', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  const d = exec('var d = AcceptDialog.new()\nd.name = "Dlg"\nget_tree().current_scene.add_child(d)\nd.popup_centered(Vector2i(400, 200))\nreturn d.is_embedded() and d.exclusive');
  assert.equal(d.out, 'true', d.err);
  const r = json(['ui']);
  assert.equal(r.j.blocked_by.length, 1);
  assert.equal(r.j.blocked_by[0].path, '/root/Main/Dlg');
  assert.ok(r.j.blocked_by[0].count >= 6);
  const ok = r.j.controls.find((x) => x.text === 'OK');
  assert.ok(ok, 'ダイアログの OK ボタンが一覧にある');
  assert.equal(ok.in_window, true);
  assert.equal(ok.blocked_by, null);
  assert.equal(ok.window_origin.length, 2);
  assert.deepEqual(r.j.controls.filter((x) => !x.in_window), [], 'モーダルの下のものは、既定の一覧に出ない');
  const why = json(['why', '/root/Main/Btn']).j;
  assert.deepEqual(why.reasons.map((x) => x.code), ['MODAL']);
  assert.equal(why.reasons[0].node, '/root/Main/Dlg');
  assert.match(godra(['why', '/root/Main/Btn']).out, /\[MODAL\] モーダルの Window \/root\/Main\/Dlg（AcceptDialog）/);
  assert.equal(exec('get_tree().current_scene.get_node("Dlg").visible = false').code, 0);
  assert.ok(json(['ui']).j.controls.some((x) => x.path === '/root/Main/Btn'), '閉じれば戻る');
});

test('why: 押せない理由を列挙する（非表示・親が非表示・disabled・IGNORE・上に重なる・画面外・大きさ 0・clip・SubViewport）', () => {
  assert.equal(godra(['start', '--frozen']).code, 0);
  const why = (p) => json(['why', `/root/Main/${p}`]).j;
  const codes = (p) => why(p).reasons.map((x) => x.code);

  const ok = why('Btn');
  assert.equal(ok.clickable, true);
  assert.deepEqual(ok.reasons, []);
  assert.match(godra(['why', '/root/Main/Btn']).out, /押せるはずです/);

  assert.deepEqual(codes('Hid'), ['INVISIBLE']);
  assert.deepEqual(codes('Top/Modal/Ok'), ['PARENT_HIDDEN']);
  assert.equal(why('Top/Modal/Ok').reasons[0].node, '/root/Main/Top/Modal');
  assert.deepEqual(codes('Off'), ['DISABLED']);
  assert.deepEqual(codes('Ghost'), ['MOUSE_IGNORE']);
  assert.deepEqual(codes('Zero'), ['ZERO_SIZE']);
  assert.deepEqual(codes('Far'), ['OFFSCREEN']);
  assert.deepEqual(codes('Box/Clipped'), ['CLIPPED']);
  assert.deepEqual(codes('Sub/Port/SubBtn'), ['IN_SUBVIEWPORT']);
  assert.deepEqual(codes('Player'), ['NOT_CONTROL']);

  const cov = why('Under');
  assert.deepEqual(cov.reasons.map((x) => x.code), ['COVERED']);
  assert.equal(cov.reasons[0].node, '/root/Main/Cover');
  assert.equal(cov.reasons[0].type, 'Panel');
  assert.equal(cov.clickable, false);
  assert.match(godra(['why', '/root/Main/Under']).out, /押せません\n {2}✗ \[COVERED\] 上に重なる Control \/root\/Main\/Cover（Panel、mouse_filter=stop）/);
  assert.match(godra(['why', '/root/Main/Hid']).out, /自分が visible=false です/);
  assert.match(godra(['why', '/root/Main/Off']).out, /disabled=true です/);
  assert.match(godra(['why', '/root/Main/Sub/Port/SubBtn']).out, /SubViewport の中/);

  // 複数の理由が重なるときは、全部出る（親を非表示 + disabled）
  assert.equal(exec('get_tree().current_scene.get_node("Under").disabled = true').code, 0);
  assert.deepEqual(codes('Under').sort(), ['COVERED', 'DISABLED']);
  // 入力できなくなる親の mouse_behavior_recursive
  assert.equal(godra(['why', '/root/Main/Nope']).code, 1);
  assert.match(godra(['why', '/root/Main/Nope']).err, /NODE_NOT_FOUND/);
  assert.equal(godra(['why']).code, 2);
});

test('MCP: godra_snapshot / godra_diff / godra_ui / godra_why と、godra_state の diff 引数。exec 系ではない', async () => {
  const { TOOLS, validate } = await import('../src/mcp/server.js');
  for (const n of ['godra_snapshot', 'godra_diff', 'godra_ui', 'godra_why']) {
    assert.ok(TOOLS[n], n);
    assert.ok(!TOOLS[n].gated, `${n} は任意コードを実行しない`);
  }
  assert.ok(TOOLS.godra_state.props.diff);
  assert.deepEqual(TOOLS.godra_state.argv({ path: '/root/Main', diff: 'before' }).filter((x) => typeof x === 'string'), ['state', '--diff=before']);
  assert.deepEqual(TOOLS.godra_snapshot.argv({ action: 'save', name: 'a', path: '/root/Main', depth: 3, max: 9, fields: 'x,y', force: true }),
    ['snapshot', { pos: 'save' }, { pos: 'a' }, { pos: '/root/Main' }, '--depth=3', '--max=9', '--fields=x,y', '--force']);
  assert.deepEqual(TOOLS.godra_snapshot.argv({ action: 'ls' }), ['snapshot', { pos: 'ls' }]);
  assert.deepEqual(TOOLS.godra_diff.argv({ a: 'before', b: 'current', ignore: ['position', '/root/Fx'], onlyProps: 'hp', failOnDiff: true }),
    ['diff', { pos: 'before' }, { pos: 'current' }, '--ignore=position', '--ignore=/root/Fx', '--only-props=hp', '--fail-on-diff']);
  assert.deepEqual(TOOLS.godra_ui.argv({ all: true, within: '/root/Main', max: 5 }), ['ui', '--all', '--within=/root/Main', '--max=5']);
  assert.deepEqual(TOOLS.godra_why.argv({ path: '/root/Main/Btn' }), ['why', { pos: '/root/Main/Btn' }]);
  assert.equal(validate(TOOLS.godra_snapshot, { action: 'save', name: 'a' }), null);
  assert.match(validate(TOOLS.godra_snapshot, { action: 'wipe' }), /save \| ls \| rm \| show/);
  assert.match(validate(TOOLS.godra_diff, { a: 'x' }), /b が必要/);
  assert.equal(validate(TOOLS.godra_diff, { a: 'x', b: 'y', ignore: ['position'] }), null);
  assert.match(validate(TOOLS.godra_diff, { a: 'x', b: 'y', ignore: 'position' }), /文字列の配列/);
});

test('MCP（stdio）: godra_snapshot と godra_diff と godra_ui と godra_why を、実際に呼べる', () => {
  assert.equal(godra(['start']).code, 0);
  // MCP サーバは要求を並行に処理するので、順序が要るものは 1 件ずつ呼ぶ
  const call = (name, args) => {
    const lines = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: { ...args, cwd: A } } }];
    const r = spawnSync(process.execPath, [BIN, 'mcp'], { cwd: A, env, input: `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, encoding: 'utf8', timeout: 120_000 });
    const res = r.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2).result;
    assert.equal(res.isError, undefined, JSON.stringify(res));
    return JSON.parse(res.content[0].text);
  };
  assert.equal(call('godra_snapshot', { action: 'save', name: 'mcp1' }).name, 'mcp1');
  assert.ok(call('godra_snapshot', { action: 'ls' }).some((x) => x.name === 'mcp1'));
  assert.equal(call('godra_diff', { a: 'mcp1', b: 'current', failOnDiff: true }).same, true);
  assert.equal(call('godra_state', { path: '/root/Main', diff: 'mcp1' }).same, true);
  assert.equal(call('godra_ui', { within: '/root/Main/Btn' }).controls.length, 1);
  assert.equal(call('godra_why', { path: '/root/Main/Hid' }).reasons[0].code, 'INVISIBLE');
  assert.equal(call('godra_snapshot', { action: 'rm', name: 'mcp1' }).removed, true);
});
