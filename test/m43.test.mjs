// M43: bridge/bridge.gd と bridge/ext/ops.gd を責務ごとに分けても、挙動が変わっていないことを確かめる。
// 実際の Godot（headless）に、supervisor の代わりの ws サーバーとして、コマンドを直接送る（m37 と同じ。override.cfg でブリッジを差し込み、GODRA_URL で逆接続させる）。
//  1. 登録: 組み込みのコマンドと、bridge/ext/*.json の全コマンドが、実際に起動したブリッジで UNKNOWN_CMD にならない（= 拡張がすべて読み込まれている）
//  2. 台本: state / find / exec / step / input（全種類）/ ops（wait_for・emit・call・type_into・press・monkey）の応答と、ゲームが受け取った入力の記録が、
//     test/fixtures/split-bridge/golden.json（分割の前のブリッジで取ったもの）と一致する
//  3. ログ: ブリッジを読み込んだ godot.log に、SCRIPT ERROR / Parse Error / 警告が増えていない
//  4. 構造: 分割した lib のファイルが、bridge/ の下にあり、inject.js が配る範囲（symlink した bridge/ 全体）と npm の files に入る
// golden を取り直すとき: GODRA_M43_UPDATE=1 node --test test/m43.test.mjs（挙動を意図して変えたときだけ）。
// 別のブリッジと比べるとき（分割の前の worktree など）: GODRA_M43_BRIDGE=<bridge のフォルダ>。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { findGodot, isolatedEnv } from '../src/core/godot.js';
import { inject, retract } from '../src/core/inject.js';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

let godotPath = null;
try { godotPath = findGodot(); } catch { /* 見つからなければ Godot を使うテストは skip */ }
const skipGodot = godotPath ? false : 'Godot が見つからないため';

const BRIDGE = path.resolve(process.env.GODRA_M43_BRIDGE || 'bridge');
const FIXTURE = path.resolve('test/fixtures/split-bridge');
const GOLDEN = path.join(FIXTURE, 'golden.json');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-m43-')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = new Set();
after(() => {
  for (const c of running) { try { c.kill('SIGKILL'); } catch { /* 済み */ } }
  fs.rmSync(root, { recursive: true, force: true });
});

// 組み込みのコマンド（bridge.gd の _handle にある）。拡張のコマンドは、bridge/ext/*.json から読む
const BUILTIN = ['state', 'find', 'exec', 'freeze', 'thaw', 'step', 'input', 'shot', 'quit'];
// 空の引数で送ると、応答が返らない・状態を変えるもの。登録の確認には、わざと不正な引数を送る
const BAD_ARGS = { monkey: { keys: ['NoSuchKey'] }, step: { n: { f: 0 } } };

function extCommands() {
  const dir = path.join(BRIDGE, 'ext');
  const out = {};
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    Object.assign(out, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).commands ?? {});
  }
  return out;
}

// ---------------------------------------------------------------- 実際の Godot + 偽の supervisor

// 書き出したゲームと同じ形（スクリプトは .gdc と .remap だけ）の pck を作る。bridge/ は、Egg のランナーと同じく、プロジェクトの godra_bridge/ にコピーする
let packCache = null;
function buildPack(dir, label) {
  if (packCache) return packCache;
  fs.cpSync(BRIDGE, path.join(dir, 'godra_bridge'), { recursive: true });
  fs.appendFileSync(path.join(dir, 'project.godot'), '\n[autoload]\n\nGodraBridge="*res://godra_bridge/bridge.gd"\n');
  fs.writeFileSync(path.join(dir, 'export_presets.cfg'), [
    '[preset.0]', '', 'name="Pack"', 'platform="Linux"', 'runnable=true', 'advanced_options=false', 'dedicated_server=false', 'custom_features=""',
    'export_filter="all_resources"', 'include_filter="*.json"', 'exclude_filter=""', 'export_path=""', 'patches=PackedStringArray()',
    'encryption_include_filters=""', 'encryption_exclude_filters=""', 'seed=0', 'encrypt_pck=false', 'encrypt_directory=false', 'script_export_mode=2', '',
    '[preset.0.options]', '', 'custom_template/debug=""', 'custom_template/release=""', 'binary_format/embed_pck=false', 'binary_format/architecture="x86_64"', '',
  ].join('\n'));
  const env = isolatedEnv(path.join(root, 'home'));
  const pck = path.join(root, `game-${label}.pck`);
  const imp = spawnSync(godotPath, ['--headless', '--path', dir, '--import'], { env, encoding: 'utf8', timeout: 120_000 });
  const exp = spawnSync(godotPath, ['--headless', '--path', dir, '--export-pack', 'Pack', pck], { env, encoding: 'utf8', timeout: 120_000 });
  if (!fs.existsSync(pck)) throw new Error(`pck を書き出せません\n${imp.stdout}${imp.stderr}${exp.stdout}${exp.stderr}`);
  packCache = pck;
  return pck;
}

