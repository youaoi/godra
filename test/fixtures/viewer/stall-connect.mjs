// m66 用の preload（NODE_OPTIONS=--import で egg serve に入れる）: パスに "stall" を含む UNIX ソケットへの接続を、「接続が永遠に確立しない」ものに差し替える。
// macOS では、accept が止まった相手への connect は、バックログに入って成功するか ECONNREFUSED で終わり、確立待ちで居座ることがない。
// 確立待ちで止まる環境（カーネル依存）を再現するために、connect しない net.Socket を返す。ほかのパスは、そのまま。
import net from 'node:net';

const real = net.createConnection;
net.createConnection = (...args) => (typeof args[0] === 'string' && args[0].includes('stall') ? new net.Socket() : real.apply(net, args));
