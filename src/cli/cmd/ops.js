// 操作系の新コマンド（wait_for / emit / call / type_into / press / monkey）。ブリッジ側は bridge/ext/ops.gd、説明は docs/features/ops.md。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from '../../core/errors.js';
import { ctlRequest } from '../../core/ctl.js';
import { intOf } from '../../core/config.js';
import { sessionDir } from '../../core/paths.js';
import { parse, target, liveSession, parseDuration, parseWhen, stepText } from '../main.js';

export const help = [
  '  wait_for --node <path> [--exists|--missing|--visible|--hidden] | --signal <node>:<signal> | --expr \'<式>\' | --idle <N>',
  '        [--timeout 10s] [--frames N]   条件が満たされるまで待つ（凍結中は 1 フレームずつ進めて見る）。満たされなければ WAIT_TIMEOUT（exit 5）。--expr だけ exec 扱い',
  '  emit <nodepath> <signal> [--arg <JSON>]...        シグナルを発火する（exec 扱い。--no-exec で拒否）',
  '  call <nodepath> <method> [--arg <JSON>]... [--allow-private]   ノードのメソッドを呼んで、戻り値を返す（exec 扱い。識別子だけで、式は評価しない。_ で始まるものは --allow-private）',
  '  type_into <nodepath> \'<文字列>\' [--submit] [--clear] [--then-step N]   LineEdit / TextEdit にフォーカスして、文字を入力する（日本語も可）',
  '  press \'<表示テキスト>\' [--type Button] [--index N] [--within <path>] [--then-step N]   見えている Control を表示テキストで探して、中心を押す',
  '        Control の文字に無ければ、重ねた Label の文字（その中心を押す）と tooltip でも探す',
  '  monkey [--seed N] [--steps N] [--ms-per-step 100ms] [--duration 30s] [--only-buttons] [--keys Space,Enter] [--no-stop-on-error] [--out seq.json]',
  '        シード固定のモンキーテスト。見えている操作できる Control をランダムに押し、ゲームのエラーが出たら、そこまでの操作の列（godra input seq に渡せる）を保存して止める',
];

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function nodePath(p, what = 'ノードのパス') {
  if (!p || !p.startsWith('/')) throw new GodraError('USAGE', `${what}は / で始まる絶対パスで指定してください（例: /root/Main/PlayButton）`, { exit: EXIT.USAGE, hint: 'godra find <pattern> で探せます' });
  return p;
}

function jsonArgs(list = []) {
  return list.map((a, i) => {
    try { return JSON.parse(a); } catch {
      throw new GodraError('USAGE', `--arg ${i + 1} 番目が JSON ではありません: ${a}`, { exit: EXIT.USAGE, hint: `文字列は "…" で囲みます（例: --arg '"abc"'）。数値は --arg 3、'-' で始まる値は --arg=-3` });
    }
  });
}

// 送ったあとに、続けて step を進める（input と同じ）
async function thenStep(sock, spec, ms) {
  if (!spec) return null;
  return ctlRequest(sock, 'step', { n: parseWhen(spec, '--then-step'), reports: [], timeoutMs: ms }, ms + 5000);
}

const warningLines = (r) => (r.warnings ?? []).map((w) => `warning: ${w}`);

