import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { EXIT, GodraError } from '../core/errors.js';
import { findProject } from '../core/project.js';
import { dataHome, packageRoot, sessionDir, stateDir } from '../core/paths.js';
import { isAlive, listSessions, reapStale, readSession, stopSession } from '../core/session.js';
import { ctlRequest } from '../core/ctl.js';
import { amber, blue, duration, emerald } from './format.js';
import { acquire, checkGrace, config as guiConfig, currentLease, extend as extendLease, queueList, release as releaseLease } from '../core/gui.js';
import { parseDuration as parseDur } from '../core/time.js';
import { setting, intOf, SETTINGS } from '../core/config.js';
import { checkScenario } from '../core/gui.js';
import { clean as cleanCmd, doctor as doctorCmd } from './maint.js';
import { compareSnapshots, finishDiff } from '../core/snapdiff.js';

const HELP = `godra — エディタなしで、ワークツリーごとに Godot を動かして操作・観測する CLI

使い方: godra <コマンド> [オプション]

  start [--gui [--scenario <名前>] [--expect 3m] [--grace 1.2] [--wait 30s] [--resolution WxH]] [--scene res://x.tscn] [--data isolated|shared|<dir>] [--fresh] [--seed <dir>]
        [--import auto|always|never] [--godot <path>] [--timeout 60s] [--restart] [-- ゲームへの引数]
  data path | data export <dir> [--force] [--full]   隔離したユーザーデータ（user:// を含む HOME）の場所 / 取り出し。取り出したものは start --seed で入れられる（既定は shader_cache / vulkan / logs を除く軽量版）
  state [nodepath] [--group g] [--fields a,b] [--depth N] [--max N] [--diff <スナップショット名> [--ignore <グロブ>]... [--only-props a,b] [--fail-on-diff]]
  find <pattern> [--type T] [--max N]
  exec '<式>' | -f file.gd | -        実行中のゲームで GDScript を実行する
  logs [-n 50] [--since <mark>] [--errors] [-f] [--all | --max-bytes N]
  shot [-o path [--mkdir]] [--max-width 960] [--node path]     （--gui のセッションのみ）
  gui ls | gui extend <時間>        GUI の貸出状況 / 延長
  freeze | thaw                      時間の凍結と再開（start --frozen で最初から凍結）
  step [N] [--ms M] [--until '<式>' --max-ms M] [--report '<式>']...
  input key <Key> | action <name> | click x,y（画面座標。--space window でウィンドウのピクセル） | click_node <nodepath>（Control の中心を押す） | text "<str>" | seq <file|->
        [--at 3f] [--hold 2f|200ms] [--button N] [--then-step N]
  stop [--force] [--all]
  ps          起動中のセッションの一覧
  doctor      Godot・状態ディレクトリ・残骸の確認（問題があれば exit 1）
  clean [--all]   止まったセッションの残骸を journal から元に戻す（--all でログも消す）
  config      設定の一覧（安全側の既定と、外し方）。優先順位: フラグ > 環境変数 > config.json > 既定
  mcp         stdio の MCP サーバとして動く（各コマンドを tool として公開）。exec 系は既定で無効（GODRA_MCP_ALLOW_EXEC=1 で有効）

start の追加: [--allow-exec] [--no-steal | --steal] [--merge-override | --no-merge-override] 既存の override.cfg を退避して追記し、終わったら戻す／[--ttl 30m] 操作が無ければ自動で止める（0 で無効）

共通: --json（1 行の JSON）、-s <id|名前>（別のワークツリーを指す）
`;

// HELP から、そのコマンドの行（と続きの行）だけを取り出す
let helpText = HELP;

function commandHelp(cmd) {
  const lines = helpText.split('\n');
  const out = [];
  let on = false;
  for (const l of lines) {
    if (new RegExp(`^  ${cmd}( |$)`).test(l)) { on = true; out.push(l); continue; }
    if (on && /^ {8}\S/.test(l)) { out.push(l); continue; }
    on = false;
  }
  if (cmd === 'start') out.push('', ...lines.filter((l) => l.startsWith('start の追加')));
  out.push('', ...lines.filter((l) => l.startsWith('共通:')));
  return `${out.join('\n')}\n`;
}

