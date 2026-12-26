// シェル補完: 候補を作る（godra __complete）と、各シェルに読ませるスクリプト（godra completion）。
import fs from 'node:fs';
import path from 'node:path';
import { ctlRequest } from './ctl.js';
import { PROFILES, projectConfig } from './config.js';
import { KINDS } from './input-kinds.js';
import { findProject } from './project.js';
import { isAlive, listSessions, readSession } from './session.js';

// 次の引数を値として取るオプション（位置引数を数えるときに飛ばす）
const VALUE_FLAGS = new Set(['-s', '--session', '--profile', '--at', '--hold', '--then-step', '--timeout', '--button', '--space', '--scene', '--arg', '--node', '--within', '--type', '--region', '--index', '--frames', '--message', '--fields', '--depth', '--max', '--group', '-n', '--since', '--data', '--import', '--steps', '--device', '--amount', '-o', '-f', '--file', '--wait', '--expect', '--count', '--name', '--out', '--speed', '--project', '--preset', '--include', '--godot', '--host', '--port']);

const tryOr = (fn, other) => { try { return fn(); } catch { return other; } };

// そのコマンドの HELP の行から、オプション名を集める
function optionsOf(help, cmd) {
  const out = new Set(['--json', '--session', '--profile', '--help']);
  let on = false;
  for (const l of help.split('\n')) {
    const head = new RegExp(`^  ${cmd.replace(/[^\w-]/g, '')}( |$)`).test(l) || (cmd === 'start' && l.startsWith('start の追加'));
    if (head) on = true;
    else if (!/^ {8}\S/.test(l)) on = false;
    if (on) for (const m of l.matchAll(/--[a-z][a-z-]*/g)) out.add(m[0]);
  }
  return [...out];
}

function sessionFor(words) {
  const i = words.findIndex((w) => w === '-s' || w === '--session');
  const live = (s) => s && isAlive(s.pid);
  if (i >= 0 && words[i + 1]) return listSessions().find((s) => s.id === words[i + 1] || s.name === words[i + 1]) ?? null;
  const proj = tryOr(() => findProject(), null);
  const s = proj && readSession(proj.id);
  return live(s) ? s : null;
}

async function live(words, kind, prefix) {
  const s = sessionFor(words);
  if (!s?.sock) return [];
  try {
    return (await ctlRequest(s.sock, 'dx_complete', { kind, prefix, timeoutMs: 1500 }, 2000)).items;
  } catch {
    return [];
  }
}

async function marksInfo(words) {
  const s = sessionFor(words);
  if (!s?.sock) return { counts: {}, hooks: [] };
  return ctlRequest(s.sock, 'dx_marks', { limit: 0, timeoutMs: 1500 }, 2000).catch(() => ({ counts: {}, hooks: [] }));
}

async function pluginList(words) {
  const s = sessionFor(words);
  if (!s?.sock) return [];
  return ctlRequest(s.sock, 'plugin_list', { timeoutMs: 1500 }, 2000).then((r) => r.plugins, () => []);
}

function projectDirFor(words) {
  return sessionFor(words)?.project ?? tryOr(() => findProject().dir, null);
}

function scenes(dir) {
  const out = [];
  const walk = (d, rel, depth) => {
    for (const e of tryOr(() => fs.readdirSync(d, { withFileTypes: true }), [])) {
      if (out.length >= 500 || e.name.startsWith('.')) continue;
      if (e.isDirectory() && depth < 8) walk(path.join(d, e.name), `${rel}${e.name}/`, depth + 1);
      else if (e.isFile() && /\.t?scn$/.test(e.name)) out.push(`res://${rel}${e.name}`);
    }
  };
  if (dir) walk(dir, '', 0);
  return out.sort();
}

