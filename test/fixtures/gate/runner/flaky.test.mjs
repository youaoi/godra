// m57 が scripts/test.mjs の確認に使うフィクスチャ（単体では node --test の対象外）。枠を待ち始めたら WAIT_MARK に印を残す
import fs from 'node:fs';
import { test } from 'node:test';
import { acquireGate } from '../../../helpers/gate.mjs';

await acquireGate({ slotOpts: { onWait: () => { if (process.env.WAIT_MARK) fs.writeFileSync(process.env.WAIT_MARK, '1'); } } });

// 1 回目は落ち、再実行（印のファイルがある）では通る
test('flaky', () => {
  if (!fs.existsSync(process.env.FLAKY_MARK)) { fs.writeFileSync(process.env.FLAKY_MARK, '1'); throw new Error('1 回目は落ちる'); }
});
