// godra flaky: 同じシナリオを何度も流し、失敗率・失敗した step・所要時間のばらつきをまとめる（純粋な集計）。

export function stats(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const at = (q) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
  const mid = Math.floor(s.length / 2);
  return {
    min: s[0], max: s[s.length - 1], mean: Math.round(mean), median: s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2), p95: at(0.95),
    stddev: Math.round(Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / s.length)),
  };
}

// 同じ失敗をまとめる鍵。時刻・フレーム数・アドレスのような、毎回変わる数は除く
const normalize = (t) => String(t ?? '').replace(/0x[0-9a-f]+/gi, '0x?').replace(/\d+(\.\d+)?(ms|s|f)\b/g, '?$2').replace(/t=\d+(\.\d+)?/g, 't=?');

// runs: 1 つのシナリオの、実行ごとの結果（testrunner の結果の形）
export function analyze(name, file, runs) {
  const done = runs.filter((r) => !r.skipped);
  const failed = done.filter((r) => !r.ok);
  const groups = new Map();
  for (const r of failed) {
    const s = r.failedStep;
    const message = s ? (s.err || s.out || '').split('\n')[0] : r.error ?? '';
    const key = `${s?.position ?? '-'}|${s?.code ?? '-'}|${normalize(message)}`;
    const g = groups.get(key) ?? { step: s?.position ?? null, argv: s?.argv ?? null, name: s?.name ?? null, exitCode: s?.code ?? null, message, count: 0 };
    g.count += 1;
    groups.set(key, g);
  }
  // step ごとの所要時間（実行できた回だけ）
  const steps = new Map();
  for (const r of done) {
    for (const s of r.steps) {
      const e = steps.get(s.position) ?? { step: s.position, argv: s.argv, ms: [], failed: 0 };
      e.ms.push(s.durationMs);
      if (!s.ok && !s.allowFail) e.failed += 1;
      steps.set(s.position, e);
    }
  }
  const failureRate = done.length ? failed.length / done.length : 0;
  return {
    name, file, runs: done.length, passed: done.length - failed.length, failed: failed.length,
    failureRate: Math.round(failureRate * 1000) / 1000,
    verdict: !failed.length ? 'stable' : failed.length === done.length ? 'failing' : 'flaky',
    failures: [...groups.values()].sort((a, b) => b.count - a.count),
    durationMs: stats(done.map((r) => r.durationMs)),
    steps: [...steps.values()].sort((a, b) => a.step - b.step).map(({ ms, ...e }) => ({ ...e, runs: ms.length, durationMs: stats(ms) })),
  };
}

const pct = (x) => `${Math.round(x * 1000) / 10}%`;

export function flakyText(list) {
  const out = [];
  for (const a of list) {
    const mark = { stable: '✓ 安定', flaky: '~ フレーキー', failing: '✗ 毎回失敗' }[a.verdict];
    const d = a.durationMs;
    out.push(`${mark}  ${a.name}  (${a.file})`);
    out.push(`  ${a.runs} 回中 ${a.failed} 回失敗（失敗率 ${pct(a.failureRate)}）${d ? `、所要時間 中央値 ${d.median}ms（${d.min}〜${d.max}ms、標準偏差 ${d.stddev}ms）` : ''}`);
    for (const f of a.failures) {
      out.push(`  ×${f.count} ${f.step ? `step ${f.step} ${JSON.stringify(f.argv)} exit ${f.exitCode}` : 'シナリオの実行'}${f.message ? `: ${f.message}` : ''}`);
    }
  }
  return out.join('\n');
}
