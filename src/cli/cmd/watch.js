// 観測（watch / signals / focus / scenes / timers）。読み取り専用。ブリッジ側は bridge/ext/watch.gd、説明は docs/features/watch.md。
import { parse, target, liveSession, short } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';
import { intOf } from '../../core/config.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { blue } from '../format.js';

export const help = [
  '  watch <node>.<prop>...   プロパティの監視を始める（例 /root/Main/Player.hp、….position.x）。変化を、フレーム・時刻・旧値・新値で記録する',
  '        watch --list | --log [--limit N] | --stop [<node>.<prop>...] | --clear   一覧 / 記録 / やめる（記録は残る）/ 記録を消す',
  '  signals --on <node> [--only <signal>]...   そのノードのシグナルの記録を始める（--only は何度でも）',
  '        signals --log [--limit N] | --list | --stop [--on <node>] | --clear   記録（フレーム・引数）/ 一覧 / やめる / 記録を消す',
  '  focus      フォーカスのあるノード・マウスの下のノード・入力を止めているノード（ポップアップ、mouse_filter）',
  '  scenes [--limit N]   current_scene の移り変わり（フレーム・パス）',
  '  timers [--all]   Timer の残り時間、AnimationPlayer の再生位置とクリップ名、Tween の数（--all で止まっているものも）',
];

const usage = (message, hint = 'godra --help') => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

async function send(values, cmd, a = {}) {
  const s = liveSession(target(values));
  return ctlRequest(s.sock, cmd, a, 10_000);
}

// 1 つだけ選ぶ操作。無ければ undefined
function onlyOne(values, names, cmd) {
  const ops = names.filter((n) => values[n] !== undefined && values[n] !== false);
  if (ops.length > 1) throw usage(`${cmd}: ${ops.map((o) => `--${o}`).join(' と ')} は一緒に使えません`);
  return ops[0];
}

const limitOf = (v) => (v === undefined ? 100 : intOf(v, '--limit', 0));
const value = (v) => (v === null ? 'null' : typeof v === 'string' ? JSON.stringify(v.length > 80 ? `${v.slice(0, 77)}…` : v) : short(v));
const when = (e) => `tick ${e.tick}  frame ${e.frame}  ${e.time.toFixed(3)}s`;

function logText(rows, r, line) {
  const lines = rows.map(line);
  if (!rows.length) lines.push('記録はありません');
  if (r.total > rows.length) lines.push(`…古い ${r.total - rows.length} 件は省きました（--limit 0 で全部）`);
  if (r.dropped) lines.push(`…バッファの上限を超えた ${r.dropped} 件は捨てました`);
  lines.push(`（いまの tick: ${r.tick}）`);
  return lines.join('\n');
}

const watchLines = (list) => (list.length
  ? list.map((w) => `${w.target} = ${w.present ? value(w.value) : '（ノードがありません）'}`).join('\n')
  : '監視しているプロパティはありません');

const hookLines = (list) => (list.length
  ? list.map((h) => `${blue(h.node)}${h.alive ? '' : '（解放されました）'}  ${h.signals.join(', ')}`).join('\n')
  : '記録しているシグナルはありません');

async function watch(args) {
  const { values, positionals } = parse(args, {
    list: { type: 'boolean' }, log: { type: 'boolean' }, stop: { type: 'boolean' }, clear: { type: 'boolean' }, limit: { type: 'string' },
  }, true);
  const op = onlyOne(values, ['list', 'log', 'stop', 'clear'], 'watch') ?? 'add';
  if (op === 'add' && !positionals.length) throw usage('監視するプロパティを指定してください', '例: godra watch /root/Main/Player.hp');
  if (positionals.length && !['add', 'stop'].includes(op)) throw usage(`watch --${op} には、引数を付けません`);
  if (values.limit !== undefined && op !== 'log') throw usage('--limit は --log と一緒に使います');
  const r = await send(values, 'watch', { op, targets: positionals, ...(op === 'log' ? { limit: limitOf(values.limit) } : {}) });
  let text;
  if (op === 'log') {
    text = logText(r.changes, r, (c) => `${when(c)}  ${c.target}: ${value(c.old)} → ${c.node === 'missing' ? '（ノードが無くなりました）' : value(c.new)}${c.node === 'found' ? '（ノードが現れました）' : ''}`);
  } else if (op === 'clear') {
    text = '記録を消しました';
  } else if (op === 'stop') {
    text = `監視をやめました: ${r.stopped.join(', ') || 'なし'}`;
  } else {
    text = watchLines(r.watches);
  }
  return { data: r, text };
}

