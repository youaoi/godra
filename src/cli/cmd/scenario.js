// godra run / godra record — シナリオの再生と記録（docs/features/scenario.md）
import path from 'node:path';
import { parse, target, parseDuration } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { setting } from '../../core/config.js';
import { runScenario, resultText, failureText } from '../../core/scenario.js';
import { NAME_RE, recordingStatus, startRecording, stopRecording } from '../../core/record.js';

export const help = [
  '  run <scenario.json> [--keep] [--artifacts <dir>] [--timeout 5m] [--no-exec]   シナリオ（godra の step の列）を実行する。全部成功なら exit 0、失敗なら 1',
  '        シナリオの最上位に "start" キーがあるときは、start と stop も自動で行う（--keep で stop しない。steps の中の start は警告し、終わりに止める）。',
  '        失敗したら、--artifacts にログと ps を残す。--no-exec は exec 系の step を拒否し、start に --no-exec を足す',
  '  record start [--name <名前>] | stop [<out.json>] [--force] | status   操作を記録し、シナリオ JSON に書き出す（既定の出力先は ./<名前>.scenario.json）',
  '        記録するのは input / step / freeze / thaw / exec / expect / shot など。exec の本文はファイルにそのまま残る',
];

const abortOnSignal = () => {
  const ac = new AbortController();
  const onSig = () => ac.abort();
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);
  return { signal: ac.signal, off: () => { process.off('SIGINT', onSig); process.off('SIGTERM', onSig); } };
};

const run = async (args) => {
  const { values, positionals } = parse(args, {
    keep: { type: 'boolean' },
    artifacts: { type: 'string' },
    timeout: { type: 'string', default: '5m' },
    'no-exec': { type: 'boolean' },
  }, true);
  if (positionals.length !== 1) throw new GodraError('USAGE', 'godra run <scenario.json> [--keep] [--artifacts <dir>] [--no-exec]', { exit: EXIT.USAGE });
  const noExec = !!values['no-exec'] || setting('exec.disable');
  const sig = abortOnSignal();
  let r;
  try {
    r = await runScenario(positionals[0], {
      cwd: process.cwd(), keep: !!values.keep, noExec, artifactsDir: values.artifacts,
      timeoutMs: parseDuration(values.timeout, '--timeout'), signal: sig.signal,
    });
  } finally {
    sig.off();
  }
  if (r.ok) return { data: r, text: resultText(r) };
  // 失敗は exit 1。結果は、失敗した step の argv・終了コード・出力つきで先に出す
  process.stdout.write(values.json ? `${JSON.stringify({ ok: false, result: r })}\n` : `${resultText(r)}\n`);
  const bad = [r.start, ...r.steps, r.stop].find((s) => s && !s.ok && !s.allowFail);
  // --json（MCP など）は、結果を stdout から読まないことがあるので、失敗の詳細をエラーにも入れる
  throw new GodraError('SCENARIO_FAILED', `${r.name}: ${r.error ?? '失敗'}${bad && values.json ? `\n${failureText(bad)}` : ''}`, {
    exit: EXIT.GAME,
    hint: r.artifacts.length ? `手がかり: ${path.dirname(r.artifacts[0])}` : '--artifacts <dir> で、失敗時のログと ps を残せます',
  });
};

const record = async (args) => {
  const { values, positionals } = parse(args, { name: { type: 'string' }, force: { type: 'boolean' } }, true);
  const [sub, dest, ...extra] = positionals;
  if (!['start', 'stop', 'status'].includes(sub) || extra.length || (sub !== 'stop' && dest !== undefined)) {
    throw new GodraError('USAGE', 'godra record start [--name <名前>] | record stop [<out.json>] [--force] | record status', { exit: EXIT.USAGE });
  }
  const proj = target(values);
  if (sub === 'start') {
    const name = values.name ?? 'recorded';
    if (!NAME_RE.test(name)) throw new GodraError('USAGE', `--name は、英数字・日本語・. _ - の 60 文字までです: ${JSON.stringify(name)}`, { exit: EXIT.USAGE });
    const r = startRecording(proj.id, name);
    return {
      data: { recording: true, name, file: r.file },
      text: `recording ${name}\n  ${r.file}（0600）\n  注意: exec の式など、実行した内容がそのままこのファイルに残ります。秘密の値は含めないでください。\n  終わるときは godra record stop（既定の出力先は ./${name}.scenario.json）`,
    };
  }
  if (sub === 'status') {
    const s = recordingStatus(proj.id);
    return { data: s, text: s.recording ? `recording ${s.name}: ${s.steps} step${s.start ? `（start: ${s.start.join(' ') || '(引数なし)'}）` : ''}` : '(記録していません)' };
  }
  const name = recordingStatus(proj.id).name ?? 'recorded';
  const out = path.resolve(dest ?? `${name}.scenario.json`);
  const r = stopRecording(proj.id, out, { force: !!values.force });
  return {
    data: { out: r.out, steps: r.steps, scenario: r.scenario, warnings: r.warnings },
    text: [`wrote ${r.out}（${r.steps} step）`, ...r.warnings.map((w) => `warning: ${w}`)].join('\n'),
  };
};

export const commands = { run, record };
