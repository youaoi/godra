// 決定性の検査: 同じ入力を、毎回まっさらな状態から流して、状態の差分を出す。
// 利用者のセッションには触らない（実行ごとに、使い捨ての GODRA_HOME で起動して止める）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { ctlRequest } from './ctl.js';
import { checkTotalEvents, normalizeEvent } from './input-kinds.js';
import { runScenario, loadScenario } from './scenario.js';
import { diffTrees, flatten } from './treediff.js';
import { cliError, dumpJournal, replay, runCli } from './savestate.js';
import { readSession } from './session.js';
import { inheritConfigFile } from './config.js';

const usage = (m, hint) => new GodraError('USAGE', m, { exit: EXIT.USAGE, hint });

// --steps のファイル: input seq の配列か、シナリオ
export function readSteps(file) {
  let body;
  try { body = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw usage(`--steps の JSON を読めません: ${file}（${e.code ?? e.message}）`); }
  if (Array.isArray(body)) {
    const events = body.map((e) => normalizeEvent(e, '--steps'));
    checkTotalEvents(events); // godra input seq と同じ、展開後の総数の上限（steps の大きい look を何千件も並べて、1 回で数百万のイベントを積ませない）
    return { kind: 'seq', events };
  }
  loadScenario(file); // 形を先に確かめる
  return { kind: 'scenario' };
}

const lastFrame = (events) => {
  const f = (w) => (!w ? 0 : w.f ?? Math.round((w.ms * 60) / 1000));
  return events.reduce((m, e) => Math.max(m, f(e.at) + f(e.hold)), 0);
};

// 揺れの原因になりやすい呼び出しを、プロジェクトの .gd から探す
const CAUSES = [
  { code: 'RNG_SEED', re: /(?<![\w.])(?:randi|randf|randi_range|randf_range|randfn)\s*\(|\.(?:shuffle|pick_random)\s*\(/, fixedBy: 'rng', what: 'グローバルな乱数を使っています', fix: '--rng-seed <N> で種を固定できます' },
  { code: 'RNG_OWN', re: /\brandomize\s*\(|\bRandomNumberGenerator\s*\.\s*new\b/, fixedBy: 'rng', what: '自分で種を決める乱数を使っています', fix: '--rng-seed <N> で、randomize() と RandomNumberGenerator.new() の種も固定できます' },
  { code: 'WALL_CLOCK', re: /\bTime\s*\.\s*get_\w+_from_system\b/, fixedBy: 'clock', what: '現在の日時に依存しています', fix: '--clock <ISO 日時> で固定できます' },
  { code: 'TICKS', re: /\bTime\s*\.\s*get_ticks_[mu]sec\b/, what: '起動からの実時間に依存しています', fix: 'godra では固定できません。_process の delta かフレーム数で数えてください' },
  { code: 'THREAD', re: /\bThread\s*\.\s*new\b|\bWorkerThreadPool\b|\bload_threaded_/, what: 'スレッドを使っています（終わる順が毎回変わりえます）', fix: 'godra では固定できません' },
  { code: 'NETWORK', re: /\bHTTPRequest\b|\bHTTPClient\b|\bWebSocketPeer\b|\bENetMultiplayerPeer\b/, what: '通信をしています', fix: 'godra では固定できません。テスト用の偽の応答に差し替えてください' },
];

export function scanCauses(dir, { rng = false, clock = false } = {}) {
  const found = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!fs.existsSync(path.join(p, '.gdignore'))) walk(p); continue; }
      if (!e.isFile() || !/\.(gd|tscn)$/.test(e.name)) continue;
      fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
        const code = line.replace(/(^|\s)#.*$/, '');
        for (const c of CAUSES) {
          // シーンに埋め込まれたスクリプトは差し替えの対象外なので、固定していても残る
          if (c.fixedBy && { rng, clock }[c.fixedBy] && !e.name.endsWith('.tscn')) continue;
          if (c.re.test(code)) found.set(c.code, [...(found.get(c.code) ?? []), `${path.relative(dir, p)}:${i + 1}`]);
        }
      });
    }
  };
  walk(dir);
  return CAUSES.filter((c) => found.has(c.code)).map((c) => ({ code: c.code, message: c.what, fix: c.fix, at: found.get(c.code).slice(0, 5), count: found.get(c.code).length }));
}