// セッションが無いときは、project.godot の [input] にあるアクション名
function actionsFromFile(dir) {
  const text = dir ? tryOr(() => fs.readFileSync(path.join(dir, 'project.godot'), 'utf8'), '') : '';
  const section = /^\[input\]$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? '';
  return [...section.matchAll(/^([\w./-]+)=\{/gm)].map((m) => m[1]);
}

async function actions(words, prefix) {
  const found = await live(words, 'action', prefix);
  return found.length ? found : actionsFromFile(projectDirFor(words));
}

const profiles = () => [...new Set([...Object.keys(PROFILES), ...Object.keys(tryOr(() => projectConfig().profiles, {}))])];

// 改名の案内だけのコマンド（候補には出さない）
const RENAMED = new Set(['ios']);

async function candidates(words, { commands: all, help }) {
  const commands = all.filter((c) => !RENAMED.has(c));
  const cur = words.at(-1) ?? '';
  const prev = words.length > 1 ? words.at(-2) : '';
  const before = words.slice(0, -1);
  if (prev === '-s' || prev === '--session') return listSessions().flatMap((s) => [s.id, s.name]);
  if (prev === '--profile') return profiles();

  const positionals = [];
  for (let i = 0; i < before.length; i++) {
    if (before[i].startsWith('-')) { if (VALUE_FLAGS.has(before[i])) i++; continue; }
    positionals.push(before[i]);
  }
  const [cmd, ...pos] = positionals;
  if (!cmd) return cur.startsWith('-') ? ['--help', '--version', '--json', '--session', '--profile'] : commands;
  if (cur.startsWith('-')) return optionsOf(help, cmd);

  if (prev === '--scene') return scenes(projectDirFor(before));
  if (prev === '--node' || prev === '--within') return live(before, 'node', cur);
  if (prev === '--data') return ['isolated', 'shared'];
  if (prev === '--import') return ['auto', 'always', 'never'];
  if (prev === '--space') return ['viewport', 'window'];
  if (VALUE_FLAGS.has(prev)) return [];

  const n = pos.length; // いま入力しているのは、何番目の位置引数か（0 から）
  if (cmd === 'input') {
    if (n === 0) return [...KINDS, 'seq'];
    const kind = pos[0];
    if (kind === 'action' && n === 1) return actions(before, cur);
    if (kind === 'drag_node' && n <= 2) return live(before, 'node', cur);
    if (kind.endsWith('_node') && n === 1) return live(before, 'node', cur);
    if (kind.startsWith('scroll') && n === 2) return ['up', 'down', 'left', 'right'];
    return [];
  }
  if (['state', 'space', 'emit', 'call', 'type_into'].includes(cmd) && n === 0) return live(before, 'node', cur);
  if (cmd === 'expect' && n === 0) return ['node'];
  if (cmd === 'expect' && n === 1 && pos[0] === 'node') return live(before, 'node', cur);
  if (cmd === 'egg' && n === 0) return ['serve', 'push', 'play', 'stop', 'ls', 'pair', 'scenario'];
  if (cmd === 'egg' && pos[0] === 'scenario') {
    if (n === 1) return ['ls', 'pull', 'push', 'rm', 'play', 'record'];
    if (n === 2 && pos[1] === 'record') return ['start', 'stop'];
    return [];
  }
  if (cmd === 'gui' && n === 0) return ['ls', 'extend'];
  if (cmd === 'data' && n === 0) return ['path', 'export'];
  if (cmd === 'completion' && n === 0) return ['bash', 'zsh', 'fish'];
  if (cmd === 'marks' && n === 0) return Object.keys((await marksInfo(before)).counts);
  if (cmd === 'hook' && n === 0) return (await marksInfo(before)).hooks;
  if (cmd === 'plugin') {
    if (n === 0) return ['ls', 'call'];
    if (pos[0] !== 'call') return [];
    const list = await pluginList(before);
    if (n === 1) return list.map((p) => p.name);
    if (n === 2) return list.find((p) => p.name === pos[1])?.commands ?? [];
  }
  return [];
}

export async function complete(words, catalog) {
  const cur = words.at(-1) ?? '';
  const items = await candidates(words, catalog);
  // 改行などを含む名前は、候補の 1 行に出せない
  // eslint-disable-next-line no-control-regex
  return [...new Set(items)].filter((x) => x.startsWith(cur) && !/[\x00-\x1f\x7f]/.test(x));
}

// 候補（ゲームのノード名などを含む）は、どのシェルでも、展開や実行をさせずに受け取る
export const SCRIPTS = {
  bash: `# godra の bash 補完。 eval "$(godra completion bash)" を ~/.bashrc に足してください
_godra() {
  local line="\${COMP_LINE:0:$COMP_POINT}" words cur c pre
  read -r -a words <<< "$line"
  [[ "$line" == *[[:space:]] ]] && words+=("")
  cur="\${words[\${#words[@]}-1]}"
  COMPREPLY=()
  while IFS= read -r c; do
    [[ -n "$c" && "$c" == "$cur"* ]] && COMPREPLY+=("$(printf '%q' "$c")")
  done < <(godra __complete -- "\${words[@]:1}" 2>/dev/null)
  # bash は : で単語を区切るので（res://、ノード名）、: より前を除く
  if [[ "$cur" == *:* && "$COMP_WORDBREAKS" == *:* ]]; then
    pre="\${cur%"\${cur##*:}"}"
    pre="$(printf '%q' "$pre")"
    COMPREPLY=("\${COMPREPLY[@]#"$pre"}")
  fi
}
complete -o default -F _godra godra
`,
  zsh: `#compdef godra
# godra の zsh 補完。 source <(godra completion zsh) を ~/.zshrc（compinit の後）に足してください
_godra() {
  local -a cands
  cands=("\${(@f)$(godra __complete -- "\${(@)words[2,$CURRENT]}" 2>/dev/null)}")
  cands=(\${cands:#})
  if (( \${#cands} )); then compadd -- "\${cands[@]}"; else _files; fi
}
if [[ "\${funcstack[1]}" == "_godra" ]]; then _godra "$@"; else compdef _godra godra; fi
`,
  fish: `# godra の fish 補完。 godra completion fish > ~/.config/fish/completions/godra.fish
function __godra_complete
    set -l words (commandline -opc)
    set -l cur (commandline -ct)
    godra __complete -- $words[2..-1] "$cur" 2>/dev/null
end
complete -c godra -a '(__godra_complete)'
`,
};
