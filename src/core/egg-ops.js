// godra egg play / stop / ls / scenario …: 端末（Egg）の EggRunner のメソッドの薄いラッパー。
// 戻り値は { data, text }（--json では data、通常は text が出る）。失敗の { ok: false, error } は、egg-call.js の unwrap が GodraError にする（終了コード 1）。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, GodraError } from './errors.js';
import { eggCall } from './egg-call.js';
import { checkName } from './egg-pack.js';
import { writeFileExclusive } from './fsutil.js';

const asName = (x) => (typeof x === 'string' ? x : x && typeof x === 'object' && typeof x.name === 'string' ? x.name : JSON.stringify(x));
const list = (v) => (Array.isArray(v) ? v : []);
const flag = (b, text) => (b ? text : '');

export async function eggPlay(session, name, { scene, timeoutMs } = {}) {
  checkName(name, '名前');
  if (scene !== undefined && !/^res:\/\/\S+\.(?:tscn|scn)$/.test(scene)) throw new GodraError('USAGE', `--scene が読めません: ${scene}`, { exit: EXIT.USAGE, hint: '例: res://main.tscn' });
  const r = await eggCall(session, 'play', scene !== undefined ? [name, scene] : [name], { timeoutMs, what: 'play' });
  return { data: { name, ...(scene !== undefined ? { scene } : {}), result: r }, text: `playing ${name}${scene ? ` ${scene}` : ''}` };
}

export async function eggStop(session, { timeoutMs } = {}) {
  const r = await eggCall(session, 'stop_game', [], { timeoutMs, what: 'stop_game' });
  return { data: { result: r }, text: 'stopped' };
}

// status() → 人が読む形（形が違っても、読める範囲で出す）
export function statusText(s) {
  if (s === null || typeof s !== 'object' || Array.isArray(s)) return JSON.stringify(s);
  const lines = [];
  // ゲームが実行中かどうかは current（プロジェクト名）で決まる。playing / replaying は、シナリオの再生中（ゲームの実行中ではない）
  const head = s.current ? `${s.current}${s.scene ? ` ${s.scene}` : ''}` : '(なし)';
  lines.push(`実行中: ${head}${flag(s.playing || s.replaying, '  [シナリオ再生中]')}${flag(s.recording, '  [録画中]')}`);
  const projects = list(s.projects);
  lines.push(`プロジェクト（${projects.length}）: ${projects.map(asName).join(', ') || '(なし)'}`);
  const scenarios = list(s.scenarios);
  lines.push(`シナリオ（${scenarios.length}）: ${scenarios.map(asName).join(', ') || '(なし)'}`);
  const inst = s.installing;
  if (inst && typeof inst === 'object' && (inst.name || inst.state)) lines.push(`取り込み: ${inst.name ?? ''} ${inst.state ?? ''}${inst.error ? `（${inst.error}）` : ''}`.trimEnd());
  return lines.join('\n');
}

export async function eggLs(session, { timeoutMs } = {}) {
  const s = await eggCall(session, 'status', [], { timeoutMs, what: 'status' });
  return { data: s, text: statusText(s) };
}

// ---- scenario ----

export async function scenarioLs(session, { timeoutMs } = {}) {
  const r = await eggCall(session, 'scenario_list', [], { timeoutMs, what: 'scenario_list' });
  const items = list(r);
  return { data: { scenarios: items }, text: items.length ? items.map(asName).join('\n') : '(シナリオはありません)' };
}

export async function scenarioPull(session, name, { out, force = false, timeoutMs } = {}) {
  checkName(name, '名前');
  const r = await eggCall(session, 'scenario_get', [name], { timeoutMs, what: 'scenario_get' });
  if (typeof r !== 'string') throw new GodraError('EGG_FAILED', `scenario_get: 文字列が返りませんでした（${typeof r}）`, { exit: EXIT.GAME, hint: 'Egg の側の scenario_get は、JSON の文字列を返す約束です' });
  if (out === undefined) {
    let parsed = null;
    try { parsed = JSON.parse(r); } catch { /* 文字列のまま返す */ }
    return { data: { name, bytes: Buffer.byteLength(r), scenario: parsed ?? r }, text: r };
  }
  const file = path.resolve(out);
  try {
    writeFileExclusive(file, r.endsWith('\n') ? r : `${r}\n`, { force }); // 文字列をそのまま書く（0600 にはしない。既存は、--force なしで上書きしない）
  } catch (e) {
    if (e.code === 'EEXIST') throw new GodraError('EXISTS', `${out} は既にあります`, { exit: EXIT.CONFLICT, hint: '--force で上書きします' });
    throw new GodraError('WRITE_FAILED', `${out} に書けませんでした（${e.code ?? e.message}）`, { exit: EXIT.GAME });
  }
  return { data: { name, bytes: Buffer.byteLength(r), out: file }, text: `pulled ${name} → ${file}（${Buffer.byteLength(r)} バイト）` };
}

