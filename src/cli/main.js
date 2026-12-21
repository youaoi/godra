import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from '../core/errors.js';
import { findProject } from '../core/project.js';
import { sessionDir } from '../core/paths.js';
import { isAlive, listSessions, reapStale, readSession } from '../core/session.js';
import { ctlRequest } from '../core/ctl.js';
import { amber, blue, duration, emerald } from './format.js';

const HELP = `godra — エディタなしで、ワークツリーごとに Godot を動かして操作・観測する CLI

使い方: godra <コマンド> [オプション]

  start [--scene res://x.tscn] [--data isolated|shared|<dir>] [--fresh]
        [--import auto|always|never] [--godot <path>] [--timeout 60s] [--restart] [-- ゲームへの引数]
  state [nodepath] [--group g] [--fields a,b] [--depth N] [--max N]
  find <pattern> [--type T] [--max N]
  exec '<式>' | -f file.gd | -        実行中のゲームで GDScript を実行する
  logs [-n 50] [--since <mark>] [--errors]
  stop [--force]
  ps          起動中のセッションの一覧

共通: --json（1 行の JSON）、-s <id|名前>（別のワークツリーを指す）
`;

export async function main(argv) {
  const wantJson = argv.includes('--json') || process.env.GODRA_FORMAT === 'json';
  try {
    if (argv[0] === '__supervise') {
      const { supervise } = await import('../supervisor/main.js');
      await supervise(JSON.parse(argv[1]));
      return;
    }
    const [cmd, ...rest] = argv;
    const commands = { start, state, find, exec, logs, stop, ps };
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
      process.stdout.write(HELP);
      return;
    }
    if (!commands[cmd]) throw new GodraError('USAGE', `不明なコマンド: ${cmd}`, { exit: EXIT.USAGE, hint: 'godra --help' });
    const result = await commands[cmd](rest);
    if (wantJson) process.stdout.write(`${JSON.stringify({ ok: true, result: result.data })}\n`);
    else if (result.text) process.stdout.write(`${result.text}\n`);
  } catch (e) {
    const err = e instanceof GodraError ? e : new GodraError('ERROR', e.message, { exit: EXIT.GAME });
    if (wantJson) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: { code: err.code, message: err.message, hint: err.hint } })}\n`);
    } else {
      process.stderr.write(`${amber('godra')}: ${err.code}: ${err.message}${err.hint ? `\n  hint: ${err.hint}` : ''}\n`);
    }
    process.exitCode = err.exit;
  }
}

function parse(args, options, allowPositionals = false) {
  try {
    return parseArgs({ args, options: { json: { type: 'boolean' }, session: { type: 'string', short: 's' }, ...options }, allowPositionals, strict: true });
  } catch (e) {
    throw new GodraError('USAGE', e.message, { exit: EXIT.USAGE, hint: 'godra --help' });
  }
}

function parseDuration(s, flag) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(s);
  if (!m) throw new GodraError('USAGE', `${flag} の値が読めません: ${s}`, { exit: EXIT.USAGE, hint: '例: 30s, 2m, 500ms' });
  return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[m[2] ?? 's']);
}

// -s が無ければ cwd から、あれば id か名前で起動中のセッションを探す
function target(values) {
  if (!values.session) return findProject();
  const live = listSessions().filter((s) => s.id === values.session || s.name === values.session);
  if (live.length === 0) throw new GodraError('NO_SESSION', `セッションが見つかりません: ${values.session}`, { exit: EXIT.NO_SESSION, hint: 'godra ps' });
  if (live.length > 1) throw new GodraError('AMBIGUOUS', `名前が重複しています: ${values.session}`, { exit: EXIT.USAGE, hint: 'id で指定してください' });
  return { id: live[0].id, name: live[0].name, dir: live[0].project };
}

// セッションが無いとき、直前に HUNG / CRASHED で終わっていたら、その理由を 1 回だけ返す
function liveSession(proj) {
  reapStale(proj.id);
  const s = readSession(proj.id);
  if (!s || !isAlive(s.pid)) {
    const tomb = path.join(sessionDir(proj.id), 'last-exit.json');
    if (fs.existsSync(tomb)) {
      const t = JSON.parse(fs.readFileSync(tomb, 'utf8'));
      fs.rmSync(tomb, { force: true });
      throw new GodraError(t.reason, t.message, { exit: EXIT.DEAD, hint: t.hint });
    }
    throw new GodraError('NO_SESSION', `${proj.name} のセッションがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  }
  return s;
}