async function openBridge(label, { pack = false } = {}) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const token = 'm43-token-m43-token-m43-token';
  const dir = path.join(root, `proj-${label}`);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  fs.rmSync(path.join(dir, 'golden.json'), { force: true });
  const journalFile = path.join(root, `journal-${label}.json`);
  let pck = null;
  if (pack) pck = buildPack(dir, label);
  else inject({ projectDir: dir, bridgeDir: BRIDGE, sessionId: `m43${label}`, journalFile });
  const logFile = path.join(root, `godot-${label}.log`);
  const fd = fs.openSync(logFile, 'a');
  const env = { ...isolatedEnv(path.join(root, 'home')), GODRA_URL: url, GODRA_TOKEN: token, GODRA_SESSION: `m43${label}`, GODRA_FIXED_FPS: '60', GODRA_FROZEN: '1' };
  const t0 = Date.now();
  // pack のときは、ソースの無い pck だけで起動する（プロジェクトのフォルダは、別の場所に置く）
  const args = pack ? ['--headless', '--fixed-fps', '60', '--main-pack', pck] : ['--headless', '--fixed-fps', '60', '--path', dir];
  const child = spawn(godotPath, args, { env, stdio: ['ignore', fd, fd], cwd: pack ? root : undefined });
  fs.closeSync(fd);
  running.add(child);
  const b = { child, wss, logFile, dir, hello: null, readyMs: null, exited: null, pending: new Map(), seq: 0, bridgeDir: BRIDGE };
  child.on('exit', (code, signal) => { b.exited = code ?? signal; for (const p of b.pending.values()) p.resolve({ id: p.id, exited: true }); });
  let onReady;
  const ready = new Promise((r) => { onReady = r; });
  wss.on('connection', (ws) => {
    b.ws = ws;
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.ev === 'hello') { b.hello = m; return; }
      if (m.ev === 'ready') { b.readyMs = Date.now() - t0; onReady(m); return; }
      const p = b.pending.get(m.id);
      if (p) { b.pending.delete(m.id); p.resolve(m); }
    });
  });
  b.ready = ready;
  // 1 つ送って、応答を待つ。期限までに返らなければ { noreply: true }
  b.send = (cmd, args = {}, timeoutMs = 10_000) => new Promise((resolve) => {
    const id = `m43-${b.seq++}`;
    const timer = setTimeout(() => { b.pending.delete(id); resolve({ id, noreply: true }); }, timeoutMs);
    b.pending.set(id, { id, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    b.ws.send(JSON.stringify({ id, cmd, args }));
  });
  b.log = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  b.stop = async () => {
    if (b.exited === null && b.ws?.readyState === 1) { try { await b.send('quit', {}, 3000); } catch { /* 無視 */ } }
    for (let i = 0; i < 40 && b.exited === null; i++) await sleep(100);
    if (b.exited === null) child.kill('SIGKILL');
    for (const c of wss.clients) c.terminate();
    wss.close();
    retract(journalFile);
    running.delete(child);
  };
  await Promise.race([ready, sleep(60_000).then(() => { throw new Error(`ブリッジが ready になりません\n${b.log()}`); })]);
  return b;
}

// ---------------------------------------------------------------- 台本

const MAIN = '/root/Main';
const grab = `var l = get_tree().root.get_node("Main").log\nvar o = l.duplicate()\nl.clear()\nreturn o`;
const f = (n) => ({ f: n });
const NORM_KEYS = new Set(['time', 'fps', 'wall_ms']);

// 応答のうち、実行ごとに変わるもの（時刻・fps・経過実時間。volatile で指したキー）を除く
function norm(v, drop) {
  if (Array.isArray(v)) return v.map((x) => norm(x, drop));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (NORM_KEYS.has(k) || drop.includes(k)) continue;
      o[k] = norm(x, drop);
    }
    return o;
  }
  return v;
}

