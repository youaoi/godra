// 開発体験のコマンド: init / marks / hook / plugin / completion / __complete。説明は docs/features/dx.md。
import path from 'node:path';
import { parse, target, liveSession, parseDuration, parseWhen, short, catalog } from '../main.js';
import { ctlRequest } from '../../core/ctl.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { intOf } from '../../core/config.js';
import { findProject } from '../../core/project.js';
import { initProject } from '../../core/dx-init.js';
import { complete, SCRIPTS } from '../../core/dx-complete.js';

export const help = [
  '  init [--sdk] [--dry-run] [--force]   プロジェクトの雛形（godra.toml、.gitignore への追記、CI の workflow、tests/smoke.scenario.json）。--sdk はゲーム側の SDK も置く',
  '        既にあるファイルは上書きしない（--force は .bak を残して置き換える。.gitignore は追記だけ）',
  '  marks [名前] [--expect <名前> | --wait <名前>] [--count N] [--timeout 10s] [--limit N]   SDK の Godra.mark() を、いつ・どのフレームで通ったか',
  '        --expect は通っていなければ exit 1、--wait は通るまで待つ（凍結中は 1 フレームずつ進める。時間切れは exit 5）',
  "  hook [<名前> [--arg <JSON>]...]   SDK の Godra.hook() で登録したフックを呼ぶ（名前なしは一覧。呼び出しは exec 扱い）",
  '  plugin [ls] | plugin call <プラグイン> <コマンド> [--arg <JSON>]...   プロジェクトのプラグイン（res://godra_plugins/*.gd。call は exec 扱い）',
  '  completion bash|zsh|fish   シェル補完のスクリプトを出す',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

function jsonArgs(list = []) {
  return list.map((a, i) => {
    try { return JSON.parse(a); } catch {
      throw usage(`--arg ${i + 1} 番目が JSON ではありません: ${a}`, `文字列は "…" で囲みます（例: --arg '"abc"'）`);
    }
  });
}

function session(values) {
  return liveSession(target(values));
}

const marksOf = (s, ms, extra = {}) => ctlRequest(s.sock, 'dx_marks', { ...extra, timeoutMs: ms }, ms + 5000);

const markLine = (m) => `${m.name} f=${m.frame}${m.clock >= 0 ? ` clock=${m.clock}` : ''} t=${(m.ms / 1000).toFixed(2)}s${m.data === null ? '' : ` ${short(m.data)}`}`;

const NO_SDK = 'ゲームは Godra.mark() / Godra.hook() をまだ呼んでいません（SDK は godra init --sdk で置きます）';

// ノードの受け口（/root/Godra、/root/GodraPlugins）を、ops の call で呼ぶ。exec の判定・記録・再生は call と同じ
async function invoke(s, node, name, args, ms, missing) {
  try {
    const r = await ctlRequest(s.sock, 'call', { path: node, method: 'run', args: [name, args], timeoutMs: ms }, ms + 5000);
    return { data: r, text: r.value === null || r.value === undefined ? 'null' : short(r.value) };
  } catch (e) {
    if (e.code === 'NODE_NOT_FOUND') throw missing();
    throw e;
  }
}

export const commands = {
  init: async (args) => {
    const { values } = parse(args, { sdk: { type: 'boolean' }, force: { type: 'boolean' }, 'dry-run': { type: 'boolean' } });
    if (values.session) throw usage('init は、-s ではなく、プロジェクトのフォルダで実行してください');
    const r = initProject(findProject(), { force: !!values.force, dryRun: !!values['dry-run'], sdk: !!values.sdk });
    const rel = (p) => path.relative(r.root, p) || p;
    const word = { create: '作成', append: '追記', overwrite: '置き換え', skip: 'そのまま' };
    const dry = values['dry-run'] ? '（--dry-run: 何も書いていません）' : '';
    const lines = r.files.map((f) => `${word[f.action]}  ${rel(f.path)}${f.reason ? `  ${f.reason}` : ''}${f.backup ? `  元は ${rel(f.backup)}` : ''}${f.lines ? `  ${f.lines.join(' ')}` : ''}`);
    return { data: { ...r, dryRun: !!values['dry-run'] }, text: [...lines, dry].filter(Boolean).join('\n') };
  },

  marks: async (args) => {
    const { values, positionals } = parse(args, {
      expect: { type: 'string' }, wait: { type: 'string' }, count: { type: 'string' }, timeout: { type: 'string', default: '10s' }, limit: { type: 'string', default: '100' },
    }, true);
    if (positionals.length > 1 || [positionals[0], values.expect, values.wait].filter((x) => x !== undefined).length > 1) throw usage('marks [名前] | --expect <名前> | --wait <名前> のどれか 1 つです');
    if (values.count !== undefined && values.expect === undefined && values.wait === undefined) throw usage('--count は --expect / --wait と一緒に使います');
    const want = values.count === undefined ? 1 : intOf(values.count, '--count', { min: 1 });
    const limit = intOf(values.limit, '--limit', { min: 0, max: 10000 });
    const ms = parseDuration(values.timeout, '--timeout');
    const name = values.expect ?? values.wait ?? positionals[0] ?? '';
    const s = session(values);
    let r = await marksOf(s, ms, { name, limit });
    const got = () => r.counts[name] ?? 0;

    if (values.wait !== undefined) {
      const deadline = Date.now() + ms;
      let frames = 0;
      while (got() < want) {
        if (Date.now() > deadline) throw new GodraError('WAIT_TIMEOUT', `mark ${name} が ${values.timeout} 以内に ${want} 回になりませんでした（${got()} 回、+${frames}f）`, { exit: EXIT.TIMEOUT, hint: 'godra marks で通過を確かめてください' });
        if (r.frozen) frames += (await ctlRequest(s.sock, 'step', { n: parseWhen('1', 'N'), reports: [], timeoutMs: ms }, ms + 5000)).frames;
        else await new Promise((res) => setTimeout(res, 50));
        r = await marksOf(s, ms, { name, limit });
      }
      return { data: { ...r, waitedFrames: frames }, text: `ok mark ${name} ${got()} 回${frames ? `（+${frames}f）` : ''}` };
    }
    if (values.expect !== undefined) {
      if (got() < want) throw new GodraError('ASSERT_FAILED', `mark ${name} は ${got()} 回です（期待: ${want} 回以上）${r.sdk ? '' : `。${NO_SDK}`}`, { exit: EXIT.GAME, hint: '満たされるまで待つには --wait' });
      return { data: { ...r, ok: true }, text: `OK: mark ${name} ${got()} 回` };
    }
    const lines = r.marks.map(markLine);
    if (r.total > r.marks.length) lines.unshift(`…前の ${r.total - r.marks.length} 件は省略（--limit）`);
    return { data: r, text: lines.join('\n') || (r.sdk ? '(mark はありません)' : NO_SDK) };
  },

  hook: async (args) => {
    const { values, positionals } = parse(args, { arg: { type: 'string', multiple: true }, timeout: { type: 'string', default: '10s' } }, true);
    if (positionals.length > 1) throw usage("hook <名前> [--arg <JSON>]...", '引数は --arg で渡します');
    const argv = jsonArgs(values.arg);
    const [name] = positionals;
    const s = session(values);
    const ms = parseDuration(values.timeout, '--timeout');
    const { hooks } = await marksOf(s, ms, { limit: 0 });
    if (name === undefined) return { data: { hooks }, text: hooks.join('\n') || '(フックはありません)' };
    const missing = () => new GodraError('NOT_FOUND', `フックがありません: ${name}${hooks.length ? `（あるのは ${hooks.join(', ')}）` : ''}`, { exit: EXIT.GAME, hint: NO_SDK });
    if (hooks.length && !hooks.includes(name)) throw missing();
    return invoke(s, '/root/Godra', name, argv, ms, missing);
  },

  plugin: async (args) => {
    const { values, positionals } = parse(args, { arg: { type: 'string', multiple: true }, timeout: { type: 'string', default: '10s' } }, true);
    const [sub = 'ls', plugin, command] = positionals;
    if (!(sub === 'ls' && positionals.length <= 1) && !(sub === 'call' && positionals.length === 3)) throw usage('plugin [ls] | plugin call <プラグイン> <コマンド> [--arg <JSON>]...');
    const argv = jsonArgs(values.arg);
    const s = session(values);
    const ms = parseDuration(values.timeout, '--timeout');
    const r = await ctlRequest(s.sock, 'plugin_list', { timeoutMs: ms }, ms + 5000);
    const none = '読み込まれたプラグインはありません（res://godra_plugins/*.gd か godra.toml の [plugins]。--no-exec のセッションでは読み込みません）';
    if (sub === 'ls') {
      const lines = r.plugins.map((p) => `${p.name}  ${p.path}  commands=${p.commands.join(',') || '-'}${p.state ? '  state' : ''}`);
      lines.push(...r.errors.map((e) => `error: ${e.path}: ${e.message}`));
      return { data: r, text: lines.join('\n') || none };
    }
    const found = r.plugins.find((p) => p.name === plugin);
    const missing = () => new GodraError('NOT_FOUND', `プラグインのコマンドがありません: ${plugin} ${command}`, { exit: EXIT.GAME, hint: r.plugins.length ? `godra plugin ls（${r.plugins.map((p) => `${p.name}: ${p.commands.join(',')}`).join(' / ')}）` : none });
    if (r.plugins.length && !found?.commands.includes(command)) throw missing();
    return invoke(s, '/root/GodraPlugins', `${plugin}.${command}`, argv, ms, missing);
  },

  completion: async (args) => {
    const { positionals } = parse(args, {}, true);
    if (positionals.length !== 1 || !Object.hasOwn(SCRIPTS, positionals[0])) throw usage('completion bash|zsh|fish');
    const script = SCRIPTS[positionals[0]].trimEnd();
    return { data: { shell: positionals[0], script }, text: script };
  },

  // 補完の候補を 1 行に 1 つ出す。引数は「godra より後の単語」で、最後が入力中の単語（空でもよい）
  __complete: async (args) => {
    const words = args[0] === '--' ? args.slice(1) : args;
    let items = [];
    try { items = await complete(words.length ? words : [''], catalog()); } catch { /* 補完は黙って何も出さない */ }
    return { data: items, text: items.join('\n') };
  },
};
