// デバッグ 2・運用: profile / leaks / hang-check / log-query / node / bundle / prune。説明は docs/features/ops2.md。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parse, target, liveSession, parseDuration, short } from '../main.js';
import { amber, blue, emerald } from '../format.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { ctlRequest } from '../../core/ctl.js';
import { packageRoot, sessionDir } from '../../core/paths.js';
import { findGodot } from '../../core/godot.js';
import { findProject } from '../../core/project.js';
import { isAlive, readSession, reapStale } from '../../core/session.js';
import { intOf } from '../../core/config.js';
import { collectorMain, profileDir, readJson, writeAtomic, writeWrapper } from '../../core/ops2-profile.js';
import { analyzeWatch, exitLeaks } from '../../core/ops2-leaks.js';
import { lockSuspects, nativeStack, parseSample, procStat, readTail } from '../../core/ops2-hang.js';
import { RANK, entryText, filterEntries, loadEntries, parseRange } from '../../core/ops2-logs.js';
import { collect } from '../../core/ops2-bundle.js';
import { zip } from '../../core/ops2-zip.js';
import { prune } from '../../core/ops2-prune.js';

export const help = [
  '  profile launch [start の引数…] | start | stop | run <時間> | report [--top 20] [--sort self|total|calls]',
  '        フレーム・物理・描画の統計。関数ごとの時間は profile launch で起動したときだけ取れる',
  '  leaks [--watch 30s [--interval 500ms]] [--log] [--fail]   孤立ノード・オブジェクト数の増減。--watch は増え続けるクラス。止めたあとは終了時の警告',
  '  hang-check [--no-sample]   停止（SIGSTOP）・メインスレッドの固まり・ロック待ちを調べる。ゲームには何も送らない（異常なら exit 1）',
  '  log-query [--level info|warn|error] [--grep <正規表現>] [--since 5m|<ISO 日時>] [--frame A..B] [-n 100]',
  '        フレーム番号・レベル・発生元つきのログ',
  '  node add <親のパス> <クラス> [--name N] [--set k=v]... | node rm <パス> [--force] | node set <パス> k=v...',
  '        ノードを足す・消す・値を変える（--no-exec でも使える。script やリソースは変えられない）',
  '  bundle -o bug.zip [--include-userdata] [--no-shot] [--show-secrets] [--force]',
  '        バグ報告に添付する 1 ファイル（打った文字と user:// は既定で入れない。key / token / password などの値は伏せる）',
  '  prune [--dry-run] [--days N] [--snapshot-days N]   止まったセッションの古いログ・画像・スナップショットを消す（自動で消すには GODRA_AUTO_CLEAN=1。start の後に 1 日 1 回動く）',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ask = (s, cmd, args = {}, ms = 10_000) => ctlRequest(s.sock, cmd, { ...args, timeoutMs: ms }, ms + 5000);
const liveOrNull = (id) => { reapStale(id); const s = readSession(id); return s && isAlive(s.pid) ? s : null; };

// ------------------------------------------------------------ profile

const files = (id) => {
  const dir = profileDir(id);
  return { dir, collector: path.join(dir, 'collector.json'), state: path.join(dir, 'state.json'), control: path.join(dir, 'control.json'), result: path.join(dir, 'result.json'), report: path.join(dir, 'report.json') };
};
const attached = (p) => {
  const c = readJson(p.collector);
  return !!(c?.pid && isAlive(c.pid) && readJson(p.state)?.connected);
};

const runGodra = (argv) => new Promise((resolve) => {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [path.join(packageRoot(), 'bin', 'godra.js'), ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => resolve({ code: 1, out, err: e.message }));
  child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
});

async function launch(args) {
  const sep = args.indexOf('--');
  const own = sep >= 0 ? args.slice(0, sep) : args;
  const rest = [];
  let godot;
  for (let i = 0; i < own.length; i++) {
    if (own[i] === '--godot') godot = own[++i];
    else if (own[i].startsWith('--godot=')) godot = own[i].slice(8);
    else if (own[i] !== '--json') rest.push(own[i]);
  }
  const proj = findProject();
  if (liveOrNull(proj.id) && !rest.includes('--restart')) {
    throw new GodraError('ALREADY_RUNNING', `${proj.name} は既に起動しています`, { exit: EXIT.CONFLICT, hint: 'godra profile launch --restart（動いているゲームには、あとからデバッガを付けられません）' });
  }
  const real = findGodot(godot);
  if (liveOrNull(proj.id)) await runGodra(['stop', '-s', proj.id]);
  const p = files(proj.id);
  const old = readJson(p.collector);
  if (old?.pid && isAlive(old.pid)) { try { process.kill(old.pid, 'SIGTERM'); } catch { /* 終わった */ } }
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  for (const f of [p.collector, p.state, p.control, p.result, p.report]) fs.rmSync(f, { force: true });
  const collector = spawn(process.execPath, [path.join(packageRoot(), 'bin', 'godra.js'), 'profile', '__collect', p.dir], { detached: true, stdio: 'ignore' });
  collector.unref();
  const deadline = Date.now() + 10_000;
  while (!readJson(p.collector)) {
    if (Date.now() > deadline) throw new GodraError('TIMEOUT', 'プロファイルの受け側が起動しませんでした', { exit: EXIT.TIMEOUT });
    await sleep(50);
  }
  const wrapper = writeWrapper(p.dir, { godot: real, port: readJson(p.collector).port });
  const r = await runGodra(['start', ...rest, '--godot', wrapper, '--json', ...(sep >= 0 ? args.slice(sep) : [])]);
  if (r.code !== 0) {
    try { process.kill(collector.pid, 'SIGTERM'); } catch { /* 終わった */ }
    let e = null;
    try { e = JSON.parse(r.err.split('\n').pop()).error; } catch { /* そのまま */ }
    throw new GodraError(e?.code ?? 'ERROR', e?.message ?? (r.err || r.out), { exit: r.code, hint: e?.hint });
  }
  const data = { ...JSON.parse(r.out).result, functions: true };
  return { data, text: `started ${blue(data.id)} ${emerald(data.name)}（関数の計測ができます。godra profile start）` };
}

async function command(p, enable) {
  const seq = Date.now();
  writeAtomic(p.control, JSON.stringify({ seq, enable }));
  const file = enable ? p.state : p.result;
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await sleep(30)) {
    const r = readJson(file);
    if (r?.seq === seq) return r;
  }
  throw new GodraError('TIMEOUT', 'プロファイルの受け側が応答しません', { exit: EXIT.TIMEOUT, hint: 'godra profile launch --restart' });
}

