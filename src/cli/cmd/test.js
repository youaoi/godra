// godra test: シナリオ（*.scenario.json と、"godra": 1 を持つ *.json）をまとめて実行し、結果を出す
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, target, parseDuration } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { intOf, setting } from '../../core/config.js';
import { discover, applyFilter } from '../../core/testfiles.js';
import { runSuite } from '../../core/testrunner.js';
import { consoleText, resultLine, summarize, toTap } from '../../core/testreport.js';
import { toJunit } from '../../core/junit.js';
import { amber, emerald } from '../format.js';

export const help = [
  '  test [files|dirs|globs…] [--jobs N] [--junit out.xml] [--tap] [--artifacts dir] [--retries N] [--bail] [--filter <グロブ>] [--timeout 10m] [--no-exec]',
  '        シナリオを実行して、結果（1 シナリオ 1 行と、失敗の詳細）を出す。全部成功で 0、失敗があれば 1、実行できるシナリオが無ければ 2。',
  '        --jobs 2 以上は、シナリオごとにプロジェクトを一時フォルダへコピーして並列に動かす（元のプロジェクトは変わらない）。',
  '        --retries N は失敗したものだけ再実行（成功したらフレーキーの印）。--artifacts の既定は ./godra-artifacts（失敗のときだけ作る）。',
  '        成果物のフォルダは cwd にできるので、.gitignore に godra-artifacts/ を足してください。',
  '        --json は { ok, total, passed, failed, flaky, skipped, durationMs, results }。--exit-zero は失敗でも 0 で終わる（MCP 用）',
  '        --no-exec は godra run と同じ（exec 系の step と --godot を拒否し、start に --no-exec を足す）',
];

const NO_SCENARIOS = (hint) => new GodraError('NO_SCENARIOS', '実行できるシナリオがありません', { exit: EXIT.USAGE, hint });

export const commands = {
  test: async (args) => {
    const { values, positionals } = parse(args, {
      jobs: { type: 'string', default: '1' },
      junit: { type: 'string' },
      tap: { type: 'boolean' },
      artifacts: { type: 'string', default: './godra-artifacts' },
      retries: { type: 'string', default: '0' },
      bail: { type: 'boolean' },
      filter: { type: 'string', multiple: true },
      timeout: { type: 'string', default: '10m' },
      'exit-zero': { type: 'boolean' },
      'no-exec': { type: 'boolean' },
    }, true);
    const jobs = intOf(values.jobs, '--jobs', { min: 1, max: 32 });
    const retries = intOf(values.retries, '--retries', { min: 0, max: 20 });
    const timeoutMs = parseDuration(values.timeout, '--timeout');
    const wantJson = !!values.json || process.env.GODRA_FORMAT === 'json';
    const cwd = process.cwd();
    const noExec = !!values['no-exec'] || setting('exec.disable');
    const artifactsDir = path.resolve(cwd, values.artifacts);

    const found = discover(positionals, { cwd, skip: [artifactsDir] });
    const list = applyFilter(found, values.filter);
    if (list.length === 0) {
      throw NO_SCENARIOS(found.length ? '--filter に合うシナリオがありません' : '*.scenario.json か、"godra": 1 を持つ *.json を置いて、パスを渡してください');
    }
    const proj = target(values);
    if (!proj.dir) throw new GodraError('USAGE', 'プロジェクトのフォルダが分かりません', { exit: EXIT.USAGE, hint: 'Godot プロジェクトの中で実行してください' });

    const stream = !wantJson && !values.tap;
    const { results, durationMs } = await runSuite(list, {
      projectDir: proj.dir, jobs, retries, bail: !!values.bail, timeoutMs, artifactsDir, originCwd: cwd, noExec,
      onResult: stream ? (r) => process.stdout.write(`${resultLine(r, { ok: emerald, warn: amber })}\n`) : undefined,
    });
    const summary = summarize(results, durationMs);

    if (values.junit) {
      const file = path.resolve(cwd, values.junit);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, toJunit({ name: 'godra', results, durationMs, timestamp: new Date().toISOString(), hostname: os.hostname() }));
    }
    if (!summary.ok && !values['exit-zero']) process.exitCode = EXIT.GAME;

    const data = { ...summary, results };
    if (values.tap && !wantJson) return { data, text: toTap(results).trimEnd() };
    return { data, text: consoleText(results, summary) };
  },
};
