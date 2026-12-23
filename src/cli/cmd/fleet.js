// godra worktree / label / limits
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parse, target } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { findProject } from '../../core/project.js';
import { dataHome, packageRoot, projectId, sessionDir } from '../../core/paths.js';
import { isActive, listSessions, stopSession } from '../../core/session.js';
import { findGodot, isolatedEnv, runImport } from '../../core/godot.js';
import { setting } from '../../core/config.js';
import { currentLeases, maxGui } from '../../core/gui.js';
import { bytesText, dropLabels, labelText, parseLabel, checkKey, readLabels, updateLabels } from '../../core/fleet.js';
import { shareCache } from '../../core/fleet-cache.js';
import { limits, queueState, usage as usageNow } from '../../core/fleet-limits.js';
import { addWorktree, checkBranch, dirtyState, git, inside, listWorktrees, removeWorktree, slugOf, worktreePath } from '../../core/fleet-worktree.js';
import { blue, duration, emerald } from '../format.js';

const bad = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

export const help = [
  '  worktree new <branch> [--path <dir>] [--base <ref>] [--share-cache <元> | --no-share-cache] [--no-start] [start のオプション] [-- ゲームへの引数]',
  '        git worktree add → .godot/ の複製 → godra start を一括で行う。置き場所は <リポジトリの隣>/<名前>-worktrees/<branch>（GODRA_WORKTREE_DIR で変更）',
  '  worktree rm <branch|path> [--force]   セッションを止めて worktree を消す。未コミットの変更があれば --force が必要（ブランチは残す）',
  '  label [k=v]... [--rm k]...   このワークツリーのセッションのラベルを付ける・外す・表示する（ps --label で絞る）',
  '  limits      同時セッション・CPU・メモリ・GUI の上限と、いまの使用量・待ち行列',
];

// start にそのまま渡すオプション（値を取るもの / 取らないもの）
const PASS_VALUE = ['import', 'scene', 'data', 'seed', 'godot', 'timeout', 'scenario', 'expect', 'grace', 'wait', 'resolution', 'ttl', 'hang-after', 'name'];
const PASS_BOOL = ['gui', 'fresh', 'frozen', 'realtime', 'no-exec', 'allow-exec', 'no-steal', 'steal', 'merge-override', 'no-merge-override'];
const PATH_VALUES = new Set(['seed', 'godot']); // start は新しい worktree で動くので、絶対パスにして渡す

function runStart(argv, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(packageRoot(), 'bin', 'godra.js'), ...argv], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      const last = (s) => { try { return JSON.parse(s.trim().split('\n').pop()); } catch { return null; } };
      if (code === 0) return resolve(last(out)?.result);
      const e = last(err)?.error;
      reject(new GodraError(e?.code ?? 'ERROR', e?.message ?? (err.trim() || 'start に失敗しました'), { exit: code ?? EXIT.GAME, hint: e?.hint }));
    });
  });
}

