// coverage の実行まわり: 受け側（別プロセス、または同じプロセス）と、Godot にデバッガの引数を足す代わりの実行ファイル。
// supervisor と bridge は変えない。`--godot` / GODRA_GODOT に、このスクリプトを渡すことで差し込む。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { packageRoot, sessionDir } from './paths.js';
import { createCollector } from './testkit-debugger.js';

export const coverageDir = (id) => path.join(sessionDir(id), 'coverage');

export function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// bridge.gd の、止める行（起動の最初と、終了の直前）。行番号は、実行のたびにソースから探す
export function bridgeBreakpoints(source = fs.readFileSync(path.join(packageRoot(), 'bridge', 'bridge.gd'), 'utf8')) {
  const lines = source.split('\n');
  const after = (marker, pred) => {
    const i = lines.findIndex((l) => marker.test(l));
    const j = i < 0 ? -1 : lines.findIndex((l, k) => k > i && pred.test(l));
    if (j < 0) throw new GodraError('COVERAGE_UNSUPPORTED', 'bridge.gd の形が想定と違うので、coverage を差し込めません', { exit: EXIT.GAME });
    return `res://.godra_bridge/bridge.gd:${j + 1}`;
  };
  return [
    after(/^func _enter_tree\(/, /OS\.get_environment\("GODRA_URL"\)/),
    after(/^\s*"quit":/, /get_tree\(\)\.quit\(\)/),
    after(/^func _exit_tree\(/, /\S/),
  ];
}

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// 本物の Godot を呼ぶ代わりの実行ファイル。--version と --import は、そのまま通す
export function writeWrapper(dir, { godot, port }) {
  if (process.platform === 'win32') throw new GodraError('COVERAGE_UNSUPPORTED', 'coverage は、まだ Windows では動きません', { exit: EXIT.USAGE });
  const file = path.join(dir, 'godot-coverage.sh');
  const extra = `--remote-debug tcp://127.0.0.1:${port} --breakpoints ${sq(bridgeBreakpoints().join(','))} --ignore-error-breaks`;
  writeAtomic(file, [
    '#!/bin/sh',
    '# godra coverage が作った、デバッガつきの Godot の起動',
    'for a in "$@"; do',
    `  case "$a" in --version|--import) exec ${sq(godot)} "$@" ;; --) break ;; esac`,
    'done',
    `exec ${sq(godot)} ${extra} "$@"`,
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o700);
  return file;
}

// 受け側を動かし、増えるたびに data.json へ書く。戻り値の flush() は、いまの内容を書く
export async function startCollector(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'data.json');
  let timer = null;
  let collector = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    try { writeAtomic(file, JSON.stringify(collector.snapshot())); } catch { /* フォルダが消された */ }
  };
  collector = createCollector({ onChange: () => { timer ??= setTimeout(flush, 100); } });
  const port = await collector.listen();
  flush();
  return { collector, port, file, flush, close: () => { flush(); collector.close(); } };
}

// 別プロセスの受け側（`godra coverage __collect <dir>`）。ゲームがつながって、切れたまま 15 秒で終わる
export async function collectorMain(dir) {
  const c = await startCollector(dir);
  writeAtomic(path.join(dir, 'collector.json'), JSON.stringify({ pid: process.pid, port: c.port }));
  const t0 = Date.now();
  let idleSince = null;
  await new Promise((resolve) => {
    const tick = setInterval(() => {
      const s = c.collector.state;
      if (s.active > 0) idleSince = null;
      else if (s.connections > 0) idleSince ??= Date.now();
      const never = s.connections === 0 && Date.now() - t0 > 10 * 60_000;
      // フォルダが消された（clean）ら、残っていても意味がないので終わる
      if (never || (idleSince && Date.now() - idleSince > 15_000) || !fs.existsSync(dir)) { clearInterval(tick); resolve(); }
    }, 500);
    process.once('SIGTERM', () => { clearInterval(tick); resolve(); });
  });
  c.close();
}
