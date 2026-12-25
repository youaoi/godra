#!/usr/bin/env node
// リリースのタグ（例: v0.6.0 / v0.6.0-rc.1）と package.json の版から、公開先の npm の dist-tag と、
// GitHub Release を prerelease にするかを決める。release.yml が公開の前に呼ぶ。
//   - タグは v + semver であること。package.json の version と同じであること（違えば exit 1）
//   - 版に `-` を含む（0.6.0-rc.1 など）なら、npm の dist-tag は next、GitHub Release は prerelease
//     （拒否はしない。latest を、プレリリースで上書きしないための振り分け）
//   - それ以外は、dist-tag は latest、prerelease は false
// 使い方: node scripts/release-meta.mjs <タグ>   （GITHUB_OUTPUT があれば、dist-tag= と prerelease= を追記する）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

export function releaseMeta(tag, version) {
  if (!/^v/.test(tag) || !SEMVER.test(tag.slice(1))) throw new Error(`タグが v<semver> の形ではありません: ${tag}`);
  if (!SEMVER.test(version)) throw new Error(`package.json の version が semver ではありません: ${version}`);
  if (tag !== `v${version}`) throw new Error(`タグ ${tag} と package.json の版 ${version} が違います`);
  const prerelease = version.includes('-');
  return { 'dist-tag': prerelease ? 'next' : 'latest', prerelease: String(prerelease) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const meta = releaseMeta(process.argv[2] ?? '', version);
    const lines = Object.entries(meta).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
    process.stdout.write(lines);
  } catch (e) {
    console.error(`release: ${e.message}`);
    process.exit(1);
  }
}
