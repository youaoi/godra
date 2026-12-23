// godra crop / annotate / color / film / matrix / textcheck / demo / store（docs/features/shotkit.md）
import fs from 'node:fs';
import path from 'node:path';
import { parse, target, liveSession, parseDuration, parseWhen, clip } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { intOf, setting } from '../../core/config.js';
import { findProject } from '../../core/project.js';
import { sessionDir } from '../../core/paths.js';
import {
  applyCombo, bridge, capture, comboName, combos, crop, downscale, hex, parseLocales, parsePoint, parseSafeArea, parseSizes, parseThemes,
  pixelColor, regionColors, requireGui, restoreScreen, savePng, tintOutsideSafeArea, toImageRect, toWindow, themeLabel, usage, wireframeSvg, writeFile,
} from '../../core/shotkit.js';
import { formatOf, withFrames, writeMovie } from '../../core/shotkit-video.js';
import { cli, openScenario, shotOutput, splitStep, stepError, withSession } from '../../core/shotkit-run.js';

export const help = [
  '  crop <node> [-o path [--mkdir]] [--pad N]   ノードの矩形（Control / get_rect を持つ Node2D）で画面を切り抜いて撮る（--gui のセッションのみ）',
  '  annotate [-o path [--mkdir]] [--node path]... [--all | --all-nodes] [--no-label] [--wireframe out.svg]   画面に、操作できる Control の矩形と名前を重ねて撮る',
  '        --node で指定のノードだけ、--all で隠れた Control も、--all-nodes で描画されるノード全部。--wireframe は、矩形と名前だけの SVG（headless でも使える）',
  '  color <x,y | node> [--pixel]   その点の色（ビューポート座標。--pixel で画像のピクセル座標）、またはノードの矩形の平均色といちばん多い色（--gui）',
  '  film [<step の列 例 1,1,5>] [--frames N] [--interval 1f|200ms] -o <out.gif|out.mp4|フォルダ> [--node path] [--max-width N]   連番撮影（--gui）',
  '        凍結中は step で進め、実行中は実時間で待つ。MP4 は ffmpeg が PATH にあるときだけ（無ければ GIF と連番 PNG）',
  '  matrix -o <フォルダ> [--sizes 390x844,1024x768] [--locales ja,en] [--themes default,res://x.tres] [--safe-area 上,右,下,左 [--show-safe-area]]',
  '        大きさ・ロケール・テーマの組み合わせで撮り、終わったら元に戻す（--gui）',
  '  textcheck [--within path] [--sizes …] [--locales …] [--themes …] [--safe-area …] [--strict] [--fail-on-issue]   文字の切れ・はみ出し・重なりを調べる（headless でも使える）',
  '        ボタンに重ねた Label（mouse_filter = IGNORE）は overlap に数えない。--strict で数える',
  '  demo <scenario.json> -o <out.gif|out.mp4|フォルダ> [--every 6] [--max-width 960] [--hold 1.5s] [--keep] [--no-exec]   シナリオを再生しながら撮って 1 本にする',
  '  store <scenario.json> -o <フォルダ> [--locales ja,en] [--sizes …] [--themes …] [--safe-area …] [--no-exec]   言語×大きさごとに再生して、shot の step を撮り直す',
];

const TIMEOUT = { type: 'string', default: '20s' };
const DIMENSIONS = { sizes: { type: 'string' }, locales: { type: 'string' }, themes: { type: 'string' }, 'safe-area': { type: 'string' } };

const dimensions = (values) => ({
  sizes: values.sizes === undefined ? undefined : parseSizes(values.sizes),
  locales: values.locales === undefined ? undefined : parseLocales(values.locales),
  themes: values.themes === undefined ? undefined : parseThemes(values.themes),
});
const safeOf = (values) => (values['safe-area'] === undefined ? undefined : parseSafeArea(values['safe-area']));

const session = (values) => {
  const proj = target(values);
  return { proj, s: liveSession(proj) };
};

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

// shot -o と同じく、親フォルダは、あるか --mkdir のときだけ
function outFile(values, proj, suffix) {
  if (!values.o) return path.join(sessionDir(proj.id), 'shots', `${stamp()}-${suffix}.png`);
  const out = path.resolve(values.o);
  if (!(values.mkdir || setting('shot.mkdir')) && !fs.existsSync(path.dirname(out))) {
    throw usage(`${path.dirname(out)} がありません`, '--mkdir（または GODRA_SHOT_MKDIR=1）で作れます');
  }
  return out;
}