export async function checkDeterminism(proj, file, { runs = 2, frames, every, seed, clock, scene, seedDir, ignore = [], noExec = false, timeoutMs = 120_000, godot } = {}) {
  const steps = readSteps(file);
  if (steps.kind === 'scenario' && (frames !== undefined || every !== undefined)) throw usage('--frames / --every は、入力の列（input seq の JSON）でだけ使えます', 'シナリオでは、step の中で時間を進めてください');
  const n = frames ?? Math.max(60, lastFrame(steps.events ?? []) + 60);
  const k = every ?? Math.max(1, Math.ceil(n / 10));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'godra-det-')));
  const myHome = process.env.GODRA_HOME;
  let active = null;
  const stop = async () => { if (active) { const a = active; active = null; await runCli(['stop', '--all'], a, proj.dir); } };
  const onSignal = () => { stop().finally(() => { fs.rmSync(root, { recursive: true, force: true }); process.exit(130); }); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const env = { ...process.env, GODRA_HOME: root, GODRA_FORMAT: 'json' };
    for (const v of ['GODRA_BOOT_JOB', 'GODRA_RNG_SRC', 'GODRA_CLOCK_AT']) delete env[v];
    if (seed !== undefined) env.GODRA_RNG_SEED = String(seed);
    if (clock !== undefined) env.GODRA_CLOCK = clock;
    active = env;
    // 利用者の config.json（exec.disable などの安全側の設定）は、使い捨ての置き場にも引き継ぐ（testrunner と同じ扱い）
    inheritConfigFile(root);
    process.env.GODRA_HOME = root; // このあとのセッションの読み取りも、使い捨ての置き場を見る
    const o = { proj, env, root, file, events: steps.events, frames: n, every: k, scene, seedDir, noExec, timeoutMs, godot };
    const results = steps.kind === 'seq' ? [] : await runScen(o, runs);
    for (let i = 0; steps.kind === 'seq' && i < runs; i++) {
      results.push(await runSeq(o));
      await runCli(['stop'], env, proj.dir);
    }
    await stop();
    const base = results[0];
    const compared = results.slice(1).map((r, i) => compare(base, r, i + 2, ignore));
    const same = compared.every((c) => c.same);
    const fixed = { rng: !!env.GODRA_RNG_SEED || !!base.rngFixed, clock: !!env.GODRA_CLOCK || !!base.clockFixed };
    return {
      same, kind: steps.kind, runs, ...(steps.kind === 'seq' ? { frames: n, every: k } : {}), rngFixed: fixed.rng, clockFixed: fixed.clock,
      interrupted: results.some((r) => r.interrupted), warnings: base.warnings ?? [], compared, hints: same ? [] : scanCauses(proj.dir, fixed),
    };
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await stop();
    if (myHome === undefined) delete process.env.GODRA_HOME; else process.env.GODRA_HOME = myHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const startArgs = ({ scene, seedDir, noExec, godot }) => ['--frozen', '--data=isolated', seedDir ? `--seed=${seedDir}` : '--fresh', ...(scene ? [`--scene=${scene}`] : []), ...(godot ? [`--godot=${godot}`] : []), ...(noExec ? ['--no-exec'] : [])];

// 入力の列: 起動した直後の決まった回から、止めずに流す（凍結したまま待つ回数の揺れが入らない）
async function runSeq(o) {
  const job = path.join(o.root, 'job.json');
  const out = path.join(o.root, 'out.json');
  fs.writeFileSync(job, JSON.stringify({ type: 'trace', events: o.events, frames: o.frames, every: o.every, out }), { mode: 0o600 });
  const r = await runCli(['start', ...startArgs(o)], { ...o.env, GODRA_BOOT_JOB: job }, o.proj.dir);
  if (r.code !== 0) throw cliError(r, '起動');
  const res = await ctlRequest(readSession(o.proj.id).sock, 'boot_wait', { timeoutMs: o.timeoutMs }, o.timeoutMs + 5000);
  const data = JSON.parse(fs.readFileSync(out, 'utf8'));
  return { points: data.checkpoints, rand: data.rand, interrupted: res.interrupted, warnings: res.warnings };
}

// シナリオ: 1 回目だけ本当に実行し、2 回目からは、その記録を同じイテレーションで再生する。
// CLI を何度も呼ぶと、コマンドの間に（凍結したまま）回る回数が実時間で変わり、ゲームの揺れと区別できないため。
async function runScen(o, runs) {
  const sc = loadScenario(o.file);
  if (sc.start === null) {
    const r = await runCli(['start', ...startArgs(o)], o.env, o.proj.dir);
    if (r.code !== 0) throw cliError(r, '起動');
  }
  // シナリオがプロジェクトの外にあっても、cwd（または -s）のプロジェクトで流す
  const r = await runScenario(o.file, { env: o.env, keep: true, noExec: o.noExec, sessionNoExec: true, timeoutMs: o.timeoutMs, projectDir: o.proj.dir });
  if (!r.ok) throw new GodraError('SCENARIO_FAILED', `シナリオが失敗しました: ${r.error}`, { exit: EXIT.GAME, hint: r.steps.at(-1)?.err });
  const s = readSession(o.proj.id);
  if (!s) throw usage('シナリオの途中でセッションが終わっています', '最後まで動いたままのシナリオを指定してください（stop を入れない）');
  const dir = path.join(o.root, 'journal');
  const meta = await dumpJournal(s, dir, 30_000);
  // 種を固定していないなら、再生でも新しい種にする（同じ種を引き継ぐと、揺れを見逃す）
  if (meta.seedSource === 'auto') meta.seed = '';
  const out = [{ points: [{ f: null, tree: JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8')).tree }], rngFixed: meta.seedSource === 'flag', clockFixed: !!meta.clockAt }];
  for (let i = 1; i < runs; i++) out.push({ points: [{ f: null, tree: (await replay(o.proj, dir, meta, { timeoutMs: o.timeoutMs })).tree }] });
  return out;
}

function compare(a, b, run, ignore) {
  const n = Math.min(a.points.length, b.points.length);
  let before = null;
  for (let i = 0; i < n; i++) {
    const d = diffTrees(flatten(a.points[i].tree.tree), flatten(b.points[i].tree.tree), { ignore });
    if (!d.same) return { run, same: false, firstDiff: { after: before, at: a.points[i].f }, diff: d, truncated: !!(a.points[i].tree.truncated || b.points[i].tree.truncated) };
    before = a.points[i].f;
  }
  if (a.points.length !== b.points.length) return { run, same: false, firstDiff: { after: before, at: null }, diff: null };
  // ツリーは同じでも、乱数の進み方が違えば、そのあとの結果は分かれる
  if (a.rand !== b.rand) return { run, same: false, randDiffers: true, firstDiff: { after: before, at: before }, diff: null };
  return { run, same: true };
}