async function begin(proj) {
  const s = liveSession(proj);
  const p = files(proj.id);
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const functions = attached(p);
  if (functions) await command(p, true);
  const r = await ask(s, 'profile_begin');
  return { s, p, data: { profiling: true, functions, frozen: r.frozen } };
}

async function end(proj) {
  const s = liveSession(proj);
  const p = files(proj.id);
  const monitors = await ask(s, 'profile_end', {}, 30_000);
  let engine = null;
  if (attached(p) && readJson(p.state)?.enabled) engine = await command(p, false);
  const report = {
    at: new Date().toISOString(), ...monitors, functions: engine?.functions ?? null, engine: engine ? { frames: engine.frames, frame: engine.frame, process: engine.process, physics: engine.physics, script: engine.script, servers: engine.servers, dropped: engine.dropped } : null,
    unavailable: {
      ...(engine ? {} : { functions: '関数ごとの時間は、godra profile launch で起動したときだけ取れます' }),
      ...(monitors.headless ? { render: 'headless では描画しないので、描画の統計はありません' } : {}),
      gpu: 'GPU の時間は取れません',
    },
  };
  writeAtomic(p.report, JSON.stringify(report));
  return report;
}

function reportView(report, { top = 20, sort = 'self' } = {}) {
  const key = { self: 'selfMs', total: 'totalMs', calls: 'calls' }[sort];
  if (!key) throw usage('--sort は self | total | calls');
  const functions = report.functions ? [...report.functions].sort((a, b) => b[key] - a[key]).slice(0, top) : null;
  const lines = [`${report.frames} フレーム / ${report.durationMs}ms${report.headless ? '（headless）' : ''}`];
  const row = (name, v) => lines.push(`  ${name.padEnd(22)} avg ${String(v.avgMs ?? v.avg).padStart(10)}  max ${v.maxMs ?? v.max}`);
  if (report.engine) for (const k of ['frame', 'process', 'physics', 'script']) row(`${k} (ms)`, report.engine[k]);
  for (const [k, v] of Object.entries(report.stats)) {
    if (report.engine && (k === 'process_ms' || k === 'physics_ms')) continue;
    row(k, v);
  }
  if (functions) {
    lines.push('', 'self ms    total ms   calls  関数');
    for (const f of functions) lines.push(`${String(f.selfMs).padEnd(10)} ${String(f.totalMs).padEnd(10)} ${String(f.calls).padEnd(6)} ${f.function}  ${f.script ?? ''}:${f.line ?? ''}`);
  }
  for (const v of Object.values(report.unavailable)) lines.push(`note: ${v}`);
  if (!report.frames) lines.push(`${amber('warning')}: フレームが進んでいません（凍結中なら godra step N を挟んでください）`);
  return { data: { ...report, functions }, text: lines.join('\n') };
}