async function worktreeNew(values, positionals) {
  const [branch, ...gameArgs] = positionals;
  if (!branch) throw bad('godra worktree new <branch>');
  const source = findProject();
  const prefix = git(source.dir, ['rev-parse', '--show-prefix']);
  if (!prefix.ok) throw bad('git のリポジトリの中のプロジェクトで実行してください');
  const sub = prefix.out.trim();
  const main = listWorktrees(source.dir)[0].path;
  checkBranch(source.dir, branch);
  if (values['share-cache'] !== undefined && values['no-share-cache']) throw bad('--share-cache と --no-share-cache は同時に使えません');
  const dest = worktreePath({ main, branch, explicit: values.path });
  // 主 worktree のプロジェクトの中に作ると、そのプロジェクトが中身を読み込んでしまう（class_name の重複など）
  const mainProject = path.resolve(main, sub);
  const nested = inside(dest, mainProject);
  if (nested && inside(mainProject, path.dirname(dest))) throw bad(`プロジェクトの直下には作れません: ${dest}`, 'プロジェクトの外か、サブフォルダ（例: .worktrees/<名前>）を指定してください');

  const made = addWorktree({ cwd: source.dir, branch, dest, base: values.base });
  if (nested) fs.writeFileSync(path.join(path.dirname(made.path), '.gdignore'), '', { flag: 'a' });
  const projectDir = path.resolve(made.path, sub);
  const kept = `worktree は残っています: ${made.path}（消すには godra worktree rm ${branch}）`;
  const data = { branch, path: made.path, project: projectDir, createdBranch: made.createdBranch, cache: null, session: null };
  try {
    if (!fs.existsSync(path.join(projectDir, 'project.godot'))) throw bad(`ブランチ ${branch} の ${sub || '根'} に project.godot がありません`);

    if (!values['no-share-cache']) {
      const from = values['share-cache'];
      if (from !== undefined) data.cache = shareCache({ from, projectDir });
      else if (fs.existsSync(path.join(source.dir, '.godot'))) data.cache = shareCache({ from: source.dir, projectDir });
      else data.cache = { from: source.dir, copied: false, reason: '元の worktree に .godot/ がありません', ms: 0 };
    }

    if (values['no-start']) {
      // 後で start しても import は省かれるので、複製したキャッシュの差分は、ここで import しておく
      if (data.cache?.copied && values.import !== 'never') {
        const id = projectId(projectDir);
        fs.mkdirSync(sessionDir(id), { recursive: true, mode: 0o700 });
        await runImport(findGodot(values.godot), projectDir, isolatedEnv(dataHome(id)), path.join(sessionDir(id), 'import.log'));
      }
    } else {
      // サブフォルダのプロジェクトは、どの worktree も同じ名前になるので、ブランチから付ける
      if (sub && values.name === undefined) values.name = slugOf(branch);
      const opts = [
        ...PASS_VALUE.filter((k) => values[k] !== undefined).map((k) => `--${k}=${PATH_VALUES.has(k) ? path.resolve(values[k]) : values[k]}`),
        ...PASS_BOOL.filter((k) => values[k]).map((k) => `--${k}`),
        ...(values.label ?? []).map((l) => `--label=${l}`),
        ...(data.cache?.copied && values.import === undefined ? ['--import=always'] : []),
      ];
      data.session = await runStart(['start', '--json', ...opts, ...(gameArgs.length ? ['--', ...gameArgs] : [])], projectDir);
    }
  } catch (e) {
    throw new GodraError(e.code ?? 'ERROR', e.message, { exit: e.exit ?? EXIT.GAME, hint: [e.hint, kept].filter(Boolean).join('\n  ') });
  }
  const c = data.cache;
  const lines = [`worktree ${emerald(branch)} ${made.path}${made.createdBranch ? '（新しいブランチ）' : ''}`];
  if (c) lines.push(c.copied ? `cache: ${c.from} から複製しました（${c.method}、${c.ms}ms）` : `cache: 複製していません（${c.reason}）`);
  if (data.session) lines.push(`started ${blue(data.session.id)} ${emerald(data.session.name)} ${data.session.mode} pid=${data.session.pid}`);
  return { data, text: lines.join('\n') };
}

