import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const dead = 'https://g97aoekjur.doubao.link/app/app_17jfe4y3dsw';
const live = 'https://zhoujinq.github.io/what-to-eat/';

test('README 在线网页指向可打开的 GitHub Pages，不再指向失效的豆包发布地址', () => {
  const line = readme.split(/\r?\n/).find(item => item.includes('在线网页'));
  assert.ok(line, 'README 应有在线网页一行');
  assert.ok(line.includes(live), '在线网页应指向 GitHub Pages');
  assert.equal(line.includes(dead), false);
  assert.equal(readme.includes(dead), false);
});

test('当前版本号在 README、package.json 和页面上一致为 v0.1.3', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.equal(pkg.version, '0.1.3');
  assert.match(readme, /\*\*v0\.1\.3：/);
  assert.match(html, /<title>外卖吃啥 v0\.1\.3/);
  assert.match(html, /const VERSION = 'v0\.1\.3'/);
});
