// godra debug start / break / continue / stepover / stepin / stepout / locals / reload（docs/features/debug.md）
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parse, target, liveSession, parseDuration } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { ctlRequest } from '../../core/ctl.js';
import { intOf } from '../../core/config.js';
import { findGodot } from '../../core/godot.js';
import { findProject } from '../../core/project.js';
import { packageRoot } from '../../core/paths.js';
import { isAlive, listSessions, readSession } from '../../core/session.js';
import { listFiles } from '../../core/testkit-coverage.js';
import { hubFile, readJson, serveHub } from '../../core/debug-hub.js';
import { BIN, launchHub, prepareLaunch } from '../../core/debug-launch.js';
import { varsText } from '../../core/debug-dump.js';
import { amber, blue, emerald } from '../format.js';

export const help = [
  '  debug start [--break <res://x.gd:行>]... [--break-on-error] [--max-pause 10m] [start の引数…]   デバッガをつないで起動する（break 以下と、エラー時の停止に必要。動いているものには足せない）',
  '  break <res://x.gd:行>... [--wait 10s] | --list | --clear [<res://x.gd:行>...] | --on-error | --no-on-error | --max-pause 10m',
  '        その行で止める / 一覧 / 外す / スクリプトエラーで止めて状態を保存する（godra crashes で読む）/ 止まったままにする上限（過ぎたら全部外して再開）',
  '  continue [--wait 10s] | --all      再開する（--wait は次に止まるまで待つ）。--all は、全セッションのブレークポイントを外して再開する',
  '  stepover | stepin | stepout [--timeout 5s]   1 行進める / 呼び出した関数に入る / いまの関数を抜ける',
  '  locals [--frame N] [--globals]     止まった位置のスタックと変数',
  '  reload [res://…]... [--restart-scene]   再起動せずに、スクリプト（.gd）・シーン・リソースを差し替える（省略時は、変わったもの全部。--no-exec のセッションでは使えない）',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

// ---------------------------------------------------------------- 場所の読み取り

// res://… か、プロジェクトの中のパス（プロジェクトのフォルダが基準。絶対パスも可）→ res://…
function resPath(proj, text) {
  const file = text.startsWith('res://') ? path.join(proj.dir, text.slice(6)) : path.resolve(proj.dir, text);
  const rel = path.relative(proj.dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw usage(`プロジェクトの外のパスです: ${text}`);
  if (!fs.existsSync(file)) throw usage(`ファイルがありません: ${text}`, 'res://player.gd のように指定します');
  return { res: `res://${rel.split(path.sep).join('/')}`, file };
}

// 止まれない行（空行・コメント・宣言だけの行）は、エンジンが黙って無視する。先に知らせる
const NOT_CODE = /^\s*(#.*|(@\w+(\([^)]*\))?\s*)*(static\s+)?func\s.*|class_name\s.*|extends\s.*|class\s.*|signal\s.*|@tool\s*|@icon\(.*)?$/;

function parseLocation(proj, text, check = true) {
  const m = /^(.+):(\d+)$/.exec(text);
  if (!m || Number(m[2]) < 1) throw usage(`場所が読めません: ${text}`, '例: godra break res://player.gd:42');
  const line = Number(m[2]);
  if (!check) return { file: m[1].startsWith('res://') ? m[1] : resPath(proj, m[1]).res, line };
  const { res, file } = resPath(proj, m[1]);
  if (!res.endsWith('.gd')) throw usage(`ブレークポイントを置けるのは .gd だけです: ${text}`);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  if (line > lines.length) throw usage(`${res} は ${lines.length} 行までです: ${text}`);
  if (NOT_CODE.test(lines[line - 1])) {
    const next = lines.findIndex((l, i) => i >= line && !NOT_CODE.test(l));
    throw usage(`${res}:${line} は、実行される行ではありません（${lines[line - 1].trim() || '空行'}）`, next >= 0 ? `次に止まれそうなのは ${res}:${next + 1} です（${lines[next].trim()}）` : undefined);
  }
  return { file: res, line };
}

// ---------------------------------------------------------------- hub

function hubOf(proj) {
  const s = liveSession(proj);
  const hub = readJson(hubFile(proj.id));
  if (!hub || !isAlive(hub.pid)) {
    throw new GodraError('NO_DEBUGGER', `${proj.name} は、デバッガなしで起動しています`, { exit: EXIT.WRONG_MODE, hint: 'godra debug start --restart で起動し直します（動いているゲームには、あとからつなげません）' });
  }
  return { s, hub };
}

async function hubRequest(proj, cmd, args = {}, timeoutMs = 10_000) {
  const { s, hub } = hubOf(proj);
  // デバッグの操作も「操作があった」に数える（止まっている間に、無操作の自動停止が来ないように）
  await ctlRequest(s.sock, 'info', {}, 5000).catch(() => {});
  return ctlRequest(hub.sock, cmd, args, timeoutMs);
}

const REASON = { breakpoint: 'ブレークポイント', step: 'ステップ実行', error: 'スクリプトエラー' };

function stopText(proj, stop) {
  let src = '';
  try { src = fs.readFileSync(path.join(proj.dir, stop.stack[0].file.slice(6)), 'utf8').split('\n')[stop.stack[0].line - 1].trim(); } catch { /* 消えた */ }
  return `止まりました ${emerald(stop.location)} ${stop.func}()（${REASON[stop.reason]}）${stop.message ? `\n  ${amber(stop.message)}` : ''}${src ? `\n  > ${src}` : ''}${stop.dump ? `\n  状態: ${stop.dump}` : ''}`;
}

const outcomeText = (proj, r, running) => (r.paused ? stopText(proj, r.stop) : r.frozen ? '再開しました（凍結中なので、godra step で進めるまで動きません）' : running);

// ---------------------------------------------------------------- debug start

const runGodra = (argv) => new Promise((resolve) => {
  const out = { stdout: '', stderr: '' };
  const child = spawn(process.execPath, [BIN(), ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const k of ['stdout', 'stderr']) child[k].on('data', (d) => { out[k] += d; });
  child.on('error', (e) => resolve({ code: 1, stdout: '', stderr: e.message }));
  child.on('close', (code) => resolve({ code, stdout: out.stdout.trim(), stderr: out.stderr.trim() }));
});

// デバッグ用の引数を抜き出し、残りは godra start にそのまま渡す
function splitStartArgs(args) {
  const sep = args.indexOf('--');
  const own = sep >= 0 ? args.slice(0, sep) : args;
  const r = { breaks: [], onError: false, maxPause: undefined, godot: undefined, rest: [], tail: sep >= 0 ? args.slice(sep) : [] };
  for (let i = 0; i < own.length; i++) {
    const m = /^--(break|max-pause|godot)(?:=(.*))?$/s.exec(own[i]);
    if (m) {
      const v = m[2] ?? own[++i];
      if (v === undefined) throw usage(`--${m[1]} の値がありません`);
      if (m[1] === 'break') r.breaks.push(v); else if (m[1] === 'godot') r.godot = v; else r.maxPause = v;
    } else if (own[i] === '--break-on-error') r.onError = true;
    else if (own[i] !== '--json') r.rest.push(own[i]);
  }
  return r;
}

const maxPauseOf = (v) => {
  const ms = parseDuration(v, '--max-pause');
  if (ms < 1000 || ms > 86_400_000) throw usage('--max-pause は 1s〜24h です', '止まったまま残らないように、無制限にはできません');
  return ms;
};

async function debugStart(args) {
  const o = splitStartArgs(args);
  const proj = findProject();
  const config = { breakpoints: o.breaks.map((b) => parseLocation(proj, b)), onError: o.onError, ...(o.maxPause ? { maxPauseMs: maxPauseOf(o.maxPause) } : {}) };
  const live = readSession(proj.id);
  if (live && isAlive(live.pid) && !o.rest.includes('--restart')) {
    throw new GodraError('ALREADY_RUNNING', `${proj.name} は既に起動しています`, { exit: EXIT.CONFLICT, hint: 'godra debug start --restart（動いているゲームには、あとからデバッガをつなげません）' });
  }
  const wrapper = prepareLaunch(proj.id, findGodot(o.godot), config);
  const r = await runGodra(['start', ...o.rest, '--godot', wrapper, '--json', ...o.tail]);
  if (r.code !== 0) {
    let e = null;
    try { e = JSON.parse(r.stderr.split('\n').pop()).error; } catch { /* そのまま */ }
    throw new GodraError(e?.code ?? 'ERROR', e?.message ?? r.stderr, { exit: r.code ?? EXIT.GAME, hint: e?.hint });
  }
  const session = JSON.parse(r.stdout).result;
  const st = await hubRequest(proj, 'status');
  const text = [`started ${blue(session.id)} ${emerald(session.name)} ${session.mode} pid=${session.pid}（デバッガつき）`];
  if (st.paused) text.push(stopText(proj, st.stop));
  return { data: { debug: true, session, paused: st.paused, stop: st.stop, breakpoints: st.breakpoints, onError: st.onError }, text: text.join('\n') };
}

async function debug(args) {
  const i = args.findIndex((a) => a !== '--json'); // MCP は --json をコマンド名の直後に置く（出し方は main() が見る）
  const [sub, ...rest] = i < 0 ? [] : args.slice(i);
  // 内部用: 代わりの実行ファイルから呼ばれる（debug-launch.js）
  if (sub === '__launch') { process.stdout.write(await launchHub(rest[0])); return {}; }
  if (sub === '__serve') { await serveHub(rest[0]); return new Promise(() => {}); }
  if (sub === 'start') return debugStart(rest);
  throw usage('godra debug start [--break <res://x.gd:行>]... [--break-on-error] [start の引数…]', '止める場所の操作は godra break です');
}

// ---------------------------------------------------------------- break / continue / step / locals

function statusText(proj, st) {
  const lines = st.breakpoints.map((b) => `${b.file}:${b.line}`);
  if (!lines.length) lines.push('（ブレークポイントはありません）');
  lines.push(`エラー時の停止: ${st.onError ? 'あり' : 'なし'}／止まったままの上限: ${Math.round(st.maxPauseMs / 1000)} 秒`);
  if (st.note) lines.push(amber(st.note));
  if (st.stop) lines.push(stopText(proj, st.stop));
  return lines.join('\n');
}

async function breakCmd(args) {
  const { values, positionals } = parse(args, {
    list: { type: 'boolean' }, clear: { type: 'boolean' }, 'on-error': { type: 'boolean' }, 'no-on-error': { type: 'boolean' },
    'max-pause': { type: 'string' }, wait: { type: 'string' },
  }, true);
  const proj = target(values);
  if (values['on-error'] && values['no-on-error']) throw usage('--on-error と --no-on-error は一緒に使えません');
  if (values.list && (values.clear || positionals.length)) throw usage('--list は単独で使います');
  const change = {};
  if (values.clear) Object.assign(change, positionals.length ? { remove: positionals.map((t) => parseLocation(proj, t, false)) } : { clear: true });
  else if (positionals.length) change.add = positionals.map((t) => parseLocation(proj, t));
  if (values['on-error']) change.onError = true;
  if (values['no-on-error']) change.onError = false;
  if (values['max-pause']) change.maxPauseMs = maxPauseOf(values['max-pause']);
  if (!values.list && !values.wait && !Object.keys(change).length) throw usage('godra break <res://x.gd:行> | --list | --clear | --on-error');
  const waitMs = values.wait ? parseDuration(values.wait, '--wait') : 0;
  let st = await hubRequest(proj, Object.keys(change).length ? 'set' : 'status', change);
  if (!waitMs) return { data: st, text: statusText(proj, st) };
  const r = await hubRequest(proj, 'wait', { waitMs }, waitMs + 5000);
  if (!r.paused) throw new GodraError('TIMEOUT', `${values.wait} 以内に止まりませんでした`, { exit: EXIT.TIMEOUT, hint: '凍結中（--frozen）なら、別に godra step で進めてください' });
  st = await hubRequest(proj, 'status');
  return { data: st, text: stopText(proj, r.stop) };
}

async function continueCmd(args) {
  const { values } = parse(args, { all: { type: 'boolean' }, wait: { type: 'string' } });
  if (values.all) {
    // 止まったまま残っているものを、まとめて片付ける。デバッガなしのセッションは飛ばす
    const rows = [];
    for (const s of listSessions().filter((x) => !values.session || x.id === values.session || x.name === values.session)) {
      const hub = readJson(hubFile(s.id));
      if (!hub || !isAlive(hub.pid)) continue;
      const r = await ctlRequest(hub.sock, 'continue', { all: true }, 10_000);
      rows.push({ id: s.id, name: s.name, released: r.released });
    }
    return { data: { sessions: rows }, text: rows.length ? rows.map((r) => `${blue(r.id)} ${emerald(r.name)} ブレークポイントを外しました${r.released ? '（再開しました）' : ''}`).join('\n') : '（デバッガつきのセッションはありません）' };
  }
  const proj = target(values);
  const waitMs = values.wait ? parseDuration(values.wait, '--wait') : 0;
  const r = await hubRequest(proj, 'continue', { waitMs }, waitMs + 10_000);
  if (waitMs && !r.paused) throw new GodraError('TIMEOUT', `再開しましたが、${values.wait} 以内に次の停止はありませんでした`, { exit: EXIT.TIMEOUT });
  return { data: r, text: outcomeText(proj, r, '再開しました') };
}

const stepCmd = (kind) => async (args) => {
  const { values } = parse(args, { timeout: { type: 'string', default: '5s' } });
  const proj = target(values);
  const waitMs = parseDuration(values.timeout, '--timeout');
  const r = await hubRequest(proj, 'step', { kind, waitMs }, waitMs + 10_000);
  return { data: r, text: outcomeText(proj, r, r.finished ? '再開しました（エンジンから直接呼ばれた関数なので、抜けた先に止まる場所がありません）' : '再開しました（次の行には、まだ届いていません）') };
};

async function locals(args) {
  const { values } = parse(args, { frame: { type: 'string', default: '0' }, globals: { type: 'boolean' } });
  const proj = target(values);
  const r = await hubRequest(proj, 'locals', { frame: intOf(values.frame, '--frame', { max: 1000 }), globals: !!values.globals }, 20_000);
  const { stop, frame, vars } = r;
  const text = [stopText(proj, stop), ...stop.stack.map((f, i) => `  ${i === frame ? '*' : ' '}#${i} ${f.func}  ${f.file}:${f.line}`)];
  for (const [label, scope] of [['ローカル変数', 'local'], ['メンバー', 'member'], ['届かなかったもの', 'unknown'], ['グローバル', 'global']]) {
    const list = varsText(vars, scope);
    if (list.length) text.push(`${label}:`, ...list.map((x) => `  ${x}`));
  }
  return { data: r, text: text.join('\n') };
}

// ---------------------------------------------------------------- reload

const RESOURCES = ['.tscn', '.tres', '.gdshader'];

async function reload(args) {
  const { values, positionals } = parse(args, { 'restart-scene': { type: 'boolean' }, timeout: { type: 'string', default: '20s' } }, true);
  const proj = target(values);
  const s = liveSession(proj);
  const explicit = positionals.length > 0;
  const scripts = listFiles(proj.dir, ['.gd']).map((r) => `res://${r}`);
  let files;
  if (explicit) {
    files = positionals.map((t) => resPath(proj, t));
    const bad = files.find((x) => !['.gd', ...RESOURCES].some((e) => x.res.endsWith(e)));
    if (bad) throw new GodraError('UNSUPPORTED', `${bad.res} は、差し替えに対応していません`, { exit: EXIT.USAGE, hint: `対応しているのは .gd ${RESOURCES.join(' ')} です。素材や project.godot の変更は godra start --restart --import always で反映します` });
    files = files.map((x) => ({ path: x.res, mtime: fs.statSync(x.file).mtimeMs }));
  } else {
    // スクリプトは、動いているソースと中身を比べる。ほかは、起動より新しいもの
    const since = Date.parse(s.startedAt);
    files = [...scripts.map((p) => ({ path: p, mtime: 0 })), ...listFiles(proj.dir, RESOURCES).map((r) => ({ path: `res://${r}`, mtime: fs.statSync(path.join(proj.dir, r)).mtimeMs })).filter((x) => x.mtime > since)];
  }
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'reload', { files, scripts, explicit, restartScene: !!values['restart-scene'], shim: path.join(packageRoot(), 'bridge', 'ext', 'debug_shim.gd'), timeoutMs: ms }, ms + 5000);
  if (r.failed.length) {
    const lines = r.failed.map((x) => `${x.path}: ${x.errors.map((e) => `${e.line} 行目: ${e.message}`).join(' / ') || '読めません'}`);
    throw new GodraError('RELOAD_FAILED', lines.join('\n'), { hint: `${r.failed.every((x) => x.kept) ? '失敗したものは、元の内容で動いています' : '元の内容にも戻せませんでした。godra start --restart してください'}${r.reloaded.length ? `。差し替えたもの: ${r.reloaded.map((x) => x.path).join(' ')}` : ''}` });
  }
  const out = r.reloaded.map((x) => {
    if (x.kind !== 'script') return `${emerald(x.path)}（${x.kind === 'scene' ? '次に作られるインスタンスから。いまあるものは変わりません' : '差し替えました'}）`;
    const extra = [`ノード ${x.nodes}`, x.because_of_base && '親の変更のため', x.initialized.length && `初期値を入れた変数: ${x.initialized.join(' ')}`, x.uninitialized.length && amber(`null のままの変数: ${x.uninitialized.join(' ')}`), x.cancelled.length && amber(`打ち切られた await: ${x.cancelled.join(' ')}`)].filter(Boolean);
    return `${emerald(x.path)}（${extra.join('、')}）`;
  });
  for (const x of r.skipped) out.push(`${x.path}: ${x.reason}`);
  for (const w of r.warnings) out.push(amber(`warning: ${w}`));
  if (r.scene_restarted) out.push('現在のシーンを作り直しました');
  return { data: r, text: out.length ? out.join('\n') : '変わったものはありません' };
}

export const commands = { debug, break: breakCmd, continue: continueCmd, stepover: stepCmd('next'), stepin: stepCmd('step'), stepout: stepCmd('out'), locals, reload };
