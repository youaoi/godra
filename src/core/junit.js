// JUnit XML の書き出し（純粋関数。ファイルにも時計にも触らない）。
// 入力は testrunner が返す結果の配列（src/core/testreport.js の形）。
import { failureDetail, failureMessage, failureType } from './testreport.js';

// XML 1.0 で使えない文字（制御文字・単独のサロゲートなど）は U+FFFD にする
const INVALID = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

export function escapeXml(s) {
  return String(s ?? '')
    .replace(INVALID, '\uFFFD')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// 属性の中の改行・タブは、読む側で空白にならないよう、文字参照にする
export function escapeAttr(s) {
  return escapeXml(s).replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');
}

const seconds = (ms) => (Math.max(0, ms ?? 0) / 1000).toFixed(3);

// 結果ファイルのパス（a/b/x.scenario.json）→ classname（a.b）
function classnameOf(file) {
  const dir = String(file ?? '').split('/').slice(0, -1).filter((x) => x && x !== '.' && x !== '..');
  return dir.length ? dir.join('.') : 'godra';
}

function testcase(r) {
  const attrs = `classname="${escapeAttr(classnameOf(r.file))}" name="${escapeAttr(r.name)}" file="${escapeAttr(r.file)}" time="${seconds(r.durationMs)}"`;
  const body = [];
  if (r.skipped) {
    body.push(`      <skipped message="${escapeAttr(r.skipReason ?? 'スキップしました')}"/>`);
  } else if (!r.ok) {
    body.push(`      <failure message="${escapeAttr(failureMessage(r))}" type="${escapeAttr(failureType(r))}">${escapeXml(failureDetail(r))}</failure>`);
  } else {
    // 成功したが、途中で失敗した試行があるもの（Surefire の flakyFailure と同じ形）
    for (const f of r.retriedFailures ?? []) {
      body.push(`      <flakyFailure message="${escapeAttr(f.message)}" type="${escapeAttr(f.type ?? 'StepFailed')}">${escapeXml(f.detail)}</flakyFailure>`);
    }
    if (r.flaky) body.push(`      <system-out>${escapeXml(`flaky: ${r.attempts} 回目で成功しました`)}</system-out>`);
  }
  return body.length ? `    <testcase ${attrs}>\n${body.join('\n')}\n    </testcase>` : `    <testcase ${attrs}/>`;
}

// report = { name?, results, durationMs, timestamp?（ISO 8601）, hostname? }
export function toJunit({ name = 'godra', results, durationMs = 0, timestamp, hostname }) {
  const total = results.length;
  const failures = results.filter((r) => !r.skipped && !r.ok).length;
  const skipped = results.filter((r) => r.skipped).length;
  const counts = `tests="${total}" failures="${failures}" errors="0" skipped="${skipped}" time="${seconds(durationMs)}"`;
  const extra = `${timestamp ? ` timestamp="${escapeAttr(timestamp)}"` : ''}${hostname ? ` hostname="${escapeAttr(hostname)}"` : ''}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${escapeAttr(name)}" ${counts}>`,
    `  <testsuite name="${escapeAttr(name)}" ${counts}${extra}>`,
    ...results.map(testcase),
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}