const rectsOf = (s, args) => bridge(s, 'shotkit_rects', args);

async function cropImage(s, node, pad = 0) {
  const info = await rectsOf(s, { paths: [node] });
  const [x, y, w, h] = toImageRect(info, info.rects[0].rect);
  const img = await capture(s);
  const c = crop(img, x - pad, y - pad, w + pad * 2, h + pad * 2);
  if (!c) throw new GodraError('NODE_OFFSCREEN', `ノードが画面の外にあります: ${node}`, { exit: EXIT.GAME });
  return c;
}

async function cropCmd(args) {
  const { values, positionals } = parse(args, { o: { type: 'string', short: 'o' }, mkdir: { type: 'boolean' }, pad: { type: 'string', default: '0' } }, true);
  if (positionals.length !== 1) throw usage('godra crop <ノードのパス> [-o path]');
  const pad = intOf(values.pad, '--pad', { min: 0, max: 4096 });
  const { proj, s } = session(values);
  requireGui(s, 'crop');
  const out = outFile(values, proj, 'crop');
  const c = await cropImage(s, positionals[0], pad);
  savePng(out, c);
  return { data: { path: out, width: c.width, height: c.height, x: c.x, y: c.y, node: positionals[0] }, text: out };
}

async function annotateTargets(s, values) {
  const short = (p) => p.replace(/^\/root\//, '');
  if (values.node?.length || values['all-nodes']) {
    const info = await rectsOf(s, { paths: values.node ?? [], all: !!values['all-nodes'] });
    return { info, boxes: info.rects.map((r) => ({ path: r.path, label: short(r.path), rect: r.rect })) };
  }
  const info = await rectsOf(s, { paths: [] });
  const ui = await bridge(s, 'ui_list', { all: !!values.all, max: 500 });
  const boxes = ui.controls.filter((c) => c.visible && !c.in_subviewport && !c.in_window).map((c) => ({ path: c.path, label: short(c.path), rect: c.rect }));
  return { info, boxes };
}

async function annotateCmd(args) {
  const { values } = parse(args, {
    o: { type: 'string', short: 'o' }, mkdir: { type: 'boolean' }, node: { type: 'string', multiple: true }, all: { type: 'boolean' }, 'all-nodes': { type: 'boolean' }, 'no-label': { type: 'boolean' }, wireframe: { type: 'string' },
  });
  const { proj, s } = session(values);
  const labels = !values['no-label'];
  if (values.wireframe === undefined) requireGui(s, 'annotate（headless では --wireframe <out.svg>）');
  const out = values.wireframe !== undefined ? path.resolve(values.wireframe) : outFile(values, proj, 'annotate');
  const { info, boxes } = await annotateTargets(s, values);
  if (values.wireframe !== undefined) writeFile(out, wireframeSvg(info.visible, boxes, { labels }));
  else await bridge(s, 'shotkit_overlay', { path: out, boxes, labels });
  return { data: { path: out, nodes: boxes }, text: [out, ...clip(boxes.map((b) => `${b.path} (${b.rect.join(', ')})`), '--json')].join('\n') };
}

async function colorCmd(args) {
  const { values, positionals } = parse(args, { pixel: { type: 'boolean' } }, true);
  const what = positionals[0];
  if (positionals.length !== 1) throw usage('godra color <x,y | ノードのパス>', '例: godra color 100,200  /  godra color /root/Main/Btn');
  const point = parsePoint(what);
  if (!point && values.pixel) throw usage('--pixel は、x,y の指定と一緒に使います');
  const { s } = session(values);
  requireGui(s, 'color');
  if (!point) {
    const c = await cropImage(s, what);
    const r = regionColors(c);
    return {
      data: { node: what, width: c.width, height: c.height, average: r.average, averageHex: hex(r.average), dominant: r.dominant, dominantHex: hex(r.dominant), dominantRatio: r.dominantRatio },
      text: `${what} ${c.width}x${c.height}\n平均 ${hex(r.average)}\n最多 ${hex(r.dominant)}（${(r.dominantRatio * 100).toFixed(1)}%）`,
    };
  }
  const info = await rectsOf(s, { paths: [] });
  const img = await capture(s);
  let { x, y } = point;
  if (!values.pixel) [x, y] = toImageRect(info, [x, y, 0, 0]);
  x = Math.floor(x); y = Math.floor(y);
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) throw usage(`座標が画面の外です: ${what}（画像は ${img.width}x${img.height}）`);
  const rgba = pixelColor(img, x, y);
  return { data: { x: point.x, y: point.y, pixel: [x, y], rgba, hex: hex(rgba) }, text: `${hex(rgba)} rgba(${rgba.join(', ')})` };
}