async function script(b) {
  const out = [];
  const t = async (label, cmd, args = {}, { volatile = [], timeoutMs } = {}) => {
    const r = await b.send(cmd, args, timeoutMs);
    const m = { ...r }; delete m.id;
    out.push([label, cmd, norm(m, cmd === 'state' ? ['frames', ...volatile] : volatile)]); // state の frames は、起動からの数
    return r;
  };
  const stepN = (n) => t(`step ${n}`, 'step', { n: f(n) });
  const ex = (label, code) => t(label, 'exec', { code });
  // 入力を積み、進めて、ゲームが受け取った記録を読む
  const feed = async (label, events, frames = 6) => {
    await t(`${label}: input`, 'input', { events });
    await stepN(frames);
    await ex(`${label}: 受け取った入力`, grab);
  };

  // state / find
  await t('state', 'state');
  await t('state fields', 'state', { fields: ['ok_presses', 'ticks', 'pings'], group: 'godra_watch' });
  await t('state path', 'state', { path: MAIN, depth: 1, max: 10 });
  await t('state path fields', 'state', { path: `${MAIN}/Ok`, fields: ['text', 'size', 'visible', 'nope'], depth: 0 });
  await t('state path 無し', 'state', { path: '/root/Nope' });
  await t('find 全部', 'find', { pattern: '*', max: 50 });
  await t('find pattern', 'find', { pattern: '*Btn*' });
  await t('find type', 'find', { type: 'Button' });
  await t('find script', 'find', { type: 'Control', max: 3 });

  // exec: 式・文・シリアライズ・エラー
  await ex('exec 式', '1 + 2');
  await ex('exec 文', 'var x = 3\nreturn x * 2');
  await ex('exec 型', '[Vector2(1, 2), Vector3i(1, 2, 3), Color(1, 0, 0, 1), &"sn", NodePath("a/b"), Rect2(1, 2, 3, 4), 1.5, INF, null, true]');
  await ex('exec 辞書の入れ子', '{"a": {"b": {"c": {"d": 1}}}, 3: [1, [2, [3, [4]]]]}');
  await ex('exec 長い配列', 'range(80)');
  await ex('exec Node', 'get_tree().root.get_node("Main/Ok")');
  await ex('exec Object', 'str(RandomNumberGenerator.new()).substr(0, 24)');
  await ex('exec 戻り値なしの呼び出し', 'get_tree().root.get_node("Main/Ok").grab_focus()');
  await ex('exec 戻り値ありの呼び出し', 'get_tree().root.get_node("Main").ping(0)');
  await ex('exec 代入', 'get_tree().root.get_node("Main").pings = 5');
  await ex('exec コンパイルエラー', '1 +');
  await ex('exec 文のコンパイルエラー', 'var y = \nreturn y');
  await ex('exec 実行時エラー', 'get_tree().root.get_node("Main").nope()');
  await ex('exec コメント付き', '1 + 1 # コメント');
  await ex('exec 文字列の中の記号', '"a = (b)" + str(1)');
  await ex('exec pings を戻す', 'get_tree().root.get_node("Main").pings = 0');
  await t('exec 空', 'exec', {});

  // step / 時間
  await stepN(3);
  await t('step until', 'step', { n: f(1), until: 'get_tree().root.get_node("Main").ticks >= 12', max: f(100), reports: ['get_tree().root.get_node("Main").ticks'] });
  await t('step until 届かない', 'step', { n: f(1), until: 'false', max: f(4) });
  await t('step ms', 'step', { n: { ms: 100 } });
  await t('step n=0', 'step', { n: f(0) });
  await t('step until コンパイルエラー', 'step', { n: f(1), until: '1 +' });
  await t('step report 実行時エラー', 'step', { n: f(1), reports: ['get_tree().root.get_node("Main").nope()'] });
  await t('step report コンパイルエラー', 'step', { n: f(1), reports: ['1 +'] });
  await t('step until 実行時エラー', 'step', { n: f(2), until: 'get_tree().root.get_node("Main").nope()' });

  // 入力: すべての種類
  await feed('key', [{ kind: 'key', key: 'A' }, { kind: 'key', key: 'Ctrl+S', hold: f(2) }, { kind: 'key', key: 'Enter', at: f(2) }]);
  await feed('action', [{ kind: 'action', action: 'jump', strength: 0.5 }, { kind: 'action', action: 'jump', at: f(3), hold: f(2) }]);
  await feed('text', [{ kind: 'text', text: 'aB1あ' }], 12);
  await feed('click', [{ kind: 'click', x: 20, y: 20 }, { kind: 'click', x: 25, y: 25, button: 2, at: f(2) }]);
  await feed('double_click', [{ kind: 'double_click', x: 200, y: 200 }]);
  await feed('long_press', [{ kind: 'long_press', x: 200, y: 200, hold: f(4) }]);
  await feed('mouse_move', [{ kind: 'mouse_move', x: 10, y: 10 }, { kind: 'mouse_move', x: 30, y: 50, at: f(1) }, { kind: 'mouse_move', x: 31, y: 51, at: f(1) }]);
  await feed('scroll', [{ kind: 'scroll', x: 50, y: 50, direction: 'down', amount: 2 }, { kind: 'scroll', x: 50, y: 50, direction: 'left' }]);
  await feed('drag', [{ kind: 'drag', x: 10, y: 100, x2: 100, y2: 160, steps: 3 }]);
  await feed('touch', [{ kind: 'touch', x: 40, y: 40, index: 1 }, { kind: 'touch_down', x: 60, y: 60, at: f(2) }, { kind: 'touch_move', x: 70, y: 80, at: f(3) }, { kind: 'touch_move', x: 75, y: 90, at: f(4) }, { kind: 'touch_up', x: 75, y: 90, at: f(5) }]);
  await feed('swipe', [{ kind: 'swipe', x: 10, y: 10, x2: 90, y2: 90, steps: 4, index: 2 }], 12);
  await feed('pinch', [{ kind: 'pinch', x: 100, y: 100, from: 40, to: 80, steps: 3 }], 10);
  await feed('pinch gesture', [{ kind: 'pinch', x: 100, y: 100, from: 40, to: 80, steps: 2, mode: 'gesture', angle: 30 }], 8);
  await feed('joy', [{ kind: 'joy_button', index: 3, device: 1 }, { kind: 'joy_axis', axis: 1, value: -0.75, at: f(2), hold: f(2) }]);
  await feed('window 座標', [{ kind: 'click', x: 5, y: 6, space: 'window' }, { kind: 'click', x: 400, y: 400 }]);
  await feed('click_node（ボタンを押す）', [{ kind: 'click_node', path: `${MAIN}/Ok` }]);
  await feed('click_node（SubViewport 内）', [{ kind: 'click_node', path: `${MAIN}/Cont/Sub/SubBtn` }]);
  await feed('long_press_node / double_click_node', [{ kind: 'long_press_node', path: `${MAIN}/Ok`, hold: f(3) }, { kind: 'double_click_node', path: `${MAIN}/Line`, at: f(6) }], 14);
  await feed('mouse_move_node / scroll_node / drag_node', [{ kind: 'mouse_move_node', path: `${MAIN}/Ok` }, { kind: 'scroll_node', path: `${MAIN}/Ok`, direction: 'up' }, { kind: 'drag_node', path: `${MAIN}/Ok`, path2: `${MAIN}/Line`, steps: 2 }], 8);
  await ex('ボタンの押下数', 'get_tree().root.get_node("Main").ok_presses * 10 + get_tree().root.get_node("Main").sub_presses');
  await feed('seq 的な複数', [{ kind: 'key', key: 'B' }, { kind: 'click', x: 1, y: 1, at: f(1) }, { kind: 'text', text: 'z', at: f(2) }], 6);

  // 入力のエラー
  for (const [label, ev] of [
    ['不明な種類', { kind: 'warp' }], ['KEY 不明', { kind: 'key', key: 'NoSuchKey' }], ['ACTION 不明', { kind: 'action', action: 'nope' }],
    ['scroll 方向', { kind: 'scroll', x: 1, y: 1, direction: 'sideways' }], ['座標が無い', { kind: 'click' }], ['座標が文字', { kind: 'click', x: 'a', y: 1 }],
    ['ノード無し', { kind: 'click_node', path: '/root/Nope' }], ['Control でない', { kind: 'click_node', path: '/root' }],
    ['drag 終点無し', { kind: 'drag', x: 1, y: 1 }], ['pinch 距離', { kind: 'pinch', x: 1, y: 1, from: 0, to: 5 }],
    ['joy_axis 範囲', { kind: 'joy_axis', value: 2 }], ['ms 指定', { kind: 'click', x: 1, y: 1, at: { ms: 100 } }], ['_node の drag', { kind: 'drag_node', path: `${MAIN}/Ok` }],
    ['_node の touch は無い', { kind: 'touch_node', path: `${MAIN}/Ok` }],
  ]) await t(`入力エラー: ${label}`, 'input', { events: [ev] });
  await t('入力エラー: events の要素', 'input', { events: ['x'] });
  await t('入力: events 空', 'input', { events: [] });
  await t('入力: 警告つき（disabled）', 'input', { events: [{ kind: 'click_node', path: `${MAIN}/Ok` }] });
  await stepN(4);
  await ex('入力: 掃除', grab);

  // ops
  await t('wait_for node（既にある）', 'wait_for', { kind: 'node', path: `${MAIN}/Ok`, mode: 'visible' });
  await t('wait_for node（凍結中、上限まで）', 'wait_for', { kind: 'node', path: `${MAIN}/Late`, mode: 'exists', maxFrames: 5, waitMs: 5000 });
  await t('wait_for 条件が無い', 'wait_for', { kind: 'nope' });
  await t('wait_for mode 不明', 'wait_for', { kind: 'node', path: `${MAIN}`, mode: 'nope' });
  await t('wait_for に式', 'wait_for', { kind: 'expr', expr: 'true' });
  await t('wait_for_expr（満たす）', 'wait_for_expr', { kind: 'expr', expr: 'get_tree().root.get_node("Main").ticks > 0' });
  await t('wait_for_expr（上限まで）', 'wait_for_expr', { kind: 'expr', expr: 'false', maxFrames: 3 });
  await t('wait_for_expr（コンパイルエラー）', 'wait_for_expr', { kind: 'expr', expr: '1 +' });
  await t('wait_for_expr（実行時エラー）', 'wait_for_expr', { kind: 'expr', expr: 'get_tree().root.get_node("Main").nope()' });
  await t('wait_for idle', 'wait_for', { kind: 'idle', n: 2, maxFrames: 10 });
  await t('wait_for signal 無し', 'wait_for', { kind: 'signal', path: MAIN, signal: 'nope' });
  await t('wait_for signal ノード無し', 'wait_for', { kind: 'signal', path: '/root/Nope', signal: 'pinged' });
  await t('wait_for signal（来ない）', 'wait_for', { kind: 'signal', path: MAIN, signal: 'pinged', maxFrames: 3 });
  // 待っているところへ、あとから emit する（凍結中は、step の仕組みで進めながら待つ）。いつ届くかで、frames と ms は変わる
  {
    const waiting = t('wait_for signal（来る）', 'wait_for', { kind: 'signal', path: MAIN, signal: 'pinged', maxFrames: 100000, waitMs: 20000 }, { volatile: ['frames', 'ms'], timeoutMs: 30_000 });
    await sleep(500);
    await t('emit（待っているところへ）', 'emit', { path: MAIN, signal: 'pinged', args: [5] });
    await waiting;
  }
  await t('emit', 'emit', { path: MAIN, signal: 'pinged', args: [7] });
  await t('emit 引数の数', 'emit', { path: MAIN, signal: 'pinged', args: [] });
  await t('emit シグナル無し', 'emit', { path: MAIN, signal: 'nope' });
  await t('emit ノード無し', 'emit', { path: '/root/Nope', signal: 'pinged' });
  await t('call', 'call', { path: MAIN, method: 'ping', args: [3, 2] });
  await t('call 既定の引数', 'call', { path: MAIN, method: 'ping', args: [1] });
  await t('call 引数の数', 'call', { path: MAIN, method: 'ping', args: [] });
  await t('call 型つき引数', 'call', { path: `${MAIN}/Ok`, method: 'set_position', args: [{ $: 'Vector2', v: [11, 12.5] }] });
  await t('call Color', 'call', { path: `${MAIN}/Ok`, method: 'set_modulate', args: [{ $: 'Color', v: [1, 0, 0] }] });
  await t('call private', 'call', { path: MAIN, method: '_process', args: [0] });
  await t('call private 許可', 'call', { path: MAIN, method: '_p', args: [{ $: 'Vector2', v: [1, 2] }], allowPrivate: true });
  await t('call ブロック', 'call', { path: MAIN, method: 'call_deferred', args: ['ping'] });
  await t('call 式', 'call', { path: MAIN, method: 'ping(1)', args: [] });
  await t('call メソッド無し', 'call', { path: MAIN, method: 'nope' });
  await t('call ノード無し', 'call', { path: '/root/Nope', method: 'ping' });
  await ex('emit / call の結果', 'get_tree().root.get_node("Main").pings');
  await t('type_into', 'type_into', { path: `${MAIN}/Line`, text: 'hello あ', submit: true });
  await stepN(3);
  await ex('type_into の結果', '[get_tree().root.get_node("Main/Line").text, get_tree().root.get_node("Main").submitted]');
  await t('type_into clear', 'type_into', { path: `${MAIN}/Line`, text: 'x', clear: true });
  await stepN(3);
  await ex('type_into clear の結果', 'get_tree().root.get_node("Main/Line").text');
  await t('type_into ボタン', 'type_into', { path: `${MAIN}/Ok`, text: 'x' });
  await t('type_into ノード無し', 'type_into', { path: '/root/Nope', text: 'x' });
  await t('press', 'press', { text: 'OK' });
  await stepN(4);
  await t('press 部分一致 + type', 'press', { text: 'O', type: 'Button', within: MAIN });
  await stepN(4);
  await t('press 無い', 'press', { text: 'Nothing' });
  await t('press 空', 'press', { text: '' });
  await t('press 曖昧', 'press', { text: 'K' });
  await t('press 曖昧 index', 'press', { text: 'K', index: 1 });
  await stepN(4);
  await t('press tooltip', 'press', { text: 'Hint' });
  await t('press 重ねた Label', 'press', { text: 'Cover' });
  await stepN(4);
  await t('press 別 Viewport', 'press', { text: 'Sub' });
  await t('press index 範囲外', 'press', { text: 'OK', index: 5 });
  await t('press within 無し', 'press', { text: 'OK', within: '/root/Nope' });
  await ex('press の結果', 'get_tree().root.get_node("Main").ok_presses');
  await t('monkey', 'monkey', { steps: 6, seed: 7, msPerStep: f(3), keys: ['Space'] }, { timeoutMs: 20_000 });
  await ex('monkey の入力', grab.replace('return o', 'return o.size()'));
  await t('monkey キー不明', 'monkey', { keys: ['NoSuchKey'] });
  await t('monkey ボタンだけ', 'monkey', { steps: 4, seed: 3, onlyButtons: true, msPerStep: f(2) }, { timeoutMs: 20_000 });
  await t('monkey ms 指定', 'monkey', { steps: 1, msPerStep: { ms: 50 } }, { timeoutMs: 20_000 });

  // shot（headless では撮れない）
  await t('shot', 'shot', { path: path.join(root, 'x.png') });
  // 不明なコマンド
  await t('不明なコマンド', 'no_such_command', {});
  // 凍結と解凍（実時間で進むので、応答の形だけ）
  await t('thaw', 'thaw');
  await t('step（凍結していない）', 'step', { n: f(1) });
  await t('freeze', 'freeze');
  await t('freeze（2 回目）', 'freeze');
  return out;
}

