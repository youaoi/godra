// stdio の MCP サーバ。CLI を --json で呼ぶだけの薄い層で、ロジックは持たない。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { packageRoot } from '../core/paths.js';

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });
const cwd = str('Godot プロジェクト（または worktree）のフォルダの絶対パス。省略時はこの MCP サーバの cwd');

// 各 tool: 引数 → CLI の argv（と stdin）に変える
const TOOLS = {
  godra_start: {
    description: 'Godot を起動して ready まで待つ（既定は headless。--gui は貸出つき）',
    props: { scene: str('res://… のシーン'), gui: bool('GUI で起動'), scenario: str('GUI 貸出のシナリオ名'), expect: str('想定時間（例 3m）'), frozen: bool('凍結して起動'), restart: bool('起動中なら再起動'), mergeOverride: bool('既存の override.cfg を退避して追記'), noExec: bool('exec を無効にする'), ttl: str('無操作で自動停止（既定 30m、0 で無効）') },
    argv: (a) => ['start', ...(a.scene ? ['--scene', a.scene] : []), ...(a.gui ? ['--gui'] : []), ...(a.scenario ? ['--scenario', a.scenario] : []), ...(a.expect ? ['--expect', a.expect] : []), ...(a.frozen ? ['--frozen'] : []), ...(a.restart ? ['--restart'] : []), ...(a.mergeOverride ? ['--merge-override'] : []), ...(a.noExec ? ['--no-exec'] : []), ...(a.ttl ? ['--ttl', a.ttl] : [])],
  },
  godra_state: {
    description: 'ノードツリー・プロパティ・watch グループの状態を読む',
    props: { path: str('ノードのパス（例 /root/Main/Player）'), group: str('グループ名'), fields: str('カンマ区切りのプロパティ名'), depth: num('深さ'), max: num('最大件数') },
    argv: (a) => ['state', ...(a.path ? [a.path] : []), ...(a.group ? ['--group', a.group] : []), ...(a.fields ? ['--fields', a.fields] : []), ...(a.depth !== undefined ? ['--depth', String(a.depth)] : []), ...(a.max !== undefined ? ['--max', String(a.max)] : [])],
  },
  godra_find: {
    description: '名前のパターンでノードを探す',
    props: { pattern: str('グロブ（例 *Enemy*）'), type: str('ノード型'), max: num('最大件数') },
    required: ['pattern'],
    argv: (a) => ['find', a.pattern, ...(a.type ? ['--type', a.type] : []), ...(a.max !== undefined ? ['--max', String(a.max)] : [])],
  },
  godra_exec: {
    description: '実行中のゲームで GDScript の式または文を実行する（任意コード実行。信頼できる環境のみ）',
    props: { code: str('GDScript') },
    required: ['code'],
    argv: () => ['exec', '-'],
    stdin: (a) => a.code,
  },
  godra_logs: {
    description: 'Godot のログを読む',
    props: { n: num('末尾の行数'), since: str('前回の mark（バイト位置）'), errors: bool('エラーだけ') },
    argv: (a) => ['logs', ...(a.n !== undefined ? ['-n', String(a.n)] : []), ...(a.since ? ['--since', a.since] : []), ...(a.errors ? ['--errors'] : [])],
  },
  godra_step: {
    description: '凍結中のゲームを進める（フレーム数・ミリ秒・条件）',
    props: { n: num('進めるフレーム数'), ms: str('ミリ秒で進める（例 500ms）'), until: str('この式が真になるまで'), maxMs: str('--until の上限（例 5s）'), report: { type: 'array', items: { type: 'string' }, description: '前後の値を報告する式' } },
    argv: (a) => ['step', ...(a.n !== undefined ? [String(a.n)] : []), ...(a.ms ? ['--ms', a.ms] : []), ...(a.until ? ['--until', a.until] : []), ...(a.maxMs ? ['--max-ms', a.maxMs] : []), ...(a.report ?? []).flatMap((r) => ['--report', r])],
  },
  godra_input: {
    description: '入力を送る（key / action / click / text）',
    props: { kind: { type: 'string', enum: ['key', 'action', 'click', 'text'] }, value: str('キー名・アクション名・x,y・文字列'), at: str('いつ（例 3f, 200ms）'), hold: str('押している長さ'), thenStep: str('送ったあとに進める量（例 5f）') },
    required: ['kind', 'value'],
    argv: (a) => ['input', a.kind, a.value, ...(a.at ? ['--at', a.at] : []), ...(a.hold ? ['--hold', a.hold] : []), ...(a.thenStep ? ['--then-step', a.thenStep] : [])],
  },
  godra_freeze: { description: '時間を凍結する', props: {}, argv: () => ['freeze'] },
  godra_thaw: { description: '凍結を解いて進める', props: {}, argv: () => ['thaw'] },
  godra_shot: {
    description: 'スクリーンショットを撮る（GUI セッションのみ）。画像を返す',
    props: { maxWidth: num('縮小する最大幅'), node: str('Control ノードだけ切り出す') },
    argv: (a, tmp) => ['shot', '-o', tmp, ...(a.maxWidth ? ['--max-width', String(a.maxWidth)] : []), ...(a.node ? ['--node', a.node] : [])],
    image: true,
  },
  godra_stop: { description: 'セッションを止める', props: { force: bool('強制終了') }, argv: (a) => ['stop', ...(a.force ? ['--force'] : [])] },
  godra_ps: { description: '起動中のセッションの一覧', props: {}, argv: () => ['ps'] },
  godra_doctor: { description: 'Godot・状態ディレクトリ・残骸の確認', props: {}, argv: () => ['doctor'] },
  godra_gui_ls: { description: 'GUI の貸出状況', props: {}, argv: () => ['gui', 'ls'] },
};

