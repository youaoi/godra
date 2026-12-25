// セーブステート: 起動からの操作のテープ・種・時計・起動時のユーザーデータ・そのときのツリーを保存し、起動し直して再生する。
// 置き場: <state>/saves/<セッション id>/<名前>/{ meta.json, journal.json, home/ }（0700 / 0600）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sessionDir, stateDir } from './paths.js';
import { EXIT, GodraError } from './errors.js';
import { ctlRequest } from './ctl.js';
import { setting } from './config.js';
import { readSession } from './session.js';
import { NAME_RE } from './snapshots.js';
import { plain, runGodra } from './subproc.js';
import { diffTrees, flatten } from './treediff.js';
import { bootDir, copyTree, readStartParams } from './timectl.js';

const savesDir = (id) => path.join(stateDir(), 'saves', id);

function dirOf(id, name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new GodraError('USAGE', `セーブの名前が正しくありません: ${JSON.stringify(name)}`, { exit: EXIT.USAGE, hint: '英数字で始まり、英数字と . _ - だけ、64 文字まで' });
  }
  return path.join(savesDir(id), name);
}

const missing = (name) => new GodraError('SAVE_NOT_FOUND', `セーブがありません: ${name}`, { exit: EXIT.USAGE, hint: 'godra save --ls' });

export function listSaves(id) {
  let names = [];
  try { names = fs.readdirSync(savesDir(id)).filter((n) => NAME_RE.test(n)).sort(); } catch { /* まだ無い */ }
  return names.map((name) => {
    try { return { name, ...JSON.parse(fs.readFileSync(path.join(savesDir(id), name, 'meta.json'), 'utf8')) }; } catch { return { name, broken: true }; }
  });
}

export function removeSave(id, name) {
  const d = dirOf(id, name);
  if (!fs.existsSync(d)) throw missing(name);
  fs.rmSync(d, { recursive: true, force: true });
}

// スクリプトやシーンが、保存のあとに変わったかを知るための印
export function projectStamp(dir) {
  const h = crypto.createHash('sha1');
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(path.join(d, e.name), `${rel}${e.name}/`);
      else if (e.isFile() && /\.(gd|cs|tscn|scn|tres|res|godot|json|cfg)$/.test(e.name) && e.name !== 'override.cfg') {
        h.update(`${rel}${e.name}\0`).update(fs.readFileSync(path.join(d, e.name)));
      }
    }
  };
  walk(dir, '');
  return h.digest('hex');
}

// いまの実行の記録を dir に書き出す（journal.json と、起動時のユーザーデータ home/）
export async function dumpJournal(s, dir, timeoutMs) {
  const params = readStartParams(s.id);
  if (!params || params.godotPid !== s.godotPid) throw new GodraError('NO_START_PARAMS', '起動の記録が見つかりません', { exit: EXIT.GAME, hint: 'godra start --restart でやり直してください' });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'journal.json');
  fs.writeFileSync(file, '', { mode: 0o600 });
  const meta = await ctlRequest(s.sock, 'journal_dump', { path: file, timeoutMs }, timeoutMs + 5000);
  if (params.bootData === 'kept') copyTree(bootDir(s.id), path.join(dir, 'home'));
  return { ...meta, params, project: s.project, createdAt: new Date().toISOString(), stamp: projectStamp(s.project) };
}

export async function saveState(s, name, { force = false, timeoutMs = 30_000 } = {}) {
  const dir = dirOf(s.id, name);
  if (fs.existsSync(dir) && !force) throw new GodraError('EXISTS', `セーブ ${name} は既にあります`, { exit: EXIT.CONFLICT, hint: '--force で上書きします' });
  fs.mkdirSync(savesDir(s.id), { recursive: true, mode: 0o700 });
  // 一時フォルダは、予測できない名前で、自分で作る（mkdtemp は 0700）。NAME_RE に合わない（先頭が .）ので、一覧には出ない
  const tmp = fs.mkdtempSync(path.join(savesDir(s.id), '.tmp-'));
  let aside = null;
  try {
    const meta = await dumpJournal(s, tmp, timeoutMs);
    fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
    // 置き換えは、元のセーブを脇へ寄せてから、新しいものを置く。置けなかったら、元に戻す（途中で失敗しても、元のセーブは失われない）
    if (fs.existsSync(dir)) {
      aside = path.join(savesDir(s.id), `.old-${crypto.randomBytes(6).toString('hex')}`);
      fs.renameSync(dir, aside);
    }
    try {
      fs.renameSync(tmp, dir);
    } catch (e) {
      if (aside) { try { fs.renameSync(aside, dir); aside = null; } catch { /* 戻せなければ、脇のものを残す */ } }
      throw e;
    }
    return { name, path: dir, ...meta };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (aside && fs.existsSync(dir)) fs.rmSync(aside, { recursive: true, force: true });
  }
}

export function readSave(id, name) {
  const dir = dirOf(id, name);
  if (!fs.existsSync(path.join(dir, 'meta.json'))) throw missing(name);
  try { return { dir, meta: JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) }; } catch {
    throw new GodraError('SAVE_BROKEN', `セーブを読めません: ${dir}`, { exit: EXIT.GAME, hint: `godra save --rm ${name}` });
  }
}

