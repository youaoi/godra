// ctl のコマンドの表（ping / info / health / state / exec / step / shot / userdir_info / stop など）と、bridge/ext/*.json で登録されたコマンドの転送。
// 依存: bridge-link.js（ゲームへの送信）・ext-meta.js・log.js（と core/）。上へは、ctx.shutdown / ctx.die（lifecycle.js が差し込む）を呼ぶだけ。
// 状態の持ち主: lastCmd recordOnExit draining（ctx）。
import { EXIT } from '../core/errors.js';
import { peerLabel } from '../core/egg-serve.js';
import { readSession } from '../core/session.js';
import { checkUserDir } from '../core/userdir-guard.js';
import { execLogArgs } from '../core/egg-call.js';
import { bridgeRequest } from './bridge-link.js';
import { loadExtMeta } from './ext-meta.js';
import { execLog } from './log.js';

// コマンド名から、実行する関数（(args, { noExec }) => Promise）を引く。無ければ undefined。
// 自分のプロパティだけ（'toString' や '__proto__' のような継承されたものを、コマンドとして実行しない）
export function createCommands(ctx) {
  const { p, remote } = ctx;
  const forward = (cmd, a = {}, timeoutMs) => {
    const { timeoutMs: tm, ...rest } = a;
    ctx.lastCmd = { cmd, args: rest };
    return bridgeRequest(ctx, cmd, rest, timeoutMs ?? tm ?? 10_000);
  };
  // 登録されたコマンドは、そのままブリッジへ転送する。exec: true は、--no-exec で無効にして、exec.log に記録する
  const extMeta = loadExtMeta();
  // noExec は、セッションが --no-exec のときと、要求に印があるとき（--no-exec のシナリオの step）
  const extHandler = (cmd) => async (a, { noExec }) => {
    if (extMeta[cmd].exec) {
      if (noExec) throw Object.assign(new Error(`このセッションは --no-exec で起動されています（${cmd} は任意の処理を実行します）`), { code: 'EXEC_DISABLED', exit: EXIT.WRONG_MODE });
      execLog(ctx, `${cmd} ${execLogArgs(cmd, a)}`); // EggRunner の呼び出しは、1 回きりの URL と大きなシナリオを、そのまま残さない（ほかは JSON のまま）
    }
    return forward(cmd, a);
  };
  const handlers = {
    ping: async () => ({ pong: true }),
    info: async () => readSession(p.id),
    // hang-check 用。ゲームには何も送らない（送ると、固まりの判定でゲームを止めうる）
    health: async () => ({
      ready: ctx.ready, frames: ctx.hb.frames, beatAgeMs: ctx.hb.beatAt ? Date.now() - ctx.hb.beatAt : null, frameAgeMs: ctx.hb.beatAt ? Date.now() - ctx.hb.changedAt : null,
      hangAfterMs: p.hangAfterMs, pending: ctx.pending.size, lastCommand: ctx.lastCmd?.cmd ?? null, connected: !!ctx.bridge,
    }),
    state: async (a) => forward('state', a),
    find: async (a) => forward('find', a),
    freeze: async (a) => forward('freeze', a),
    thaw: async (a) => forward('thaw', a),
    step: async (a, { noExec }) => {
      const code = [a.until, ...(a.reports ?? [])].filter(Boolean);
      if (code.length) {
        // until / report も GDScript の式として評価されるので、exec と同じ扱い（無効化と記録）にする
        if (noExec) throw Object.assign(new Error('このセッションは --no-exec で起動されています（--until / --report は式を評価します）'), { code: 'EXEC_DISABLED', exit: EXIT.WRONG_MODE });
        execLog(ctx, `step ${JSON.stringify(code)}`);
      }
      // ブリッジ側にも実時間の期限を渡す（ゲームが自分で pause するなどで進まなくなっても、step が居座らないように）
      return forward('step', { ...a, deadlineMs: Math.max(500, (a.timeoutMs ?? 10_000) - 500) });
    },
    input: async (a) => forward('input', a),
    exec: async (a, { noExec }) => {
      if (noExec) throw Object.assign(new Error('このセッションは --no-exec で起動されています'), { code: 'EXEC_DISABLED', exit: EXIT.WRONG_MODE });
      execLog(ctx, JSON.stringify(a.code));
      return forward('exec', { code: a.code }, a.timeoutMs);
    },
    shot: async (a) => {
      // 画像は、指定したパスに「ゲームの側で」保存される（inline:true のときは保存せず、base64 で応答に載る。引数は、そのままブリッジへ渡す）。端末のファイルシステムに保存されても、Mac からは読めない
      if (remote) throw Object.assign(new Error('Egg への接続では、shot はまだ使えません（画像が端末の側に保存されてしまいます）'), { code: 'WRONG_MODE', exit: EXIT.WRONG_MODE });
      if (!p.gui) throw Object.assign(new Error('headless のセッションではスクリーンショットを撮れません'), { code: 'WRONG_MODE', exit: EXIT.WRONG_MODE, hint: 'godra start --gui --restart' });
      return forward('shot', a);
    },
    // user:// の場所。ブリッジの応答（dir）は信頼しない: CLI がその場所を走査して baseline.json に書くので、期待する場所の外は断る
    userdir_info: async (a) => {
      if (remote) throw Object.assign(new Error('Egg への接続では、userdir は使えません（user:// は端末の側にあり、Mac からは読めません）'), { code: 'WRONG_MODE', exit: EXIT.WRONG_MODE });
      const r = await forward('userdir_info', a);
      const dir = checkUserDir(r?.dir, { data: p.data, id: p.id, projectDir: p.projectDir });
      if (!dir) {
        throw Object.assign(new Error(`ゲームが返した user:// の場所が、このセッションのデータの場所の外です。走査しません（返された場所: ${peerLabel(typeof r?.dir === 'string' ? r.dir : typeof r?.dir)}）`), {
          code: 'USERDIR_OUTSIDE', exit: EXIT.GAME,
          hint: `期待する場所: ${p.data === 'shared' ? 'Godot の user:// の置き場（macOS: ~/Library/Application Support/Godot/app_userdata、Linux: $XDG_DATA_HOME か ~/.local/share の godot/app_userdata、Windows: %APPDATA%/Godot/app_userdata。project.godot で user:// の場所を変えているときは、そのフォルダ）' : p.data && p.data !== 'isolated' ? '--data で指定したフォルダ' : 'このセッションの隔離データ'}の中。置き場を変えているときは、環境変数 GODRA_USERDIR_ALLOW に、許す場所の絶対パスを指定してください（: 区切り）`,
        });
      }
      return { ...r, dir };
    },
    stop: async () => {
      ctx.recordOnExit = true;
      ctx.draining = true; // これ以降の新しいコマンドは受けない
      setImmediate(async () => {
        // 実行中のコマンドが終わるのを待つ（上限 10 秒）。超えたら閉じる
        for (let t = Date.now(); ctx.pending.size > 0 && Date.now() - t < 10_000;) await new Promise((r) => setTimeout(r, 50));
        ctx.shutdown().then(() => ctx.die(0));
      });
      return { stopping: true };
    },
  };
  return (cmd) => {
    const own = typeof cmd === 'string';
    return (own && Object.hasOwn(handlers, cmd) ? handlers[cmd] : undefined) ?? (own && Object.hasOwn(extMeta, cmd) ? extHandler(cmd) : undefined);
  };
}
