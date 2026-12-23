// `godra test` の結果の整形（純粋関数）。結果 1 件の形は src/core/testrunner.js の normalize() を見る:
//   { name, file, ok, skipped, flaky, attempts, durationMs, error?, failedStep?, steps, artifacts, retriedFailures }

// 長い出力は、頭と尻尾を残して間を省く
export function clip(s, max = 4000) {
  const t = String(s ?? '');
  if (t.length <= max) return t;
  const half = Math.floor(max / 2);
  return `${t.slice(0, half)}\n…（${t.length - max} 文字を省略）…\n${t.slice(-half)}`;
}

const argvText = (argv) => JSON.stringify(argv ?? []);

export function failureType(r) {
  return r.failedStep ? 'StepFailed' : 'ScenarioError';
}

// 1 行の要約
export function failureMessage(r) {
  const s = r.failedStep;
  if (s) return `step ${s.position}${s.name ? `「${s.name}」` : ''} が失敗しました: ${argvText(s.argv)}（exit ${s.code}）`;
  return r.error ?? '失敗しました';
}

// 失敗の詳細（失敗した step の argv・終了コード・出力）
export function failureDetail(r) {
  const s = r.failedStep;
  const lines = [];
  if (s) {
    lines.push(`step ${s.position}${s.name ? `「${s.name}」` : ''}: ${argvText(s.argv)}`, `exit code: ${s.code}`);
    if (r.error) lines.push(`error: ${r.error}`);
    if (s.out?.trim()) lines.push('--- out', clip(s.out.trimEnd()));
    if (s.err?.trim()) lines.push('--- err', clip(s.err.trimEnd()));
  } else {
    lines.push(`error: ${r.error ?? '失敗しました'}`);
  }
  if (r.artifacts?.length) lines.push('--- artifacts', ...r.artifacts);
  return lines.join('\n');
}

export function summarize(results, durationMs) {
  const run = results.filter((r) => !r.skipped);
  const failed = run.filter((r) => !r.ok).length;
  return {
    ok: failed === 0,
    total: results.length,
    passed: run.length - failed,
    failed,
    flaky: run.filter((r) => r.ok && r.flaky).length,
    skipped: results.length - run.length,
    durationMs,
  };
}

const tapText = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/#/g, '\\#');
const indent = (s, n) => String(s).split('\n').map((l) => `${' '.repeat(n)}${l}`).join('\n');

// TAP 13
export function toTap(results) {
  const out = ['TAP version 13', `1..${results.length}`];
  results.forEach((r, i) => {
    const n = i + 1;
    const name = tapText(r.name);
    if (r.skipped) {
      out.push(`ok ${n} - ${name} # SKIP ${tapText(r.skipReason ?? 'スキップ')}`);
    } else if (r.ok) {
      out.push(`ok ${n} - ${name}${r.flaky ? ` (flaky: ${r.attempts} 回目で成功)` : ''}`);
      out.push('  ---', `  duration_ms: ${Math.round(r.durationMs ?? 0)}`, `  file: ${JSON.stringify(r.file)}`, '  ...');
    } else {
      out.push(`not ok ${n} - ${name}`);
      out.push('  ---', `  message: ${JSON.stringify(failureMessage(r))}`, `  file: ${JSON.stringify(r.file)}`, `  duration_ms: ${Math.round(r.durationMs ?? 0)}`);
      if (r.failedStep) out.push(`  step: ${r.failedStep.position}`, `  argv: ${argvText(r.failedStep.argv)}`, `  exit_code: ${r.failedStep.code}`);
      out.push('  output: |', indent(failureDetail(r), 4), '  ...');
    }
  });
  return `${out.join('\n')}\n`;
}

const sec = (ms) => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;

// 端末に出す 1 シナリオ 1 行。paint は色づけ（{ ok, warn } の関数）
export function resultLine(r, paint = { ok: (s) => s, warn: (s) => s }) {
  if (r.skipped) return `- ${r.name}  スキップ（${r.skipReason ?? ''}）`.replace('（）', '');
  if (!r.ok) return `${paint.warn('✗')} ${r.name}  ${sec(r.durationMs)}${r.attempts > 1 ? `  （${r.attempts} 回試行）` : ''}`;
  if (r.flaky) return `${paint.warn('~')} ${r.name}  ${sec(r.durationMs)}  フレーキー（${r.attempts} 回目で成功）`;
  return `${paint.ok('✓')} ${r.name}  ${sec(r.durationMs)}`;
}

export function summaryLine(s) {
  const parts = [`${s.passed} 成功`, `${s.failed} 失敗`];
  if (s.flaky) parts.push(`${s.flaky} フレーキー`);
  if (s.skipped) parts.push(`${s.skipped} スキップ`);
  return `${s.total} 件: ${parts.join('、')}（${sec(s.durationMs)}）`;
}

// 失敗の詳細と、まとめ（1 行ずつの進捗は、終わるたびに別に出す）
export function consoleText(results, summary) {
  const out = [];
  const failed = results.filter((r) => !r.skipped && !r.ok);
  if (failed.length) {
    out.push('', '失敗の詳細');
    for (const r of failed) out.push('', `✗ ${r.name}  (${r.file})`, indent(failureDetail(r), 2));
  }
  const flaky = results.filter((r) => r.ok && r.flaky);
  if (flaky.length) {
    out.push('', 'フレーキー（再実行で成功）');
    for (const r of flaky) out.push(`  ~ ${r.name}  (${r.file})  ${r.attempts} 回目で成功`);
  }
  const warned = results.filter((r) => r.warnings?.length);
  if (warned.length) {
    out.push('', '警告');
    for (const r of warned) out.push(...r.warnings.map((w) => `  ${r.name}: ${w}`));
  }
  out.push('', summaryLine(summary));
  return out.join('\n');
}
