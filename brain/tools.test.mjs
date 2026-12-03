// 沙箱与七工具的单元测试：读边界、写边界、编辑、搜索、找文件。
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeSandbox } from './tools.mjs';

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-tools-'));
  fs.writeFileSync(path.join(tmp, 'hello.txt'), '你好，文件');
  fs.mkdirSync(path.join(tmp, 'files'));
  fs.mkdirSync(path.join(tmp, 'sub'));
  fs.writeFileSync(path.join(tmp, 'sub', 'a.js'), 'const x = 1;');
  fs.writeFileSync(path.join(tmp, 'files', '速查.md'), '# 速查');
});

test('读：项目目录内的文件允许', () => {
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Read', { file_path: 'hello.txt' });
  assert.equal(r.ok, true);
  assert.equal(r.content, '你好，文件');
});

test('读：目录外的文件拒绝，且说明原因', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-out-'));
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, '机密');
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Read', { file_path: secret });
  assert.equal(r.ok, false);
  assert.match(r.content, /读不到|允许|范围/);
});

test('读：--add-dir 登记过的目录允许', () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-src-'));
  fs.writeFileSync(path.join(src, 'note.md'), '资料内容');
  const s = makeSandbox({ cwd: tmp, addDirs: [src] });
  const r = s.dispatch('Read', { file_path: path.join(src, 'note.md') });
  assert.equal(r.ok, true);
  assert.equal(r.content, '资料内容');
});

test('写：files/ 下允许，files/ 外拒绝', () => {
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const ok = s.dispatch('Write', { file_path: 'files/笔记.md', content: '# 笔记' });
  assert.equal(ok.ok, true);
  assert.equal(fs.readFileSync(path.join(tmp, 'files', '笔记.md'), 'utf8'), '# 笔记');
  const bad = s.dispatch('Write', { file_path: '根上.md', content: 'x' });
  assert.equal(bad.ok, false);
  assert.match(bad.content, /files|只能/);
  const escape = s.dispatch('Write', { file_path: '../逃逸.md', content: 'x' });
  assert.equal(escape.ok, false);
});

test('编辑：files/ 内允许并真的替换；files/ 外拒绝', () => {
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Edit', { file_path: 'files/速查.md', old_string: '# 速查', new_string: '# 速查 v2' });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(tmp, 'files', '速查.md'), 'utf8'), '# 速查 v2');
  const bad = s.dispatch('Edit', { file_path: 'hello.txt', old_string: '你好', new_string: 'x' });
  assert.equal(bad.ok, false);
});

test('搜索（Grep）：在项目目录里按正则找行，带文件名和行号', () => {
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Grep', { pattern: 'const' });
  assert.equal(r.ok, true);
  assert.match(r.content, /a\.js/);
  assert.match(r.content, /const x = 1/);
});

test('找文件（Glob）：按模式列出相对路径', () => {
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Glob', { pattern: '**/*.js' });
  assert.equal(r.ok, true);
  assert.match(r.content, /sub\/a\.js/);
});

test('沙箱：files/ 里指向界外的符号链接，写它被拒', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-out2-'));
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, '机密');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-sym-'));
  fs.mkdirSync(path.join(tmp, 'files'));
  fs.symlinkSync(secret, path.join(tmp, 'files', 'link.md'));
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Write', { file_path: 'files/link.md', content: 'PWNED' });
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(secret, 'utf8'), '机密', '界外文件不许被改');
});

test('沙箱：项目目录里指向界外的符号链接文件，读它被拒', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-out3-'));
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, '机密');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-sym2-'));
  fs.symlinkSync(secret, path.join(tmp, 'leak.txt'));
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Read', { file_path: 'leak.txt' });
  assert.equal(r.ok, false);
  assert.ok(!String(r.content).includes('机密'));
});

test('沙箱：Grep 的目录参数是指向界外的符号链接目录，被拒', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-out4-'));
  fs.writeFileSync(path.join(outside, 'a.txt'), '界外内容');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-sym3-'));
  fs.symlinkSync(outside, path.join(tmp, 'linkdir'));
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Grep', { pattern: '界外', path: 'linkdir' });
  assert.equal(r.ok, false);
});

test('编辑：替换串里的 $& 等特殊序列按字面写入，不被解释', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-edit-'));
  fs.mkdirSync(path.join(tmp, 'files'));
  fs.writeFileSync(path.join(tmp, 'files', 'a.md'), '金额：');
  const s = makeSandbox({ cwd: tmp, addDirs: [] });
  const r = s.dispatch('Edit', { file_path: 'files/a.md', old_string: '金额：', new_string: '金额：$& 100$$' });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(tmp, 'files', 'a.md'), 'utf8'), '金额：$& 100$$');
});
