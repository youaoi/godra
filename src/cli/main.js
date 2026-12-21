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
  state       ゲームの状態を 1 行で出す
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
    const commands = { start, state, stop, ps };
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

function liveSession(proj) {
  reapStale(proj.id);
  const s = readSession(proj.id);
  if (!s || !isAlive(s.pid)) {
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

async function state(args) {
  const { values } = parse(args, {});
  const proj = target(values);
  const s = liveSession(proj);
  const r = await ctlRequest(s.sock, 'state');
  const scene = r.scene ? path.basename(r.scene) : '(no scene)';
  return {
    data: r,
    text: `${emerald(scene)} f=${r.frames} t=${r.time.toFixed(2)}s ${r.paused ? 'frozen' : 'running'} nodes=${r.nodes}`,
  };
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