// すべてのコマンドが登録されているか（UNKNOWN_CMD でないか）
async function sweep(b) {
  const meta = extCommands();
  const names = [...BUILTIN.filter((c) => c !== 'quit'), ...Object.keys(meta)];
  const res = {};
  for (const c of names) {
    const r = await b.send(c, BAD_ARGS[c] ?? {}, 2500);
    res[c] = r.noreply ? 'noreply' : r.ok ? 'ok' : `error:${r.error?.code}`;
  }
  return { names, res };
}

// ログのうち、エラー・警告の見出しの行だけ（バックトレースの行番号・関数名は、分割で変わるので見ない。スクリプトの一時 id も正規化する）
const HEAD = /^\s*(SCRIPT ERROR|ERROR|WARNING|USER ERROR|USER WARNING|USER SCRIPT ERROR|SHADER ERROR): /;
const problems = (log) => log.split('\n').filter((l) => HEAD.test(l)).map((l) => l.trim().replace(/gdscript:\/\/-?\d+/g, 'gdscript://N'));

test('実際の Godot で、組み込みと全拡張のコマンドが登録されている（UNKNOWN_CMD にならない）', { skip: skipGodot, timeout: 300_000 }, async () => {
  const b = await openBridge('sweep');
  try {
    const { names, res } = await sweep(b);
    const meta = extCommands();
    assert.ok(Object.keys(meta).length >= 51, `拡張のコマンドが 51 個以上あるはず（${Object.keys(meta).length}）`);
    assert.equal(names.length, new Set(names).size, 'コマンド名が重ならない');
    const unknown = names.filter((c) => res[c] === 'error:UNKNOWN_CMD');
    assert.deepEqual(unknown, [], `登録されていないコマンド: ${unknown.join(', ')}`);
    // 内部の自己確認: 存在しないコマンドは、ちゃんと UNKNOWN_CMD になる（この検査が素通しでない証拠）
    const r = await b.send('no_such_command_xyz', {});
    assert.equal(r.error?.code, 'UNKNOWN_CMD');
    // hello: ブリッジが名乗る内容（プロトコルの版とトークン）
    assert.equal(b.hello.proto, 1);
    assert.equal(b.hello.token, 'm43-token-m43-token-m43-token');
    assert.equal(b.hello.headless, true);
    if (process.env.GODRA_M43_DUMP) fs.writeFileSync(process.env.GODRA_M43_DUMP, JSON.stringify({ names, res }, null, 1));
  } finally {
    await b.stop();
  }
});

