// zip の中身を読む、Node だけの最小の実装（中央ディレクトリから。外部の unzip コマンドに頼らない）。
// godra の bundle / data export が作る zip（stored / deflate）を読む。読めない zip は、黙って通さず、投げる。
import fs from 'node:fs';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';

// { 名前: Buffer }（text: true なら { 名前: 文字列 }）
export function unzip(file, { text = false } = {}) {
  const b = fs.readFileSync(file);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error(`zip として読めません（中央ディレクトリの終わりが無い）: ${file}`);
  const out = {};
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error(`zip の中央ディレクトリが壊れています: ${file}`);
    const method = b.readUInt16LE(p + 10);
    const size = b.readUInt32LE(p + 20);
    const n = b.readUInt16LE(p + 28);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + n);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const body = b.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`未対応の圧縮方式 ${method}: ${name}`);
    const data = method === 8 ? zlib.inflateRawSync(body) : body;
    out[name] = text ? data.toString('utf8') : data;
    p += 46 + n + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}

// bundle の漏えい検査。zip を読めなければ、または中身が空なら失敗する（外部の unzip が無い環境でも、検査は必ず実行される）。
//   secrets: 入っていてはいけない文字列（Buffer も可）。forbiddenNames: 入っていてはいけないファイル名の部分文字列
// 戻り値は、読んだ中身（{ 名前: Buffer }）。
export function assertBundleClean(file, secrets, { forbiddenNames = [], label = 'bundle' } = {}) {
  const entries = unzip(file);
  const names = Object.keys(entries);
  assert.ok(names.length > 0, `${label}: zip の中身が空です（検査できていない）`);
  assert.ok(names.some((n) => Buffer.byteLength(entries[n].toString('latin1')) > 0), `${label}: 中身がすべて空です（検査できていない）`);
  for (const [name, body] of Object.entries(entries)) {
    for (const s of [secrets].flat()) {
      assert.ok(!body.includes(s), `${label} の ${name} に、入ってはいけない文字列が入っている`);
    }
  }
  for (const part of forbiddenNames) {
    assert.ok(!names.some((n) => n.includes(part)), `${label} に、入ってはいけないファイル名（${part}）が入っている`);
  }
  return entries;
}
