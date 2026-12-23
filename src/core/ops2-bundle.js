// バグ報告に添付する 1 ファイル（zip）。個人情報になりうるもの（user:// の中身、打った文字、式、画面の文字）は、
// 既定では入れないか伏せる。ホームフォルダのパスは ~ にする。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { KINDS, OPTION_DEFS, protectNegatives } from './input-kinds.js';
import { findGodot } from './godot.js';
import { dataHome, packageRoot, sessionDir } from './paths.js';
import { ctlRequest } from './ctl.js';
import { psRows } from './fleet.js';
import { procStat } from './ops2-hang.js';
import { redactText, redactValues } from './redact.js';

const MAX_LOG = 4 * 1024 * 1024;
const MAX_USERDATA = 100 * 1024 * 1024;

export function redactPaths(text, home = os.homedir()) {
  let t = String(text);
  if (home && home.length > 1) t = t.split(home).join('~');
  return t.replace(/(\/(?:Users|home)\/)[^/\s"':]+/g, '$1<user>');
}

// state の結果から、打った文字になりうる値を伏せる
export function redactState(v, key = '') {
  if (Array.isArray(v)) return v.map((x) => redactState(x));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'text' || k === 'placeholder_text' || (k === 'state' && key !== 'root') ? '<redacted>' : k === 'props' ? redactProps(x) : redactState(x, k)]));
  }
  return v;
}

// props は、数値と真偽値と、座標などの数の並びだけ残す
function redactProps(props) {
  const safe = (x) => x === null || typeof x === 'number' || typeof x === 'boolean'
    || (Array.isArray(x) && x.every(safe)) || (typeof x === 'string' && /^[\s()\d.,eE+-]*$/.test(x));
  return Object.fromEntries(Object.entries(props ?? {}).map(([k, x]) => [k, safe(x) ? x : '<redacted>']));
}

// input の引数の中の種類（text / click …）。オプションが先でも見分ける。読めなければ null
function inputKind(args) {
  const prot = protectNegatives(args);
  try {
    const { positionals } = parseArgs({
      args: prot.args, allowPositionals: true, strict: true,
      options: { ...OPTION_DEFS, 'then-step': { type: 'string' }, timeout: { type: 'string' }, json: { type: 'boolean' }, session: { type: 'string', short: 's' } },
    });
    return positionals.length ? prot.restore(positionals[0]) : null;
  } catch {
    return null;
  }
}

// 記録中のシナリオの step から、打った文字と式を伏せる
export function redactSteps(jsonl) {
  return jsonl.split('\n').filter(Boolean).map((l) => {
    let e;
    try { e = JSON.parse(l); } catch { return ''; }
    const [cmd] = e.argv;
    let argv = [cmd, '<redacted>'];
    if (cmd === 'input') {
      // 座標やノードのパスだけの種類は残す。打った内容になりうるものと、種類が分からないものは伏せる
      const kind = inputKind(e.argv.slice(1));
      if (['text', 'key', 'seq'].includes(kind)) argv = [cmd, kind, '<redacted>'];
      else if (KINDS.includes(kind)) argv = e.argv;
    } else if (['step', 'freeze', 'thaw'].includes(cmd)) argv = e.argv.map((a, i) => (/^--(until|report)/.test(e.argv[i - 1] ?? '') || /^--(until|report)=/.test(a) ? '<redacted>' : a));
    return JSON.stringify({ argv, at: e.at });
  }).filter(Boolean).join('\n');
}

const read = (f) => { try { return fs.readFileSync(f); } catch { return null; } };
const tail = (buf, max) => buf.subarray(Math.max(0, buf.length - max));

function userFiles(dir, rel = '', out = []) {
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    // Godot 自身のキャッシュと設定は、user:// の中身ではない
    if (['shader_cache', 'vulkan', 'logs', 'Caches', '.cache'].includes(e.name) || /^editor_/.test(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) userFiles(path.join(dir, e.name), r, out);
    else if (e.isFile()) out.push({ rel: r, path: path.join(dir, e.name) });
  }
  return out;
}