function run(argv, { cwd: dir, stdin } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(packageRoot(), 'bin', 'godra.js'), ...argv, '--json'], {
      cwd: dir || process.cwd(), stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ code: 1, out: '', err: e.message }));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(stdin ?? '');
  });
}

async function callTool(name, args = {}) {
  const t = TOOLS[name];
  if (!t) return { isError: true, content: [{ type: 'text', text: `未知の tool: ${name}` }] };
  for (const k of t.required ?? []) {
    if (args[k] === undefined) return { isError: true, content: [{ type: 'text', text: `引数 ${k} が必要です` }] };
  }
  const tmp = t.image ? path.join(process.env.TMPDIR || '/tmp', `godra-shot-${process.pid}-${Date.now()}.png`) : null;
  const r = await run(t.argv(args, tmp), { cwd: args.cwd, stdin: t.stdin?.(args) });
  if (r.code !== 0) {
    let msg = r.err.trim() || r.out.trim();
    try {
      const j = JSON.parse(r.err.trim().split('\n').pop());
      msg = `${j.error.code}: ${j.error.message}${j.error.hint ? `\nhint: ${j.error.hint}` : ''}`;
    } catch { /* 文字列のまま */ }
    return { isError: true, content: [{ type: 'text', text: `exit ${r.code}\n${msg}` }] };
  }
  let result = r.out.trim();
  try { result = JSON.stringify(JSON.parse(result).result, null, 2); } catch { /* そのまま */ }
  const content = [{ type: 'text', text: result }];
  if (tmp && fs.existsSync(tmp)) {
    content.push({ type: 'image', data: fs.readFileSync(tmp).toString('base64'), mimeType: 'image/png' });
    fs.rmSync(tmp, { force: true });
  }
  return { content };
}

export async function serve() {
  const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  const inflight = new Set();
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    const p = (async () => {
      try {
        if (method === 'initialize') {
          send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'godra', version: JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version } } });
        } else if (method === 'ping') {
          send({ id, result: {} });
        } else if (method === 'tools/list') {
          send({ id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', properties: { ...t.props, cwd }, ...(t.required ? { required: t.required } : {}) } })) } });
        } else if (method === 'tools/call') {
          send({ id, result: await callTool(params?.name, params?.arguments) });
        } else if (id !== undefined) {
          send({ id, error: { code: -32601, message: `未対応のメソッド: ${method}` } });
        }
      } catch (e) {
        if (id !== undefined) send({ id, error: { code: -32603, message: e.message } });
      }
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  });
  await new Promise((r) => rl.on('close', r));
  await Promise.all(inflight);
}
