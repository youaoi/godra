// この MCP サーバで成功した操作を、プロジェクトごとに順番どおり覚えておき、シナリオ（*.scenario.json）に書き出す。
// 何を記録するか（RECORDED）と、シナリオの形の検証は、godra record と同じものを使う。
// godra record との違い: 先に「記録開始」を呼ばなくてよい。標準入力で渡した exec / input seq も入る。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from '../core/errors.js';
import { findProject } from '../core/project.js';
import { NAME_RE, RECORDED } from '../core/record.js';
import { SCENARIO_VERSION, loadScenario } from '../core/scenario.js';
import { flatArgv } from './helpers.js';
import { writeAtomic } from '../core/fsutil.js';
import { inStateDir } from './pathguard.js';

const MAX_STEPS = 2000;
const bad = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

export class Journal {
  constructor() {
    this.projects = new Map(); // プロジェクトのフォルダ → { start, steps, dropped }
    this.dirs = new Map(); // cwd → プロジェクトのフォルダ
    this.seq = 0;
  }

  dirOf(cwd) {
    if (!this.dirs.has(cwd)) {
      let dir = null;
      try { dir = findProject(cwd).dir; } catch { /* プロジェクトの外 */ }
      if (dir === null) return null; // あとで作られるかもしれないので、覚えない
      this.dirs.set(cwd, dir);
    }
    return this.dirs.get(cwd);
  }

  // 呼び出しの順番。並行に呼ばれて、終わる順が入れ替わっても、呼んだ順に並べる
  ticket() { return ++this.seq; }

  add(ticket, argv, { cwd, stdin, result }) {
    const cmd = argv[0];
    if (cmd !== 'start' && !RECORDED.has(cmd)) return;
    const dir = this.dirOf(cwd);
    if (!dir) return;
    if (cmd === 'start') {
      this.projects.set(dir, { start: flatArgv(argv).slice(1), cwd, steps: [], dropped: 0 }); // 新しいゲーム。前の操作は、もう意味を持たない
      return;
    }
    const p = this.projects.get(dir) ?? { start: null, cwd, steps: [], dropped: 0 };
    this.projects.set(dir, p);
    // シードを省いた monkey は、次は別の操作になる。使ったシードを書いておく
    const fixed = cmd === 'monkey' && !argv.some((x) => typeof x === 'string' && x.startsWith('--seed=')) && result?.seed !== undefined ? [argv[0], `--seed=${result.seed}`, ...argv.slice(1)] : argv;
    p.steps.push({ ticket, argv: fixed, stdin, cwd });
    p.steps.sort((a, b) => a.ticket - b.ticket);
    if (p.steps.length > MAX_STEPS) { p.steps.shift(); p.dropped++; }
  }

  save({ cwd, name, out, force = false, description, clear = false }) {
    if (!NAME_RE.test(name)) throw bad(`name は、英数字・日本語・. _ - の 60 文字までです（先頭は文字か数字）: ${JSON.stringify(name)}`);
    const dir = this.dirOf(cwd);
    if (!dir) throw bad(`Godot のプロジェクトが見つかりません: ${cwd}`, 'cwd に、project.godot のあるフォルダを指定してください');
    const p = this.projects.get(dir);
    if (!p || !p.steps.length) throw new GodraError('NOTHING_RECORDED', 'この MCP サーバで行った操作がありません', { exit: EXIT.CONFLICT, hint: 'godra_input / godra_press / godra_act / godra_step などを使ったあとに呼んでください（失敗した操作と、読み取りだけの tool は入りません）' });
    const file = insideProject(dir, path.resolve(cwd, out ?? `${name}.scenario.json`));
    const here = path.dirname(file);
    const warnings = [];
    const extra = []; // シナリオの隣に置く、seq のファイル
    const base = path.basename(file).replace(/\.scenario\.json$/, '');
    const steps = p.steps.map((s) => stepArgv(s, here, (events) => {
      const seq = path.join(here, `${base}.seq-${extra.length + 1}.json`);
      extra.push({ file: seq, body: `${JSON.stringify(events, null, 1)}\n` });
      return path.basename(seq);
    }));
    const start = p.start && relocate(p.start.filter((a) => a !== '--restart'), p.cwd, here);
    if (!start) warnings.push('この MCP で起動したゲームではないので、start を入れていません。再生するときは、先に godra start するか、シナリオに "start" を足してください');
    if (p.dropped) warnings.push(`操作が多すぎるので、古い ${p.dropped} 件を捨てました。最初からの再現にはなりません`);
    if (!start?.includes('--frozen') && !p.steps.some((s) => s.argv[0] === 'freeze')) warnings.push('凍結（frozen）せずに操作したので、再生のたびに、入力の届くフレームがずれることがあります。godra_start の frozen: true から始めると確実です');
    if (steps.some((a) => a[0] === 'exec')) warnings.push('exec の本文が、そのまま入っています。秘密の値を書いていないか確かめてください');
    const taken = [file, ...extra.map((e) => e.file)].filter((x) => fs.lstatSync(x, { throwIfNoEntry: false }));
    if (taken.length && !force) throw new GodraError('EXISTS', `既にあります: ${taken.join(', ')}`, { exit: EXIT.CONFLICT, hint: 'force: true で上書きするか、name / out を変えてください' });
    const scenario = { godra: SCENARIO_VERSION, name, ...(description ? { description } : {}), ...(start ? { start } : {}), steps, ...(start ? { stop: true } : {}) };
    fs.mkdirSync(here, { recursive: true });
    for (const e of extra) replaceFile(e.file, e.body);
    replaceFile(file, `${JSON.stringify(scenario, null, 2)}\n`);
    loadScenario(file); // 書いたものが、そのまま読めることを確かめる
    if (clear) this.projects.set(dir, { ...p, steps: [], dropped: 0 });
    return { file, steps: steps.length, ...(extra.length ? { seqFiles: extra.map((e) => e.file) } : {}), scenario, warnings };
  }
}

