// JUnit XML を読む（GUT / gdUnit4 の出力を、godra test と同じ結果の形にするため）。依存は足さないので、要る分だけの小さな読み手。
import { GodraError, EXIT } from './errors.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? m;
  const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

const TOKEN = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+|<)/g;

export function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  for (const m of text.matchAll(TOKEN)) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) { if (stack.length > 1) stack.pop(); }
    else if (m[3] !== undefined) {
      const attrs = {};
      for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = unescape(a[2] ?? a[3]);
      const node = { name: m[3], attrs, children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] !== undefined) top.text += unescape(m[6]);
  }
  return root;
}

const seconds = (s) => (Number.isFinite(Number(s)) ? Math.round(Number(s) * 1000) : 0);

// JUnit XML → godra test の結果の配列（1 テストケース = 1 件）
export function junitToResults(text) {
  const root = parseXml(text);
  if (!root.children.some((c) => c.name === 'testsuites' || c.name === 'testsuite')) {
    throw new GodraError('UNIT_BAD_REPORT', 'テストの結果（JUnit XML）を読めません', { exit: EXIT.GAME });
  }
  const results = [];
  const walk = (node, suite) => {
    for (const c of node.children) {
      if (c.name === 'testsuite') walk(c, c.attrs.name ?? suite);
      else if (c.name === 'testsuites') walk(c, suite);
      else if (c.name === 'testcase') {
        const bad = c.children.filter((x) => x.name === 'failure' || x.name === 'error');
        const skip = c.children.find((x) => x.name === 'skipped');
        const cls = c.attrs.classname ?? suite ?? '';
        const file = c.attrs.file ?? suite ?? cls;
        const detail = bad.map((x) => [x.attrs.message, x.text.trim()].filter(Boolean).join('\n')).join('\n');
        results.push({
          name: cls && cls !== file ? `${cls}.${c.attrs.name ?? '?'}` : c.attrs.name ?? '?',
          file, ok: !bad.length, skipped: !bad.length && !!skip,
          ...(skip && !bad.length ? { skipReason: skip.text.trim() || skip.attrs.message || 'スキップ' } : {}),
          flaky: false, attempts: 1, durationMs: seconds(c.attrs.time), steps: [], artifacts: [], retriedFailures: [], failedStep: null,
          ...(bad.length ? { error: detail || '失敗しました' } : {}),
        });
      }
    }
  };
  walk(root, null);
  return results;
}