// 返すのは { files: [{name, data}], manifest }
export async function collect({ proj, session, includeUserdata = false, shot = true, showSecrets = false }) {
  const dir = sessionDir(proj.id);
  const files = [];
  const skipped = [];
  const warnings = [];
  const add = (name, data) => files.push({ name, data });
  const text = (name, data) => add(name, redactPaths(data));
  const json = (name, v) => text(name, `${JSON.stringify(v, null, 2)}\n`);
  // 秘密らしい名前の値を伏せる（ログと user:// の中身と state）
  const clean = (s) => (showSecrets ? s : redactText(s));
  const cleanFile = (buf) => {
    if (showSecrets || buf.includes(0)) return buf; // バイナリは、そのまま
    let s;
    try { s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); } catch { return buf; }
    const out = redactText(s);
    return out === s ? buf : Buffer.from(out);
  };

  for (const f of ['godot.log', 'godot.log.1', 'log.jsonl', 'log.jsonl.1', 'supervisor.log', 'import.log', 'native-stack.txt', 'hang-check-stack.txt', 'last-exit.json']) {
    const b = read(path.join(dir, f));
    if (b) text(`logs/${f}`, clean(tail(b, MAX_LOG).toString('utf8')));
  }
  const hang = read(path.join(dir, 'hang-report.txt'));
  if (hang) text('logs/hang-report.txt', clean(includeUserdata ? hang.toString('utf8') : hang.toString('utf8').replace(/^last command: .*$/m, 'last command: <redacted>')));
  if (files.length) warnings.push('ログには、ゲームが print した内容がそのまま入っています。添付の前に確かめてください');

  if (includeUserdata) {
    const b = read(path.join(dir, 'exec.log'));
    if (b) text('logs/exec.log', clean(tail(b, MAX_LOG).toString('utf8')));
  } else skipped.push('exec.log（実行した式）');

  const rec = read(path.join(dir, 'record.jsonl'));
  if (rec) text('input/record.jsonl', `${clean(includeUserdata ? rec.toString('utf8') : redactSteps(rec.toString('utf8')))}\n`);

  const env = {
    godra: JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version,
    node: process.version, platform: process.platform, release: os.release(), arch: process.arch, cpus: os.cpus().length, memoryBytes: os.totalmem(),
    godot: null,
  };
  try { env.godot = execFileSync(session?.godot ?? findGodot(), ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).toString().trim(); } catch { /* 版が読めない */ }
  json('environment.json', env);

  if (session) {
    json('ps.json', { session: psRows([session], []), godot: procStat(session.godotPid) });
    const ask = async (cmd, args, name) => {
      try { return await ctlRequest(session.sock, cmd, args, 8000); } catch (e) { skipped.push(`${name}（${e.code ?? e.message}）`); return null; }
    };
    const health = await ask('health', {}, 'health');
    if (health) json('health.json', health);
    // ゲームが応答しないときに、固まりの判定を誘わないよう、心拍が正常なときだけ聞く
    const alive = health && !procStat(session.godotPid)?.stopped && health.beatAgeMs !== null && health.beatAgeMs < 2000 && health.frameAgeMs < 2000;
    if (alive) {
      const state = await ask('state', { path: '/root', fields: [], depth: 8, max: 500, timeoutMs: 5000 }, 'state');
      const shown = state && (includeUserdata ? state : redactState(state, 'root'));
      if (state) json('state.json', showSecrets ? shown : redactValues(shown));
      const input = await ask('input_log', { redact: !includeUserdata, timeoutMs: 5000 }, 'input');
      // 実行した式や呼び出しの引数は、そのまま記録に入っているので伏せる（入力の event のキー名は、秘密ではない）
      if (input) json('input/input.json', showSecrets ? input : { ...input, entries: input.entries?.map((e) => (e.args ? { ...e, args: redactValues(e.args) } : e)) });
      if (shot && session.mode === 'gui') {
        const tmp = path.join(dir, `bundle-shot-${process.pid}.png`);
        try {
          if (await ask('shot', { path: tmp, maxWidth: 1280, timeoutMs: 5000 }, 'screenshot')) {
            add('screenshot.png', fs.readFileSync(tmp));
            warnings.push('スクリーンショットには、画面に出ている文字がそのまま写ります（入れないときは --no-shot）');
          }
        } finally { fs.rmSync(tmp, { force: true }); }
      }
    } else {
      skipped.push('state・入力の記録・スクリーンショット（ゲームが応答していません）');
    }
  } else {
    skipped.push('state・入力の記録・スクリーンショット・ps（セッションが動いていません）');
  }
  if (shot) {
    // いままでに撮ったもの（新しい順に 3 枚まで）
    let shots = [];
    try { shots = fs.readdirSync(path.join(dir, 'shots')).filter((f) => f.endsWith('.png')).sort().slice(-3); } catch { /* 無い */ }
    for (const f of shots) add(`shots/${f}`, fs.readFileSync(path.join(dir, 'shots', f)));
  } else skipped.push('スクリーンショット');

  if (includeUserdata) {
    let total = 0;
    for (const f of userFiles(dataHome(proj.id))) {
      const size = fs.statSync(f.path).size;
      if (total + size > MAX_USERDATA) { warnings.push(`user data が大きすぎるので、途中で打ち切りました（${MAX_USERDATA / 1024 / 1024}MB まで）`); break; }
      total += size;
      add(`userdata/${f.rel}`, cleanFile(fs.readFileSync(f.path)));
    }
    warnings.push('user data・打った文字・式が、そのまま入っています。渡す相手を確かめてください');
    if (!showSecrets) warnings.push('秘密らしい名前（key / token / password など）の値は伏せました（--show-secrets でそのまま入れる）。名前で分からない秘密と、バイナリの中身は残ります');
  } else skipped.push('user:// の中身、打った文字、画面の文字（--include-userdata で入れる）');

  const manifest = { godra: env.godra, createdAt: new Date().toISOString(), project: proj.name, includeUserdata, files: files.map((f) => f.name), skipped, warnings };
  json('manifest.json', manifest);
  return { files, manifest };
}