// エージェントが、プロジェクトの外や、シナリオ以外のファイルを上書きできないようにする
function insideProject(dir, file) {
  if (!file.endsWith('.scenario.json')) throw bad(`out は .scenario.json で終わるパスです: ${file}`);
  let parent = path.dirname(file);
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const real = path.join(fs.realpathSync(parent), path.relative(parent, file)); // 途中の symlink で、外に出ない
  const rel = path.relative(dir, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw bad(`out はプロジェクトの中のパスです（${dir}）: ${file}`, 'シナリオは、置いた場所からプロジェクトを探すので、中に置く必要があります');
  // .git の中（フックなど）と、godra の状態フォルダ（プロジェクトの中に置いたとき。設定・トークン・exec.log がある）には置かない
  if (rel.split(path.sep).includes('.git')) throw bad(`out は .git の中には置けません: ${file}`);
  if (inStateDir(real)) throw bad(`out は godra の状態フォルダの中には置けません: ${file}`, '設定・トークン・exec.log を壊さないための制限です。プロジェクトの別のフォルダを指定してください');
  return real;
}

// 一時ファイルに書いて差し替える。置き先が symlink でも、その先（プロジェクトの外かもしれない）には書かない
const replaceFile = (file, body) => writeAtomic(file, body, { mode: 0o600 });

// ファイルを指すオプション。シナリオの step は、シナリオのあるフォルダで動くので、そこからの相対パスに直す
const PATH_OPTS = ['seed', 'share-cache', 'compare', 'diff-out', 'out'];
function relocate(argv, from, to) {
  return argv.map((a) => {
    const m = /^--([a-z-]+)=(.+)$/s.exec(a);
    if (!m || !PATH_OPTS.includes(m[1])) return a;
    return `--${m[1]}=${path.relative(to, path.resolve(from, m[2])) || '.'}`;
  });
}

function stepArgv(s, here, saveSeq) {
  const cmd = s.argv[0];
  let argv = s.argv;
  if (cmd === 'exec' && s.stdin !== undefined) argv = ['exec', { pos: s.stdin }];
  if (cmd === 'input' && s.stdin !== undefined) { // 標準入力（'-'）で渡したものを、隣のファイルにする
    const file = saveSeq(JSON.parse(s.stdin));
    argv = argv.map((x) => (typeof x !== 'string' && x.pos === '-' ? { pos: file } : x));
  }
  if (cmd === 'shot') argv = argv.filter((x) => typeof x !== 'string' || !x.startsWith('--o=')); // MCP の一時ファイル
  // monkey の --seed は数値。パスとして直さない
  const flat = cmd === 'monkey' ? flatArgv(argv).map((a) => (a.startsWith('--out=') ? relocate([a], s.cwd, here)[0] : a)) : relocate(flatArgv(argv), s.cwd, here);
  // '-' で始まる位置引数が無ければ、'--' は要らない（読みやすく）
  const sep = flat.indexOf('--');
  return sep >= 0 && !flat.slice(sep + 1).some((a) => a.startsWith('-')) ? flat.filter((_, i) => i !== sep) : flat;
}