async function profile(args) {
  if (args[0] === '__collect') { await collectorMain(args[1]); return {}; }
  const i = args.findIndex((a) => ['launch', 'start', 'stop', 'run', 'report'].includes(a));
  if (args[i] === 'launch') return launch(args.filter((_, k) => k !== i));
  const { values, positionals } = parse(args, { top: { type: 'string', default: '20' }, sort: { type: 'string', default: 'self' } }, true);
  const [sub, arg] = positionals;
  const opts = { top: intOf(values.top, '--top', { min: 1, max: 10000 }), sort: values.sort };
  const proj = target(values);
  if (sub === 'start') {
    const { data } = await begin(proj);
    return { data, text: `計測を始めました${data.functions ? '（関数ごとの時間も取ります）' : '（フレームの統計だけ。関数ごとは profile launch）'}${data.frozen ? '\n凍結中です。godra step N で進めてから stop してください' : ''}` };
  }
  if (sub === 'stop') return reportView(await end(proj), opts);
  if (sub === 'run') {
    const ms = parseDuration(arg ?? '3s', '時間');
    await begin(proj);
    await sleep(ms);
    return reportView(await end(proj), opts);
  }
  if (sub === 'report') {
    const report = readJson(files(proj.id).report);
    if (!report) throw new GodraError('NO_PROFILE', 'プロファイルの結果がありません', { exit: EXIT.NO_SESSION, hint: 'godra profile run 3s' });
    return reportView(report, opts);
  }
  throw usage('godra profile launch | start | stop | run <時間> | report');
}

// ------------------------------------------------------------ leaks

const classLines = (rows) => rows.slice(0, 15).map((r) => `  ${r.delta > 0 ? '+' : ''}${r.delta}  ${r.class}  (${r.first}→${r.last})${r.growing ? amber('  増え続けている') : ''}`);