test('起動してすぐ止めたとき、godot.log に ERROR / WARNING / SCRIPT ERROR / Parse Error が 1 行も出ない（ブリッジの読み込みと、全拡張の setup が静か）', { skip: skipGodot, timeout: 120_000 }, async () => {
  const b = await openBridge('clean');
  try {
    assert.equal((await b.send('state', {})).ok, true);
    assert.equal((await b.send('exec', { code: '1 + 1' })).result.value, 2);
  } finally {
    await b.stop();
  }
  const log = b.log();
  assert.deepEqual(problems(log), [], log);
  assert.doesNotMatch(log, /Parse Error|SCRIPT ERROR|Failed loading|Cannot (call|infer)/, log);
});

test('台本: state / find / exec / step / 入力の全種類 / ops の応答とゲームが受け取った入力が、golden と一致する。起動ログにエラーも警告も増えない', { skip: skipGodot, timeout: 600_000 }, async () => {
  const b = await openBridge('script');
  let got;
  try {
    got = await script(b);
  } finally {
    await b.stop();
  }
  // 台本には、わざとエラーにする式が入っている（コンパイルエラー・実行時エラー）。その見出しだけが、分割の前と同じ順で出る
  const bad = problems(b.log());
  if (process.env.GODRA_M43_UPDATE === '1') {
    fs.writeFileSync(GOLDEN, `${JSON.stringify({ godot: 'headless', log: bad, steps: got }, null, 1)}\n`);
    return;
  }
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  assert.equal(got.length, golden.steps.length, '台本の件数');
  for (let i = 0; i < got.length; i++) {
    assert.deepEqual(got[i], golden.steps[i], `台本 #${i}（${got[i][0]}）が、golden と違います`);
  }
  assert.deepEqual(bad, golden.log, '起動ログの警告・エラーの見出しが、分割の前と違います');
  assert.ok(got.length >= 150, `台本は 150 件以上（${got.length}）`);
});

