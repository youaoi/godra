#!/usr/bin/env node
// 失敗したファイルの再実行つきのテストランナー（package.json の test / test:fast から呼ぶ）。
// `node --test` と同じ引数（--test-concurrency=N、ファイル、--test-name-pattern など）を、そのまま受け取る。
//
//   1. 全ファイルを `node --test` で流す。
//   2. 落ちたファイルだけを、ほかが全部終わってから、単独（--test-concurrency=1）で 1 回だけ再実行する。
//   3. 再実行で通ったものは「不安定（flaky）」として一覧に出す。終了コードは 0 にしない（GODRA_TEST_RETRY_OK=1 のときだけ 0）。
//      再実行でも落ちたものは、そのまま失敗。成功は隠さない。
//   4. 最後に、枠（test/helpers/gate.mjs）で待った回数と合計時間、負荷待ちの回数を 1 行で出す。
//
// 安全弁の調整（フラグは環境変数と同じ。フラグが優先）:
//   --no-gate            枠・負荷待ち・scaled() をすべて無効にする（GODRA_TEST_GATE=0）
//   --slots=N            同時に走るファイルの数（GODRA_TEST_SLOTS）
//   --gate-wait=20m      枠を待つ期限（GODRA_TEST_GATE_WAIT）
//   --max-load=N         1 分の負荷平均のしきい値（GODRA_TEST_MAX_LOAD）
//   --load-wait=10m      負荷・メモリを待つ期限（GODRA_TEST_LOAD_WAIT）
//   --min-free-mem=10%   空きメモリの下限。0 で見ない（GODRA_TEST_MIN_FREE_MEM）
//   --no-retry           落ちたファイルを再実行しない（GODRA_TEST_RETRY=0）
//   --retry-ok           再実行で通る不安定だけなら終了コード 0（GODRA_TEST_RETRY_OK=1）
//   `--flag N` と `--flag=N` のどちらも書ける。node --test 側のフラグ（--test-concurrency など）は、そのまま渡す。
// 環境変数: GODRA_TEST_RETRY_OK=1（不安定なだけなら 0 で終える）。GODRA_TEST_RETRY=0（再実行しない）。ほかの GODRA_TEST_* は gate.mjs を参照。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gateConfig } from '../test/helpers/gate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPORTER = path.join(here, 'test-reporter.mjs');
const log = (msg) => process.stderr.write(`[godra-test] ${msg}\n`);

// 値を次の引数に取るフラグ（`--flag value` の形）。`--flag=value` の形は、そのまま 1 つの引数として扱う
const VALUE_FLAGS = new Set([
  '--test-concurrency', '--test-name-pattern', '--test-skip-pattern', '--test-timeout', '--test-reporter', '--test-reporter-destination',
  '--test-shard', '--test-isolation', '--test-coverage-include', '--test-coverage-exclude', '--import', '--require', '-r', '--env-file',
]);
const DROP_ON_RETRY = ['--test-concurrency', '--test-shard']; // 再実行は、落ちたファイルを単独で（シャードも、並列数も関係ない）

// 安全弁のフラグ（このランナー自身のもの）。環境変数に直して、node --test に渡す引数からは除く
const GATE_VALUE_FLAGS = { '--slots': 'GODRA_TEST_SLOTS', '--gate-wait': 'GODRA_TEST_GATE_WAIT', '--max-load': 'GODRA_TEST_MAX_LOAD', '--load-wait': 'GODRA_TEST_LOAD_WAIT', '--min-free-mem': 'GODRA_TEST_MIN_FREE_MEM' };
const GATE_SWITCH_FLAGS = { '--no-gate': ['GODRA_TEST_GATE', '0'], '--no-retry': ['GODRA_TEST_RETRY', '0'], '--retry-ok': ['GODRA_TEST_RETRY_OK', '1'] };
export function gateFlags(argv, env = process.env) {
  const rest = [];
  const errors = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const name = flagNameOf(a);
    if (Object.hasOwn(GATE_SWITCH_FLAGS, name) && !a.includes('=')) { const [k, v] = GATE_SWITCH_FLAGS[name]; env[k] = v; continue; }
    if (Object.hasOwn(GATE_VALUE_FLAGS, name)) {
      const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : (argv[i + 1]?.startsWith('--') ? undefined : argv[++i]);
      if (value === undefined || value === '') { errors.push(`${name} には値が要ります（例: ${name}=2）`); continue; }
      env[GATE_VALUE_FLAGS[name]] = value;
      continue;
    }
    rest.push(a);
  }
  return { rest, errors };
}
const flagNameOf = (a) => a.split('=')[0];

