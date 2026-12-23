// テスト専用（NODE_OPTIONS の --require で読む）: supervisor が Godot の接続を受け付けるのを遅らせる。
// 混んだ CI の共有ランナーでの遅れを、手元で作るためのもの。長さは回ごとに違う（100〜600ms）。
const http = require('node:http');

const createServer = http.createServer;
http.createServer = function (...args) {
  const server = createServer.apply(this, args);
  const emit = server.emit;
  server.emit = function (name, ...rest) {
    if (name !== 'upgrade') return emit.call(this, name, ...rest);
    setTimeout(() => emit.call(this, name, ...rest), 100 + Math.random() * 500);
    return true;
  };
  return server;
};