test('書き出したゲーム（.gdc と .remap だけ）でも、全拡張が読み込まれ、全コマンドが登録されている（Egg のランナーと同じ形）', { skip: skipGodot, timeout: 600_000 }, async () => {
  const b = await openBridge('pack-sweep', { pack: true });
  let sw;
  try {
    sw = await sweep(b);
  } finally {
    await b.stop();
  }
  assert.deepEqual(sw.names.filter((c) => sw.res[c] === 'error:UNKNOWN_CMD'), []);
  assert.doesNotMatch(b.log(), /Failed loading|Cannot (call|infer)|Identifier .* not declared|Could not (find|resolve)/, b.log());
});

test('書き出したゲームでも、台本の応答とゲームが受け取った入力が、golden と一致する', { skip: skipGodot, timeout: 600_000 }, async () => {
  const b = await openBridge('pack-script', { pack: true });
  let got;
  try {
    got = await script(b);
  } finally {
    await b.stop();
  }
  if (process.env.GODRA_M43_UPDATE === '1') return;
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  assert.equal(got.length, golden.steps.length, '台本の件数');
  for (let i = 0; i < got.length; i++) assert.deepEqual(got[i], golden.steps[i], `台本 #${i}（${got[i][0]}）が、golden と違います`);
  assert.deepEqual(problems(b.log()), golden.log);
});

