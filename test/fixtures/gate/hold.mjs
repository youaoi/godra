// m57 が子プロセスとして動かす。枠を取り、HOLD_MS だけ持って、解放する（GATE_LOG に取得と解放の時刻を残す）。
//   HOLD_MS: 持つ時間（既定 300）  NO_RELEASE=1: 明示の release をせず、そのまま終わる（exit での解放を確かめる）
//   THROW=1: 取ったあとに例外で落ちる  STAY=1: 標準入力が閉じるまで持ち続ける（SIGKILL / SIGTERM の確認用。HOLD_MS は使わない）
// GATE_LOG には、枠が取れなかった回に wait も残す
import fs from 'node:fs';
import { acquireGate } from '../../helpers/gate.mjs';

let waitLogged = false;
const log = (what) => fs.appendFileSync(process.env.GATE_LOG, `${what} ${process.pid} ${Date.now()}\n`);
const g = await acquireGate({ hooks: false, slotOpts: { onWait: () => { if (!waitLogged) { waitLogged = true; log('wait'); } } } });
log('acq');
process.stdout.write('READY\n');
if (process.env.THROW === '1') throw new Error('わざと落とす');
if (process.env.STAY === '1') { process.stdin.resume(); await new Promise((r) => process.stdin.on('end', r)); }
else await new Promise((r) => setTimeout(r, Number(process.env.HOLD_MS ?? 300)));
log('rel');
if (process.env.NO_RELEASE !== '1') g.release();