const MAX_FILM = 600;

const stepFrames = (s, n) => bridge(s, 'step', { n: { f: n }, reports: [] }, 60_000);

async function filmCmd(args) {
  const { values, positionals } = parse(args, {
    o: { type: 'string', short: 'o' }, frames: { type: 'string' }, interval: { type: 'string' }, node: { type: 'string' }, 'max-width': { type: 'string' },
  }, true);
  if (!values.o) throw usage('godra film は -o <out.gif|out.mp4|フォルダ> が必要です');
  const out = path.resolve(values.o);
  formatOf(out);
  const interval = parseWhen(values.interval ?? '1f', '--interval');
  const every = Math.max(1, interval.f ?? Math.round((interval.ms * 60) / 1000));
  let gaps;
  if (positionals.length) {
    if (values.frames !== undefined || values.interval !== undefined) throw usage('step の列と --frames / --interval は、どちらか一方です');
    gaps = positionals.join(',').split(',').filter((x) => x.trim() !== '').map((x) => intOf(x.trim(), 'step', { min: 1, max: 3600 }));
  } else {
    if (values.frames === undefined) throw usage('撮る枚数（--frames N）か、step の列（例 1,1,5）を指定してください');
    gaps = Array(intOf(values.frames, '--frames', { min: 1, max: MAX_FILM }) - 1).fill(every);
  }
  if (gaps.length + 1 > MAX_FILM) throw usage(`撮れるのは ${MAX_FILM} 枚までです`);
  const maxWidth = values['max-width'] ? intOf(values['max-width'], '--max-width', { min: 16, max: 16384 }) : 0;
  const { s } = session(values);
  requireGui(s, 'film');
  const frozen = (await bridge(s, 'state', { path: '', fields: [], depth: 0, max: 1 })).paused;
  const shoot = async () => downscale(values.node ? await cropImage(s, values.node) : await capture(s), maxWidth);
  const movie = await withFrames(async (frames) => {
    for (let i = 0; i <= gaps.length; i++) {
      const gapMs = ((gaps[i] ?? gaps.at(-1) ?? every) * 1000) / 60;
      const t0 = Date.now();
      const img = await shoot();
      if (i < gaps.length) {
        if (frozen) await stepFrames(s, gaps[i]);
        else await new Promise((r) => setTimeout(r, Math.max(0, gapMs - (Date.now() - t0))));
      }
      // 実行中は、撮影に間隔より長くかかることがあるので、実際の時間を表示時間にする
      frames.add(img, frozen || i === gaps.length ? gapMs : Date.now() - t0);
    }
    return writeMovie(frames, out);
  });
  return {
    data: { ...movie, frozen },
    text: [`${movie.path}（${movie.frames} 枚、${(movie.durationMs / 1000).toFixed(2)}s、${movie.width}x${movie.height}${frozen ? '' : '。実行中なので実時間で撮りました'}）`, ...(movie.notice ? [movie.notice] : [])].join('\n'),
  };
}

// 組み合わせごとに画面を変えて body を呼び、終わったら元に戻す
async function eachCombo(s, list, safe, body) {
  const changes = list.some((c) => c.size || c.locale || c.theme) || safe;
  const out = [];
  try {
    for (const c of list) out.push(await body(c, changes ? await applyCombo(s, c, safe) : null));
  } finally {
    if (changes) await restoreScreen(s);
  }
  return out;
}

const writeIndex = (dir, data) => writeFile(path.join(dir, 'index.json'), `${JSON.stringify(data, null, 2)}\n`);

