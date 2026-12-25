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
import { acquire, checkGrace, config as guiConfig, currentLeases, extend as extendLease, queueList, release as releaseLease } from '../core/gui.js';
import { parseDuration as parseDur } from '../core/time.js';
import { setting, intOf, SETTINGS, resolveSetting, activeProfile, projectConfig } from '../core/config.js';
import { pluginSpec } from '../core/dx-project.js';
import { sdkNeedsImport } from '../core/dx-init.js';
import { checkScenario } from '../core/gui.js';
import { clean as cleanCmd, doctor as doctorCmd } from './maint.js';
import { recordAfter } from '../core/record.js';
import { KINDS, OPTION_DEFS, eventFromCli, normalizeEvent, protectNegatives } from '../core/input-kinds.js';
import { readCompareOptions, finishCompare } from '../core/shotcompare.js';
import { compareSnapshots, finishDiff } from '../core/snapdiff.js';
import { applyStartFlags, keepBootData, keepStartParams } from '../core/timectl.js';
import { bytesText, checkName, gitInfo, labelText, parseLabel, psRows, updateLabels } from '../core/fleet.js';
import { acquireSlot } from '../core/fleet-limits.js';
import { shareCache } from '../core/fleet-cache.js';
import { placeWindow } from '../core/fleet-layout.js';
import { maxGui } from '../core/gui.js';

const HELP = `godra — エディタなしで、ワークツリーごとに Godot を動かして操作・観測する CLI

使い方: godra <コマンド> [オプション]

  start [--gui [--scenario <名前>] [--expect 3m] [--grace 1.2] [--wait 30s]] [--resolution WxH] [--frozen] [--realtime] [--scene res://x.tscn] [--data isolated|shared|<dir>] [--fresh] [--seed <dir>]
        [--import auto|always|never] [--godot <path>] [--timeout 60s] [--restart] [--share-cache <元の worktree>] [--label k=v]... [--name <名前>] [-- ゲームへの引数]
        （--share-cache は .godot/ が無いときだけ複製して、差分を import する。GODRA_MAX_SESSIONS などの上限に当たれば --wait の間待つ）
        headless の画面の大きさは --resolution（無ければプロジェクトの display/window/size/viewport_*）。
        時間は --fixed-fps 60 で、headless では実時間より速く進む。実時間で進めるには --realtime
  data path | data export <dir> [--force] [--full]   隔離したユーザーデータ（user:// を含む HOME）の場所 / 取り出し。取り出したものは start --seed で入れられる（既定は shader_cache / vulkan / logs を除く軽量版）
  state [nodepath] [--group g] [--fields a,b] [--depth N] [--max N] [--diff <スナップショット名> [--ignore <グロブ>]... [--only-props a,b] [--fail-on-diff]]
  find <pattern> [--type T] [--max N]
  exec '<式>' | -f file.gd | -        実行中のゲームで GDScript を実行する
  logs [-n 50] [--since <mark>] [--errors] [-f] [--all | --max-bytes N]
  shot [-o path [--mkdir]] [--max-width 960] [--node path]     （--gui のセッションのみ）
        [--compare <基準.png> [--tolerance 0.01] [--pixel-tolerance 2] [--mask x,y,w,h]... [--update] [--diff-out <差分.png>]]   基準画像と比べる（違えば exit 1、--update で基準を作る・更新する）
  gui ls | gui extend <時間>        GUI の貸出状況 / 延長
  freeze | thaw                      時間の凍結と再開（start --frozen で最初から凍結）
  step [N] [--ms M] [--until '<式>' --max-ms M] [--report '<式>']...
  input <種類> <引数> [--at 3f] [--hold 2f|200ms] [--then-step N]     入力を送る（座標は画面＝ビューポート座標。--space window でウィンドウのピクセル）
        key <Key> | action <name> | text "<str>"
        click x,y | double_click x,y | long_press x,y [--hold 1s] | mouse_move x,y        [--button N]（各 *_node <nodepath> でノードの中心。SubViewport の中も可）
        drag x1,y1 x2,y2 [--steps N] | drag_node <pathA> <pathB> | scroll x,y up|down|left|right [--amount N] | scroll_node <path> <dir>
        touch x,y | swipe x1,y1 x2,y2 [--steps N] | pinch cx,cy --from D1 --to D2 [--mode both|gesture|touches] [--angle deg]   [--index N]（touch_down / touch_move / touch_up で多点）
        joy_button <index> [--device N] | joy_axis <axis> <-1..1> [--device N]
        seq <file|->（{ kind, … } の配列。どの種類も入る）。詳しくは docs/features/input-kinds.md
  stop [--force] [--all]
  ps [--label k=v]...   起動中のセッションの一覧（ブランチ・コミット・経過・CPU・メモリ・ラベル）
  doctor      Godot・状態ディレクトリ・残骸の確認（問題があれば exit 1）
  clean [--all]   止まったセッションの残骸を journal から元に戻す（--all でログも消す）
  config      設定の一覧（安全側の既定と、外し方、値の出どころ）。優先順位: フラグ > 環境変数 > プロファイル > godra.toml > config.json > 既定
  mcp         stdio の MCP サーバとして動く（各コマンドを tool として公開）。exec 系は既定で無効（GODRA_MCP_ALLOW_EXEC=1 で有効）

start の追加: [--allow-exec] [--no-steal | --steal] [--merge-override | --no-merge-override] 既存の override.cfg を退避して追記し、終わったら戻す／[--ttl 30m] 操作が無ければ自動で止める（0 で無効）
start の追加: [--rng-seed N] 乱数の種を固定する（--seed はフォルダ。別物）／[--clock <ISO 日時|now>] 時計を偽装する（godra clock で動かす）／[--net] マルチプレイヤーの接続を最初から包む（godra net で遅延・欠落・切断を入れられる）。環境変数 GODRA_RNG_SEED / GODRA_CLOCK でも可

共通: --json（1 行の JSON）、-s <id|名前>（別のワークツリーを指す）、--profile <strict|dev|ci|…>（GODRA_PROFILE）
`;

