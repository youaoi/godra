// テスト専用（NODE_OPTIONS の --require で読む）: 役割が SLOW_MKDIR_ROLE（start | __supervise）のプロセスを、
// セッションのフォルダを作る直前で止め、止めたことを SLOW_MKDIR_MARK に書く。
// ここで中断すると、生き残ったプロセスが、消した作業場所を作り直す（混んだ CI で、たまに起きる瞬間）。
const fs = require('node:fs');

const mkdirSync = fs.mkdirSync;
let waited = false;
fs.mkdirSync = function (dir, ...rest) {
  if (!waited && process.argv[2] === process.env.SLOW_MKDIR_ROLE && /[\\/]sessions[\\/][0-9a-f]+$/.test(String(dir))) {
    waited = true;
    fs.appendFileSync(process.env.SLOW_MKDIR_MARK, `${process.pid}\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  }
  return mkdirSync.call(this, dir, ...rest);
};
