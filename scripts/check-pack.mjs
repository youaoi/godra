#!/usr/bin/env node
// npm に公開するパッケージの中身を、`npm pack --dry-run` で確かめる（公開はしない）。
//   - 入れてはいけないもの（内部のメモ・公開しない文書・テスト・CI の設定）が入っていない
//   - 必要なもの（bin・src・bridge・docs/features・README など）が入っている
//   - 入るテキストに、個人のローカルのパス（/Users/<名>、/home/<名>、C:\Users\<名>）が残っていない（説明用の仮名は除く）
// release.yml の公開の前と、ci.yml で流す。手元では `node scripts/check-pack.mjs`。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN = [
  /^docs\/dev\//, /^docs\/features\/audit-/, /^docs\/tobe\.md$/, /^docs\/iphone-app\.md$/,
  /^test\//, /^\.github\//, /^scripts\//, /^action\.yml$/, /^CONTRIBUTING\.md$/,
  /^node_modules\//, /(^|\/)\.env/, /\.log$/, /\.tgz$/,
];
const REQUIRED = [
  'package.json', 'LICENSE', 'NOTICE', 'README.md', 'README.ja.md', 'CHANGELOG.md',
  'bin/godra.js', 'src/cli/main.js', 'bridge/bridge.gd', 'assets/icon.svg',
  'docs/design.md', 'docs/ci.md', 'docs/features/test.md',
];
// 説明用の仮名（you / user / name / example / runner など）は、実在のユーザー名ではないので許す
const PLACEHOLDER = '(?:you|your|user|username|name|me|example|someone|runner|foo|bar|ubuntu|xxx|<[^>]*>)';
const LOCAL_PATH = new RegExp(String.raw`(?:/Users/(?!${PLACEHOLDER}(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+|/home/(?!${PLACEHOLDER}(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+|[A-Za-z]:\\[Uu]sers\\(?!${PLACEHOLDER}(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+)`);

const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const files = JSON.parse(out)[0].files.map((f) => f.path);
const problems = [];

for (const f of files) {
  if (FORBIDDEN.some((re) => re.test(f))) problems.push(`入れてはいけないファイルが入っています: ${f}`);
}
for (const f of REQUIRED) {
  if (!files.includes(f)) problems.push(`必要なファイルが入っていません: ${f}`);
}
for (const f of files) {
  if (!/\.(md|js|mjs|json|gd|svg|yml|txt)$/.test(f) && f !== 'NOTICE' && f !== 'LICENSE') continue;
  if (LOCAL_PATH.test(fs.readFileSync(path.join(root, f), 'utf8'))) problems.push(`個人のローカルのパスが残っています: ${f}`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`npm pack の確認: OK（${files.length} ファイル）`);
