// MCP の tool 定義で使う道具（server.js と src/mcp/tools/*.js、resources.js から読む）
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { packageRoot } from '../core/paths.js';
import { rawExec } from '../core/mcpperm.js';

export const str = (description) => ({ type: 'string', description });
export const num = (description) => ({ type: 'number', description }); // 0 以上の整数だけ
export const float = (description) => ({ type: 'number', description, fraction: true }); // 0 以上の小数も受ける
export const bool = (description) => ({ type: 'boolean', description });
// 進める量: "5f" / "500ms" の文字列。数値はフレーム数（CLI の --then-step 90 と同じ）
export const amount = (description) => ({ type: 'string', description, alsoNumber: true });
// 値は --name=値 の形で渡す（'-' で始まる値がオプションに誤読されない）。位置引数は pos() で包み、'--' の後ろに回す。
export const f = (name, v) => `--${name}=${v}`;
export const pos = (v) => ({ pos: String(v) });
export const cwd = str('Godot プロジェクト（または worktree）のフォルダの絶対パス。省略時はこの MCP サーバの cwd');
// 任意コードの実行は既定で無効。GODRA_MCP_PERMISSION=exec か GODRA_MCP_ALLOW_EXEC=1（config.json でも）で、利用者が明示する。
// サンドボックス中は false（任意の GDScript は動かせない）。
export const allowExec = () => rawExec();
// セッションを起動する tool（start / debug start / profile launch / coverage start / worktree new / ab / determinism …）が付ける --no-exec。
// 判定はここの 1 か所だけにする。サンドボックス（GODRA_MCP_SANDBOX）のときも付ける: permission() は exec のままでも、任意の GDScript は許さず、
// プラグイン（res://godra_plugins/*.gd、godra.toml の [plugins]）の自動読み込みも、--no-exec が止める。サンドボックスの式（sandbox_eval）は、--no-exec のセッションでも通る
export const noExecArgs = () => (rawExec() ? [] : ['--no-exec']);

// tool の argv（オプションの文字列と pos()）→ CLI に渡す引数。'--' は、位置引数が '-' で始まるときに必要になる
export function flatArgv(argv, extra = []) {
  const words = argv.filter((x) => typeof x === 'string');
  const positionals = argv.filter((x) => typeof x !== 'string').map((x) => x.pos);
  // コマンド名 → オプション → '--' → 位置引数 の順。値が '-' で始まっても、オプションとして読まれない
  return [words[0], ...extra, ...words.slice(1), ...(positionals.length ? ['--', ...positionals] : [])];
}

// シナリオの途中の step に start があると、run の --no-exec が効かない（step の start に、--no-exec は足されない）。
// 任意コードを許していないときは、start の既定そのものを --no-exec にして、すり抜けを防ぐ
// あわせて、MCP から走らせるシナリオ（run / demo / store / determinism）は、step のコマンドを許可リストに絞る（scenario-guard.js）
const SCENARIO_CMDS = ['run', 'demo', 'store', 'determinism'];
const envFor = (cmd) => {
  if (rawExec()) return process.env;
  return { ...process.env, ...(cmd === 'run' ? { GODRA_NO_EXEC: '1' } : {}), ...(SCENARIO_CMDS.includes(cmd) ? { GODRA_SCENARIO_RESTRICT: '1' } : {}) };
};

// CLI を --json で 1 回呼ぶ。失敗しても投げず、{ ok, code, result | error: { code, message, hint } } を返す
export function runCli(argv, { cwd: dir, stdin } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(packageRoot(), 'bin', 'godra.js'), ...flatArgv(argv, ['--json'])], {
      cwd: dir || process.cwd(), env: envFor(argv[0]), stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => resolve({ ok: false, code: 1, error: { message: e.message } }));
    child.on('close', (code) => resolve(readResult(code, Buffer.concat(out).toString('utf8').trim(), Buffer.concat(err).toString('utf8').trim())));
    // CLI が stdin を読まずに先に終わる（セッションが無いなど）と、書き込みが EPIPE になる。
    // 拾わないとサーバごと落ちる。結果は終了コードと stderr で分かるので、ここでは何もしない。
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

function readResult(code, out, err) {
  if (code === 0) {
    try { return { ok: true, code, result: JSON.parse(out).result }; } catch { return { ok: true, code, result: out }; }
  }
  try {
    const { error } = JSON.parse(err.split('\n').pop());
    return { ok: false, code, error: { code: error.code, message: error.message, hint: error.hint } };
  } catch {
    return { ok: false, code, error: { message: err || out } }; // 文字列のまま
  }
}

export const errorText = (r) => `exit ${r.code}\n${r.error.code ? `${r.error.code}: ` : ''}${r.error.message}${r.error.hint ? `\nhint: ${r.error.hint}` : ''}`;

// 画像のコンテンツ。大きすぎるもの（多くのクライアントの上限は 5 MB）は、添えずに理由を返す
export const MAX_IMAGE_BYTES = 3_700_000; // base64 で約 4.9 MB
export function imageContent(file) {
  const size = fs.statSync(file).size;
  if (size > MAX_IMAGE_BYTES) return { note: `画像が大きすぎるので添えていません（${(size / 1e6).toFixed(1)} MB、上限 ${(MAX_IMAGE_BYTES / 1e6).toFixed(1)} MB）。maxWidth か node で小さくしてください` };
  return { content: { type: 'image', data: fs.readFileSync(file).toString('base64'), mimeType: 'image/png' } };
}
