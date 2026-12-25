// godra minimize: 落ちるシナリオの steps を、同じ落ち方をする範囲で、できるだけ短くする（ddmin）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EXIT, GodraError } from './errors.js';
import { loadScenario, runScenario } from './scenario.js';
import { findProject } from './project.js';
import { sessionDir } from './paths.js';
import { parseLog } from './testkit-crashes.js';

// ------------------------------------------------------------ ddmin（純粋）

// items の部分列のうち test() が真になる、小さいもの（1-minimal: どの 1 つを外しても偽）を返す。
// test は、呼び出しの上限に達したら null を返してよい（そこで打ち切る）
export async function ddmin(items, test) {
  const cache = new Map();
  const check = async (subset) => {
    const key = subset.join(',');
    if (!cache.has(key)) {
      const r = await test(subset);
      if (r === null) return null;
      cache.set(key, r);
    }
    return cache.get(key);
  };
  let cur = [...items];
  const empty = await check([]);
  if (empty === null) return { items: cur, complete: false };
  if (empty) return { items: [], complete: true };
  let n = 2;
  while (cur.length >= 2) {
    const size = cur.length / n;
    const chunks = Array.from({ length: n }, (_, i) => cur.slice(Math.round(i * size), Math.round((i + 1) * size))).filter((c) => c.length);
    let next = null;
    for (const [i, c] of chunks.entries()) {
      const r = await check(c);
      if (r === null) return { items: cur, complete: false };
      if (r) { next = { items: c, n: 2, i }; break; }
    }
    if (!next && n > 2) {
      for (const i of chunks.keys()) {
        const complement = chunks.filter((_, k) => k !== i).flat();
        const r = await check(complement);
        if (r === null) return { items: cur, complete: false };
        if (r) { next = { items: complement, n: Math.max(n - 1, 2) }; break; }
      }
    }
    if (next) { cur = next.items; n = Math.min(next.n, cur.length); continue; }
    if (n >= cur.length) break;
    n = Math.min(cur.length, n * 2);
  }
  return { items: cur, complete: true };
}

// ------------------------------------------------------------ 落ち方の見分け

const codeOf = (step) => /godra: ([A-Z_]+):/.exec(step?.err ?? '')?.[1] ?? /"code":"([A-Z_]+)"/.exec(step?.err ?? '')?.[1] ?? null;
const errorKey = (e) => `${e.message}|${e.file}|${e.line}`;

// 1 回の実行の結果と godot.log → 何が起きたか
export function observe(result, log) {
  const all = [result.start, ...result.steps, result.stop].filter(Boolean);
  const codes = all.filter((s) => !s.ok).map(codeOf);
  const failed = all.find((s) => !s.ok && !s.allowFail && s.name !== 'stop') ?? null;
  const errors = parseLog(log).filter((e) => e.kind === 'script_error');
  return {
    ok: result.ok,
    hang: codes.includes('HUNG'),
    crash: codes.includes('CRASHED') || codes.includes('DEAD'),
    startFailed: !!result.start && !result.start.ok,
    step: failed ? { argv: failed.argv, exit: failed.code, code: codeOf(failed), text: `${failed.out}\n${failed.err}` } : null,
    scriptErrors: errors.map((e) => ({ key: errorKey(e), text: `${e.message} (${e.file}:${e.line})` })),
    error: result.error ?? null,
  };
}

// もとの実行から、「同じ落ち方」の条件を決める
export function targetOf(obs, { match, scriptError } = {}) {
  if (match) {
    const re = new RegExp(match);
    return { kind: 'match', description: `/${match}/ に合う`, test: (o) => re.test(`${o.step?.text ?? ''}\n${o.scriptErrors.map((e) => e.text).join('\n')}\n${o.hang ? 'HUNG' : ''}\n${o.crash ? 'CRASHED' : ''}\n${o.error ?? ''}`) };
  }
  if (scriptError || (obs.ok && obs.scriptErrors.length)) {
    const first = obs.scriptErrors[0];
    if (!first) return null;
    return { kind: 'script_error', description: `スクリプトエラー ${first.text}`, test: (o) => o.scriptErrors.some((e) => e.key === first.key) };
  }
  if (obs.hang) return { kind: 'hang', description: 'ハング（HUNG）', test: (o) => o.hang };
  if (obs.crash) return { kind: 'crash', description: 'クラッシュ（CRASHED / DEAD）', test: (o) => o.crash };
  if (obs.step) {
    const { argv, exit, code } = obs.step;
    const a = JSON.stringify(argv);
    return { kind: 'step', description: `step ${a} が ${code ?? `exit ${exit}`} で失敗`, test: (o) => !!o.step && o.step.exit === exit && o.step.code === code && JSON.stringify(o.step.argv) === a };
  }
  return null;
}

// ------------------------------------------------------------ 実行

// シナリオの相対パスは、置いたフォルダが基準。別のフォルダに書くと指す先が変わる引数（元のフォルダに実在するものを指すもの）を返す
function relativeRefs(sc) {
  const all = [...sc.start, ...sc.steps.flatMap((s) => s.argv.slice(1))];
  const values = all.map((a) => (a.startsWith('-') ? /^--?[\w-]+=(.+)$/s.exec(a)?.[1] : a));
  return [...new Set(values.filter((v) => v && !path.isAbsolute(v) && fs.existsSync(path.resolve(sc.dir, v))))];
}

