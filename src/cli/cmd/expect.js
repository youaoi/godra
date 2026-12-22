// godra expect: 表明（assert）。式の表明（任意コードを評価する）と、ノードの検査（式を評価しない）
import { parse, liveSession, target, parseDuration } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { intOf } from '../../core/config.js';

export const help = [
  "  expect '<式>' [--timeout 5s] [--frames N] [--message <文>]   GDScript の式が真であることを表明する（偽なら exit 1、ASSERT_FAILED）",
  '        --timeout / --frames は、満たされるまで待つ（凍結中は step で進める）。式を評価するので --no-exec のセッションでは使えない',
  '  expect node <path> [--exists | --missing | --visible | --hidden | --prop <名前> --eq <値> [--approx 0.01] | --text <文字列> | --count <N> --group <名>]',
  '        [--timeout 5s] [--frames N] [--message <文>]   式を評価しない、安全なノード検査（--count は <path> の下のグループのノード数。path 省略で /root）',
];

const NODE_FLAGS = ['exists', 'missing', 'visible', 'hidden', 'prop', 'eq', 'approx', 'text', 'count', 'group'];

const show = (v) => (v === undefined ? 'null' : JSON.stringify(v));

async function expect(args) {
  const { values, positionals } = parse(args, {
    timeout: { type: 'string' }, frames: { type: 'string' }, message: { type: 'string' },
    exists: { type: 'boolean' }, missing: { type: 'boolean' }, visible: { type: 'boolean' }, hidden: { type: 'boolean' },
    prop: { type: 'string' }, eq: { type: 'string' }, approx: { type: 'string' }, text: { type: 'string' }, count: { type: 'string' }, group: { type: 'string' },
  }, true);
  const hasNodeFlag = NODE_FLAGS.some((k) => values[k] !== undefined);
  const isNode = positionals[0] === 'node' && (positionals.length === 2 || hasNodeFlag);

  // --- 引数を読む（セッションに触る前に、おかしければ exit 2）
  let cmd; let payload; let label;
  if (isNode) {
    if (positionals.length > 2) throw new GodraError('USAGE', 'expect node のパスは 1 つだけです', { exit: EXIT.USAGE });
    const checks = ['exists', 'missing', 'visible', 'hidden'].filter((k) => values[k]);
    if (values.prop !== undefined) checks.push('prop');
    if (values.text !== undefined) checks.push('text');
    if (values.count !== undefined) checks.push('count');
    if (checks.length !== 1) {
      throw new GodraError('USAGE', `検査は 1 つだけ指定してください（--exists | --missing | --visible | --hidden | --prop <名前> --eq <値> | --text <文字列> | --count <N> --group <名>）。指定: ${checks.length ? checks.map((c) => `--${c}`).join(' ') : 'なし'}`, { exit: EXIT.USAGE, hint: "godra expect --help" });
    }
    const check = checks[0];
    if (check === 'prop' && values.eq === undefined) throw new GodraError('USAGE', '--prop には --eq <値> が必要です', { exit: EXIT.USAGE, hint: "負の値は --eq=-1 の形で渡します" });
    if (values.eq !== undefined && check !== 'prop') throw new GodraError('USAGE', '--eq は --prop と一緒に使います', { exit: EXIT.USAGE });
    if (values.approx !== undefined && check !== 'prop') throw new GodraError('USAGE', '--approx は --prop と一緒に使います', { exit: EXIT.USAGE });
    if (check === 'count' && !values.group) throw new GodraError('USAGE', '--count には --group <名> が必要です', { exit: EXIT.USAGE });
    if (values.group !== undefined && check !== 'count') throw new GodraError('USAGE', '--group は --count と一緒に使います', { exit: EXIT.USAGE });
    const path = positionals[1] ?? (check === 'count' ? '/root' : undefined);
    if (!path) throw new GodraError('USAGE', 'expect node <path> のパスがありません', { exit: EXIT.USAGE, hint: 'godra find <pattern> で探せます' });
    if (!path.startsWith('/')) throw new GodraError('USAGE', `ノードのパスは / から始めてください（例: /root/Main/Label）: ${path}`, { exit: EXIT.USAGE, hint: 'godra find <pattern> で探せます' });
    const spec = { path, check };
    if (check === 'prop') {
      spec.prop = values.prop;
      spec.eq = values.eq;
      if (values.approx !== undefined) {
        const a = Number(values.approx);
        if (String(values.approx).trim() === '' || !Number.isFinite(a) || a < 0) throw new GodraError('USAGE', `--approx は 0 以上の数です（指定: ${JSON.stringify(values.approx)}）`, { exit: EXIT.USAGE });
        spec.approx = a;
      }
    }
    if (check === 'text') spec.text = values.text;
    if (check === 'count') { spec.count = intOf(values.count, '--count', { min: 0 }); spec.group = values.group; }
    cmd = 'expect_node';
    payload = spec;
    label = `node ${path} ${check === 'prop' ? `${spec.prop} == ${spec.eq}` : check === 'text' ? `text == ${show(spec.text)}` : check === 'count' ? `count(${spec.group}) == ${spec.count}` : check}`;
  } else {
    if (hasNodeFlag) throw new GodraError('USAGE', 'ノード検査のフラグ（--exists など）は、expect node <path> と一緒に使います', { exit: EXIT.USAGE, hint: "godra expect node <path> --exists" });
    if (positionals.length !== 1 || !positionals[0].trim()) throw new GodraError('USAGE', "表明する式が 1 つ必要です", { exit: EXIT.USAGE, hint: "godra expect '<GDScript の式>' [--timeout 5s] | godra expect node <path> --exists" });
    cmd = 'expect';
    payload = { code: positionals[0] };
    label = positionals[0];
  }
  const wait = values.timeout !== undefined || values.frames !== undefined;
  const waitMs = values.timeout !== undefined ? parseDuration(values.timeout, '--timeout') : 0;
  const frames = values.frames !== undefined ? intOf(values.frames, '--frames', { min: 1 }) : 0;
  if (values.timeout !== undefined && waitMs < 1) throw new GodraError('USAGE', '--timeout は 1ms 以上にしてください', { exit: EXIT.USAGE });
  // ブリッジ側の実時間の期限。--frames だけのときも、居座らないよう、30fps 以上を仮定した上限を置く
  const deadlineMs = wait ? (waitMs > 0 ? waitMs : Math.max(5000, Math.ceil(frames * 34))) : 0;

  // --- 実行
  const s = liveSession(target(values));
  const started = Date.now();
  const r = await ctlRequest(s.sock, cmd, { ...payload, wait, waitMs, frames, deadlineMs, timeoutMs: deadlineMs + 5000 }, deadlineMs + 12_000);
  const ms = r.ms ?? Date.now() - started;
  const waited = { frames: r.frames ?? 0, ms, frozen: !!r.frozen };
  const base = { kind: isNode ? 'node' : 'expr', expr: label, waited };
  const detail = r.frozen ? `凍結中なので ${waited.frames} フレーム進めました` : `${ms}ms、${waited.frames} フレーム`;

  if (r.ok) {
    return { data: { ok: true, ...base, ...(isNode ? { actual: r.actual } : { value: r.value }) }, text: `OK: ${label}${wait && waited.frames > 0 ? `（${detail}で成立）` : ''}` };
  }
  const lines = [`表明に失敗しました: ${label}`];
  if (isNode) {
    lines.push(`  ${r.message}`);
  } else {
    lines.push(`  式の評価値: ${show(r.value)}（真ではありません）`);
    if (r.error) lines.push(`  最後の評価エラー: ${r.error}`);
  }
  if (wait) lines.push(`  上限（${[values.timeout ?? '', frames ? `${frames} フレーム` : ''].filter(Boolean).join(' / ')}）まで待ちましたが、満たされませんでした（${detail}）`);
  if (values.message) lines.push(`  メッセージ: ${values.message}`);
  throw new GodraError('ASSERT_FAILED', lines.join('\n'), { exit: EXIT.GAME, ...(wait ? {} : { hint: '--timeout 5s（または --frames N）で、満たされるまで待てます' }) });
}

export const commands = { expect };