export const commands = {
  wait_for: async (args) => {
    const { values } = parse(args, {
      node: { type: 'string' }, exists: { type: 'boolean' }, missing: { type: 'boolean' }, visible: { type: 'boolean' }, hidden: { type: 'boolean' },
      signal: { type: 'string' }, expr: { type: 'string' }, idle: { type: 'string' },
      timeout: { type: 'string', default: '10s' }, frames: { type: 'string' },
    });
    const kinds = ['node', 'signal', 'expr', 'idle'].filter((k) => values[k] !== undefined);
    if (kinds.length !== 1) throw new GodraError('USAGE', '待つ条件を 1 つだけ指定してください（--node / --signal / --expr / --idle）', { exit: EXIT.USAGE, hint: "例: godra wait_for --node /root/Main/Popup --visible" });
    const kind = kinds[0];
    const modes = ['exists', 'missing', 'visible', 'hidden'].filter((m) => values[m]);
    if (modes.length > 1 || (modes.length && kind !== 'node')) throw new GodraError('USAGE', '--exists / --missing / --visible / --hidden は、--node と一緒に 1 つだけ指定します', { exit: EXIT.USAGE });
    let cond;
    let label;
    if (kind === 'node') {
      const mode = modes[0] ?? 'exists';
      cond = { path: nodePath(values.node), mode };
      label = `node ${values.node} ${mode}`;
    } else if (kind === 'signal') {
      const i = values.signal.lastIndexOf(':');
      if (i <= 0 || i === values.signal.length - 1) throw new GodraError('USAGE', '--signal は <ノードのパス>:<シグナル名> で指定してください（例: /root/Main/Timer:timeout）', { exit: EXIT.USAGE });
      const sig = values.signal.slice(i + 1);
      if (!IDENT.test(sig)) throw new GodraError('USAGE', `シグナル名が読めません: ${sig}`, { exit: EXIT.USAGE });
      cond = { path: nodePath(values.signal.slice(0, i)), signal: sig };
      label = `signal ${values.signal}`;
    } else if (kind === 'expr') {
      if (!values.expr.trim()) throw new GodraError('USAGE', '--expr の式が空です', { exit: EXIT.USAGE });
      cond = { expr: values.expr };
      label = 'expr';
    } else {
      cond = { n: intOf(values.idle, '--idle', { min: 1, max: 1_000_000 }) };
      label = `idle ${cond.n}f`;
    }
    const waitMs = parseDuration(values.timeout, '--timeout');
    const maxFrames = values.frames !== undefined ? intOf(values.frames, '--frames', { min: 1, max: 100_000_000 }) : 0;
    const s = liveSession(target(values));
    const r = await ctlRequest(s.sock, kind === 'expr' ? 'wait_for_expr' : 'wait_for', { kind, ...cond, waitMs, maxFrames, timeoutMs: waitMs + 5000 }, waitMs + 10_000);
    if (!r.met) {
      const why = r.status === 'interrupted' ? 'ゲーム自身が pause したため、途中で止まりました' : '時間（フレーム数）内に満たされませんでした';
      throw new GodraError(r.status === 'interrupted' ? 'WAIT_INTERRUPTED' : 'WAIT_TIMEOUT', `${label}: ${why}（+${r.frames}f、ゲーム時間 ${r.ms}ms、実時間 ${r.wall_ms}ms）。${r.detail}`, {
        exit: r.status === 'interrupted' ? EXIT.GAME : EXIT.TIMEOUT, hint: '条件か --timeout / --frames を見直してください',
      });
    }
    return { data: r, text: `ok ${label} +${r.frames}f ${r.ms}ms${r.frozen ? ' (frozen)' : ''}` };
  },

  emit: async (args) => {
    const { values, positionals } = parse(args, { arg: { type: 'string', multiple: true }, timeout: { type: 'string', default: '10s' } }, true);
    if (positionals.length !== 2) throw new GodraError('USAGE', 'emit <ノードのパス> <シグナル名> [--arg <JSON>]...', { exit: EXIT.USAGE });
    const [p, sig] = positionals;
    nodePath(p);
    if (!IDENT.test(sig)) throw new GodraError('USAGE', `シグナル名が読めません: ${sig}`, { exit: EXIT.USAGE });
    const argv = jsonArgs(values.arg);
    const s = liveSession(target(values));
    const ms = parseDuration(values.timeout, '--timeout');
    const r = await ctlRequest(s.sock, 'emit', { path: p, signal: sig, args: argv, timeoutMs: ms }, ms + 5000);
    return { data: r, text: `emitted ${p} ${sig}（受け手 ${r.receivers}）` };
  },

  call: async (args) => {
    const { values, positionals } = parse(args, { arg: { type: 'string', multiple: true }, 'allow-private': { type: 'boolean' }, timeout: { type: 'string', default: '10s' } }, true);
    if (positionals.length !== 2) throw new GodraError('USAGE', 'call <ノードのパス> <メソッド名> [--arg <JSON>]... [--allow-private]', { exit: EXIT.USAGE });
    const [p, method] = positionals;
    nodePath(p);
    if (!IDENT.test(method)) throw new GodraError('BAD_METHOD', `メソッド名は識別子だけです（式は書けません）: ${method}`, { exit: EXIT.USAGE, hint: '式を評価したいときは godra exec を使ってください' });
    if (method.startsWith('_') && !values['allow-private']) throw new GodraError('PRIVATE_METHOD', `${method} は private（_ で始まる）です`, { exit: EXIT.USAGE, hint: '呼ぶには --allow-private を付けてください' });
    const argv = jsonArgs(values.arg);
    const s = liveSession(target(values));
    const ms = parseDuration(values.timeout, '--timeout');
    const r = await ctlRequest(s.sock, 'call', { path: p, method, args: argv, allowPrivate: !!values['allow-private'], timeoutMs: ms }, ms + 5000);
    return { data: r, text: r.value === null || r.value === undefined ? 'null' : typeof r.value === 'string' ? r.value : JSON.stringify(r.value) };
  },

  type_into: async (args) => {
    const { values, positionals } = parse(args, {
      submit: { type: 'boolean' }, clear: { type: 'boolean' }, 'then-step': { type: 'string' }, timeout: { type: 'string', default: '20s' },
    }, true);
    if (positionals.length !== 2) throw new GodraError('USAGE', "type_into <ノードのパス> '<文字列>' [--submit] [--clear]", { exit: EXIT.USAGE, hint: '文字列は 1 つの引数にしてください（空白があるときは引用符で囲みます）' });
    const [p, text] = positionals;
    nodePath(p);
    if (text === '' && !values.clear && !values.submit) throw new GodraError('USAGE', '入力する文字列がありません（空にするだけなら --clear）', { exit: EXIT.USAGE });
    const s = liveSession(target(values));
    const ms = parseDuration(values.timeout, '--timeout');
    const q = await ctlRequest(s.sock, 'type_into', { path: p, text, submit: !!values.submit, clear: !!values.clear, timeoutMs: ms }, ms + 5000);
    const step = await thenStep(s.sock, values['then-step'], ms);
    const head = `typed ${q.chars} 文字 → ${q.path}${values.clear ? '（先に全消去）' : ''}${values.submit ? '（Enter）' : ''}`;
    const tail = step ? stepText(step) : q.frozen ? '凍結中です。godra step で進めると届きます（--then-step 2 で続けて進められます）' : '';
    return { data: step ? { ...q, step } : q, text: [head, ...warningLines(q), tail].filter(Boolean).join('\n') };
  },

  press: async (args) => {
    const { values, positionals } = parse(args, {
      type: { type: 'string' }, index: { type: 'string' }, within: { type: 'string' }, 'then-step': { type: 'string' }, timeout: { type: 'string', default: '20s' },
    }, true);
    if (positionals.length !== 1 || positionals[0] === '') throw new GodraError('USAGE', "press '<表示テキスト>' [--type Button] [--index N] [--within <path>]", { exit: EXIT.USAGE });
    const payload = { text: positionals[0], type: values.type ?? '', index: values.index !== undefined ? intOf(values.index, '--index', { min: 0, max: 100_000 }) : -1, within: values.within ? nodePath(values.within, '--within ') : '' };
    const s = liveSession(target(values));
    const ms = parseDuration(values.timeout, '--timeout');
    let q;
    try {
      q = await ctlRequest(s.sock, 'press', { ...payload, timeoutMs: ms }, ms + 5000);
    } catch (e) {
      // 候補が複数あるのは、指定の不足（USAGE）。見つからないのは、ゲームの状態（GAME）
      if (e.code === 'AMBIGUOUS') e.exit = EXIT.USAGE;
      throw e;
    }
    const step = await thenStep(s.sock, values['then-step'], ms);
    const head = `pressed ${q.path} ${q.type} "${q.text}"${q.matches > 1 ? `（候補 ${q.matches} 個から選択）` : ''}`;
    const tail = step ? stepText(step) : q.frozen ? '凍結中です。godra step で進めると届きます（--then-step 2 で続けて進められます）' : '';
    return { data: step ? { ...q, step } : q, text: [head, ...warningLines(q), tail].filter(Boolean).join('\n') };
  },

  monkey: async (args) => {
    const { values } = parse(args, {
      seed: { type: 'string' }, steps: { type: 'string' }, 'ms-per-step': { type: 'string', default: '100ms' }, duration: { type: 'string' },
      'only-buttons': { type: 'boolean' }, keys: { type: 'string' }, 'stop-on-error': { type: 'boolean' }, 'no-stop-on-error': { type: 'boolean' },
      out: { type: 'string' }, timeout: { type: 'string' },
    });
    const seed = values.seed !== undefined ? intOf(values.seed, '--seed', { min: 0 }) : Math.floor(Math.random() * 2 ** 31);
    const steps = values.steps !== undefined ? intOf(values.steps, '--steps', { min: 1, max: 10_000_000 }) : -1;
    const durationMs = values.duration !== undefined ? parseDuration(values.duration, '--duration') : 0;
    if (values.duration !== undefined && durationMs < 1) throw new GodraError('USAGE', '--duration は 1ms 以上で指定してください', { exit: EXIT.USAGE });
    const msPerStep = parseWhen(values['ms-per-step'], '--ms-per-step', false);
    if ((msPerStep.f ?? msPerStep.ms) < 1) throw new GodraError('USAGE', '--ms-per-step は 1 以上で指定してください', { exit: EXIT.USAGE });
    const keys = values.keys ? values.keys.split(',').map((k) => k.trim()).filter(Boolean) : [];
    const stopOnError = !values['no-stop-on-error'];
    // 実時間の目安（60fps として）。凍結中はもっと速いので、上限としては十分
    const stepFrames = msPerStep.f ?? Math.max(1, Math.round((msPerStep.ms * 60) / 1000));
    const wallMs = durationMs || (steps > 0 ? steps : 100) * ((stepFrames * 1000) / 60);
    const timeoutMs = values.timeout !== undefined ? parseDuration(values.timeout, '--timeout') : Math.round(wallMs * 1.5) + 30_000;
    const outFile = values.out ? path.resolve(values.out) : null;
    if (outFile && !fs.existsSync(path.dirname(outFile))) throw new GodraError('USAGE', `${path.dirname(outFile)} がありません`, { exit: EXIT.USAGE, hint: '出力先のフォルダを作ってください' });
    const proj = target(values);
    const s = liveSession(proj);
    let r;
    try {
      r = await ctlRequest(s.sock, 'monkey', { seed, steps, durationMs, msPerStep, keys, onlyButtons: !!values['only-buttons'], stopOnError, waitMs: timeoutMs, timeoutMs: timeoutMs + 5000 }, timeoutMs + 10_000);
    } catch (e) {
      // 固まり・クラッシュは、既存の検知が知らせる。同じシードで、同じ操作の列を再現できることを添える
      if (['HUNG', 'DEAD', 'TIMEOUT'].includes(e.code)) {
        e.hint = [e.hint, `monkey: --seed ${seed} --steps ${steps > 0 ? steps : '…'} --ms-per-step ${values['ms-per-step']} で、同じ操作の列を再現できます`].filter(Boolean).join('\n');
      }
      throw e;
    }
    const file = outFile ?? path.join(sessionDir(s.id), 'monkey', `monkey-${seed}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(r.seq, null, 1)}\n`);
    const summary = { seed, status: r.status, steps: r.steps, frames: r.frames, clicks: r.clicks, keys: r.keys, texts: r.texts, idle: r.idle, skipped: r.skipped, errors: r.errors, seqFile: file, seqEvents: r.seq.length };
    const counts = `${r.steps} 手（click ${r.clicks}、key ${r.keys}、text ${r.texts}${r.idle ? `、操作できるものなし ${r.idle}` : ''}）/ ${r.frames}f`;
    if (r.errors.length) {
      const last = r.seq.slice(-3).map((e) => `${e.kind} ${e.note ?? e.key ?? e.text ?? `${e.x},${e.y}`} @${e.at}`);
      // push_error は C++ 側の場所（core/…）が出るので、GDScript のバックトレースがあれば、その先頭の行を添える
      const where = (e) => { const bt = (e.backtrace ?? '').split('\n').map((l) => l.trim()).find((l) => /^\[0\]/.test(l)); return bt ? `${e.file}:${e.line} / ${bt.replace(/^\[0\]\s*/, '')}` : `${e.file}:${e.line}`; };
      const errs = r.errors.slice(0, 3).map((e) => `  ${e.message}（${where(e)}）`);
      throw new GodraError('MONKEY_ERROR', `monkey（seed=${seed}）で、ゲームのエラーが ${r.errors.length} 件出ました。${counts}\n${errs.join('\n')}\n直前の操作: ${last.join(' → ')}`, {
        exit: EXIT.GAME,
        hint: `操作の列: ${file}\n再現: godra start --frozen --restart && godra input seq ${file} --then-step ${r.frames + 10}`,
      });
    }
    if (r.status === 'timeout') throw new GodraError('TIMEOUT', `monkey が ${Math.round(timeoutMs / 1000)} 秒以内に終わりませんでした（${counts}）`, { exit: EXIT.TIMEOUT, hint: `--timeout を延ばすか、--steps を減らしてください。ここまでの操作: ${file}` });
    if (r.status === 'interrupted') throw new GodraError('MONKEY_INTERRUPTED', `monkey の途中で、ゲーム自身が pause しました（${counts}）`, { exit: EXIT.GAME, hint: `ここまでの操作: ${file}` });
    return { data: { ...summary, ...(r.seq.length <= 200 ? { seq: r.seq } : {}) }, text: `ok monkey seed=${seed} ${counts} エラーなし\nseq: ${file}` };
  },
};