const realDir = (d) => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } };

const SENTINEL = { name: 'godra-minimize: alive', argv: ['state', '/', '--depth', '0'] };

export async function minimize(file, { out, runs = 1, maxTests = 200, match, scriptError = false, noExec = false, timeoutMs = 300_000, force = false, env = process.env, onTest } = {}) {
  const abs = path.resolve(file);
  const sc = loadScenario(abs);
  if (sc.start === null) throw new GodraError('USAGE', 'minimize には、シナリオの start が必要です（候補ごとに、起動し直して確かめるため）', { exit: EXIT.USAGE });
  const dest = path.resolve(out ?? abs.replace(/(\.scenario)?\.json$/, '.min.scenario.json'));
  if (dest === abs) throw new GodraError('USAGE', '出力先は、元のシナリオと別のファイルにしてください', { exit: EXIT.USAGE });
  if (fs.existsSync(dest) && !force) throw new GodraError('EXISTS', `既にあります: ${dest}`, { exit: EXIT.CONFLICT, hint: '-o で別の名前にするか、--force で上書きします' });
  if (realDir(path.dirname(dest)) !== realDir(sc.dir)) {
    const refs = relativeRefs(sc);
    if (refs.length) throw new GodraError('USAGE', `別のフォルダに書くと、相対パスの指す先が変わります: ${refs.slice(0, 5).join(', ')}`, { exit: EXIT.USAGE, hint: `-o は、元のシナリオと同じフォルダ（${sc.dir}）にしてください` });
  }
  const project = findProject(sc.dir);
  const logFile = path.join(sessionDir(project.id), 'godot.log');
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  // 候補は、元と同じフォルダに置く（相対パスと、プロジェクトの場所を変えないため）
  const tmp = path.join(sc.dir, `.godra-minimize-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
  const cleanTmp = () => fs.rmSync(tmp, { force: true });
  process.once('exit', cleanTmp);
  const controller = new AbortController();
  const onSig = () => controller.abort();
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  let tests = 0;
  const once = async (indexes, target) => {
    // スクリプトエラーを探すときは、途中の step が失敗しても最後まで流す
    const keepGoing = target && (target.kind === 'script_error' || target.kind === 'match');
    const steps = indexes.map((i) => (keepGoing ? { argv: sc.steps[i].argv, allowFail: true } : raw.steps[i]));
    // 毎回、消してから wx で作る（事前に置かれた symlink を追わない）
    cleanTmp();
    fs.writeFileSync(tmp, JSON.stringify({ godra: 1, name: sc.name, start: sc.start, steps: [...steps, SENTINEL] }), { mode: 0o600, flag: 'wx' });
    // ログは消さない（起動中のセッションがあれば、そのセッションのもの）。supervisor は、起動のたびに空から書く
    const r = await runScenario(tmp, { env, noExec, timeoutMs, signal: controller.signal });
    if (controller.signal.aborted) throw new GodraError('ABORTED', '中断しました', { exit: EXIT.GAME });
    let log = '';
    // start が失敗したときのログは、この候補のものとは限らない
    if (r.start?.ok) { try { log = fs.readFileSync(logFile, 'utf8'); } catch { /* 無い */ } }
    return observe(r, log);
  };

  try {
    const all = sc.steps.map((_, i) => i);
    let target = null;
    let first = null;
    for (let k = 0; k < runs && !target; k++) {
      first = await once(all, scriptError || match ? { kind: 'match' } : null);
      tests += 1;
      if (first.startFailed) throw new GodraError('START_FAILED', `シナリオの start が失敗しました: ${first.error}`, { exit: EXIT.GAME, hint: '先に godra run でシナリオを確かめてください（起動中のセッションがあれば godra stop）' });
      const t = targetOf(first, { match, scriptError });
      if (t && t.test(first)) target = t;
    }
    if (!target) throw new GodraError('NOT_FAILING', `このシナリオは落ちません（${runs} 回実行${match ? `、--match /${match}/ に合うものが無い` : ''}）`, { exit: EXIT.GAME, hint: 'たまにしか落ちないなら --runs を増やし、エラーで終了コードが変わらないなら --script-error を付けます' });

    const r = await ddmin(all, async (subset) => {
      for (let k = 0; k < runs; k++) {
        if (tests >= maxTests) return null;
        tests += 1;
        const hit = target.test(await once(subset, target));
        onTest?.({ tests, steps: subset.length, hit });
        if (hit) return true;
      }
      return false;
    });

    const steps = r.items.map((i) => raw.steps[i]);
    const minimized = {
      godra: 1,
      name: `${sc.name}-min`,
      description: `${path.basename(abs)} を godra minimize で縮めたもの（${target.description}）`,
      start: sc.start,
      steps,
      ...(raw.stop === undefined ? {} : { stop: raw.stop }),
    };
    fs.writeFileSync(dest, `${JSON.stringify(minimized, null, 2)}\n`, { mode: 0o600 });
    return { file: abs, out: dest, target: { kind: target.kind, description: target.description }, before: all.length, after: steps.length, removed: all.length - steps.length, tests, complete: r.complete, steps: r.items.map((i) => ({ index: i, argv: sc.steps[i].argv })) };
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    process.off('exit', cleanTmp);
    cleanTmp();
  }
}
