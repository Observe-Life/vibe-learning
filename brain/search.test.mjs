// 搜索与网页正文提取的单元测试：不联网，喂固定 HTML。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDdgs, extractText } from './search.mjs';

const DDGS_HTML = `
<html><body>
<div class="result">
  <h2><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=abc">结果一：什么是路由表</a></h2>
  <span class="result__snippet">路由表是路由器决定往哪发的表。</span>
</div>
<div class="result">
  <h2><a href="https://example.org/b">结果二：默认网关</a></h2>
  <span class="result__snippet">默认网关是往外送的第一站。</span>
</div>
</body></html>`;

test('DuckDuckGo 结果解析：出标题、真实网址、摘要', () => {
  const out = parseDdgs(DDGS_HTML);
  assert.equal(out.length, 2);
  assert.equal(out[0].title, '结果一：什么是路由表');
  assert.equal(out[0].url, 'https://example.com/a');
  assert.match(out[0].snippet, /路由表是/);
  assert.equal(out[1].url, 'https://example.org/b');
});

test('网页正文提取：去掉 script/style 和标签，留正文，实体还原', () => {
  const html = '<html><head><style>.x{color:red}</style><script>evil()</script></head><body><nav>菜单</nav><article><h1>标题&amp;更多</h1><p>第一段正文。</p><p>第二段正文。</p></article></body></html>';
  const text = extractText(html);
  assert.ok(!text.includes('evil'));
  assert.ok(!text.includes('color:red'));
  assert.ok(!text.includes('菜单'));
  assert.match(text, /第一段正文。/);
  assert.match(text, /第二段正文。/);
  assert.match(text, /标题&更多/);
});

test('网页正文提取：超长截断到上限', () => {
  const html = '<p>' + '长'.repeat(20000) + '</p>';
  const text = extractText(html, 500);
  assert.ok(text.length <= 520);
});