export const MAX_SCENARIO_BYTES = 8 * 1024 * 1024; // ブリッジの受け取れる上限（16MB）の半分まで

// ファイルのシナリオを読んで、検査して、名前と文字列を返す（送る前の検査。端末も検証して整形する）
// 通常のファイルだけを、上限（max バイト）までで読む。FIFO・デバイスなど（サイズ 0 と報告されて、読み続けたり、開くだけで止まったりする）は断る
function readRegularFile(file, max) {
  const tooBig = () => new GodraError('USAGE', `${file} が大きすぎます（${max} バイトまで）`, { exit: EXIT.USAGE });
  const notRegular = () => new GodraError('USAGE', `${file} は通常のファイルではありません`, { exit: EXIT.USAGE, hint: 'FIFO・デバイスなどは読めません。JSON のファイルを指定してください' });
  const st = fs.statSync(file); // 開く前に種類を見る（FIFO は、開くだけで、書き手が来るまで止まる）
  if (!st.isFile()) throw notRegular();
  if (st.size > max) throw tooBig();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw notRegular(); // stat と open の間に差し替えられても、開いたものを確かめる
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n > max) throw tooBig(); // 読んでいる間に、大きくなった
    }
    return buf.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

export function readScenarioFile(file, nameOpt) {
  let buf;
  try {
    buf = readRegularFile(file, MAX_SCENARIO_BYTES);
  } catch (e) {
    if (e instanceof GodraError) throw e;
    throw new GodraError('USAGE', `${file} を読めません（${e.code ?? e.message}）`, { exit: EXIT.USAGE });
  }
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  let obj;
  try { obj = JSON.parse(text); } catch (e) {
    throw new GodraError('USAGE', `${file} が JSON として読めません（${e.message}）`, { exit: EXIT.USAGE });
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new GodraError('USAGE', `${file} は、JSON のオブジェクトではありません`, { exit: EXIT.USAGE, hint: 'Egg のシナリオは {"egg":1,"name":…,"events":[…]} の形です' });
  if (obj.godra !== undefined && obj.egg === undefined) {
    throw new GodraError('USAGE', `${file} は godra のシナリオ（"godra": 1）です。Egg のシナリオではありません`, { exit: EXIT.USAGE, hint: 'Egg のシナリオは {"egg":1,"name":…,"project":…,"events":[…]} の形です（godra の *.scenario.json とは別物で、変換はしません）' });
  }
  const base = path.basename(file).replace(/\.(?:egg\.)?(?:scenario\.)?json$/i, '');
  const name = nameOpt ?? (typeof obj.name === 'string' && obj.name !== '' ? obj.name : base);
  return { name: checkName(name, nameOpt !== undefined ? '--name' : 'シナリオの名前（--name で指定できます）'), text };
}

export async function scenarioPush(session, file, { name, timeoutMs } = {}) {
  const sc = readScenarioFile(file, name);
  // 長い JSON は、--arg ではなく、ctl の引数（args）で、そのまま渡す
  const r = await eggCall(session, 'scenario_put', [sc.name, sc.text], { timeoutMs, what: 'scenario_put' });
  return { data: { name: sc.name, bytes: Buffer.byteLength(sc.text), result: r }, text: `pushed ${sc.name}（${Buffer.byteLength(sc.text)} バイト）` };
}

export async function scenarioRm(session, name, { timeoutMs } = {}) {
  checkName(name, '名前');
  const r = await eggCall(session, 'scenario_delete', [name], { timeoutMs, what: 'scenario_delete' });
  return { data: { name, result: r }, text: `removed ${name}` };
}

export async function scenarioPlay(session, name, { speed = 1, timeoutMs } = {}) {
  checkName(name, '名前');
  const r = await eggCall(session, 'scenario_play', [name, speed], { timeoutMs, what: 'scenario_play' });
  return { data: { name, speed, result: r }, text: `playing scenario ${name}（x${speed}）` };
}

export async function recordStart(session, name, { project, scene, timeoutMs } = {}) {
  checkName(name, '名前');
  checkName(project, '--project');
  if (!/^res:\/\/\S+\.(?:tscn|scn)$/.test(scene ?? '')) throw new GodraError('USAGE', `--scene が読めません: ${scene}`, { exit: EXIT.USAGE, hint: '例: res://main.tscn' });
  const r = await eggCall(session, 'scenario_record_start', [name, project, scene], { timeoutMs, what: 'scenario_record_start' });
  return { data: { name, project, scene, result: r }, text: `recording ${name}（${project} ${scene}）` };
}

export async function recordStop(session, { timeoutMs } = {}) {
  const r = await eggCall(session, 'scenario_record_stop', [], { timeoutMs, what: 'scenario_record_stop' });
  return { data: { result: r }, text: 'record stopped' };
}