// src/cli/cmd/*.js の拡張コマンド。各ファイルは export const commands = { 名前: async (args) => ({ data, text }) } と、
// export const help = ['  名前 …  説明', …]（HELP の書式、続きの行は 8 文字インデント）を出す
async function loadExtra() {
  const dir = fileURLToPath(new URL('./cmd/', import.meta.url));
  const commands = {};
  const help = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort(); } catch { /* 無い */ }
  for (const f of files) {
    const m = await import(pathToFileURL(path.join(dir, f)).href);
    Object.assign(commands, m.commands ?? {});
    help.push(...(m.help ?? []));
  }
  return { commands, help };
}

export async function main(argv) {
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv; // -- の後ろはゲームへの引数
  const wantJson = own.includes('--json') || process.env.GODRA_FORMAT === 'json';
  try {
    if (argv[0] === '__supervise') {
      const { supervise } = await import('../supervisor/main.js');
      await supervise(argv[1]);
      return;
    }
    const [cmd, ...rest] = argv;
    const extra = await loadExtra();
    if (extra.help.length) helpText = HELP.replace('\nstart の追加', `${extra.help.join('\n')}\n\nstart の追加`);
    const commands = { ...extra.commands, start, data, state, find, exec, logs, freeze, thaw, step, input, shot, gui, stop, ps, doctor, clean, mcp, config };
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
      process.stdout.write(helpText);
      return;
    }
    if (commands[cmd] && rest.slice(0, rest.indexOf('--') < 0 ? rest.length : rest.indexOf('--')).some((a) => a === '--help' || a === '-h')) {
      process.stdout.write(commandHelp(cmd));
      return;
    }
    if (cmd === '--version' || cmd === '-v') {
      process.stdout.write(`${JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version}\n`);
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

const parseDuration = (s, flag) => parseDur(s, flag);

// -s が無ければ cwd から、あれば id か名前で起動中のセッションを探す
function target(values) {
  if (!values.session) return findProject();
  const live = listSessions().filter((s) => s.id === values.session || s.name === values.session);
  if (live.length === 0 && /^[0-9a-f]{8}$/.test(values.session) && fs.existsSync(sessionDir(values.session))) {
    // 止まったセッション。last-exit.json があれば、その理由を知らせられる
    return { id: values.session, name: values.session, dir: '' };
  }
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

// --wait は値を省略できる（省略時は 10 秒）。parseArgs は省略可能な値を持てないので、先に補う。
function fillWait(args) {
  const end = args.includes('--') ? args.indexOf('--') : args.length; // -- の後ろ（ゲームへの引数）は触らない
  const out = [];
  for (let i = 0; i < end; i++) {
    out.push(args[i]);
    if (args[i] === '--wait' && (i + 1 >= end || args[i + 1].startsWith('-'))) out.push('10s');
  }
  return [...out, ...args.slice(end)];
}

async function start(args) {
  args = fillWait(args);
  const sep = args.indexOf('--');
  const userArgs = sep >= 0 ? args.slice(sep + 1) : [];
  const { values } = parse(sep >= 0 ? args.slice(0, sep) : args, {
    scene: { type: 'string' },
    data: { type: 'string' },
    seed: { type: 'string' },
    fresh: { type: 'boolean' },
    import: { type: 'string', default: 'auto' },
    godot: { type: 'string' },
    timeout: { type: 'string', default: '60s' },
    restart: { type: 'boolean' },
    gui: { type: 'boolean' },
    'hang-after': { type: 'string' },
    'no-exec': { type: 'boolean' },
    'allow-exec': { type: 'boolean' },
    'no-steal': { type: 'boolean' },
    steal: { type: 'boolean' },
    frozen: { type: 'boolean' },
    realtime: { type: 'boolean' },
    scenario: { type: 'string' },
    expect: { type: 'string' },
    grace: { type: 'string' },
    wait: { type: 'string' },
    resolution: { type: 'string' },
    'merge-override': { type: 'boolean' },
    'no-merge-override': { type: 'boolean' },
    ttl: { type: 'string' },
  });
  values.data ??= setting('data');
  values['hang-after'] ??= setting('hangAfter');
  values.ttl ??= setting('ttl');
  if (!values['no-merge-override']) values['merge-override'] ||= setting('mergeOverride');
  // 既定を --no-exec にする設定（GODRA_NO_EXEC / config.json）を、--allow-exec で、その起動だけ外せる
  values['no-exec'] = values['allow-exec'] ? false : values['no-exec'] || setting('exec.disable');
  checkScenario(values.scenario);
  if (values.resolution !== undefined && !/^[1-9]\d{1,4}x[1-9]\d{1,4}$/.test(values.resolution)) {
    throw new GodraError('USAGE', `--resolution は 幅x高さ で指定してください（例: 960x540）`, { exit: EXIT.USAGE });
  }
  if (values.data !== undefined && values.data.trim() === '') throw new GodraError('USAGE', '--data が空です', { exit: EXIT.USAGE, hint: 'isolated | shared | <フォルダ>' });
  if (values.seed !== undefined) {
    if (values.data !== undefined && values.data !== 'isolated') {
      throw new GodraError('USAGE', '--seed は --data isolated（既定）でだけ使えます', { exit: EXIT.USAGE, hint: '--data shared や --data <dir> は、あなたの実データに触れるので、seed で上書きしません' });
    }
    let st;
    try { st = fs.statSync(values.seed); } catch { st = null; }
    if (!st || !st.isDirectory()) throw new GodraError('USAGE', `--seed がフォルダではありません: ${values.seed}`, { exit: EXIT.USAGE, hint: 'godra data export <dir> で作ったフォルダを指定します' });
    values.seed = fs.realpathSync(values.seed);
    values.data = 'isolated';
  }
  // 設定で有効にしたものを、その起動だけ外すためのフラグ
  if (values['no-merge-override']) values['merge-override'] = false;
  if (values.scene !== undefined && !/^(res:\/\/)?[^-\0\n\r][^\0\n\r]*\.(tscn|scn)$/.test(values.scene)) {
    throw new GodraError('USAGE', `--scene が読めません: ${JSON.stringify(values.scene)}`, { exit: EXIT.USAGE, hint: 'res://main.tscn のように、.tscn / .scn のパスを指定します（- で始まる値は Godot のオプションと混ざるので使えません。パスに空白があっても構いません）' });
  }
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

  let lease = null;
  if (values.gui) {
    const grace = checkGrace(values.grace !== undefined ? Number(values.grace) : guiConfig().grace);
    lease = await acquire({
      proj, scenario: values.scenario, grace, noSteal: !!values['no-steal'] || (setting('gui.noSteal') && !values.steal),
      expectMs: values.expect ? parseDur(values.expect, '--expect') : undefined,
      waitMs: values.wait === undefined ? 0 : parseDur(values.wait, '--wait'),
    });
  }
  try {
    return await spawnAndWait(proj, values, userArgs, lease);
  } catch (e) {
    if (lease) releaseLease(proj.id);
    throw e;
  }
}

async function spawnAndWait(proj, values, userArgs, lease) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const sdir = sessionDir(proj.id);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const params = {
    id: proj.id, name: proj.name, projectDir: proj.dir, nonce, scene: values.scene, userArgs,
    data: values.data, seed: values.seed, fresh: !!values.fresh, importMode: values.import, godot: values.godot,
    timeoutMs: parseDuration(values.timeout, '--timeout'),
    hangAfterMs: values['hang-after'] === '0' ? 0 : parseDuration(values['hang-after'], '--hang-after'),
    noExec: !!values['no-exec'],
    frozen: !!values.frozen,
    realtime: !!values.realtime,
    gui: !!values.gui,
    resolution: values.resolution,
    mergeOverride: !!values['merge-override'],
    ttlMs: values.ttl === '0' ? 0 : parseDur(values.ttl, '--ttl'),
  };
  // ps に見えないよう、パラメータは 0600 のファイルで渡す（supervisor が読んですぐ消す）
  const paramFile = path.join(sdir, `start-${nonce}.json`);
  fs.writeFileSync(paramFile, JSON.stringify(params), { mode: 0o600 });
  const log = fs.openSync(path.join(sdir, 'supervisor.log'), 'a', 0o600);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../bin/godra.js', import.meta.url)), '__supervise', paramFile], {
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.closeSync(log);

  const resultFile = path.join(sdir, `result-${nonce}.json`);
  const cleanParams = () => fs.rmSync(paramFile, { force: true }); // supervisor が読む前に失敗したときの掃除
  // import の時間も含めて待つ（import は最大 5 分）
  const deadline = Date.now() + params.timeoutMs + 300_000;
  for (;;) {
    if (fs.existsSync(resultFile)) break;
    if (!isAlive(child.pid) && !fs.existsSync(resultFile)) {
      await new Promise((r) => setTimeout(r, 200));
      if (fs.existsSync(resultFile)) break;
      cleanParams();
      throw new GodraError('DEAD', 'supervisor が結果を残さずに終了しました', { exit: EXIT.DEAD, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    }
    if (Date.now() > deadline) { cleanParams(); throw new GodraError('TIMEOUT', '起動の結果を待ちきれませんでした', { exit: EXIT.TIMEOUT }); }
    await new Promise((r) => setTimeout(r, 100));
  }
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  fs.rmSync(resultFile, { force: true });
  if (!result.ok) throw new GodraError(result.error.code, result.error.message, { exit: result.error.exit ?? EXIT.GAME, hint: result.error.hint });
  const s = result.session;
  return {
    data: { id: s.id, name: s.name, mode: s.mode, pid: s.godotPid, scene: s.scene, ...(lease ? { lease: { scenario: lease.scenario, expectedMs: lease.expectedMs, stealableAt: lease.stealableAt } } : {}) },
    text: `started ${blue(s.id)} ${emerald(s.name)} ${s.mode} pid=${s.godotPid}${s.scene ? ` ${s.scene}` : ''}${lease ? `\ngui lease: 想定 ${duration(lease.expectedMs)}、奪えるのは ${duration(lease.stealableAt - lease.startedAt)} 以降${lease.scenario ? `（${lease.scenario}）` : ''}` : ''}`,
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

// godra data path | export <dir> : このワークツリーの隔離したユーザーデータ（HOME）を扱う
async function data(args) {
  const { values, positionals } = parse(args, { force: { type: 'boolean' }, full: { type: 'boolean' } }, true);
  const [sub, dest] = positionals;
  const proj = target(values);
  const home = dataHome(proj.id);
  if (sub === 'path') return { data: { path: home }, text: home };
  if (sub !== 'export' || !dest) throw new GodraError('USAGE', 'godra data path | godra data export <dir> [--force]', { exit: EXIT.USAGE });
  if (!fs.existsSync(home)) throw new GodraError('NO_DATA', 'このワークツリーの隔離データがまだありません', { exit: EXIT.NO_SESSION, hint: '一度 godra start してください（--data shared / <dir> のデータは対象外です）' });
  const out = path.resolve(dest);
  if (fs.existsSync(out)) {
    if (!values.force && fs.readdirSync(out).length > 0) throw new GodraError('EXISTS', `出力先が空ではありません: ${out}`, { exit: EXIT.CONFLICT, hint: '--force で上書きします（中身は消えます）' });
    fs.rmSync(out, { recursive: true, force: true });
  }
  // 既定は軽量版: 作り直せるキャッシュとログ（shader_cache / vulkan / logs）を除く。--full で全部入れる
  const SLIM_SKIP = new Set(['shader_cache', 'vulkan', 'logs']);
  fs.cpSync(home, out, { recursive: true, filter: (src) => !fs.lstatSync(src).isSymbolicLink() && (values.full || !SLIM_SKIP.has(path.basename(src))) });
  const live = readSession(proj.id);
  const note = live && isAlive(live.pid) ? '（起動中のため、書き込み途中のファイルが含まれる可能性があります。止めてから取り出すと確実です）' : '';
  return { data: { path: out }, text: `exported ${out}${values.full ? ' (full)' : ' (キャッシュとログは除外。--full で全部)'}${note ? ` ${note}` : ''}` };
}

async function state(args) {
  const { values, positionals } = parse(args, {
    group: { type: 'string' }, fields: { type: 'string' }, depth: { type: 'string', default: '1' },
    max: { type: 'string', default: '40' }, timeout: { type: 'string', default: '10s' },
    diff: { type: 'string' }, ignore: { type: 'string', multiple: true }, 'only-props': { type: 'string' }, 'fail-on-diff': { type: 'boolean' }, limit: { type: 'string', default: '100' },
  }, true);
  const proj = target(values);
  const s = liveSession(proj);
  if (values.diff !== undefined) {
    // 保存したスナップショットと、いまの状態の差分（範囲と深さは、明示しなければスナップショットに合わせる）
    const given = args.filter((a) => a.startsWith('--depth') || a.startsWith('--max') || a.startsWith('--fields'));
    const r = await compareSnapshots({
      id: proj.id, a: values.diff, b: 'current', getSock: () => s.sock, ignore: values.ignore ?? [],
      onlyProps: values['only-props'] ? values['only-props'].split(',').map((x) => x.trim()).filter(Boolean) : [],
      cur: {
        path: positionals[0] === '/' ? '/root' : positionals[0],
        depth: given.some((a) => a.startsWith('--depth')) ? intOf(values.depth, '--depth', { min: 0, max: 128 }) : undefined,
        max: given.some((a) => a.startsWith('--max')) ? intOf(values.max, '--max', { min: 1, max: 100_000 }) : undefined,
        fields: values.fields ? values.fields.split(',') : undefined,
        timeoutMs: parseDuration(values.timeout, '--timeout'),
      },
    });
    return finishDiff(r, values);
  }
  const r = await ctlRequest(s.sock, 'state', {
    path: positionals[0] === '/' ? '/root' : positionals[0], group: values.group, fields: values.fields ? values.fields.split(',') : [],
    depth: intOf(values.depth, '--depth', { min: 0, max: 64 }), max: intOf(values.max, '--max', { min: 1, max: 10000 }), timeoutMs: parseDuration(values.timeout, '--timeout'),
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
    pattern: positionals[0] ?? '', type: values.type ?? '', max: intOf(values.max, '--max', { min: 1, max: 10000 }), timeoutMs: parseDuration(values.timeout, '--timeout'),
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

// "3f"・"200ms"・"1s"・数字だけ（フレーム）→ {f} か {ms}
function parseWhen(s, flag, plainIsFrames = true) {
  const m = /^(\d+(?:\.\d+)?)(f|ms|s|m)?$/.exec(String(s));
  if (!m) throw new GodraError('USAGE', `${flag} の値が読めません: ${s}`, { exit: EXIT.USAGE, hint: '例: 3f, 200ms, 1s' });
  const unit = m[2] ?? (plainIsFrames ? 'f' : 'ms');
  if (unit === 'f') return { f: Math.round(Number(m[1])) };
  return { ms: Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[unit]) };
}

async function simple(cmd, args, fmt) {
  const { values } = parse(args, { timeout: { type: 'string', default: '10s' } });
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, cmd, { timeoutMs: ms }, ms + 5000);
  return { data: r, text: fmt(r) };
}
const freeze = (args) => simple('freeze', args, () => 'frozen');
const thaw = (args) => simple('thaw', args, () => 'running');

async function step(args) {
  const { values, positionals } = parse(args, {
    ms: { type: 'string' }, until: { type: 'string' }, 'max-ms': { type: 'string', default: '10s' },
    report: { type: 'string', multiple: true }, timeout: { type: 'string', default: '20s' },
  }, true);
  const s = liveSession(target(values));
  const payload = { n: values.ms ? parseWhen(values.ms, '--ms', false) : parseWhen(positionals[0] ?? '1', 'N'), reports: values.report ?? [] };
  if (values.until) { payload.until = values.until; payload.max = parseWhen(values['max-ms'], '--max-ms', false); }
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'step', { ...payload, timeoutMs: ms }, ms + 5000);
  if (r.met === false) {
    throw new GodraError('TIMEOUT', `--until が ${values['max-ms']} 以内に満たされませんでした（+${r.frames}f 進みました。t=${r.time.toFixed(2)}s）`, { exit: EXIT.TIMEOUT, hint: '条件か --max-ms を見直してください' });
  }
  return { data: r, text: stepText(r) };
}

function stepText(r) {
  let line = `+${r.frames}f t=${r.time.toFixed(2)}s`;
  if (r.met !== undefined) line += ` met=${r.met}`;
  const reps = r.reports.map((x) => `${x.expr}: ${short(x.before)}→${short(x.after)}`);
  return reps.length ? `${line}\n${reps.map((x) => `report: ${x}`).join('\n')}` : line;
}

async function input(args) {
  const { values, positionals } = parse(args, {
    at: { type: 'string' }, hold: { type: 'string' }, button: { type: 'string', default: '1' },
    'then-step': { type: 'string' }, timeout: { type: 'string', default: '20s' }, space: { type: 'string', default: 'viewport' },
  }, true);
  if (!['viewport', 'window'].includes(values.space)) throw new GodraError('USAGE', '--space は viewport | window', { exit: EXIT.USAGE, hint: 'viewport（既定）は godra state の座標。window は、ウィンドウのピクセル座標をそのまま使う' });
  const [kind, ...rest] = positionals;
  const when = { ...(values.at ? { at: parseWhen(values.at, '--at') } : {}), ...(values.hold ? { hold: parseWhen(values.hold, '--hold') } : {}) };
  let events;
  if (kind === 'key') events = [{ kind, key: rest[0], ...when }];
  else if (kind === 'action') events = [{ kind, action: rest[0], ...when }];
  else if (kind === 'text') events = [{ kind, text: rest.join(' '), ...when }];
  else if (kind === 'click_node') {
    if (!rest[0] || !rest[0].startsWith('/')) throw new GodraError('USAGE', 'click_node はノードのパスで指定してください（例: click_node /root/Main/PlayButton）', { exit: EXIT.USAGE, hint: 'godra find <pattern> で探せます' });
    events = [{ kind, path: rest[0], button: intOf(values.button, '--button', { min: 1, max: 9 }), ...when }];
  } else if (kind === 'click') {
    const parts = (rest[0] ?? '').split(',');
    const [x, y] = parts.map((v) => (v.trim() === '' ? NaN : Number(v)));
    if (parts.length !== 2 || !Number.isFinite(x) || !Number.isFinite(y)) throw new GodraError('USAGE', 'click は x,y で指定してください（例: click 120,80）', { exit: EXIT.USAGE });
    events = [{ kind, x, y, space: values.space, button: intOf(values.button, '--button', { min: 1, max: 9 }), ...when }];
  } else if (kind === 'seq') {
    const file = rest[0];
    let body;
    try { body = JSON.parse(file === '-' || !file ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8')); } catch (e) {
      throw new GodraError('USAGE', `seq の JSON を読めません（${e.message}）`, { exit: EXIT.USAGE });
    }
    if (!Array.isArray(body) || body.some((e) => typeof e !== 'object' || e === null || Array.isArray(e) || !['key', 'action', 'click', 'click_node', 'text'].includes(e.kind))) {
      throw new GodraError('USAGE', 'seq は { kind: key|action|click|click_node|text, … } の配列です', { exit: EXIT.USAGE });
    }
    for (const e of body) {
      for (const k of ['at', 'hold']) {
        const v = e[k];
        if (v === undefined) continue;
        const ok = typeof v === 'string' || typeof v === 'number' || (typeof v === 'object' && v !== null && (Number.isFinite(v.f) || Number.isFinite(v.ms)));
        if (!ok) throw new GodraError('USAGE', `seq の ${k} は "3f" / "200ms" / 数値 / { f } / { ms } のどれかです`, { exit: EXIT.USAGE });
      }
      if (e.button !== undefined) intOf(e.button, 'button', { min: 1, max: 9 });
      if (e.space !== undefined && !['viewport', 'window'].includes(e.space)) throw new GodraError('USAGE', 'seq の space は viewport | window です', { exit: EXIT.USAGE });
    }
    events = body.map((e) => ({ ...e, ...(e.at !== undefined ? { at: typeof e.at === 'object' ? e.at : parseWhen(e.at, 'at') } : {}), ...(e.hold !== undefined ? { hold: typeof e.hold === 'object' ? e.hold : parseWhen(e.hold, 'hold') } : {}) }));
  } else {
    throw new GodraError('USAGE', 'input は key | action | click | click_node | text | seq のどれかです', { exit: EXIT.USAGE, hint: 'godra --help' });
  }
  if (events.some((e) => (e.kind === 'key' && !e.key) || (e.kind === 'action' && !e.action))) {
    throw new GodraError('USAGE', '入力の対象（キー名・アクション名）がありません', { exit: EXIT.USAGE });
  }
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const q = await ctlRequest(s.sock, 'input', { events, timeoutMs: ms }, ms + 5000);
  if (!values['then-step']) {
    return { data: q, text: [q.frozen ? `queued ${q.queued} ev (use step)` : `queued ${q.queued} ev`, ...(q.warnings ?? []).map((w) => `warning: ${w}`)].join('\n') };
  }
  const r = await ctlRequest(s.sock, 'step', { n: parseWhen(values['then-step'], '--then-step'), reports: [], timeoutMs: ms }, ms + 5000);
  return { data: { ...q, step: r }, text: [`queued ${q.queued} ev`, ...(q.warnings ?? []).map((w) => `warning: ${w}`), stepText(r)].join('\n') };
}

async function shot(args) {
  const { values } = parse(args, { o: { type: 'string', short: 'o' }, mkdir: { type: 'boolean' }, 'no-mkdir': { type: 'boolean' }, 'max-width': { type: 'string' }, node: { type: 'string' }, timeout: { type: 'string', default: '15s' } });
  const proj = target(values);
  const s = liveSession(proj);
  const out = path.resolve(values.o ?? path.join(sessionDir(proj.id), 'shots', `${new Date().toISOString().replace(/[:.]/g, '-')}.png`));
  if (values.o && !(values.mkdir || (setting('shot.mkdir') && !values['no-mkdir']))) {
    if (!fs.existsSync(path.dirname(out))) throw new GodraError('USAGE', `${path.dirname(out)} がありません`, { exit: EXIT.USAGE, hint: '--mkdir（または GODRA_SHOT_MKDIR=1）で作れます' });
  } else {
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  }
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'shot', { path: out, maxWidth: values['max-width'] ? intOf(values['max-width'], '--max-width', { min: 1, max: 16384 }) : 0, node: values.node, timeoutMs: ms }, ms + 5000);
  return { data: r, text: r.path };
}

async function gui(args) {
  // --json や -s が前にあっても、サブコマンド（ls / extend）を取り出せるように読む
  const first = parse(args, {}, true);
  const sub = first.positionals[0];
  const rest = args.filter((a, i) => !(a === sub && i === args.indexOf(sub)));
  if (sub === 'ls') {
    const l = currentLease();
    const q = queueList();
    const lines = [];
    if (!l) lines.push('(GUI は空いています)');
    else {
      const elapsed = Date.now() - l.startedAt;
      lines.push(`${emerald(l.name)} ${l.scenario ? `'${l.scenario}'` : '(シナリオ名なし)'} 経過 ${duration(elapsed)}／想定 ${duration(l.expectedMs)}／奪えるのは ${duration(l.stealableAt - l.startedAt)} 以降（${l.stealableAt > Date.now() ? `あと ${duration(l.stealableAt - Date.now())}` : amber('奪える')}）`);
    }
    for (const w of q) lines.push(`待ち: ${w.name}（${duration(Date.now() - w.since)}）`);
    return { data: { lease: l, queue: q }, text: lines.join('\n') };
  }
  if (sub === 'extend') {
    const { values, positionals } = parse(rest, {}, true);
    if (!positionals[0]) throw new GodraError('USAGE', 'gui extend <時間>', { exit: EXIT.USAGE });
    const proj = target(values);
    const l = extendLease(proj.id, parseDur(positionals[0], '時間'));
    return { data: l, text: `想定 ${duration(l.expectedMs)}、奪えるのは ${duration(l.stealableAt - l.startedAt)} 以降` };
  }
  throw new GodraError('USAGE', 'gui は ls | extend <時間> です', { exit: EXIT.USAGE });
}

// ログは godot.log を直接読む。セッションが終わったあとも読める。
function readFrom(file, start) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const from = Math.min(start, size);
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    return { buf, size };
  } finally {
    fs.closeSync(fd);
  }
}

// エラー行（と、その直後の at: 行）だけを取り出す。状態を持つので、-f で読む塊をまたいでも続きが拾える。
const errorFilter = () => {
  let on = false;
  return (lines) => {
    const out = [];
    for (const l of lines) {
      if (/^(ERROR|SCRIPT ERROR|WARNING|USER ERROR|USER WARNING)/.test(l)) { on = true; out.push(l); }
      else if (on && /^\s+at:/.test(l)) out.push(l);
      else on = false;
    }
    return out;
  };
};

async function logs(args) {
  const { values } = parse(args, {
    n: { type: 'string', short: 'n', default: '50' }, since: { type: 'string' }, errors: { type: 'boolean' }, follow: { type: 'boolean', short: 'f' },
    all: { type: 'boolean' }, 'max-bytes': { type: 'string' },
  });
  const proj = target(values);
  const file = path.join(sessionDir(proj.id), 'godot.log');
  if (!fs.existsSync(file)) throw new GodraError('NO_SESSION', `${proj.name} のログがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  const n = intOf(values.n, '-n', { min: 0 });
  const window = values.all ? Infinity : intOf(values['max-bytes'] ?? setting('logs.window'), '--max-bytes', { min: 1 });
  const size0 = fs.statSync(file).size;
  // --since があっても、読む量は window までに抑える（古い所は切り捨て。全部読むには --all）
  const since = values.since !== undefined ? intOf(values.since, '--since', { min: 0 }) : 0;
  const start = Math.max(since, Number.isFinite(window) ? size0 - window : 0, 0);
  const { buf, size } = readFrom(file, start);
  let lines = buf.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const filter = errorFilter();
  // 末尾の窓の途中から読み始めたときは、先頭の行が欠けている（文字の途中かもしれない）ので捨てる
  if (start > 0 && values.since === undefined && lines.length > 1) lines.shift();
  if (values.errors) lines = filter(lines);
  const cut = n === 0 ? [] : lines.length > n ? lines.slice(-n) : lines;
  if (!values.follow) return { data: { lines: cut, mark: size }, text: `${cut.join('\n')}${cut.length ? '\n' : ''}# mark=${size}` };

  if (process.argv.includes('--json') || process.env.GODRA_FORMAT === 'json') throw new GodraError('USAGE', '-f は --json と一緒に使えません', { exit: EXIT.USAGE });
  if (cut.length) process.stdout.write(`${cut.join('\n')}\n`);
  let mark = size;
  let carry = '';
  let decoder = new StringDecoder('utf8'); // 文字の途中で切れても壊さない
  const emit = (text) => {
    carry += text;
    const parts = carry.split('\n');
    carry = parts.pop();
    const out = values.errors ? filter(parts) : parts;
    if (out.length) process.stdout.write(`${out.join('\n')}\n`);
  };
  for (;;) {
    await new Promise((r) => setTimeout(r, 200));
    let r;
    try { r = readFrom(file, mark); } catch { break; }
    if (r.size < mark) { mark = 0; carry = ''; decoder = new StringDecoder('utf8'); continue; } // --restart などで作り直された
    mark += r.buf.length;
    emit(decoder.write(r.buf));
    const live = readSession(proj.id);
    if (r.buf.length === 0 && !(live && isAlive(live.pid))) break; // セッションが終わり、読み切った
  }
  emit(decoder.end());
  if (carry) process.stdout.write(`${values.errors ? '' : carry}\n`);
  return {};
}

async function doctor(args) {
  parse(args, {});
  const r = doctorCmd();
  if (!r.ok) {
    process.stdout.write(`${r.text}\n`);
    throw new GodraError('DOCTOR_FAILED', '問題が見つかりました', { exit: EXIT.GAME });
  }
  return r;
}

async function clean(args) {
  const { values } = parse(args, { all: { type: 'boolean' } });
  return cleanCmd({ all: !!values.all });
}

async function config(args) {
  parse(args, {});
  const rows = Object.entries(SETTINGS).map(([key, d]) => ({ key, env: d.env, value: setting(key), default: d.default, doc: d.doc }));
  return {
    data: rows,
    text: `${rows.map((r) => `${r.key.padEnd(22)} ${String(r.value).padEnd(10)} ${r.value === r.default ? '(既定)' : amber('(変更済み)')}  ${r.env}\n    ${r.doc}`).join('\n')}\n\n優先順位: フラグ > 環境変数 > ${path.join(stateDir(), 'config.json')} > 既定値`,
  };
}

async function mcp(args) {
  parse(args, {});
  const { serve } = await import('../mcp/server.js');
  await serve();
  return {};
}

async function stop(args) {
  const { values } = parse(args, { force: { type: 'boolean' }, all: { type: 'boolean' } });
  if (values.all) {
    const rows = listSessions();
    for (const s of rows) await stopSession({ id: s.id, name: s.name, dir: s.project }, s, !!values.force);
    return { data: { stopped: rows.map((s) => s.id) }, text: rows.length ? `stopped ${rows.map((s) => s.id).join(' ')}` : '(no sessions)' };
  }
  const proj = target(values);
  reapStale(proj.id);
  const s = readSession(proj.id);
  if (!s || !isAlive(s.pid)) {
    throw new GodraError('NO_SESSION', `${proj.name} のセッションがありません`, { exit: EXIT.NO_SESSION, hint: 'godra ps' });
  }
  await stopSession(proj, s, !!values.force);
  return { data: { id: proj.id, stopped: true }, text: `stopped ${blue(proj.id)} ${emerald(proj.name)}` };
}

async function ps(args) {
  parse(args, { all: { type: 'boolean' } });
  const rows = listSessions();
  const text = rows.length
    ? rows.map((s) => `${blue(s.id)} ${emerald(s.name.padEnd(24))} ${s.mode} ${s.status} ${duration(Date.now() - Date.parse(s.startedAt))} ${s.scene ? path.basename(s.scene) : ''}`.trimEnd()).join('\n')
    : '(no sessions)';
  return { data: rows.map(({ id, name, mode, status, startedAt, project, pid, godotPid }) => ({ id, name, mode, status, startedAt, project, pid, godotPid })), text };
}

// 拡張コマンド（src/cli/cmd/*.js）が使う共通の道具
export { parse, target, liveSession, parseDuration, parseWhen, short, clip, stepText, fillWait };
