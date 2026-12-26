// 時間と入力を動かす: freeze・thaw・step・input。
// 依存の向き: ../args.js・../session-target.js・core/（ctl・input-kinds）。
import fs from 'node:fs';
import { EXIT, GodraError } from '../../core/errors.js';
import { ctlRequest } from '../../core/ctl.js';
import { KINDS, OPTION_DEFS, eventFromCli, normalizeEvent, protectNegatives, checkTotalEvents } from '../../core/input-kinds.js';
import { parse, parseDuration, parseWhen, stepText } from '../args.js';
import { liveSession, target } from '../session-target.js';

async function simple(cmd, args, fmt) {
  const { values } = parse(args, { timeout: { type: 'string', default: '10s' } });
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, cmd, { timeoutMs: ms }, ms + 5000);
  return { data: r, text: fmt(r) };
}
export const freeze = (args) => simple('freeze', args, () => 'frozen');
// headless で固定 fps のままだと、ゲームの時間は実時間より速く進む（描画の待ちが無い）。動かし始めるときに知らせる
const FAST_HINT = 'headless は実時間より速く進みます。実時間で進めるには start --realtime';
export async function thaw(args) {
  const { values } = parse(args, { timeout: { type: 'string', default: '10s' } });
  const s = liveSession(target(values));
  const ms = parseDuration(values.timeout, '--timeout');
  const r = await ctlRequest(s.sock, 'thaw', { timeoutMs: ms }, ms + 5000);
  const fast = s.mode === 'headless' && s.realtime === false;
  return { data: fast ? { ...r, hint: FAST_HINT } : r, text: fast ? `running\nhint: ${FAST_HINT}` : 'running' };
}

export async function step(args) {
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

export async function input(args) {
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
  checkTotalEvents(events);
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