async function start(args) {
  const sep = args.indexOf('--');
  const userArgs = sep >= 0 ? args.slice(sep + 1) : [];
  const { values } = parse(sep >= 0 ? args.slice(0, sep) : args, {
    scene: { type: 'string' },
    data: { type: 'string', default: 'isolated' },
    fresh: { type: 'boolean' },
    import: { type: 'string', default: 'auto' },
    godot: { type: 'string' },
    timeout: { type: 'string', default: '60s' },
    restart: { type: 'boolean' },
    gui: { type: 'boolean' },
    'hang-after': { type: 'string', default: '10s' },
    'no-exec': { type: 'boolean' },
  });
  if (values.gui) throw new GodraError('NOT_IMPLEMENTED', '--gui は M3 で対応します', { exit: EXIT.USAGE });
  if (!['auto', 'always', 'never'].includes(values.import)) throw new GodraError('USAGE', '--import は auto|always|never', { exit: EXIT.USAGE });

  const proj = findProject();
  reapStale(proj.id);
  const existing = readSession(proj.id);
  if (existing && isAlive(existing.pid)) {
    if (!values.restart) {
      throw new GodraError('ALREADY_RUNNING', `${proj.name} は既に起動しています（${proj.id}）`, { exit: EXIT.CONFLICT, hint: 'godra start --restart で再起動' });
    }
    await stopSession(proj, existing, false);
  }

  const nonce = crypto.randomBytes(6).toString('hex');
  const sdir = sessionDir(proj.id);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const params = {
    id: proj.id, name: proj.name, projectDir: proj.dir, nonce, scene: values.scene, userArgs,
    data: values.data, fresh: !!values.fresh, importMode: values.import, godot: values.godot,
    timeoutMs: parseDuration(values.timeout, '--timeout'),
    hangAfterMs: values['hang-after'] === '0' ? 0 : parseDuration(values['hang-after'], '--hang-after'),
    noExec: !!values['no-exec'],
  };
  const log = fs.openSync(path.join(sdir, 'supervisor.log'), 'a');
  const child = spawn(process.execPath, [new URL('../../bin/godra.js', import.meta.url).pathname, '__supervise', JSON.stringify(params)], {
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.closeSync(log);

  const resultFile = path.join(sdir, `result-${nonce}.json`);
  // import の時間も含めて待つ（import は最大 5 分）
  const deadline = Date.now() + params.timeoutMs + 300_000;
  for (;;) {
    if (fs.existsSync(resultFile)) break;
    if (!isAlive(child.pid) && !fs.existsSync(resultFile)) {
      await new Promise((r) => setTimeout(r, 200));
      if (fs.existsSync(resultFile)) break;
      throw new GodraError('DEAD', 'supervisor が結果を残さずに終了しました', { exit: EXIT.DEAD, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    }
    if (Date.now() > deadline) throw new GodraError('TIMEOUT', '起動の結果を待ちきれませんでした', { exit: EXIT.TIMEOUT });
    await new Promise((r) => setTimeout(r, 100));
  }
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  fs.rmSync(resultFile, { force: true });
  if (!result.ok) throw new GodraError(result.error.code, result.error.message, { exit: result.error.exit ?? EXIT.GAME, hint: result.error.hint });
  const s = result.session;
  return {
    data: { id: s.id, name: s.name, mode: s.mode, pid: s.godotPid, scene: s.scene },
    text: `started ${blue(s.id)} ${emerald(s.name)} ${s.mode} pid=${s.godotPid}${s.scene ? ` ${s.scene}` : ''}`,
  };
}

const MAX_LINES = 20;
const clip = (lines, flag = '--max') => (lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `…+${lines.length - MAX_LINES} more (${flag})`] : lines);
const short = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
const propsLine = (props) => Object.entries(props ?? {}).map(([k, v]) => `${k}=${short(v)}`).join(' ');

function flatten(info, indent, lines) {
  lines.push(`${'  '.repeat(indent)}${info.path} ${blue(info.type)}${info.class ? ` (${info.class})` : ''} ${propsLine(info.props)}`.trimEnd());
  for (const c of info.children ?? []) flatten(c, indent + 1, lines);
  if (info.child_count) lines.push(`${'  '.repeat(indent + 1)}…${info.child_count} children (--depth)`);
}

async function state(args) {
  const { values, positionals } = parse(args, {
    group: { type: 'string' }, fields: { type: 'string' }, depth: { type: 'string', default: '1' },
    max: { type: 'string', default: '40' }, timeout: { type: 'string', default: '10s' },
  }, true);
  const proj = target(values);
  const s = liveSession(proj);
  const r = await ctlRequest(s.sock, 'state', {
    path: positionals[0], group: values.group, fields: values.fields ? values.fields.split(',') : [],
    depth: Number(values.depth), max: Number(values.max), timeoutMs: parseDuration(values.timeout, '--timeout'),
  }, parseDuration(values.timeout, '--timeout') + 5000);
  const scene = r.scene ? path.basename(r.scene) : '(no scene)';
  const lines = [`${emerald(scene)} f=${r.frames} t=${r.time.toFixed(2)}s ${r.paused ? 'frozen' : 'running'} nodes=${r.nodes}`];
  if (r.node) flatten(r.node, 0, lines);
  for (const w of r.watched ?? r.group ?? []) lines.push(`${w.path} ${blue(w.type)} ${propsLine(w.state)}`.trimEnd());
  return { data: r, text: clip(lines).join('\n') };
}

async function find(args) {
  const { values, positionals } = parse(args, {
    type: { type: 'string' }, max: { type: 'string', default: '20' }, timeout: { type: 'string', default: '10s' },
  }, true);
  const proj = target(values);
  const s = liveSession(proj);
  const r = await ctlRequest(s.sock, 'find', {
    pattern: positionals[0] ?? '', type: values.type ?? '', max: Number(values.max), timeoutMs: parseDuration(values.timeout, '--timeout'),
  }, parseDuration(values.timeout, '--timeout') + 5000);
  const lines = r.matches.map((m) => `${m.path} ${blue(m.type)}`);
  if (r.total > r.matches.length) lines.push(`…+${r.total - r.matches.length} more (--max)`);
  return { data: r, text: lines.length ? lines.join('\n') : '(no match)' };
}

async function exec(args) {
  const { values, positionals } = parse(args, { file: { type: 'string', short: 'f' }, timeout: { type: 'string', default: '10s' } }, true);
  let code = positionals[0];
  if (values.file) code = values.file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(values.file, 'utf8');
  else if (code === '-') code = fs.readFileSync(0, 'utf8');
  if (!code?.trim()) throw new GodraError('USAGE', '実行する式がありません', { exit: EXIT.USAGE, hint: "godra exec '<式>' | -f file.gd | -" });
  const proj = target(values);
  const s = liveSession(proj);
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'exec', { code, timeoutMs: ms }, ms + 8000);
  return { data: r, text: r.value === null || r.value === undefined ? 'null' : short(r.value) };
}

// ログは godot.log を直接読む。セッションが終わったあとも読める。
async function logs(args) {
  const { values } = parse(args, {
    n: { type: 'string', short: 'n', default: '50' }, since: { type: 'string' }, errors: { type: 'boolean' },
  });
  const proj = target(values);
  const file = path.join(sessionDir(proj.id), 'godot.log');
  if (!fs.existsSync(file)) throw new GodraError('NO_SESSION', `${proj.name} のログがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  const buf = fs.readFileSync(file);
  const start = values.since ? Math.min(Number(values.since), buf.length) : 0;
  let lines = buf.subarray(start).toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (values.errors) {
    const out = [];
    let on = false;
    for (const l of lines) {
      if (/^(ERROR|SCRIPT ERROR|WARNING|USER ERROR|USER WARNING)/.test(l)) { on = true; out.push(l); }
      else if (on && /^\s+at:/.test(l)) out.push(l);
      else on = false;
    }
    lines = out;
  }
  const n = Number(values.n);
  const cut = lines.length > n ? lines.slice(-n) : lines;
  const mark = buf.length;
  return { data: { lines: cut, mark }, text: `${cut.join('\n')}${cut.length ? '\n' : ''}# mark=${mark}` };
}

async function stop(args) {
  const { values } = parse(args, { force: { type: 'boolean' } });
  const proj = target(values);
  reapStale(proj.id);
  const s = readSession(proj.id);
  if (!s || !isAlive(s.pid)) {
    throw new GodraError('NO_SESSION', `${proj.name} のセッションがありません`, { exit: EXIT.NO_SESSION, hint: 'godra ps' });
  }
  await stopSession(proj, s, !!values.force);
  return { data: { id: proj.id, stopped: true }, text: `stopped ${blue(proj.id)} ${emerald(proj.name)}` };
}

async function stopSession(proj, s, force) {
  if (!force) {
    try {
      await ctlRequest(s.sock, 'stop', {}, 5000);
    } catch {
      force = true;
    }
  }
  if (force) {
    for (const pid of [s.godotPid, s.pid]) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 既に終わった */ }
    }
  }
  const deadline = Date.now() + 15_000;
  while (isAlive(s.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(s.pid)) throw new GodraError('TIMEOUT', 'セッションが 15 秒以内に終わりませんでした', { exit: EXIT.TIMEOUT, hint: 'godra stop --force' });
  reapStale(proj.id);
}

async function ps(args) {
  parse(args, { all: { type: 'boolean' } });
  const rows = listSessions();
  const text = rows.length
    ? rows.map((s) => `${blue(s.id)} ${emerald(s.name.padEnd(24))} ${s.mode} ${s.status} ${duration(Date.now() - Date.parse(s.startedAt))} ${s.scene ? path.basename(s.scene) : ''}`.trimEnd()).join('\n')
    : '(no sessions)';
  return { data: rows.map(({ id, name, mode, status, startedAt, project, pid, godotPid }) => ({ id, name, mode, status, startedAt, project, pid, godotPid })), text };
}