test('構造: lib は bridge/ の下にあり、symlink で配る範囲・npm の files に入る。lib は bridge.gd や ext を preload しない（依存は bridge → lib の向き）', () => {
  const libDir = path.join(BRIDGE, 'lib');
  if (!fs.existsSync(libDir)) return; // 分割の前のブリッジと比べるとき
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
  walk(libDir);
  const gds = files.filter((x) => x.endsWith('.gd'));
  assert.ok(gds.length >= 8, `lib の .gd は 8 つ以上（${gds.length}）`);
  for (const g of gds) {
    const body = fs.readFileSync(g, 'utf8');
    assert.doesNotMatch(body, /^\s*class_name\b/m, `${g}: class_name は使わない（ゲーム側のクラス名と衝突するため）`);
    assert.doesNotMatch(body, /preload\([^)]*(bridge\.gd|\/ext\/)/, `${g}: bridge.gd / ext を preload しない`);
  }
  // inject は bridge/ ディレクトリ全体を symlink する → lib もそのまま見える
  const proj = path.join(root, 'proj-struct');
  fs.mkdirSync(proj);
  const journal = path.join(root, 'journal-struct.json');
  inject({ projectDir: proj, bridgeDir: BRIDGE, sessionId: 'm43s', journalFile: journal });
  try {
    for (const g of gds) assert.ok(fs.existsSync(path.join(proj, '.godra_bridge', path.relative(BRIDGE, g))), `symlink 越しに見える: ${g}`);
  } finally { retract(journal); }
  // npm のパッケージ: package.json の files に bridge が入っている（サブフォルダごと）
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: path.resolve('.'), encoding: 'utf8' });
  if (pack.status === 0 && !process.env.GODRA_M43_BRIDGE) {
    const packed = JSON.parse(pack.stdout)[0].files.map((x) => x.path);
    for (const g of gds) assert.ok(packed.includes(path.relative(path.resolve('.'), g)), `npm パッケージに入る: ${g}`);
  }
});