function fromLog(proj, values) {
  const dir = sessionDir(proj.id);
  const log = readTail(path.join(dir, 'godot.log'), 4 * 1024 * 1024);
  if (!log) throw new GodraError('NO_SESSION', `${proj.name} のログがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  const running = !!liveOrNull(proj.id);
  const r = exitLeaks(log);
  const found = r.objects > 0 || r.resources > 0 || r.rids.length > 0;
  if (found && values.fail) process.exitCode = EXIT.GAME;
  const text = running ? 'セッションは動いています。終了時の警告は godra stop のあとに出ます'
    : found ? r.lines.join('\n') : '終了時の残りの警告はありません';
  return { data: { mode: 'exit', running, found, ...r }, text };
}

async function leaks(args) {
  const { values } = parse(args, { watch: { type: 'string' }, interval: { type: 'string', default: '500ms' }, log: { type: 'boolean' }, fail: { type: 'boolean' } });
  const proj = target(values);
  if (values.log || (!values.watch && !liveOrNull(proj.id) && fs.existsSync(path.join(sessionDir(proj.id), 'godot.log')) && !fs.existsSync(path.join(sessionDir(proj.id), 'last-exit.json')))) return fromLog(proj, values);
  const s = liveSession(proj);
  if (values.watch) {
    const ms = parseDuration(values.watch, '--watch');
    const interval = parseDuration(values.interval, '--interval');
    const r = await ask(s, 'leak_watch', { durationMs: ms, intervalMs: interval }, ms + 10_000);
    const a = analyzeWatch(r.samples);
    if (a.growing.length && values.fail) process.exitCode = EXIT.GAME;
    const lines = [`${a.samples} 回の観測（${r.watchMs}ms）${r.frozen ? '。凍結中なので、ゲームは進んでいません' : ''}`];
    for (const [k, t] of Object.entries(a.counters)) lines.push(`${k.padEnd(20)} ${t.first} → ${t.last}${t.growing ? amber('  増え続けている') : ''}`);
    if (a.tree.length) lines.push('ツリーのノード（増減）', ...classLines(a.tree));
    if (a.orphan.length) lines.push('孤立ノード（増減）', ...classLines(a.orphan));
    if (!a.growing.length) lines.push('増え続けているクラスはありません');
    return { data: { mode: 'watch', watchMs: r.watchMs, frozen: r.frozen, ...a, orphans: r.orphans }, text: lines.join('\n') };
  }
  const now = await ask(s, 'leak_snapshot');
  const file = path.join(sessionDir(proj.id), 'leaks', 'last.json');
  const prev = readJson(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, JSON.stringify({ ...now, orphanList: undefined, godotPid: s.godotPid }));
  const delta = prev?.godotPid === s.godotPid
    ? Object.fromEntries(['objects', 'nodes', 'resources', 'orphans', 'memory_static_bytes'].filter((k) => now[k] !== null).map((k) => [k, now[k] - prev[k]])) : null;
  if (now.orphans > 0 && values.fail) process.exitCode = EXIT.GAME;
  const lines = [['objects', 'nodes', 'resources', 'orphans'].map((k) => `${k}=${now[k] ?? '取れません'}${delta?.[k] ? ` (${delta[k] > 0 ? '+' : ''}${delta[k]})` : ''}`).join(' ')];
  for (const o of now.orphanList.slice(0, 20)) lines.push(`  orphan ${blue(o.class)} ${o.name}${o.script ? ` (${o.script})` : ''}${o.children ? ` 子 ${o.children}` : ''}`);
  if (now.orphanList.length > 20) lines.push(`  …+${now.orphanList.length - 20} more (--json)`);
  return { data: { mode: 'snapshot', ...now, delta }, text: lines.join('\n') };
}

// ------------------------------------------------------------ hang-check

async function hangCheck(args) {
  const { values } = parse(args, { 'no-sample': { type: 'boolean' } });
  const proj = target(values);
  const s = liveSession(proj);
  const godot = procStat(s.godotPid);
  const supervisor = procStat(s.pid);
  let health = null;
  if (!supervisor?.stopped) { try { health = await ctlRequest(s.sock, 'health', {}, 3000); } catch { /* 応答なし */ } }
  let verdict = 'ok';
  let message = '正常です';
  if (godot?.stopped) { verdict = 'stopped'; message = `Godot（pid ${s.godotPid}）は停止しています（SIGSTOP かデバッガ）。kill -CONT ${s.godotPid} で再開できます`; }
  else if (supervisor?.stopped || !health) { verdict = 'supervisor_unresponsive'; message = `supervisor（pid ${s.pid}）が応答しません${supervisor?.stopped ? '（停止しています）' : ''}`; }
  else if (health.beatAgeMs === null) { verdict = 'no_heartbeat'; message = 'まだ心拍が届いていません（起動の途中かもしれません）'; }
  else if (health.beatAgeMs > 3000) { verdict = 'process_stalled'; message = `心拍が ${Math.round(health.beatAgeMs / 1000)} 秒届いていません。別スレッドも動けない状態です（プロセス全体の停止か、デッドロックの疑い）`; }
  else if (health.frameAgeMs > 2000) { verdict = 'main_thread_stalled'; message = `メインスレッドが ${Math.round(health.frameAgeMs / 1000)} 秒進んでいません（CPU ${godot?.cpu ?? '?'}%。${godot?.cpu > 50 ? '無限ループか重い処理' : '待ち（ロック・I/O・sleep）'}の疑い）`; }
  let threads = null;
  let suspects = [];
  let stackFile = null;
  let stackNote = null;
  if (verdict !== 'ok' && !values['no-sample'] && godot && !godot.zombie) {
    const r = await nativeStack(s.godotPid);
    if (r.text) {
      stackFile = path.join(sessionDir(proj.id), 'hang-check-stack.txt');
      fs.writeFileSync(stackFile, r.text, { mode: 0o600 });
      if (r.tool === 'sample') { threads = parseSample(r.text); suspects = lockSuspects(threads); }
    } else stackNote = r.error;
  }
  if (verdict !== 'ok') process.exitCode = EXIT.GAME;
  const lines = [`${verdict === 'ok' ? emerald(verdict) : amber(verdict)}: ${message}`];
  if (health) lines.push(`frames=${health.frames} 心拍=${health.beatAgeMs}ms前 フレーム更新=${health.frameAgeMs}ms前 実行中のコマンド=${health.pending}`);
  const main = threads?.find((t) => /main-thread|DispatchQueue_1\b/.test(t.name)) ?? threads?.[0];
  if (main) lines.push('メインスレッド（上が現在地）:', ...main.frames.slice(0, 8).map((f) => `  ${f.symbol} (${f.module})`));
  for (const x of suspects) lines.push(`${amber('ロック待ち')}: ${x.thread} — ${x.top[0]}`);
  if (stackFile) lines.push(`全スレッドのスタック: ${stackFile}`);
  if (stackNote) lines.push(`note: ${stackNote}`);
  return { data: { ok: verdict === 'ok', verdict, message, godot, supervisor, health, mainThread: main ?? null, lockSuspects: suspects, stackFile, stackNote }, text: lines.join('\n') };
}

// ------------------------------------------------------------ log-query

async function logQuery(args) {
  const { values } = parse(args, { level: { type: 'string' }, grep: { type: 'string' }, since: { type: 'string' }, frame: { type: 'string' }, n: { type: 'string', short: 'n', default: '100' } });
  const proj = target(values);
  if (values.level !== undefined && !Object.hasOwn(RANK, values.level)) throw usage('--level は info | warn | error');
  let grep;
  if (values.grep !== undefined) { try { grep = new RegExp(values.grep, 'i'); } catch (e) { throw usage(`--grep の正規表現が読めません: ${e.message}`); } }
  let sinceMs;
  if (values.since !== undefined) sinceMs = /^\d{4}-\d\d-\d\d/.test(values.since) ? Date.parse(values.since) : Date.now() - parseDuration(values.since, '--since');
  if (Number.isNaN(sinceMs)) throw usage('--since は 30s / 5m のような時間か、ISO 日時');
  let frames;
  if (values.frame !== undefined) { frames = parseRange(values.frame); if (!frames) throw usage('--frame は A..B / A.. / ..B / A'); }
  const n = intOf(values.n, '-n', { min: 0 });
  const loaded = loadEntries(sessionDir(proj.id));
  if (!loaded) throw new GodraError('NO_SESSION', `${proj.name} のログがありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  if (loaded.source !== 'jsonl' && (frames || sinceMs !== undefined)) throw new GodraError('NO_STRUCTURED_LOG', 'このログにはフレーム番号と時刻がありません', { exit: EXIT.NO_SESSION, hint: 'godra start し直すと、--frame / --since が使えます' });
  const matched = filterEntries(loaded.entries, { level: values.level, grep, sinceMs, frames });
  const entries = n === 0 ? [] : matched.slice(-n);
  const head = matched.length > entries.length ? [`…${matched.length - entries.length} 件を省きました（-n）`] : [];
  return { data: { source: loaded.source, total: matched.length, entries }, text: [...head, ...entries.map(entryText)].join('\n') || '(該当なし)' };
}

// ------------------------------------------------------------ node

const pairs = (list) => Object.fromEntries(list.map((kv) => {
  const i = kv.indexOf('=');
  if (i <= 0) throw usage(`値は <プロパティ>=<値> で指定してください: ${kv}`);
  return [kv.slice(0, i), kv.slice(i + 1)];
}));

async function node(args) {
  const { values, positionals } = parse(args, { name: { type: 'string' }, set: { type: 'string', multiple: true }, force: { type: 'boolean' }, timeout: { type: 'string', default: '10s' } }, true);
  const [sub, a, ...rest] = positionals;
  const ms = parseDuration(values.timeout, '--timeout');
  let cmd;
  let payload;
  if (sub === 'add' && a && rest.length === 1) { cmd = 'node_add'; payload = { parent: a, type: rest[0], name: values.name ?? '', props: pairs(values.set ?? []) }; }
  else if (sub === 'rm' && a && !rest.length) { cmd = 'node_rm'; payload = { path: a, force: !!values.force }; }
  else if (sub === 'set' && a && (rest.length || values.set)) { cmd = 'node_set'; payload = { path: a, props: pairs([...rest, ...(values.set ?? [])]) }; }
  else throw usage('godra node add <親> <クラス> [--name N] [--set k=v]... | node rm <パス> | node set <パス> k=v...');
  const r = await ask(liveSession(target(values)), cmd, payload, ms);
  const text = sub === 'add' ? `added ${r.path} ${blue(r.type)}`
    : sub === 'rm' ? `removed ${r.removed}（${r.nodes} ノード）`
      : Object.entries(r.changed).map(([k, v]) => `${r.path} ${k}: ${short(v.before)} → ${short(v.after)}`).join('\n');
  return { data: r, text };
}

// ------------------------------------------------------------ bundle / prune

async function bundle(args) {
  const { values } = parse(args, { o: { type: 'string', short: 'o' }, 'include-userdata': { type: 'boolean' }, 'no-shot': { type: 'boolean' }, force: { type: 'boolean' }, 'show-secrets': { type: 'boolean' } });
  if (!values.o) throw usage('godra bundle -o bug.zip');
  const out = path.resolve(values.o);
  if (fs.existsSync(out) && !values.force) throw new GodraError('EXISTS', `既にあります: ${out}`, { exit: EXIT.CONFLICT, hint: '--force で上書きします' });
  if (!fs.existsSync(path.dirname(out))) throw usage(`${path.dirname(out)} がありません`);
  const proj = target(values);
  if (!fs.existsSync(sessionDir(proj.id))) throw new GodraError('NO_SESSION', `${proj.name} の記録がありません`, { exit: EXIT.NO_SESSION, hint: 'godra start' });
  const { files: list, manifest } = await collect({ proj, session: liveOrNull(proj.id), includeUserdata: !!values['include-userdata'], shot: !values['no-shot'], showSecrets: !!values['show-secrets'] });
  const buf = zip(list);
  fs.writeFileSync(out, buf, { mode: 0o600 });
  fs.chmodSync(out, 0o600);
  const lines = [`wrote ${out}（${list.length} 件、${buf.length} バイト）`, ...manifest.skipped.map((x) => `入れていない: ${x}`), ...manifest.warnings.map((w) => `${amber('warning')}: ${w}`)];
  return { data: { out, bytes: buf.length, ...manifest }, text: lines.join('\n') };
}

async function pruneCmd(args) {
  const { values } = parse(args, { 'dry-run': { type: 'boolean' }, days: { type: 'string' }, 'snapshot-days': { type: 'string' } });
  const r = prune({
    dryRun: !!values['dry-run'],
    days: values.days === undefined ? undefined : intOf(values.days, '--days', { min: 0 }),
    snapshotDays: values['snapshot-days'] === undefined ? undefined : intOf(values['snapshot-days'], '--snapshot-days', { min: 0 }),
  });
  const lines = r.removed.map((x) => `${r.dryRun ? 'would remove' : 'removed'} ${x.path}（${x.reason}）`);
  return { data: r, text: lines.length ? `${lines.join('\n')}\n合計 ${r.bytes} バイト` : '(消すものはありません)' };
}

export const commands = { profile, leaks, 'hang-check': hangCheck, 'log-query': logQuery, node, bundle, prune: pruneCmd };