// 起動し直す前に確かめる（ここで断れば、いまの実行は残る）
function checkReplayable(meta, { noExec, allowSharedData }) {
  const p = meta.params;
  if (meta.v !== 1) throw new GodraError('SAVE_BROKEN', 'このセーブの形式は読めません（godra の版が違います）', { exit: EXIT.USAGE });
  if (meta.hasExec && (noExec || p.noExec || setting('exec.disable'))) {
    throw new GodraError('EXEC_DISABLED', '記録に exec / emit / call が含まれるので、--no-exec では再生できません', { exit: EXIT.WRONG_MODE });
  }
  if (p.data !== 'isolated' && !allowSharedData) {
    throw new GodraError('SHARED_DATA', `--data ${p.data} で起動した実行です。再生すると、実データにもう一度書き込みます`, { exit: EXIT.CONFLICT, hint: '--data isolated で起動し直すか、承知のうえで --allow-shared-data を付けてください（ユーザーデータは起動時の状態へ戻しません）' });
  }
}

export const runCli = async (args, env, cwd) => plain(await runGodra(args, { cwd, env }));

export function cliError(r, what) {
  try {
    const e = JSON.parse(r.err.split('\n').at(-1)).error;
    return new GodraError(e.code, e.message, { exit: r.code ?? EXIT.GAME, hint: e.hint });
  } catch { return new GodraError('ERROR', `${what}が失敗しました（exit ${r.code}）: ${r.err}`, { exit: r.code || EXIT.GAME }); }
}

// dir（journal.json と home/）を、起動し直して再生する。stopClock: そのフレーム数で止める（巻き戻し）
export async function replay(proj, dir, meta, { stopClock = -1, noExec = false, timeoutMs = 120_000 } = {}) {
  const p = meta.params;
  const work = path.join(sessionDir(proj.id), `replay-${process.pid}`);
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    const { tree, ...journal } = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8'));
    const job = path.join(work, 'job.json');
    const out = path.join(work, 'out.json');
    fs.writeFileSync(job, JSON.stringify({ type: 'replay', ...journal, stopClock, out }), { mode: 0o600 });
    fs.writeFileSync(out, '', { mode: 0o600 });

    const env = { ...process.env, GODRA_BOOT_JOB: job, GODRA_FORMAT: 'json' };
    for (const k of ['GODRA_RNG_SEED', 'GODRA_RNG_SRC', 'GODRA_CLOCK', 'GODRA_CLOCK_AT']) delete env[k];
    if (meta.seed) Object.assign(env, { GODRA_RNG_SEED: meta.seed, GODRA_RNG_SRC: meta.seedSource });
    if (meta.clockAt) env.GODRA_CLOCK_AT = meta.clockAt;
    if (meta.net) env.GODRA_NET = '1'; else delete env.GODRA_NET;
    const home = path.join(dir, 'home');
    const isolated = p.data === 'isolated';
    const args = ['start', '--restart', `--data=${p.data}`,
      ...(isolated && fs.existsSync(home) ? [`--seed=${home}`] : isolated ? ['--fresh'] : []),
      ...(p.scene ? [`--scene=${p.scene}`] : []), ...(p.godot ? [`--godot=${p.godot}`] : []),
      ...(p.gui ? ['--gui', ...(p.resolution ? [`--resolution=${p.resolution}`] : [])] : []),
      ...(meta.frozen0 ? ['--frozen'] : []), ...(p.noExec || noExec ? ['--no-exec'] : []),
      p.mergeOverride ? '--merge-override' : '--no-merge-override',
      `--ttl=${p.ttlMs ? `${p.ttlMs}ms` : '0'}`, `--hang-after=${p.hangAfterMs ? `${p.hangAfterMs}ms` : '0'}`, `--timeout=${p.timeoutMs}ms`,
      ...(p.userArgs?.length ? ['--', ...p.userArgs] : [])];
    const r = await runCli(args, env, proj.dir);
    if (r.code !== 0) throw cliError(r, '再生のための起動');
    const s = readSession(proj.id);
    const res = await ctlRequest(s.sock, 'boot_wait', { timeoutMs }, timeoutMs + 5000);
    const now = JSON.parse(fs.readFileSync(out, 'utf8')).tree;
    return { ...res, tree: now, userData: !isolated ? 'untouched' : fs.existsSync(home) ? 'restored' : 'lost', diff: stopClock < 0 && tree ? diffTrees(flatten(tree.tree), flatten(now.tree)) : null };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export async function restoreState(proj, name, opts) {
  const { dir, meta } = readSave(proj.id, name);
  checkReplayable(meta, opts);
  if (!proj.dir) proj = { ...proj, dir: meta.project }; // -s で、止まったセッションを指したとき
  const { tree, ...r } = await replay(proj, dir, meta, opts);
  return { name, meta, ...r, projectChanged: meta.stamp !== projectStamp(proj.dir) };
}

export async function rewindState(proj, s, frames, opts) {
  const dir = path.join(sessionDir(proj.id), `rewind-${process.pid}`);
  try {
    const meta = await dumpJournal(s, dir, 30_000);
    const target = meta.clock - frames;
    if (target < 0) throw new GodraError('USAGE', `起動から ${meta.clock} フレームしか進んでいません（${frames} フレームは戻せません）`, { exit: EXIT.USAGE });
    checkReplayable(meta, opts);
    let verified = null;
    if (opts.verify) verified = (await replay(proj, dir, meta, opts)).diff; // 先に「いま」まで再生して、同じ状態になるかを確かめる
    const { tree, ...r } = await replay(proj, dir, meta, { ...opts, stopClock: target });
    return { ...r, from: meta.clock, meta, diff: verified };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