// 有効な安全弁の値を、起動時に 1 行で出す
export function gateBanner(env = process.env) {
  if (env.GODRA_TEST_GATE === '0') return '安全弁: 無効（--no-gate / GODRA_TEST_GATE=0）';
  const c = gateConfig(env);
  const min = c.minFree ? (c.minFree.ratio !== undefined ? `${Math.round(c.minFree.ratio * 100)}%` : `${c.minFree.bytes}B`) : '見ない';
  const retry = env.GODRA_TEST_RETRY === '0' ? 'しない' : env.GODRA_TEST_RETRY_OK === '1' ? 'する（不安定だけなら成功）' : 'する';
  return `安全弁: 枠 ${c.slots} / 負荷しきい値 ${Math.round(c.maxLoad * 10) / 10} / 空きメモリ下限 ${min} / 再実行 ${retry}（調整: --slots --max-load --min-free-mem --no-retry --no-gate。CONTRIBUTING.md）`;
}

export function splitArgs(argv) {
  const flags = []; const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('-')) {
      flags.push(a);
      if (!a.includes('=') && VALUE_FLAGS.has(a) && i + 1 < argv.length) flags.push(argv[++i]);
    } else files.push(a);
  }
  return { flags, files };
}

const flagName = (a) => a.split('=')[0];
export function dropFlags(flags, names) {
  const out = [];
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    if (names.includes(flagName(a))) { if (!a.includes('=') && i + 1 < flags.length) i++; continue; }
    out.push(a);
  }
  return out;
}
const countFlag = (flags, name) => flags.filter((a) => flagName(a) === name).length;

// reporter を決める。ユーザーが渡していれば、それを使う（destination が足りなければ stdout を補う）。無ければ node の既定と同じ（TTY なら spec、そうでなければ Node 23 以降は spec、それ以前は tap）。
// extra: 自前の reporter を足すか（失敗ファイルの一覧を、ファイルに出す）
export function reporterFlags(flags, { extra = null, tty = process.stdout.isTTY, major = Number(process.versions.node.split('.')[0]) } = {}) {
  const out = [...flags];
  const nRep = countFlag(flags, '--test-reporter');
  const nDest = countFlag(flags, '--test-reporter-destination');
  if (nRep === 0) {
    if (!extra) return out; // 既定のまま
    out.push(`--test-reporter=${tty || major >= 23 ? 'spec' : 'tap'}`, '--test-reporter-destination=stdout');
  } else {
    for (let i = nDest; i < nRep; i++) out.push('--test-reporter-destination=stdout');
  }
  if (extra) out.push(`--test-reporter=${REPORTER}`, `--test-reporter-destination=${extra}`);
  return out;
}

let current = null;
let interrupted = null;
function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', env });
    current = child;
    child.on('error', (e) => { current = null; log(`node を起動できません: ${e.message}`); resolve({ code: 1 }); });
    child.on('close', (code, signal) => { current = null; resolve({ code: code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1), signal }); });
  });
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { interrupted = sig; try { current?.kill(sig); } catch { /* もう終わっている */ } if (!current) process.exit(128 + (os.constants.signals[sig] ?? 0)); });
}

export function summarizeStats(text) {
  const rows = text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const gate = rows.filter((r) => r.gateWaited);
  const load = rows.filter((r) => r.loadWaited);
  const sec = (ms) => (ms / 1000).toFixed(1);
  const sum = (a, k) => a.reduce((s, r) => s + (r[k] ?? 0), 0);
  const timedOut = rows.filter((r) => r.gateTimedOut || r.loadTimedOut).length;
  return {
    files: rows.length, gateWaits: gate.length, gateWaitMs: sum(gate, 'gateWaitMs'), loadWaits: load.length, loadWaitMs: sum(load, 'loadWaitMs'), timedOut,
    line: rows.length === 0
      ? '枠: 記録なし（GODRA_TEST_GATE=0、または枠を使うファイルが無い）'
      : `枠で待った: ${gate.length} 回（合計 ${sec(sum(gate, 'gateWaitMs'))} 秒） / 負荷待ち: ${load.length} 回（合計 ${sec(sum(load, 'loadWaitMs'))} 秒） / 枠を通ったファイル: ${rows.length}${timedOut ? ` / 期限切れで進んだ: ${timedOut}` : ''}`,
  };
}