async function worktreeRm(values, positionals) {
  const [name, extra] = positionals;
  if (!name || extra !== undefined) throw bad('godra worktree rm <branch|path> [--force]');
  const all = listWorktrees(process.cwd());
  const asPath = (() => { try { return fs.realpathSync(name); } catch { return path.resolve(name); } })();
  const wt = all.find((w) => w.branch === name) ?? all.find((w) => w.path === asPath);
  if (!wt) throw bad(`worktree が見つかりません: ${name}`, 'git worktree list で確かめてください');
  if (wt === all[0]) throw bad('主 worktree は消せません');
  const exists = fs.existsSync(wt.path);

  // プロジェクトがサブフォルダにある場合も考えて、worktree の中のセッションをすべて対象にする
  const sessions = () => listSessions().filter((s) => inside(s.project, wt.path));
  const prefixOf = (dir) => { const r = git(dir, ['rev-parse', '--show-prefix']); return r.ok ? r.out.trim() : ''; };
  let cwdProject = null;
  try { cwdProject = findProject(); } catch { /* プロジェクトの外 */ }
  const prefix = cwdProject ? prefixOf(cwdProject.dir) : '';
  const projectDir = path.resolve(wt.path, prefix);

  const check = (note = '') => {
    if (!exists) return { changes: [], regenerable: 0 };
    const state = dirtyState(wt.path, prefix);
    if (state.changes.length && !values.force) {
      const list = state.changes.slice(0, 10).join('\n    ');
      throw new GodraError('DIRTY', `未コミットの変更があるので消しません（${state.changes.length} 件）: ${wt.path}${note}`, {
        exit: EXIT.CONFLICT, hint: `コミットするか、消してよければ --force を付けてください\n    ${list}${state.changes.length > 10 ? `\n    …+${state.changes.length - 10}` : ''}`,
      });
    }
    return state;
  };
  if (wt.locked) throw new GodraError('LOCKED', `この worktree はロックされています: ${wt.path}`, { exit: EXIT.CONFLICT, hint: 'git worktree unlock で外してください' });
  check(); // 断るときは、セッションを止める前に断る

  const ids = new Set();
  if (fs.existsSync(path.join(projectDir, 'project.godot'))) ids.add(projectId(projectDir));
  const live = sessions();
  for (const id of ids) {
    if (!live.some((s) => s.id === id) && isActive(id)) throw new GodraError('BUSY', 'この worktree のセッションは起動の途中です', { exit: EXIT.CONFLICT, hint: '起動が終わってから、もう一度実行してください' });
  }
  const stopped = [];
  for (const s of live) {
    ids.add(s.id);
    await stopSession({ id: s.id }, s, false);
    stopped.push(s.id);
  }
  // 止めるときにゲームが書いたファイルがないか、もう一度確かめる
  const state = check(stopped.length ? '（セッションは止めました）' : '');
  // 未追跡の .godot/ だけが残るときは、--force を使わず、キャッシュを先に消す（git の確認を生かす）
  if (state.regenerable > 0 && !values.force) fs.rmSync(path.join(projectDir, '.godot'), { recursive: true, force: true });
  removeWorktree(all[0].path, wt.path, values.force);
  for (const id of ids) dropLabels(id);
  return {
    data: { path: wt.path, branch: wt.branch, stopped, branchKept: !!wt.branch },
    text: `removed ${wt.path}${stopped.length ? `（セッション ${stopped.join(' ')} を止めました）` : ''}${wt.branch ? `\nブランチ ${wt.branch} は残しています` : ''}`,
  };
}

async function worktree(args) {
  const options = {
    path: { type: 'string' }, base: { type: 'string' }, 'share-cache': { type: 'string' }, 'no-share-cache': { type: 'boolean' },
    'no-start': { type: 'boolean' }, force: { type: 'boolean' }, label: { type: 'string', multiple: true },
    ...Object.fromEntries(PASS_VALUE.map((k) => [k, { type: 'string' }])),
    ...Object.fromEntries(PASS_BOOL.map((k) => [k, { type: 'boolean' }])),
  };
  // --wait は値を省ける（start と同じ）
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const filled = args.flatMap((a, i) => (a === '--wait' && i < end && (i + 1 >= end || args[i + 1].startsWith('-')) ? [a, '10s'] : [a]));
  const { values, positionals } = parse(filled, options, true);
  const [sub, ...rest] = positionals;
  if (sub === 'new') {
    (values.label ?? []).forEach(parseLabel); // worktree を作る前に、誤りを知らせる
    return worktreeNew(values, rest);
  }
  if (sub === 'rm') return worktreeRm(values, rest);
  throw bad('godra worktree は new | rm です', 'godra worktree --help');
}

async function label(args) {
  const { values, positionals } = parse(args, { rm: { type: 'string', multiple: true } }, true);
  const set = positionals.map(parseLabel);
  const remove = values.rm ?? [];
  remove.forEach(checkKey);
  const proj = target(values);
  const labels = set.length || remove.length ? updateLabels(proj.id, set, remove) : readLabels(proj.id);
  return { data: { id: proj.id, name: proj.name, labels }, text: labelText(labels) || '(no labels)' };
}

async function showLimits(args) {
  parse(args, {});
  const lim = limits();
  const used = usageNow();
  const q = queueState();
  const gui = currentLeases().length;
  const of = (v, f = String) => (v ? f(v) : '無制限');
  const lines = [
    `sessions ${used.sessions} / ${of(lim.maxSessions)}`,
    `cpu      ${used.cpu}% / ${of(lim.maxCpu, (v) => `${v}%`)}`,
    `memory   ${bytesText(used.memBytes)} / ${of(lim.maxMemory, bytesText)}`,
    `gui      ${gui} / ${maxGui()}`,
    ...q.queue.map((w) => `待ち: ${w.name}（${duration(Date.now() - w.since)}）`),
  ];
  const { ids, ...usage } = used;
  return {
    data: { limits: { ...lim, maxGui: maxGui(), wait: setting('limits.wait') }, usage: { ...usage, gui }, queue: q.queue, starting: q.starting },
    text: lines.join('\n'),
  };
}

export const commands = { worktree, label, limits: showLimits };
