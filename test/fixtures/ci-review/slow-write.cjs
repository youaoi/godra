// テスト専用（NODE_OPTIONS の --require で読む）: supervisor が起動の結果（result-*.json）を書くのを、途中で止める。
// ファイルは先に空で現れ、中身は少し遅れて入る。遅いディスクの CI で起きる瞬間を、手元で必ず作る。
const fs = require('node:fs');

const write = fs.writeFileSync;
fs.writeFileSync = function (file, data, options) {
  if (!/result-[0-9a-f]+\.json/.test(String(file))) return write.call(this, file, data, options);
  const fd = fs.openSync(file, 'w', options?.mode ?? 0o600);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  fs.writeSync(fd, data);
  fs.closeSync(fd);
  return undefined;
};
