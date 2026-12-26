// start: ゲームの起動（フラグの検証 → スロット・GUI の貸出 → supervisor を spawn して結果を待つ）。
// 依存の向き: ../args.js（引数の解析）・../format.js・core/。session-target.js は使わない（start は cwd のプロジェクトを findProject で直接決める）。
// 起動そのものは supervisor（bin/godra.js __supervise）に任せ、結果ファイルを待つだけ。
// start は、ブレークポイント指定のときだけ ../cmd/debug.js に回す（実行時の動的 import。静的には cmd/*.js に依存しない）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from '../../core/errors.js';
import { findProject } from '../../core/project.js';
import { sessionDir } from '../../core/paths.js';
import { isAlive, reapStale, readSession, stopSession } from '../../core/session.js';
import { blue, duration, emerald } from '../format.js';
import { acquire, checkGrace, checkScenario, config as guiConfig, maxGui, release as releaseLease } from '../../core/gui.js';
import { parseDuration as parseDur } from '../../core/time.js';
import { setting, SETTINGS } from '../../core/config.js';
import { pluginSpec } from '../../core/dx-project.js';
import { sdkNeedsImport } from '../../core/dx-init.js';
import { applyStartFlags, keepBootData, keepStartParams } from '../../core/timectl.js';
import { checkName, gitInfo, parseLabel, updateLabels } from '../../core/fleet.js';
import { acquireSlot } from '../../core/fleet-limits.js';
import { shareCache } from '../../core/fleet-cache.js';
import { placeWindow } from '../../core/fleet-layout.js';
import { fillWait, parse, parseDuration } from '../args.js';

export async function start(args) {
  args = fillWait(args);
  // ブレークポイント・エラー時の停止は、起動時にデバッガをつなぐ必要があるので debug start に回す
  const own = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  if (own.some((a) => /^--(break|break-on-error|max-pause)(=|$)/.test(a))) return (await import('../cmd/debug.js')).commands.debug(['start', ...args]);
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
    'no-takeover': { type: 'boolean' },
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
        proj, scenario: values.scenario, grace, noSteal: !!values['no-steal'] || (setting('gui.noSteal') && !values.steal), takeover: !values['no-takeover'], // --no-takeover: 期限切れの貸出も奪わない（空きが無ければ GUI_BUSY）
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
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../../bin/godra.js', import.meta.url)), '__supervise', paramFile], {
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