async function main() {
  const { rest: argv, errors } = gateFlags(process.argv.slice(2));
  if (errors.length) { for (const e of errors) log(e); process.exit(2); }
  if (argv.includes('--watch') || argv.includes('--help') || argv.includes('-h')) {
    process.exit((await run(['--test', ...argv], process.env)).code); // 再実行と合わない指定は、node --test にそのまま渡す
  }
  let { flags, files } = splitArgs(argv);
  if (files.length === 0) {
    files = fs.readdirSync('test').filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join('test', f));
    if (files.length === 0) { log('テストファイルが見つかりません（test/*.test.mjs）'); process.exit(1); }
  }
  log(gateBanner());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godra-test-run-'));
  const statsFile = path.join(tmp, 'gate-stats.jsonl');
  const failedFile = path.join(tmp, 'failed.json');
  const env = { ...process.env, GODRA_TEST_GATE_STATS: statsFile }; // フラグは gateFlags が process.env に反映済み
  let exitCode = 1;
  try {
    const first = await run(['--test', ...reporterFlags(flags, { extra: failedFile }), ...files], env);
    exitCode = first.code;
    let failed = null;
    try { failed = JSON.parse(fs.readFileSync(failedFile, 'utf8').trim().split('\n').at(-1)); } catch { /* 書けなかった（reporter が動く前に落ちた） */ }
    const retryOk = process.env.GODRA_TEST_RETRY_OK === '1';
    if (interrupted) {
      log(`${interrupted} で中断しました。再実行はしません`);
      exitCode = first.code || 128 + (os.constants.signals[interrupted] ?? 0);
    } else if (first.code === 0) {
      exitCode = 0;
    } else if (!Array.isArray(failed) || failed.length === 0) {
      log(`失敗しましたが（終了コード ${first.code}）、落ちたファイルを特定できませんでした。再実行はしません`);
    } else if (process.env.GODRA_TEST_RETRY === '0') {
      log(`失敗したファイル ${failed.length} 件（GODRA_TEST_RETRY=0 なので、再実行しません）`);
    } else {
      const rel = (f) => path.relative(process.cwd(), f) || f;
      log(`落ちたファイル ${failed.length} 件を、ほかが終わったので、単独で 1 回だけ再実行します: ${failed.map(rel).join(' ')}`);
      const retryFlags = reporterFlags(dropFlags(flags, DROP_ON_RETRY), {});
      const flaky = []; const still = [];
      for (const f of failed) {
        if (interrupted) break;
        log(`再実行: ${rel(f)}`);
        const r = await run(['--test', '--test-concurrency=1', ...retryFlags, f], env);
        (r.code === 0 ? flaky : still).push(f);
      }
      const bar = '='.repeat(60);
      const out = [bar];
      if (flaky.length) out.push(`不安定（flaky）: 落ちたが、再実行で通った ${flaky.length} 件`, ...flaky.map((f) => `  - ${rel(f)}`));
      if (still.length) out.push(`失敗: 再実行でも落ちた ${still.length} 件`, ...still.map((f) => `  - ${rel(f)}`));
      if (interrupted) out.push(`中断: ${interrupted}（残りは再実行していません）`);
      out.push(bar);
      process.stderr.write(`${out.join('\n')}\n`);
      if (still.length || interrupted) exitCode = first.code || 1;
      else if (retryOk) { log('GODRA_TEST_RETRY_OK=1 なので、不安定なだけのときは終了コード 0 にします'); exitCode = 0; }
      else { log('再実行で通っても、不安定なファイルがあるので終了コード 1 にします（GODRA_TEST_RETRY_OK=1 で 0 になります）'); exitCode = 1; }
    }
    let stats = '';
    try { stats = fs.readFileSync(statsFile, 'utf8'); } catch { /* 記録なし */ }
    log(summarizeStats(stats).line);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