async function signals(args) {
  const { values } = parse(args, {
    on: { type: 'string', multiple: true }, only: { type: 'string', multiple: true },
    list: { type: 'boolean' }, log: { type: 'boolean' }, stop: { type: 'boolean' }, clear: { type: 'boolean' }, limit: { type: 'string' },
  });
  const nodes = values.on ?? [];
  const op = onlyOne(values, ['list', 'log', 'stop', 'clear'], 'signals') ?? 'on';
  if (nodes.some((n) => !n.startsWith('/'))) throw usage('--on は / で始まる絶対パスで指定してください', 'godra find <pattern> で探せます');
  if (op === 'on' && nodes.length !== 1) throw usage('記録を始めるノードを --on で 1 つ指定してください', '例: godra signals --on /root/Main/Button --only pressed');
  if (op === 'stop' && nodes.length > 1) throw usage('signals --stop の --on は 1 つです');
  if (nodes.length && !['on', 'stop'].includes(op)) throw usage(`signals --${op} には、--on を付けません`);
  if (values.only && op !== 'on') throw usage('--only は --on と一緒に使います');
  if (values.limit !== undefined && op !== 'log') throw usage('--limit は --log と一緒に使います');
  const r = await send(values, 'signals', {
    op,
    ...(nodes.length ? { path: nodes[0] } : {}),
    ...(values.only ? { only: values.only } : {}),
    ...(op === 'log' ? { limit: limitOf(values.limit) } : {}),
  });
  let text;
  if (op === 'log') {
    text = logText(r.events, r, (e) => `${when(e)}  ${e.node} ${blue(e.signal)}(${e.args.map(value).join(', ')})`);
  } else if (op === 'clear') {
    text = '記録を消しました';
  } else if (op === 'stop') {
    text = `記録をやめました: ${r.stopped} 個のシグナル`;
  } else {
    text = hookLines(r.hooks);
  }
  return { data: r, text };
}

async function focus(args) {
  const { values } = parse(args, {});
  const r = await send(values, 'focus');
  const ctl = (c) => (c ? `${c.path} ${blue(c.type)} (mouse_filter=${c.mouse_filter})` : 'なし');
  const lines = [
    `フォーカス: ${ctl(r.focused)}`,
    `マウスの下: ${ctl(r.hovered)}  （マウス ${Math.round(r.mouse[0])},${Math.round(r.mouse[1])}）`,
  ];
  for (const w of r.windows) lines.push(`ウィンドウ: ${w.path} ${blue(w.type)}${w.modal ? '  モーダル（外の入力を止めます）' : ''}`);
  for (const b of r.blocking) lines.push(`遮っている: ${b.path} ${blue(b.type)}${b.mouse_filter ? ` (mouse_filter=${b.mouse_filter})` : ''} → ${b.count} 個: ${b.blocks.join(', ')}${b.count > b.blocks.length ? ' …' : ''}`);
  if (!r.windows.length && !r.blocking.length) lines.push('入力を止めているノード: なし');
  return { data: r, text: lines.join('\n') };
}

async function scenes(args) {
  const { values } = parse(args, { limit: { type: 'string' } });
  const r = await send(values, 'scenes', { limit: limitOf(values.limit) });
  return { data: r, text: logText(r.history, r, (s) => `${when(s)}  ${s.scene || '（ファイルなし）'}  ${s.node}`) };
}

async function timers(args) {
  const { values } = parse(args, { all: { type: 'boolean' } });
  const r = await send(values, 'timers');
  const all = values.all;
  const sec = (v) => `${v.toFixed(3)}s`;
  const lines = [];
  for (const t of r.timers) {
    if (!all && t.stopped) continue;
    lines.push(`Timer ${t.path}  ${t.stopped ? '停止' : `残り ${sec(t.time_left)}`} / ${sec(t.wait_time)}${t.paused ? '（pause 中）' : ''}${t.one_shot ? '（one_shot）' : ''}`);
  }
  for (const p of r.players) {
    if (!all && !p.playing) continue;
    lines.push(`AnimationPlayer ${p.path}  ${p.animation ? `"${p.animation}" ${sec(p.position)} / ${sec(p.length)}` : 'クリップなし'}${p.playing ? '' : '（停止）'}`);
  }
  lines.push(`Tween: ${r.tweens.count} 個（動いているもの ${r.tweens.running}）`);
  if (r.frozen) lines.push('時間は凍結中です');
  if (r.truncated) lines.push('…多いので、一部は省きました');
  return { data: r, text: lines.join('\n') };
}

export const commands = { watch, signals, focus, scenes, timers };