// HELP から、そのコマンドの行（と続きの行）だけを取り出す
let helpText = HELP;
let commandNames = [];

// シェル補完が使う、コマンド名の一覧とヘルプ
const catalog = () => ({ commands: commandNames, help: helpText });

// --profile <名前> は、どのコマンドにも付けられる。環境変数にして、サブプロセス（シナリオの step など）にも引き継ぐ
function takeProfile(argv) {
  const end = argv.includes('--') ? argv.indexOf('--') : argv.length;
  const out = [];
  for (let i = 0; i < end; i++) {
    const m = /^--profile(?:=(.*))?$/.exec(argv[i]);
    if (!m || argv[0] === '__complete') { out.push(argv[i]); continue; }
    const name = m[1] ?? argv[++i];
    if (!name || name.startsWith('-') || i >= end) throw new GodraError('USAGE', '--profile には名前が必要です（strict | dev | ci | godra.toml の [profile.<名前>]）', { exit: EXIT.USAGE });
    process.env.GODRA_PROFILE = name;
  }
  return [...out, ...argv.slice(end)];
}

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
    const [cmd, ...rest] = takeProfile(argv);
    const extra = await loadExtra();
    if (extra.help.length) helpText = HELP.replace('\nstart の追加', `${extra.help.join('\n')}\n\nstart の追加`);
    const commands = { ...extra.commands, start, data, state, find, exec, logs, freeze, thaw, step, input, shot, gui, stop, ps, doctor, clean, mcp, config };
    commandNames = Object.keys(commands).filter((c) => !c.startsWith('__')).sort();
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
    recordAfter(cmd, rest); // record 中なら、成功したコマンドを記録する（失敗してもコマンドの結果には影響しない）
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
    let t = null;
    try { t = JSON.parse(fs.readFileSync(tomb, 'utf8')); } catch { /* 無い・読めない */ }
    if (t) {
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
  // ブレークポイント・エラー時の停止は、起動時にデバッガをつなぐ必要があるので debug start に回す
  const own = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  if (own.some((a) => /^--(break|break-on-error|max-pause)(=|$)/.test(a))) return (await import('./cmd/debug.js')).commands.debug(['start', ...args]);
  const sep = args.indexOf('--');
  const userArgs = sep >= 0 ? args.slice(sep + 1) : [];
  const { values } = parse(sep >= 0 ? args.slice(0, sep) : args, {
    scene: { type: 'string' },
    data: { type: 'string' },
    seed: { type: 'string' },
    fresh: { type: 'boolean' },
    import: { type: 'string', default: 'auto' },
    godot: { type: 'string' },
    timeout: { type: 'string' },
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
    'rng-seed': { type: 'string' },
    clock: { type: 'string' },
    net: { type: 'boolean' },
    'share-cache': { type: 'string' },
    label: { type: 'string', multiple: true },
    name: { type: 'string' },
  });
  applyStartDefaults(values);
  applyStartFlags(values);
  const labels = (values.label ?? []).map(parseLabel);
  checkName(values.name);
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
    if (!st || !st.isDirectory()) throw new GodraError('USAGE', `--seed がフォルダではありません: ${values.seed}`, { exit: EXIT.USAGE, hint: /^\d+$/.test(values.seed) ? '乱数の種は --rng-seed です（--seed は、ユーザーデータのひな形のフォルダ）' : 'godra data export <dir> で作ったフォルダを指定します' });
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
  if (values.name !== undefined) proj.name = values.name;
  if (values.import === 'auto' && sdkNeedsImport(proj.dir)) values.import = 'always';
  reapStale(proj.id);
  const existing = readSession(proj.id);
  if (existing && isAlive(existing.pid)) {
    if (!values.restart) {
      throw new GodraError('ALREADY_RUNNING', `${proj.name} は既に起動しています（${proj.id}）`, { exit: EXIT.CONFLICT, hint: 'godra start --restart で再起動' });
    }
    await stopSession(proj, existing, false);
  }

  const slot = await acquireSlot({
    id: proj.id, name: proj.name, restart: !!existing,
    waitMs: values.wait === undefined ? undefined : parseDur(values.wait, '--wait'),
    onWait: (reason) => { if (!values.json && process.env.GODRA_FORMAT !== 'json') process.stderr.write(`godra: ${reason}。空くまで待ちます\n`); },
  });
  let lease = null;
  try {
    let cache = null;
    if (values['share-cache'] !== undefined) {
      cache = shareCache({ from: values['share-cache'], projectDir: proj.dir });
      // 複製したキャッシュは元の branch のもの。違う分だけ import し直す
      if (cache.copied && values.import === 'auto') values.import = 'always';
    }
    let window = null;
    if (values.gui) {
      const grace = checkGrace(values.grace !== undefined ? Number(values.grace) : guiConfig().grace);
      lease = await acquire({
        proj, scenario: values.scenario, grace, noSteal: !!values['no-steal'] || (setting('gui.noSteal') && !values.steal),
        expectMs: values.expect ? parseDur(values.expect, '--expect') : undefined,
        waitMs: values.wait === undefined ? 0 : parseDur(values.wait, '--wait'),
      });
      if (maxGui() > 1) window = placeWindow({ slot: lease.slot, max: maxGui(), screen: setting('gui.screen'), resolution: values.resolution });
    }
    const result = await spawnAndWait(proj, values, userArgs, lease, window);
    if (labels.length) result.data.labels = updateLabels(proj.id, labels);
    if (cache) {
      result.data.cache = cache;
      result.text += cache.copied ? `\ncache: ${cache.from} から複製しました（${cache.method}、${cache.ms}ms）` : `\ncache: 何もしていません（${cache.reason}）`;
    }
    if (window?.warning) result.text += `\nwarning: ${window.warning}`;
    return result;
  } catch (e) {
    if (lease) releaseLease(proj.id);
    throw e;
  } finally {
    slot.release();
  }
}

