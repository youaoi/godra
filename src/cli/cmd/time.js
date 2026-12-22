// 時間と決定性（rng / clock / speed / determinism / save / restore / rewind）。設計は docs/features/determinism.md
import path from 'node:path';
import { parse, target, liveSession, parseDuration, parseWhen } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';
import { setting } from '../../core/config.js';
import { intOf } from '../../core/config.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { clockAt, parseClock, parseSeed, parseSpan } from '../../core/timectl.js';
import { listSaves, removeSave, restoreState, rewindState, saveState } from '../../core/savestate.js';
import { checkDeterminism, scanCauses } from '../../core/determinism.js';
import { formatDiff } from '../../core/treediff.js';
import { emerald } from '../format.js';

export const help = [
  '  rng [set <N> [--all]]   いまの乱数の種（無指定で起動しても記録される。start --rng-seed で同じ種から始められる）と、ノードが持つ RandomNumberGenerator。set で種を入れ直す（--all で RandomNumberGenerator も）',
  '  clock [set <ISO 日時|now> | advance <1d|12h|1d12h>]   ゲームに見える時計（start --clock で起動したセッションだけ偽装できる）',
  '  speed [<倍率>x] [--physics-ticks N | --fine] [--reset]   Engine.time_scale と物理 tick。--fine は、倍率に合わせて tick を増やし、物理の 1 歩の長さを保つ',
  '  determinism --steps <input seq の JSON | シナリオ> [--runs 2] [--frames N] [--every N] [--rng-seed N] [--clock <ISO>] [--scene res://…] [--seed <dir>] [--ignore <グロブ>]... [--no-exec]',
  '        同じ入力を、毎回まっさらな状態から流して、状態の差分を出す（違えば exit 1、NONDETERMINISTIC）。起動中のセッションには触らない',
  '  save <名前> [--force] | --ls | --rm <名前>   いまの状態を、起動からの操作の記録として保存する',
  '  restore <名前> [--strict] [--allow-shared-data] [--no-exec]   起動し直して記録を再生し、保存時の状態と比べる（凍結で終わる。--strict は、違えば exit 1）',
  '  rewind <N フレーム|500ms> [--verify] [--strict] [--allow-shared-data] [--no-exec]   N フレーム前まで再生し直す。--verify は、先に「いま」まで再生して一致を確かめる',
  '  net [set [--latency 100ms] [--jitter 20ms] [--loss 10%] | cut [--for 2s] | off | disconnect [--peer <id>]] [--path <node>]   高水準マルチプレイヤーへの遅延・欠落・遮断・切断。接続の前に入れる（start --net なら、あとからでもよい）',
];

const usage = (m, hint) => new GodraError('USAGE', m, { exit: EXIT.USAGE, hint });
const TIMEOUT = { timeout: { type: 'string', default: '10s' } };

async function ask(values, cmd, args = {}) {
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  return { s, r: await ctlRequest(s.sock, cmd, { ...args, timeoutMs: ms }, ms + 5000) };
}

const SOURCE = { flag: '--rng-seed', auto: 'godra が起動時に選んだ種', set: 'rng set', game: 'ゲームが autoload で決めている（godra は読めません）' };