async function matrixCmd(args) {
  const { values } = parse(args, { o: { type: 'string', short: 'o' }, ...DIMENSIONS, 'show-safe-area': { type: 'boolean' }, timeout: TIMEOUT });
  if (!values.o) throw usage('godra matrix は -o <フォルダ> が必要です');
  const dims = dimensions(values);
  if (!dims.sizes && !dims.locales && !dims.themes) throw usage('--sizes / --locales / --themes のどれかが必要です');
  const safe = safeOf(values);
  if (values['show-safe-area'] && !safe) throw usage('--show-safe-area は --safe-area と一緒に使います');
  const list = combos(dims);
  const dir = path.resolve(values.o);
  const { s } = session(values);
  requireGui(s, 'matrix');
  const shots = await eachCombo(s, list, safe, async (c, info) => {
    let img = toWindow(await capture(s), info);
    if (values['show-safe-area']) img = tintOutsideSafeArea(img, safe);
    const file = path.join(dir, `${comboName(c)}.png`);
    savePng(file, img);
    const want = c.size;
    return {
      path: file, width: img.width, height: img.height, locale: info.locale, theme: c.theme ?? null, size: c.size ?? null,
      ...(want && (want[0] !== img.width || want[1] !== img.height) ? { warning: `指定の大きさ ${want[0]}x${want[1]} にできませんでした` } : {}),
    };
  });
  writeIndex(dir, { shots, safeArea: safe ?? null });
  return { data: { dir, shots }, text: shots.map((x) => `${x.path} ${x.width}x${x.height}${x.warning ? `  warning: ${x.warning}` : ''}`).join('\n') };
}

async function textcheckCmd(args) {
  const { values } = parse(args, { within: { type: 'string' }, ...DIMENSIONS, strict: { type: 'boolean' }, 'fail-on-issue': { type: 'boolean' }, timeout: TIMEOUT });
  const list = combos(dimensions(values));
  const safe = safeOf(values);
  const { s } = session(values);
  let translations = null;
  const runs = await eachCombo(s, list, safe, async (c) => {
    const r = await bridge(s, 'textcheck', { within: values.within, strict: !!values.strict }, parseDuration(values.timeout, '--timeout'));
    translations = r.translations;
    return { combo: comboName(c), locale: r.locale, window: r.window, checked: r.checked, issues: r.issues };
  });
  const all = runs.flatMap((r) => r.issues.map((i) => ({ ...i, combo: r.combo })));
  const count = (level) => all.filter((i) => i.level === level).length;
  const data = { ok: count('error') + count('warn') === 0, errors: count('error'), warnings: count('warn'), infos: count('info'), runs };
  // 独自の i18n のゲームは、ロケールを切り替えても表示が変わらない
  const notes = values.locales !== undefined && translations === 0
    ? ['--locales は TranslationServer の翻訳を切り替えます。このプロジェクトには翻訳が読み込まれていないので、表示は変わりません（独自の i18n を使うゲームは、ゲーム側の言語設定を切り替えてください）']
    : [];
  if (notes.length) data.notes = notes;
  const lines = [];
  for (const r of runs) {
    if (runs.length > 1) lines.push(`== ${r.combo}（${r.window.join('x')}、${r.locale}） ${r.checked} 件を確認`);
    for (const i of r.issues) lines.push(`${i.level === 'error' ? '✗' : i.level === 'warn' ? '!' : '・'} [${i.kind}] ${i.path} ${JSON.stringify(i.text)} ${i.message}${i.other ? `（相手: ${i.other}）` : ''}`);
  }
  lines.push(`文字のあるノード ${runs.reduce((a, r) => a + r.checked, 0)} 件: エラー ${data.errors}、警告 ${data.warnings}、情報 ${data.infos}`);
  lines.push(...notes.map((n) => `note: ${n}`));
  const text = lines.join('\n');
  if (values['fail-on-issue'] && !data.ok) {
    process.stdout.write(values.json ? `${JSON.stringify({ ok: false, result: data })}\n` : `${text}\n`);
    throw new GodraError('TEXT_ISSUES', `文字の問題があります（エラー ${data.errors}、警告 ${data.warnings}）`, { exit: EXIT.GAME });
  }
  return { data, text };
}

