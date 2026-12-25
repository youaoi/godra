// M41: リリースまわりの部品。公開するパッケージの中身の確認（scripts/check-pack.mjs）と、タグから dist-tag を決める（scripts/release-meta.mjs）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { releaseMeta } from '../scripts/release-meta.mjs';
import { acquireGate } from './helpers/gate.mjs';

await acquireGate();

const root = path.resolve('.');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('npm pack: 内部のメモ・公開しない文書・テスト・CI の設定は入らず、必要なものは入る', () => {
  const r = spawnSync(process.execPath, ['scripts/check-pack.mjs'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const files = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))[0].files.map((f) => f.path);
  for (const f of files) assert.doesNotMatch(f, /^(docs\/dev\/|docs\/tobe\.md|docs\/iphone-app\.md|test\/|\.github\/|scripts\/|action\.yml)/, f);
  for (const f of ['bin/godra.js', 'bridge/bridge.gd', 'assets/icon.svg', 'docs/features/test.md', 'README.md', 'LICENSE', 'NOTICE']) assert.ok(files.includes(f), `${f} が入っていない`);
  assert.ok(pkg.files.includes('!docs/dev'), 'package.json の files で docs/dev を外している');
});

test('release-meta: 通常のタグは latest、プレリリースは next（拒否はしない）、版の食い違いと形の違いは拒否', () => {
  assert.deepEqual(releaseMeta('v0.6.0', '0.6.0'), { 'dist-tag': 'latest', prerelease: 'false' });
  assert.deepEqual(releaseMeta('v0.6.0-rc.1', '0.6.0-rc.1'), { 'dist-tag': 'next', prerelease: 'true' });
  assert.deepEqual(releaseMeta('v1.0.0-beta', '1.0.0-beta'), { 'dist-tag': 'next', prerelease: 'true' });
  assert.throws(() => releaseMeta('v0.6.1', '0.6.0'), /違います/);
  assert.throws(() => releaseMeta('0.6.0', '0.6.0'), /v<semver>/);
  assert.throws(() => releaseMeta('vfoo', 'foo'), /v<semver>/);
  assert.throws(() => releaseMeta('v0.6', '0.6'), /v<semver>/);
});

test('release-meta（コマンド）: package.json の版と同じタグなら GITHUB_OUTPUT に書き、違えば exit 1', () => {
  const out = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'godra-m41-')), 'output');
  try {
    fs.writeFileSync(out, '');
    const ok = spawnSync(process.execPath, ['scripts/release-meta.mjs', `v${pkg.version}`], { cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
    assert.equal(ok.status, 0, ok.stderr);
    const prerelease = pkg.version.includes('-');
    assert.equal(fs.readFileSync(out, 'utf8'), `dist-tag=${prerelease ? 'next' : 'latest'}\nprerelease=${prerelease}\n`);
    const ng = spawnSync(process.execPath, ['scripts/release-meta.mjs', 'v99.0.0'], { cwd: root, encoding: 'utf8' });
    assert.equal(ng.status, 1);
    assert.match(ng.stderr, /違います/);
  } finally {
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  }
});

test('ワークフロー: release.yml は、公開の前にテストを通し、公開の権限は publish ジョブだけが持つ', () => {
  const y = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.match(y, /^permissions:\n {2}contents: read\n/m, 'トップレベルは contents: read');
  assert.match(y, /^ {2}test:\n {4}uses: \.\/\.github\/workflows\/ci\.yml\n/m);
  assert.match(y, /^ {2}publish:\n {4}needs: test\n/m);
  const top = y.split(/^jobs:/m)[0].replace(/#.*/g, '');
  assert.doesNotMatch(top, /id-token/);
  assert.match(y, /npm install -g --ignore-scripts npm@\d+\.\d+\.\d+\b/, 'npm の版は固定する。更新のスクリプトは走らせない');
  assert.doesNotMatch(y, /npm@latest/);
  const v = /npm install -g --ignore-scripts npm@(\d+)\.(\d+)\.(\d+)/.exec(y).slice(1).map(Number);
  assert.ok(v[0] > 11 || (v[0] === 11 && (v[1] > 5 || (v[1] === 5 && v[2] >= 1))), '信頼済みパブリッシングは npm 11.5.1 以上');
  assert.match(y, /--tag "\$\{DIST_TAG\}"/);
  const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /^permissions:\n {2}contents: read\n/m, 'ci.yml のトップレベルは contents: read');
  assert.match(ci, /^ {2}workflow_call:/m);
});
