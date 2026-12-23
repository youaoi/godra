#!/usr/bin/env node
import { main } from '../src/cli/main.js';

// `godra … | head` のように、読み手が先にパイプを閉じることがある。残りの出力は捨てて、本来の終了コードで終わる
for (const s of [process.stdout, process.stderr]) s.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });

main(process.argv.slice(2));
