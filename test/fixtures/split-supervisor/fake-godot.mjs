#!/usr/bin/env node
// m47 用の偽の Godot。supervisor から見える振る舞い（--version / ブリッジの hello・ready / UDP の心拍 / コマンドへの応答 / 終了）だけを真似る。
// 台本は環境変数 FAKE_*（`godra start` を起動した環境が、supervisor を通って届く）:
//   FAKE_VERSION      --version の出力（既定 4.7.stable.fake）
//   FAKE_NO_READY=1   hello だけ送って、ready を送らない（起動の TIMEOUT）
//   FAKE_DIE_START=1  ready の前に終わる（起動中の DEAD）
//   FAKE_QUIT=ignore  quit を無視する（supervisor が SIGTERM → SIGKILL と進める）
//   FAKE_TRAP_TERM=1  SIGTERM を無視する（SIGKILL まで進める）
//   FAKE_LOG          受けたコマンドを 1 行 1 件で追記するファイル（pid も）
// exec の code で挙動を決める: HANG（心拍は出すが、フレームが進まず、応答もしない）/ ERR（ok:false）/ CRASH（応答せずに終わる）/ SLEEP:<ms>（遅れて応答）。
import fs from 'node:fs';
import dgram from 'node:dgram';
import { WebSocket } from 'ws';

const env = process.env;
if (process.argv.includes('--version')) { console.log(env.FAKE_VERSION || '4.7.stable.fake'); process.exit(0); }
if (process.argv.includes('--import')) process.exit(0);

console.log(`FAKE-GODOT argv=${JSON.stringify(process.argv.slice(2))}`);
const record = (o) => { if (env.FAKE_LOG) fs.appendFileSync(env.FAKE_LOG, `${JSON.stringify({ pid: process.pid, ...o })}\n`); };
record({ ev: 'start', url: env.GODRA_URL, session: env.GODRA_SESSION, fixedFps: env.GODRA_FIXED_FPS, frozen: env.GODRA_FROZEN, hasToken: !!env.GODRA_TOKEN, hbPort: !!env.GODRA_HB_PORT });
if (env.FAKE_DIE_START) process.exit(3);
if (env.FAKE_TRAP_TERM) process.on('SIGTERM', () => { console.log('FAKE-GODOT: SIGTERM ignored'); });

let frames = 0;
let beats = 0;
let hung = false;
let paused = false;
const udp = dgram.createSocket('udp4');
setInterval(() => {
  if (!hung) frames += 3; // フレームは進む。固まると、心拍だけ続いて frames が同じ
  beats += 1;
  udp.send(JSON.stringify({ t: env.GODRA_TOKEN, f: frames, p: hung ? 0 : beats }), Number(env.GODRA_HB_PORT), '127.0.0.1');
}, 100);

const ws = new WebSocket(env.GODRA_URL);
const send = (o) => ws.send(JSON.stringify(o));
ws.on('open', () => {
  send({ ev: 'hello', token: env.GODRA_TOKEN, proto: 1, godot: '4.7-fake', headless: true });
  if (!env.FAKE_NO_READY) send({ ev: 'ready', scene: 'res://fake.tscn' });
});
ws.on('close', () => process.exit(0));
ws.on('error', () => {});
ws.on('message', (data) => {
  const { id, cmd, args = {} } = JSON.parse(data.toString());
  record({ ev: 'cmd', cmd, args });
  const ok = (result) => send({ id, ok: true, result });
  const err = (code, message, hint) => send({ id, ok: false, error: { code, message, hint } });
  if (cmd === 'quit') {
    if (env.FAKE_QUIT === 'ignore') return;
    ok({ quitting: true });
    setTimeout(() => process.exit(0), 50);
    return;
  }
  if (cmd === 'exec') {
    const code = String(args.code ?? '');
    if (code === 'HANG') {
      hung = true;
      // 本物の Godot は、SIGSEGV でクラッシュダンプの最後に GDScript のバックトレースを出す。先に出しておく
      console.log('GDScript backtrace (most recent call first):\n    [0] run (gdscript://exec:9)\n    [1] _process (res://main.gd:4)');
      return;
    }
    if (code === 'ERR') return err('FAKE_ERR', 'fake error', 'fake hint');
    if (code === 'CRASH') process.exit(9);
    const m = /^SLEEP:(\d+)$/.exec(code);
    if (m) { setTimeout(() => ok({ slept: Number(m[1]) }), Number(m[1])); return; }
    return ok({ value: code.length });
  }
  if (cmd === 'state') return ok({ scene: 'res://fake.tscn', frames, paused, nodes: 3 });
  if (cmd === 'freeze') { paused = true; return ok({ frozen: true }); }
  if (cmd === 'thaw') { paused = false; return ok({ frozen: false }); }
  if (cmd === 'userdir_info') {
    return ok({ dir: typeof args.fakeDir === 'string' ? args.fakeDir : `${env.HOME}/Library/Application Support/Godot/app_userdata/fake` });
  }
  if (cmd === 'shot') return ok({ path: args.path ?? null });
  ok({ cmd, args }); // それ以外（find / step / input / ext のコマンド）は、受けた引数をそのまま返す
});