async function demoCmd(args) {
  const { values, positionals } = parse(args, {
    o: { type: 'string', short: 'o' }, every: { type: 'string', default: '6' }, 'max-width': { type: 'string', default: '960' }, hold: { type: 'string', default: '1.5s' },
    keep: { type: 'boolean' }, 'no-exec': { type: 'boolean' }, timeout: { type: 'string', default: '5m' },
  }, true);
  if (positionals.length !== 1 || !values.o) throw usage('godra demo <scenario.json> -o <out.gif|out.mp4|フォルダ>');
  const out = path.resolve(values.o);
  formatOf(out);
  const every = intOf(values.every, '--every', { min: 1, max: 600 });
  const maxWidth = intOf(values['max-width'], '--max-width', { min: 16, max: 16384 });
  const holdMs = parseDuration(values.hold, '--hold');
  const stepTimeout = parseDuration(values.timeout, '--timeout');
  const noExec = !!values['no-exec'] || setting('exec.disable');
  const sc = openScenario(positionals[0], { noExec });
  const movie = await withSession(sc, { noExec, keep: !!values.keep }, async () => withFrames(async (frames) => {
    const s = requireGui(liveSession(findProject(sc.dir)), 'demo');
    const shoot = async (ms) => frames.add(downscale(await capture(s), maxWidth), ms);
    const run = async (step, i, argv) => {
      const r = await cli(argv, { cwd: sc.dir, timeoutMs: stepTimeout, noExec });
      if (r.code !== 0 && !step.allowFail) throw stepError(step, i, r);
      return r.code === 0;
    };
    await shoot(500);
    for (const [i, step] of sc.steps.entries()) {
      const { before, frames: n } = splitStep(step.argv);
      if (before) {
        if (!(await run(step, i, before))) continue;
        if (!n) { await shoot(100); continue; }
      }
      for (let left = n; left > 0; left -= every) {
        const k = Math.min(every, left);
        if (!(await run(step, i, ['step', String(k)]))) break;
        await shoot((k * 1000) / 60);
      }
    }
    frames.delays[frames.count - 1] += holdMs;
    return writeMovie(frames, out);
  }));
  return {
    data: { scenario: sc.name, ...movie },
    text: [`${movie.path}（${movie.frames} 枚、${(movie.durationMs / 1000).toFixed(2)}s、${movie.width}x${movie.height}）`, ...(movie.notice ? [movie.notice] : [])].join('\n'),
  };
}

async function storeCmd(args) {
  const { values, positionals } = parse(args, { o: { type: 'string', short: 'o' }, ...DIMENSIONS, 'no-exec': { type: 'boolean' }, timeout: { type: 'string', default: '5m' } }, true);
  if (positionals.length !== 1 || !values.o) throw usage('godra store <scenario.json> -o <フォルダ> [--locales ja,en] [--sizes 1290x2796]');
  const dims = dimensions(values);
  if (!dims.sizes && !dims.locales && !dims.themes) throw usage('--sizes / --locales / --themes のどれかが必要です');
  const safe = safeOf(values);
  const list = combos(dims);
  const stepTimeout = parseDuration(values.timeout, '--timeout');
  const noExec = !!values['no-exec'] || setting('exec.disable');
  const sc = openScenario(positionals[0], { noExec });
  if (sc.start === null) throw usage('store は、組み合わせごとに起動し直すので、シナリオの start が必要です', '"start": [] か "start": true を足してください');
  sc.stop = true;
  const dir = path.resolve(values.o);
  const shots = [];
  for (const c of list) {
    const sub = path.join(dir, ...[c.locale, [c.size ? `${c.size[0]}x${c.size[1]}` : null, c.theme ? themeLabel(c.theme) : null].filter(Boolean).join('_')].filter(Boolean));
    await withSession(sc, { noExec }, async () => {
      const s = requireGui(liveSession(findProject(sc.dir)), 'store');
      const info = await applyCombo(s, c, safe);
      const used = new Set();
      const take = async (name) => {
        const stem = name.replace(/\.png$/i, '');
        let file = `${stem}.png`;
        for (let i = 2; used.has(file); i++) file = `${stem}-${i}.png`;
        used.add(file);
        const img = toWindow(await capture(s), await bridge(s, 'shotkit_rects', { paths: [] }));
        const out = path.join(sub, file);
        savePng(out, img);
        shots.push({ path: out, width: img.width, height: img.height, locale: info.locale, size: c.size ?? null, theme: c.theme ?? null });
      };
      for (const [i, step] of sc.steps.entries()) {
        if (step.argv[0] === 'shot') {
          const o = shotOutput(step.argv);
          await take(o ? path.basename(o) : String(used.size + 1).padStart(2, '0'));
          continue;
        }
        const r = await cli(step.argv, { cwd: sc.dir, timeoutMs: stepTimeout, noExec });
        if (r.code !== 0 && !step.allowFail) throw stepError(step, i, r);
      }
      if (!used.size) await take('final');
    });
  }
  writeIndex(dir, { scenario: sc.name, shots, safeArea: safe ?? null });
  return { data: { dir, scenario: sc.name, shots }, text: shots.map((x) => `${x.path} ${x.width}x${x.height}`).join('\n') };
}

export const commands = { crop: cropCmd, annotate: annotateCmd, color: colorCmd, film: filmCmd, matrix: matrixCmd, textcheck: textcheckCmd, demo: demoCmd, store: storeCmd };