// godra.toml / config.json / プロファイルの start.* を、指定の無いフラグに入れる。
// restore / rewind / determinism からの起動（GODRA_BOOT_JOB）は、記録した指定どおりに起動するので入れない
function applyStartDefaults(values) {
  values.timeout ??= process.env.GODRA_BOOT_JOB ? '60s' : setting('start.timeout');
  if (process.env.GODRA_BOOT_JOB) return;
  values.scene ??= setting('start.scene') || undefined;
  values.resolution ??= setting('start.resolution') || undefined;
  const rng = setting('start.rngSeed');
  if (values['rng-seed'] === undefined && !process.env.GODRA_RNG_SEED && rng !== '') values['rng-seed'] = String(rng);
  if (!values.realtime) values.frozen ||= setting('start.frozen');
  // ユーザーデータのひな形は、隔離データのときだけ。--data や --fresh を指定したら、そちらに従う
  const seed = setting('start.seed');
  if (seed && values.seed === undefined && !values.fresh && (values.data ?? setting('data')) === 'isolated') values.seed = seed;
}

async function spawnAndWait(proj, values, userArgs, lease, window) {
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
    resolution: window?.resolution ?? values.resolution,
    position: window?.position,
    git: gitInfo(proj.dir),
    mergeOverride: !!values['merge-override'],
    ttlMs: values.ttl === '0' ? 0 : parseDur(values.ttl, '--ttl'),
  };
  const bootData = keepBootData(proj.id, params);
  // ps に見えないよう、パラメータは 0600 のファイルで渡す（supervisor が読んですぐ消す）
  const paramFile = path.join(sdir, `start-${nonce}.json`);
  fs.writeFileSync(paramFile, JSON.stringify(params), { mode: 0o600 });
  const log = fs.openSync(path.join(sdir, 'supervisor.log'), 'a', 0o600);
  // プロジェクトのプラグインは任意コードなので、--no-exec では読み込ませない。Godot は supervisor の環境を引き継ぐので、毎回決め直す
  const plugins = params.noExec ? '' : pluginSpec(proj.dir, SETTINGS);
  const env = { ...process.env, GODRA_PLUGINS: plugins };
  if (!plugins) delete env.GODRA_PLUGINS;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../bin/godra.js', import.meta.url)), '__supervise', paramFile], {
    detached: true,
    stdio: ['ignore', log, log],
    env,
  });
  child.unref();
  fs.closeSync(log);

  const resultFile = path.join(sdir, `result-${nonce}.json`);
  const cleanParams = () => fs.rmSync(paramFile, { force: true }); // supervisor が読む前に失敗したときの掃除
  // import の時間も含めて待つ（import は最大 5 分）
  const deadline = Date.now() + params.timeoutMs + 300_000;
  // 読める形になるまで待つ（無い・空・途中は、まだ書かれていないとみなす）
  const readResult = () => { try { return JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { return null; } };
  let result;
  for (;;) {
    if ((result = readResult())) break;
    if (!isAlive(child.pid)) {
      await new Promise((r) => setTimeout(r, 200));
      if ((result = readResult())) break;
      cleanParams();
      throw new GodraError('DEAD', 'supervisor が結果を残さずに終了しました', { exit: EXIT.DEAD, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    }
    if (Date.now() > deadline) { cleanParams(); throw new GodraError('TIMEOUT', '起動の結果を待ちきれませんでした', { exit: EXIT.TIMEOUT }); }
    await new Promise((r) => setTimeout(r, 100));
  }
  fs.rmSync(resultFile, { force: true });
  if (!result.ok) throw new GodraError(result.error.code, result.error.message, { exit: result.error.exit ?? EXIT.GAME, hint: result.error.hint });
  const s = result.session;
  keepStartParams(proj.id, params, bootData, s.godotPid);
  return {
    data: { id: s.id, name: s.name, mode: s.mode, pid: s.godotPid, scene: s.scene, ...(lease ? { lease: { scenario: lease.scenario, expectedMs: lease.expectedMs, stealableAt: lease.stealableAt, ...(window ? { slot: lease.slot, position: window.position, resolution: window.resolution } : {}) } } : {}) },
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
  if (positionals[0] === undefined && !values.group) await addProjectState(s, r, values);
  const scene = r.scene ? path.basename(r.scene) : '(no scene)';
  const lines = [`${emerald(scene)} f=${r.frames} t=${r.time.toFixed(2)}s ${r.paused ? 'frozen' : 'running'} nodes=${r.nodes}`];
  if (r.node) flatten(r.node, 0, lines);
  for (const w of r.watched ?? r.group ?? []) lines.push(`${w.path} ${blue(w.type)} ${propsLine(w.state)}`.trimEnd());
  for (const [name, v] of Object.entries(r.plugins ?? {})) lines.push(`plugin ${blue(name)} ${short(v)}`);
  return { data: r, text: clip(lines).join('\n') };
}

// 全体の state には、watch グループの外の _godra_state() を持つノードと、プラグインの状態も足す（bridge/ext/plugin.gd）。
// 取れなくても（古いセッションなど）、state は止めない
async function addProjectState(s, r, values) {
  const ms = parseDuration(values.timeout, '--timeout');
  const max = intOf(values.max, '--max', { min: 1, max: 10000 });
  let extra;
  try {
    extra = await ctlRequest(s.sock, 'dx_state', { max, timeoutMs: ms }, ms + 5000);
  } catch (e) {
    if (e.code !== 'UNKNOWN_CMD') r.warnings = [`プロジェクトの状態を取れませんでした: ${e.message}`];
    return;
  }
  const seen = new Set((r.watched ?? []).map((w) => w.path));
  const more = extra.nodes.filter((n) => !seen.has(n.path)).slice(0, Math.max(0, max - seen.size));
  if (more.length) r.watched = [...(r.watched ?? []), ...more];
  if (Object.keys(extra.plugins).length) r.plugins = extra.plugins;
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
// headless で固定 fps のままだと、ゲームの時間は実時間より速く進む（描画の待ちが無い）。動かし始めるときに知らせる
const FAST_HINT = 'headless は実時間より速く進みます。実時間で進めるには start --realtime';
async function thaw(args) {
  const { values } = parse(args, { timeout: { type: 'string', default: '10s' } });
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'thaw', { timeoutMs: ms }, ms + 5000);
  const fast = s.mode === 'headless' && s.realtime === false;
  return { data: fast ? { ...r, hint: FAST_HINT } : r, text: fast ? `running\nhint: ${FAST_HINT}` : 'running' };
}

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
  const prot = protectNegatives(args);
  const { values, positionals: rawPositionals } = parse(prot.args, {
    ...OPTION_DEFS, 'then-step': { type: 'string' }, timeout: { type: 'string', default: '20s' },
  }, true);
  const positionals = rawPositionals.map(prot.restore);
  if (values.space !== undefined && !['viewport', 'window'].includes(values.space)) throw new GodraError('USAGE', '--space は viewport | window', { exit: EXIT.USAGE, hint: 'viewport（既定）は godra state の座標。window は、ウィンドウのピクセル座標をそのまま使う' });
  const [kind, ...rest] = positionals;
  let events;
  if (kind === 'seq') {
    const file = rest[0];
    let body;
    try { body = JSON.parse(file === '-' || !file ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8')); } catch (e) {
      throw new GodraError('USAGE', `seq の JSON を読めません（${e.message}）`, { exit: EXIT.USAGE });
    }
    if (!Array.isArray(body)) throw new GodraError('USAGE', 'seq は { kind, … } の配列です', { exit: EXIT.USAGE, hint: `kind: ${KINDS.join(' | ')}` });
    events = body.map((e) => normalizeEvent(e, 'seq'));
  } else {
    events = [eventFromCli(kind, rest, values)];
  }
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const q = await ctlRequest(s.sock, 'input', { events, timeoutMs: ms }, ms + 5000);
  const queuedLine = `queued ${q.queued} ev${q.frozen ? ' (use step)' : ''}${q.span >= 2 ? ` [last +${q.span}f]` : ''}`;
  if (!values['then-step']) {
    return { data: q, text: [queuedLine, ...(q.warnings ?? []).map((w) => `warning: ${w}`)].join('\n') };
  }
  const r = await ctlRequest(s.sock, 'step', { n: parseWhen(values['then-step'], '--then-step'), reports: [], timeoutMs: ms }, ms + 5000);
  return { data: { ...q, step: r }, text: [`queued ${q.queued} ev`, ...(q.warnings ?? []).map((w) => `warning: ${w}`), stepText(r)].join('\n') };
}

async function shot(args) {
  const { values } = parse(args, {
    o: { type: 'string', short: 'o' }, mkdir: { type: 'boolean' }, 'no-mkdir': { type: 'boolean' }, 'max-width': { type: 'string' }, node: { type: 'string' }, timeout: { type: 'string', default: '15s' },
    compare: { type: 'string' }, tolerance: { type: 'string' }, 'pixel-tolerance': { type: 'string' }, mask: { type: 'string', multiple: true }, update: { type: 'boolean' }, 'diff-out': { type: 'string' },
  });
  const cmp = readCompareOptions(values); // 撮る前に、フラグのおかしさを知らせる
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
  // 画像は、こちらが指定した out に保存される。ブリッジの応答の path は信頼しない（読むのも、表示するのも out）
  if (!cmp) return { data: { ...r, path: out }, text: out };
  const c = finishCompare(cmp, out);
  return { data: { ...r, path: out, ...c.data }, text: `${out}\n${c.text}` };
}

async function gui(args) {
  // --json や -s が前にあっても、サブコマンド（ls / extend）を取り出せるように読む
  const first = parse(args, {}, true);
  const sub = first.positionals[0];
  const rest = args.filter((a, i) => !(a === sub && i === args.indexOf(sub)));
  if (sub === 'ls') {
    const leases = currentLeases();
    const q = queueList();
    const lines = [];
    if (!leases.length) lines.push('(GUI は空いています)');
    for (const l of leases) {
      const elapsed = Date.now() - l.startedAt;
      lines.push(`${emerald(l.name)} ${l.scenario ? `'${l.scenario}'` : '(シナリオ名なし)'} 経過 ${duration(elapsed)}／想定 ${duration(l.expectedMs)}／奪えるのは ${duration(l.stealableAt - l.startedAt)} 以降（${l.stealableAt > Date.now() ? `あと ${duration(l.stealableAt - Date.now())}` : amber('奪える')}）`);
    }
    for (const w of q) lines.push(`待ち: ${w.name}（${duration(Date.now() - w.since)}）`);
    return { data: { lease: leases[0] ?? null, leases, max: maxGui(), queue: q }, text: lines.join('\n') };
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
  let closed = false; // 読み手がパイプを閉じた（`| head` など）
  process.stdout.once('error', () => { closed = true; });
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
  while (!closed) {
    await new Promise((r) => setTimeout(r, 200));
    let r;
    try { r = readFrom(file, mark); } catch { break; }
    if (r.size < mark) { mark = 0; carry = ''; decoder = new StringDecoder('utf8'); continue; } // --restart などで作り直された
    mark += r.buf.length;
    emit(decoder.write(r.buf));
    const live = readSession(proj.id);
    if (r.buf.length === 0 && !(live && isAlive(live.pid))) break; // セッションが終わり、読み切った
  }
  if (closed) return {};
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
  const project = projectConfig();
  const profile = activeProfile(project);
  const rows = Object.entries(SETTINGS).map(([key, d]) => {
    const r = resolveSetting(key);
    return { key, env: d.env, value: r.value, default: d.default, doc: d.doc, source: r.source, ...(r.detail ? { detail: r.detail } : {}), ...(r.ignored ? { ignored: r.ignored } : {}) };
  });
  const from = (r) => ({ env: `環境変数 ${r.env}`, profile: `プロファイル ${r.detail}`, 'godra.toml': `godra.toml ${r.detail}`, 'config.json': 'config.json', default: '' }[r.source]);
  const line = (r) => `${r.key.padEnd(22)} ${String(r.value === '' ? '-' : r.value).padEnd(10)} ${r.value === r.default ? '(既定)' : amber('(変更済み)')}  ${r.env}${from(r) ? `  ← ${from(r)}` : ''}${r.ignored ? `  ${amber(`（godra.toml の ${JSON.stringify(r.ignored[0])} は無視）`)}` : ''}\n    ${r.doc}`;
  const head = [profile ? `profile: ${profile}` : '', project.file ? `godra.toml: ${project.file}` : ''].filter(Boolean);
  return {
    data: rows,
    text: `${head.length ? `${head.join('\n')}\n\n` : ''}${rows.map(line).join('\n')}\n\n優先順位: フラグ > 環境変数 > プロファイル > godra.toml > ${path.join(stateDir(), 'config.json')} > 既定値`,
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
  const { values } = parse(args, { all: { type: 'boolean' }, label: { type: 'string', multiple: true } });
  const rows = psRows(listSessions(), values.label ?? []);
  const line = (s) => [
    blue(s.id), emerald(s.name.padEnd(24)), s.mode, s.status, duration(s.uptimeMs),
    s.commit ? `${s.branch ?? '(detached)'}@${s.commit}` : '',
    s.cpu === null ? '' : `cpu=${s.cpu}% mem=${bytesText(s.memBytes)}`,
    labelText(s.labels), s.scene ? path.basename(s.scene) : '',
  ].filter(Boolean).join(' ');
  return { data: rows, text: rows.length ? rows.map(line).join('\n') : '(no sessions)' };
}

// 拡張コマンド（src/cli/cmd/*.js）が使う共通の道具
export { parse, target, liveSession, parseDuration, parseWhen, short, clip, stepText, fillWait, catalog };
