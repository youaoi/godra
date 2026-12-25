// m57 が scripts/test.mjs の確認に使うフィクスチャ（単体では node --test の対象外）。枠を待ち始めたら WAIT_MARK に印を残す
import fs from 'node:fs';
import { test } from 'node:test';
import { acquireGate } from '../../../helpers/gate.mjs';

await acquireGate({ slotOpts: { onWait: () => { if (process.env.WAIT_MARK) fs.writeFileSync(process.env.WAIT_MARK, '1'); } } });

test('bad', () => { throw new Error('いつも落ちる'); });