async function rng(args) {
  const { values, positionals } = parse(args, { ...TIMEOUT, all: { type: 'boolean' } }, true);
  const [sub, n] = positionals;
  if (sub !== undefined && (sub !== 'set' || n === undefined) || positionals.length > 2) throw usage('godra rng | godra rng set <N> [--all]');
  const { s, r } = await ask(values, sub ? 'rng_set' : 'rng_info', sub ? { seed: parseSeed(n, 'rng set'), all: !!values.all } : {});
  // 種を固定していないとき、ゲームが自分で種を決めている所があれば、記録した種だけでは再現できない
  const own = r.patched ? [] : scanCauses(s.project).filter((c) => c.code === 'RNG_OWN');
  const lines = [`seed ${r.seed === null ? '(不明)' : emerald(r.seed)}（${SOURCE[r.source] ?? r.source}）`];
  if (r.patched) lines.push(`randomize() と RandomNumberGenerator.new() も固定: ${r.files.length} ファイル`);
  for (const g of r.generators) lines.push(`${g.path}:${g.prop} seed=${g.seed} state=${g.state}`);
  for (const c of own) lines.push(`注意: ${c.message}（${c.at.join(', ')}${c.count > c.at.length ? ` ほか ${c.count - c.at.length}` : ''}）。${c.fix}`);
  for (const f of r.failed) lines.push(`注意: ${f} は差し替えられませんでした（元のまま動いています）`);
  return { data: { ...r, unfixed: own }, text: lines.join('\n') };
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function iso(unix, bias) {
  const d = new Date((unix + bias * 60) * 1000);
  const a = Math.abs(bias);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${bias < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

async function clock(args) {
  // advance -1d の値を、オプションと読み違えない
  const { values, positionals } = parse(args.map((a) => (/^-\d/.test(a) ? `\u0000${a}` : a)), { ...TIMEOUT }, true);
  const [sub, raw] = positionals;
  const v = raw?.replace('\u0000', '');
  if (positionals.length > 2 || (sub !== undefined && (!['set', 'advance'].includes(sub) || v === undefined))) throw usage('godra clock | godra clock set <ISO 日時|now> | godra clock advance <1d>');
  let r;
  if (sub === 'set') ({ r } = await ask(values, 'clock_set', parseClock(v)));
  else if (sub === 'advance') {
    const span = parseSpan(v);
    const { r: cur } = await ask(values, 'clock_info');
    ({ r } = await ask(values, 'clock_set', clockAt(cur.unix + span)));
  } else ({ r } = await ask(values, 'clock_info'));
  const data = { ...r, iso: iso(r.unix, r.bias) };
  const lines = [`${emerald(data.iso)}（${r.armed ? '偽装中' : '本物の時計。偽装するには start --clock'}）`];
  if (r.armed && !sub) lines.push(`差し替えたスクリプト: ${r.files.length} ファイル`);
  for (const f of r.failed) lines.push(`注意: ${f} は差し替えられませんでした（本物の時計を見ています）`);
  return { data, text: lines.join('\n') };
}

async function speed(args) {
  const { values, positionals } = parse(args, { ...TIMEOUT, 'physics-ticks': { type: 'string' }, fine: { type: 'boolean' }, reset: { type: 'boolean' } }, true);
  const p = {};
  if (positionals.length > 1) throw usage('godra speed [<倍率>x] [--physics-ticks N | --fine] [--reset]');
  if (positionals[0] !== undefined) {
    const m = /^(\d+(?:\.\d+)?)x?$/.exec(positionals[0]);
    if (!m || !(Number(m[1]) > 0 && Number(m[1]) <= 100)) throw usage(`倍率が読めません: ${positionals[0]}`, '例: 4x、0.5x（0 より大きく 100 以下。止めるのは godra freeze）');
    p.scale = Number(m[1]);
  }
  if (values['physics-ticks'] !== undefined && values.fine) throw usage('--physics-ticks と --fine は、どちらかだけです');
  if (values['physics-ticks'] !== undefined) p.ticks = intOf(values['physics-ticks'], '--physics-ticks', { min: 1, max: 1000 });
  if (values.fine) p.fine = true;
  if (values.reset) p.reset = true;
  const { r } = await ask(values, 'speed', p);
  const lines = [`speed ${emerald(`${r.scale}x`)} 物理 ${r.physicsTicks} tick/秒（1 歩 ${(r.physicsStep * 1000).toFixed(2)}ms）`];
  if (r.scale > 1 && r.physicsStep > (1.5 * r.defaults.scale) / r.defaults.physicsTicks) lines.push('注意: 物理の 1 歩が長くなっています。すり抜けなどが起きるときは --fine');
  return { data: r, text: lines.join('\n') };
}

const list = (v) => v ?? [];

function hintLines(hints) {
  return hints.flatMap((h) => [`hint: [${h.code}] ${h.message}（${h.at.join(', ')}${h.count > h.at.length ? ` ほか ${h.count - h.at.length}` : ''}）`, `      ${h.fix}`]);
}

const failIf = (cond, code, message) => {
  if (!cond) return {};
  process.exitCode = EXIT.GAME;
  if (!(process.argv.includes('--json') || process.env.GODRA_FORMAT === 'json')) process.stderr.write(`godra: ${code}: ${message}\n`);
  return { code };
};

async function determinism(args) {
  const { values } = parse(args, {
    steps: { type: 'string' }, runs: { type: 'string', default: '2' }, frames: { type: 'string' }, every: { type: 'string' }, 'rng-seed': { type: 'string' }, clock: { type: 'string' },
    scene: { type: 'string' }, seed: { type: 'string' }, ignore: { type: 'string', multiple: true }, 'no-exec': { type: 'boolean' }, godot: { type: 'string' }, limit: { type: 'string', default: '40' }, timeout: { type: 'string', default: '120s' },
  });
  if (!values.steps) throw usage('godra determinism --steps <input seq の JSON | シナリオ>');
  const proj = target(values);
  if (!proj.dir) throw new GodraError('NO_SESSION', `セッションがありません: ${values.session}`, { exit: EXIT.NO_SESSION, hint: 'プロジェクトのフォルダで実行してください' });
  if (values.clock !== undefined) parseClock(values.clock, '--clock');
  const r = await checkDeterminism(proj, path.resolve(values.steps), {
    runs: intOf(values.runs, '--runs', { min: 2, max: 20 }),
    frames: values.frames === undefined ? undefined : intOf(values.frames, '--frames', { min: 1, max: 1_000_000 }),
    every: values.every === undefined ? undefined : intOf(values.every, '--every', { min: 1, max: 1_000_000 }),
    seed: values['rng-seed'] === undefined ? undefined : parseSeed(values['rng-seed']), clock: values.clock, scene: values.scene,
    seedDir: values.seed === undefined ? undefined : path.resolve(values.seed), ignore: list(values.ignore), noExec: !!values['no-exec'] || setting('exec.disable'),
    godot: values.godot, timeoutMs: parseDuration(values.timeout, '--timeout'),
  });
  const limit = intOf(values.limit, '--limit', { min: 0 });
  const what = r.kind === 'seq' ? `${r.frames} フレーム（${r.every} フレームごとに比較）` : 'シナリオの終わりの状態（2 回目からは、1 回目の記録を再生）';
  const lines = [r.same ? `${emerald('決定的')}: ${r.runs} 回とも同じ状態でした。${what}` : `違いがあります: ${r.runs} 回、${what}`];
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  if (r.interrupted) lines.push('注意: 途中でゲーム自身が pause したので、そこまでの比較です');
  for (const c of r.compared.filter((x) => !x.same)) {
    const where = r.kind !== 'seq' ? '' : c.randDiffers ? '状態は同じですが、乱数の進み方が違います' : c.firstDiff.after === null ? '最初の状態から違います' : `${c.firstDiff.after}〜${c.firstDiff.at} フレームの間で分かれました${r.every > 1 ? '（--every 1 で特定できます）' : ''}`;
    lines.push(`1 回目と ${c.run} 回目: ${where}`.trimEnd());
    if (c.diff) lines.push(formatDiff(c.diff, { limit }));
    if (c.truncated) lines.push('注意: ノードが多いため、比較を 5000 ノードで打ち切っています');
  }
  lines.push(...hintLines(r.hints));
  return { data: { ...r, ...failIf(!r.same, 'NONDETERMINISTIC', '同じ入力で、状態が同じになりませんでした') }, text: lines.join('\n') };
}

async function save(args) {
  const { values, positionals } = parse(args, { force: { type: 'boolean' }, ls: { type: 'boolean' }, rm: { type: 'string' }, timeout: { type: 'string', default: '30s' } }, true);
  const proj = target(values);
  if (values.ls) {
    const rows = listSaves(proj.id).map(({ params, ...m }) => m);
    return { data: rows, text: rows.length ? rows.map((m) => (m.broken ? `${m.name} (壊れています)` : `${emerald(m.name)} ${m.createdAt} f=${m.clock} ${path.basename(m.scene)} 記録 ${m.entries} 件`)).join('\n') : '(セーブはありません)' };
  }
  if (values.rm !== undefined) { removeSave(proj.id, values.rm); return { data: { name: values.rm, removed: true }, text: `removed ${values.rm}` }; }
  if (positionals.length !== 1) throw usage('godra save <名前> [--force] | godra save --ls | godra save --rm <名前>');
  const { params, ...m } = await saveState(liveSession(proj), positionals[0], { force: !!values.force, timeoutMs: parseDuration(values.timeout, '--timeout') });
  const lines = [`saved ${emerald(m.name)} f=${m.clock} 記録 ${m.entries} 件`];
  const notes = [];
  if (params.data !== 'isolated') notes.push(`--data ${params.data} の実データは保存していません。restore は既定で断ります`);
  else if (params.bootData !== 'kept') notes.push('起動時のユーザーデータを控えられなかったので、restore は空の user:// から始まります');
  lines.push(...notes.map((n) => `注意: ${n}`));
  return { data: { ...m, notes }, text: lines.join('\n') };
}

const REPLAY = { strict: { type: 'boolean' }, 'allow-shared-data': { type: 'boolean' }, 'no-exec': { type: 'boolean' }, limit: { type: 'string', default: '40' }, timeout: { type: 'string', default: '120s' } };
const replayOpts = (values) => ({ noExec: !!values['no-exec'], allowSharedData: !!values['allow-shared-data'], timeoutMs: parseDuration(values.timeout, '--timeout') });

// 再生の結果: 一致したかどうかを、必ず書く
function report(proj, r, head, values, what) {
  const exact = r.diff ? r.diff.same : null;
  const lines = [`${head}（再生 ${r.it} 回・記録 ${r.entries} 件、${(r.wallMs / 1000).toFixed(1)}s）。凍結中`];
  if (exact === true) lines.push(`${what}と一致しました`);
  if (exact === false) lines.push(`${what}と違います。${formatDiff(r.diff, { limit: intOf(values.limit, '--limit', { min: 0 }) })}`);
  if (r.projectChanged) lines.push('注意: 保存したあとに、プロジェクトのファイルが変わっています');
  if (r.skipped) lines.push(`注意: 送り先の SubViewport が無く、送れなかった入力が ${r.skipped} 件あります`);
  if (r.userData === 'lost') lines.push('注意: 起動時のユーザーデータの控えが無いので、空の user:// から始めました');
  const hints = exact === false ? scanCauses(proj.dir || r.meta.project, { rng: r.meta.seedSource === 'flag', clock: !!r.meta.clockAt }).filter((h) => h.code !== 'RNG_SEED') : [];
  lines.push(...hintLines(hints));
  const data = { frame: r.clock, iterations: r.it, entries: r.entries, wallMs: r.wallMs, exact, diff: r.diff, userData: r.userData, skipped: r.skipped, hints };
  return { data: { ...data, ...failIf(values.strict && exact === false, 'NOT_EXACT', `${what}と同じになりませんでした`) }, text: lines.join('\n') };
}

async function restore(args) {
  const { values, positionals } = parse(args, REPLAY, true);
  if (positionals.length !== 1) throw usage('godra restore <名前>');
  const proj = target(values);
  const r = await restoreState(proj, positionals[0], replayOpts(values));
  const out = report(proj, r, `restored ${emerald(r.name)} f=${r.clock}`, values, '保存時の状態');
  return { data: { name: r.name, projectChanged: r.projectChanged, ...out.data }, text: out.text };
}

async function rewind(args) {
  const { values, positionals } = parse(args, { ...REPLAY, verify: { type: 'boolean' } }, true);
  if (positionals.length !== 1) throw usage('godra rewind <N フレーム|500ms>');
  const w = parseWhen(positionals[0], 'rewind');
  const frames = w.f ?? Math.round((w.ms * 60) / 1000);
  if (frames < 1) throw usage('rewind は 1 フレーム以上です');
  const proj = target(values);
  const r = await rewindState(proj, liveSession(proj), frames, { ...replayOpts(values), verify: !!values.verify || !!values.strict });
  const out = report(proj, r, `rewound ${r.from} → ${emerald(`f=${r.clock}`)}`, values, '巻き戻す前の状態（再生での確認）');
  return { data: { from: r.from, ...out.data }, text: out.text };
}

// "10%" か 0〜1
function parseLoss(s) {
  const m = /^(\d+(?:\.\d+)?)(%)?$/.exec(s);
  const v = m ? Number(m[1]) / (m[2] ? 100 : 1) : NaN;
  if (!(v >= 0 && v <= 1)) throw usage(`--loss が読めません: ${s}`, '例: 10%、0.1');
  return v;
}

const NET_STATE = { off: '注入していません', wrapped: '注入できます', waiting: 'ゲームが接続するのを待っています', late: '接続が成立したあとなので注入できません' };

async function net(args) {
  const { values, positionals } = parse(args, { ...TIMEOUT, latency: { type: 'string' }, jitter: { type: 'string' }, loss: { type: 'string' }, for: { type: 'string' }, peer: { type: 'string' }, path: { type: 'string' } }, true);
  const [sub = 'info'] = positionals;
  if (positionals.length > 1 || !['info', 'set', 'cut', 'off', 'disconnect'].includes(sub)) throw usage('godra net [set | cut | off | disconnect]');
  const allowed = { info: [], set: ['latency', 'jitter', 'loss'], cut: ['for'], off: [], disconnect: ['peer'] }[sub];
  for (const k of ['latency', 'jitter', 'loss', 'for', 'peer']) if (values[k] !== undefined && !allowed.includes(k)) throw usage(`--${k} は godra net ${sub} では使えません`);
  const p = { path: values.path ?? '' };
  if (sub === 'set') {
    if (!allowed.some((k) => values[k] !== undefined)) throw usage('godra net set には、--latency / --jitter / --loss のどれかが必要です');
    if (values.latency !== undefined) p.latency = parseDuration(values.latency, '--latency');
    if (values.jitter !== undefined) p.jitter = parseDuration(values.jitter, '--jitter');
    if (values.loss !== undefined) p.loss = parseLoss(values.loss);
  } else if (sub === 'cut') p.cutMs = values.for === undefined ? -1 : parseDuration(values.for, '--for');
  else if (sub === 'off') Object.assign(p, { latency: 0, jitter: 0, loss: 0, cutMs: 0 });
  else if (sub === 'disconnect' && values.peer !== undefined) p.peer = intOf(values.peer, '--peer', { min: 1 });
  const { r } = await ask(values, { info: 'net_info', disconnect: 'net_disconnect' }[sub] ?? 'net_set', p);
  const lines = [`${r.path || '既定のマルチプレイヤー'}: ${r.peer || '(接続なし)'} ${r.status}${r.id ? ` id=${r.id} peers=[${r.peers.join(',')}]` : ''}`, NET_STATE[r.state]];
  if (r.latencyMs !== undefined) lines.push(`遅延 ${r.latencyMs}ms（片道） ゆらぎ ${r.jitterMs}ms 欠落 ${+(r.loss * 100).toFixed(2)}%${r.cut ? ' 遮断中' : ''}`);
  if (r.packets) lines.push(`パケット 受信 ${r.packets.in} 送信 ${r.packets.out} 欠落 ${r.packets.dropped} 待ち ${r.packets.queued}`);
  return { data: r, text: lines.join('\n') };
}

export const commands = { rng, clock, speed, determinism, save, restore, rewind, net };
