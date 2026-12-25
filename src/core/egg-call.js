// godra egg push / play / scenario … が、iPhone の Egg（EggRunner ノード）のメソッドを呼ぶための部品。
// 経路: CLI → supervisor の ctl（call）→ ブリッジ（bridge/ext/ops.gd の _call）→ /root/EggRunner のメソッド。
// call の決まり: 同期（coroutine 不可）、戻り値は JSON にできるものだけ。配列は先頭 50 件・入れ子 3 段まで（文字列は切れない）。
// 引数は ps に出さず、ctl（UNIX ソケット）へ直接渡す。長い JSON（シナリオ）も、この経路なので、シェルの引数の長さの制限に当たらない。
import { EXIT, GodraError } from './errors.js';
import { ctlRequest } from './ctl.js';
import { listSessions } from './session.js';

export const RUNNER_PATH = '/root/EggRunner';
export const CALL_TIMEOUT_MS = 10_000;

// エンジンは、ゲームのウィンドウが外れている間は動かない。Mac からは、つながっていない / 返事が無い（NOT_CONNECTED / DEAD / TIMEOUT）ように見える
export const FOREGROUND_HINT = 'Egg を前面にして、待機の画面にしてください（ゲームのウィンドウが外れている間は、端末のエンジンが止まります）';

const NOT_REACHABLE = new Set(['NOT_CONNECTED', 'DEAD', 'TIMEOUT']);

// ctlRequest の失敗を、egg の操作として分かりやすい形にする（メッセージは変えず、ヒントを足す）
export function explain(e) {
  if (!(e instanceof GodraError)) return e;
  if (e.code === 'EXEC_DISABLED') {
    return new GodraError('EXEC_DISABLED', 'このセッションは --no-exec で起動されているので、Egg の操作（push / play / stop / ls / scenario）は使えません（端末のメソッドを呼ぶため、任意の処理の実行と同じ扱いです）', {
      exit: EXIT.WRONG_MODE, hint: 'godra egg serve --allow-exec で起動し直してください（exec.disable の設定や --profile strict のときは、その設定も外す必要があります）',
    });
  }
  if (NOT_REACHABLE.has(e.code)) e.hint = [FOREGROUND_HINT, e.hint].filter(Boolean).join('。\n  ');
  return e;
}

// 応答の { ok: false, error } を、失敗として投げる（error はそのまま表示する。終了コードは 1）
export function unwrap(value, what) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && value.ok === false) {
    const err = value.error;
    const text = typeof err === 'string' ? err : err === undefined || err === null ? '(理由は返りませんでした)' : JSON.stringify(err);
    throw new GodraError('EGG_FAILED', `${what}: ${text}`, { exit: EXIT.GAME });
  }
  return value;
}

// EggRunner のメソッドを呼んで、戻り値（JSON）を返す。呼び出しの失敗（接続・タイムアウト・EXEC_DISABLED）は GodraError
export async function eggCall(session, method, args = [], { timeoutMs = CALL_TIMEOUT_MS, what = method } = {}) {
  let r;
  try {
    r = await ctlRequest(session.sock, 'call', { path: RUNNER_PATH, method, args, allowPrivate: false, timeoutMs }, timeoutMs + 5000);
  } catch (e) {
    throw explain(e);
  }
  return unwrap(r?.value, what);
}

// 操作の対象にする egg のセッション。-s / --session があればそれ（egg serve のセッションだけ）。無ければ、動いている egg serve が 1 つならそれ。
// 複数あるときは、cwd のプロジェクトのものを優先し、決められなければ AMBIGUOUS
export function pickEggSession(sessionFlag, { project = null, sessions = listSessions() } = {}) {
  const eggs = sessions.filter((s) => s.mode === 'egg' && s.sock);
  if (sessionFlag) {
    const hit = sessions.filter((s) => s.id === sessionFlag || s.name === sessionFlag);
    if (hit.length === 0) throw new GodraError('NO_SESSION', `セッションが見つかりません: ${sessionFlag}`, { exit: EXIT.NO_SESSION, hint: 'godra ps' });
    if (hit.length > 1) throw new GodraError('AMBIGUOUS', `名前が重複しています: ${sessionFlag}`, { exit: EXIT.USAGE, hint: 'id で指定してください' });
    if (hit[0].mode !== 'egg') throw new GodraError('WRONG_MODE', `${hit[0].name}（${hit[0].id}）は egg serve のセッションではありません`, { exit: EXIT.WRONG_MODE, hint: 'godra ps で mode が egg のものを選んでください' });
    return hit[0];
  }
  if (eggs.length === 0) throw new GodraError('NO_SESSION', 'egg serve が動いていません', { exit: EXIT.NO_SESSION, hint: '先に godra egg serve を起動してください' });
  if (eggs.length === 1) return eggs[0];
  const mine = project ? eggs.filter((s) => s.id === project.id) : [];
  if (mine.length === 1) return mine[0];
  throw new GodraError('AMBIGUOUS', `egg serve が ${eggs.length} 個動いています`, { exit: EXIT.USAGE, hint: `--session <id|名前> で選んでください（${eggs.map((s) => `${s.id} ${s.name}`).join(' / ')}）` });
}

// exec.log に残す 1 行（supervisor の execLog が使う）。ほかのコマンドは、今までどおり JSON のまま。
// EggRunner の呼び出しは、1 回きりの URL（install_start）と、大きなシナリオ（scenario_put）を、そのまま残さない
export function execLogArgs(cmd, a) {
  if (cmd !== 'call' || a?.path !== RUNNER_PATH || !Array.isArray(a.args)) return JSON.stringify(a);
  let args = a.args;
  if (a.method === 'install_start') args = a.args.map((v, i) => (i === 1 || i === 2 ? '<url>' : v));
  else if (a.method === 'scenario_put') args = a.args.map((v, i) => (i === 1 && typeof v === 'string' ? `<json ${Buffer.byteLength(v)} bytes>` : v));
  return JSON.stringify({ ...a, args });
}
