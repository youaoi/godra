// MCP の resources: 起動中のセッションの、ログ・シーンツリー・スクリーンショット。どれも読み取りだけ（read の権限で使える）。
//   godra://sessions
//   godra://session/<id>/log{?n,since,errors}
//   godra://session/<id>/tree{?path,depth,max}
//   godra://session/<id>/screenshot{?maxWidth,node}      いま撮る（GUI のセッションだけ）
//   godra://session/<id>/shots/<ファイル名>               撮ってあるもの
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionDir } from '../core/paths.js';
import { listSessions } from '../core/session.js';
import { errorText, f, imageContent, pos, runCli } from './helpers.js';

const ID = /^[0-9a-f]{8}$/;
const SHOT = /^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/;
const MAX_SHOTS = 20; // 一覧に出す、撮ってある画像の数（新しい順）
const fail = (message, code = -32602) => Object.assign(new Error(message), { rpc: code });
const notFound = (uri, why) => fail(`リソースがありません: ${uri}${why ? `（${why}）` : ''}`, -32002);

export const TEMPLATES = [
  { uriTemplate: 'godra://session/{id}/log{?n,since,errors}', name: 'log', description: 'Godot のログの末尾。n: 行数（既定 200）、since: 前回の mark、errors=1: エラーだけ', mimeType: 'text/plain' },
  { uriTemplate: 'godra://session/{id}/tree{?path,depth,max}', name: 'tree', description: 'シーンツリーと主なプロパティ。path: 範囲（既定 /root）、depth: 深さ（既定 4）、max: 最大ノード数（既定 200）', mimeType: 'application/json' },
  { uriTemplate: 'godra://session/{id}/screenshot{?maxWidth,node}', name: 'screenshot', description: 'いまの画面（GUI のセッションだけ）。maxWidth: 縮小する最大幅（既定 1568）、node: 切り出す Control', mimeType: 'image/png' },
  { uriTemplate: 'godra://session/{id}/shots/{file}', name: 'saved screenshot', description: '撮ってあるスクリーンショット', mimeType: 'image/png' },
];

const shotsOf = (id) => {
  const dir = path.join(sessionDir(id), 'shots');
  try {
    return fs.readdirSync(dir).filter((x) => SHOT.test(x)).map((name) => ({ name, st: fs.lstatSync(path.join(dir, name)) })).filter((x) => x.st.isFile())
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  } catch { return []; }
};

export function listResources() {
  const out = [{ uri: 'godra://sessions', name: 'sessions', description: '起動中のセッションの一覧', mimeType: 'application/json' }];
  for (const s of listSessions()) {
    const base = `godra://session/${s.id}`;
    out.push({ uri: `${base}/log`, name: `${s.name}: log`, description: 'Godot のログの末尾 200 行', mimeType: 'text/plain' });
    out.push({ uri: `${base}/tree`, name: `${s.name}: tree`, description: 'シーンツリーと主なプロパティ', mimeType: 'application/json' });
    if (s.mode === 'gui') out.push({ uri: `${base}/screenshot`, name: `${s.name}: screenshot`, description: 'いまの画面', mimeType: 'image/png' });
    for (const x of shotsOf(s.id).slice(0, MAX_SHOTS)) out.push({ uri: `${base}/shots/${x.name}`, name: `${s.name}: ${x.name}`, mimeType: 'image/png', size: x.st.size });
  }
  return out;
}

const cli = async (argv, uri) => {
  const r = await runCli(argv);
  if (!r.ok) throw notFound(uri, errorText(r));
  return r.result;
};
const picture = (uri, file) => {
  const i = imageContent(file);
  if (!i.content) throw fail(i.note);
  return { uri, mimeType: 'image/png', blob: i.content.data };
};

export async function readResource(uri) {
  let u;
  try { u = new URL(uri); } catch { throw fail(`URI が読めません: ${uri}`); }
  if (u.protocol !== 'godra:') throw notFound(uri);
  if (u.host === 'sessions' && u.pathname.replace('/', '') === '') return [{ uri, mimeType: 'application/json', text: JSON.stringify(await cli(['ps'], uri), null, 2) }];
  const [id, kind, file, ...rest] = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (u.host !== 'session' || !ID.test(id ?? '') || rest.length) throw notFound(uri);
  const KINDS = { log: ['n', 'since', 'errors'], tree: ['path', 'depth', 'max'], screenshot: ['maxWidth', 'node'], shots: [] };
  const allowed = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined; // toString などの継承したキーを、種類として扱わない
  if (!allowed || (kind === 'shots') !== (file !== undefined)) throw notFound(uri);
  for (const k of u.searchParams.keys()) if (!allowed.includes(k)) throw fail(`未知のパラメータ: ${k}（使えるのは ${allowed.join(', ') || 'なし'}）`);
  const q = (k, d) => u.searchParams.get(k) ?? d;
  if (kind === 'log') {
    const r = await cli(['logs', f('session', id), f('n', q('n', '200')), ...(q('since') ? [f('since', q('since'))] : []), ...(['1', 'true'].includes(q('errors')) ? ['--errors'] : [])], uri);
    return [{ uri, mimeType: 'text/plain', text: `${r.lines.join('\n')}\n# mark=${r.mark}（続きは ${uri.split('?')[0]}?since=${r.mark}）` }];
  }
  if (kind === 'tree') {
    const r = await cli(['state', f('session', id), f('depth', q('depth', '4')), f('max', q('max', '200')), pos(q('path', '/root'))], uri);
    return [{ uri, mimeType: 'application/json', text: JSON.stringify(r) }];
  }
  if (kind === 'shots') {
    // 一覧にあるもの（通常のファイル）だけ。symlink や .. で、外は読めない
    if (!shotsOf(id).some((x) => x.name === file)) throw notFound(uri);
    return [picture(uri, path.join(sessionDir(id), 'shots', file))];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'godra-shot-'));
  try {
    const out = path.join(dir, 'shot.png');
    await cli(['shot', f('session', id), f('o', out), f('max-width', q('maxWidth', '1568')), ...(q('node') ? [f('node', q('node'))] : [])], uri);
    return [picture(uri, out)];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
