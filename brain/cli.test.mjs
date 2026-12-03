// 垫片 CLI 与 serve.mjs 的契约测试：spawn 调用面、stream-json 输出、模型轮换。
// serve.mjs 解析的三种行：stream_event/text_delta、assistant/tool_use、result。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockOpenAI } from './mock-openai.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'claude.mjs');

function runCli(args, prompt, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: env.VL_CWD || process.cwd(), env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (err += b));
    child.stdin.end(prompt);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

const lines = (out) => out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { unparsed: l }; } });
const deltas = (out) => lines(out).filter((o) => o.type === 'stream_event' && o.event?.type === 'content_block_delta' && o.event.delta?.type === 'text_delta').map((o) => o.event.delta.text);
const toolUses = (out) => lines(out).flatMap((o) => (o.type === 'assistant' && Array.isArray(o.message?.content) ? o.message.content.filter((c) => c.type === 'tool_use') : []));
const results = (out) => lines(out).filter((o) => o.type === 'result');

test('纯文本回答：delta 流 + result success，全文拼得对，提示词原样进 messages', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['一', '二', '三'] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--safe-mode', '--model', 'opus'], '什么是路由表', { VL_API_BASE: url, VL_API_KEY: 'test-key', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(deltas(r.out), ['一', '二', '三']);
  const res = results(r.out)[0];
  assert.equal(res.subtype, 'success');
  assert.equal(res.is_error, false);
  assert.equal(res.result, '一二三');
  const req = mock.requests[0];
  assert.equal(req.headers.authorization, 'Bearer test-key');
  assert.equal(req.body.model, 'm1');
  assert.equal(req.body.stream, true);
  const userMsg = req.body.messages.find((m) => m.role === 'user');
  assert.equal(userMsg.content, '什么是路由表');
});

test('原版全部 flags 一起喂进来也不崩，--system-prompt 原样进 system，未知 flag 忽略', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['好'] });
  const url = await mock.listen();
  const sys = '你在学习者自己电脑上的学习页面里当导师。';
  const r = await runCli(
    ['-p', '--safe-mode', '--tools', 'Read,Grep,Glob,WebSearch,WebFetch,Write,Edit', '--allowedTools', 'WebSearch,WebFetch,Edit(./files/**)', '--add-dir', '/tmp/无所谓', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--no-session-persistence', '--model', 'opus', '--effort', 'high', '--system-prompt', sys, '--output-format', 'stream-json', '--include-partial-messages', '--verbose'],
    '问题',
    { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1' },
  );
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(results(r.out)[0].result, '好');
  assert.equal(mock.requests[0].body.messages.find((m) => m.role === 'system').content, sys);
});

test('工具回路：模型要读文件 → 垫片真读 → 文件内容回给模型 → 最终文本进 result', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cli-'));
  fs.writeFileSync(path.join(tmp, 'hello.txt'), '你好，文件');
  const mock = createMockOpenAI();
  mock.scenarios.push({ toolCalls: [{ name: 'Read', arguments: { file_path: 'hello.txt' } }] });
  mock.scenarios.push({ sse: ['文件内容是「你好，文件」。'] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', 'Read,Write,Edit,Grep,Glob,WebSearch,WebFetch'], '讲讲这个文件', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1', VL_CWD: tmp });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  const tu = toolUses(r.out).find((c) => c.name === 'Read');
  assert.ok(tu, '应该有 assistant tool_use Read 事件');
  assert.deepEqual(tu.input, { file_path: 'hello.txt' });
  const second = mock.requests[1].body;
  const toolMsg = second.messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg, '第二轮请求里要有 tool 消息');
  assert.match(toolMsg.content, /你好，文件/);
  assert.equal(results(r.out)[0].result, '文件内容是「你好，文件」。');
});

test('沙箱在 CLI 层生效：模型要读项目目录外的文件，拿回的是拒绝说明而不是内容', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-out-'));
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, '机密内容');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cli2-'));
  const mock = createMockOpenAI();
  mock.scenarios.push({ toolCalls: [{ name: 'Read', arguments: { file_path: secret } }] });
  mock.scenarios.push({ sse: ['读不到。'] });
  const url = await mock.listen();
  const r = await runCli(['-p'], '读它', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1', VL_CWD: tmp });
  await mock.close();
  const toolMsg = mock.requests[1].body.messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg);
  assert.ok(!toolMsg.content.includes('机密内容'), '目录外内容不得回给模型');
  assert.match(toolMsg.content, /读不到|允许|范围/);
});

test('额度用完自动轮换：第一个模型 429 → 换第二个 → 成功，页面能看到 ModelSwitch 状态', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ status: 429, message: 'quota exceeded for model m1' });
  mock.scenarios.push({ sse: ['换模型成功'] });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(mock.requests[0].body.model, 'm1');
  assert.equal(mock.requests[1].body.model, 'm2');
  const sw = toolUses(r.out).find((c) => c.name === 'ModelSwitch');
  assert.ok(sw, '应该发 ModelSwitch 事件让页面显示状态');
  assert.match(sw.input.note, /m1/);
  assert.match(sw.input.note, /m2/);
  assert.equal(results(r.out)[0].result, '换模型成功');
});

test('入口壳经符号链接调用也能跑通（容器里的真实路径）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-shim-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(CLI.replace('claude.mjs', 'claude.sh'), path.join(bin, 'claude'));
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['经壳也能答'] });
  const url = await mock.listen();
  const child = spawn(path.join(bin, 'claude'), ['-p'], { cwd: tmp, env: { ...process.env, VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (b) => (out += b));
  child.stderr.on('data', (b) => (err += b));
  child.stdin.end('问题');
  const code = await new Promise((r) => child.on('close', r));
  await mock.close();
  assert.equal(code, 0, err);
  assert.equal(results(out)[0].result, '经壳也能答');
});

test('模型高负载 503 也轮换：UNAVAILABLE 换下一个，不是当网络错误报给页面', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ status: 503, message: 'This model is currently experiencing high demand.', code: 'UNAVAILABLE' });
  mock.scenarios.push({ sse: ['换了就好了'] });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(mock.requests[1].body.model, 'm2');
  const sw = toolUses(r.out).find((c) => c.name === 'ModelSwitch');
  assert.ok(sw, '503 也该发 ModelSwitch');
  assert.equal(results(r.out)[0].result, '换了就好了');
});

test('网络层连不上不轮换：整条链路都断时换模型没意义，直接报网络错误', async () => {
  const r = await runCli(['-p'], '问题', { VL_API_BASE: 'http://127.0.0.1:9/?', VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2', VL_CWD: '/tmp' });
  const res = results(r.out)[0];
  assert.equal(res.is_error, true);
  assert.match(String(res.result), /连不上|网络/);
  assert.ok(!toolUses(r.out).some((c) => c.name === 'ModelSwitch'), '网络故障不该换模型');
});

test('输出不合格也轮换：模型答成纯散文（一个 JSON 块都没有）→ 换下一个重试', async () => {
  const mock = createMockOpenAI();
  const compliant = [
    { t: 'text', md: '机翼上下压力差产生升力。' },
    { t: 'view', kind: 'draw', title: '升力从哪来', alt: '机翼剖面', svg: '<svg viewBox="0 0 720 200"><rect x="10" y="10" width="100" height="50"/></svg>' },
  ].map((b) => JSON.stringify(b)).join('\n');
  mock.scenarios.push({ sse: ['飞机之所以能飞，主要靠四个力的平衡。这是一段普通 markdown，完全不是 JSON 行。'] });
  mock.scenarios.push({ sse: [compliant] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', 'Read,Write,Edit,WebSearch,WebFetch'], '飞机为什么能飞？', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  const sw = toolUses(r.out).find((c) => c.name === 'ModelSwitch');
  assert.ok(sw, '格式不合格该发 ModelSwitch');
  assert.match(sw.input.note, /格式/);
  assert.match(results(r.out)[0].result, /view/);
});

test('有 JSON 但没画图也不合格：answer-spec 规定每个回答配一张图，缺图换模型重试', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['{"t":"text","md":"复利就是利滚利。"}'] });
  const compliant = [
    { t: 'text', md: '复利就是利滚利。' },
    { t: 'view', kind: 'draw', title: '雪球', alt: '越滚越大', svg: '<svg viewBox="0 0 720 200"><circle cx="60" cy="60" r="20"/></svg>' },
  ].map((b) => JSON.stringify(b)).join('\n');
  mock.scenarios.push({ sse: [compliant] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', 'Read,Write,Edit,Grep,Glob,WebSearch,WebFetch'], '复利', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  const sw = toolUses(r.out).find((c) => c.name === 'ModelSwitch');
  assert.ok(sw, '缺图该发 ModelSwitch');
  assert.equal(results(r.out)[0].result, compliant);
});

test('所有模型都答不成 JSON：交出最后一次的原文，页面自己会当纯文本显示（不报错不空答）', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['{"t":"text","md":" broken'] });
  mock.scenarios.push({ sse: ['也是一段没有 JSON 的话。'] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', 'Read,Write,Edit,WebSearch,WebFetch'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  const res = results(r.out)[0];
  assert.equal(res.is_error, false);
  assert.equal(res.result, '也是一段没有 JSON 的话。');
});

test('模型顺序记忆：这次 m1 挂了 m2 答成 → 状态文件里 m2 升首位、m1 殿后', async () => {
  const stateFile = path.join(os.tmpdir(), 'vl-state-' + Date.now() + '.json');
  const mock = createMockOpenAI();
  mock.scenarios.push({ status: 503, message: 'high demand' });
  mock.scenarios.push({ sse: ['{"t":"text","md":"好"}'] });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2', VL_STATE_FILE: stateFile });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(st.order, ['m2', 'm1']);
});

test('下次提问直接从记住的模型开始，不再重试挂过的', async () => {
  const stateFile = path.join(os.tmpdir(), 'vl-state-' + Date.now() + '.json');
  fs.writeFileSync(stateFile, JSON.stringify({ order: ['m2', 'm1'] }));
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['{"t":"text","md":"秒答"}'] });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2', VL_STATE_FILE: stateFile });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(mock.requests[0].body.model, 'm2', '第一个就该试 m2');
  assert.ok(!toolUses(r.out).some((c) => c.name === 'ModelSwitch'), '不该有换档事件');
});

test('网络层故障不动顺序（那是网络的事，不是模型的错）', async () => {
  const stateFile = path.join(os.tmpdir(), 'vl-state-' + Date.now() + '.json');
  fs.writeFileSync(stateFile, JSON.stringify({ order: ['m2', 'm1'] }));
  const r = await runCli(['-p'], '问题', { VL_API_BASE: 'http://127.0.0.1:9/?', VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2', VL_STATE_FILE: stateFile, VL_CWD: '/tmp' });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).order.join(), 'm2,m1', '顺序必须原样');
  assert.equal(results(r.out)[0].is_error, true);
});

test('名单增删自动归位：记住的 m2 不在名单里就剔除，新加的 m3 排到末尾', async () => {
  const stateFile = path.join(os.tmpdir(), 'vl-state-' + Date.now() + '.json');
  fs.writeFileSync(stateFile, JSON.stringify({ order: ['m2', 'm1'] }));
  const mock = createMockOpenAI();
  mock.scenarios.push({ status: 503, message: 'high demand' });
  mock.scenarios.push({ sse: ['{"t":"text","md":"好"}'] });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m3', VL_STATE_FILE: stateFile });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(mock.requests[0].body.model, 'm1', 'm2 已不在名单，从头开始');
  assert.equal(mock.requests[1].body.model, 'm3', '新模型排在记住的后面');
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).order, ['m3', 'm1']);
});

test('状态文件坏了不崩，退回名单顺序照常答题', async () => {
  const stateFile = path.join(os.tmpdir(), 'vl-state-' + Date.now() + '.json');
  fs.writeFileSync(stateFile, '这不是JSON{{{');
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['{"t":"text","md":"好"}'] });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2', VL_STATE_FILE: stateFile });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).order, ['m1', 'm2']);
});

test('格式不合格同样降级：m1 答了 JSON 但没图 → m2 答成 → m2 记到第一', async () => {
  const stateFile = path.join(os.tmpdir(), 'vl-state-' + Date.now() + '.json');
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['{"t":"text","md":"没图的一句话。"}'] });
  const compliant = [
    { t: 'text', md: '好。' },
    { t: 'view', kind: 'draw', title: '图', alt: '圆', svg: '<svg viewBox="0 0 720 200"><circle cx="60" cy="60" r="20"/></svg>' },
  ].map((b) => JSON.stringify(b)).join('\n');
  mock.scenarios.push({ sse: [compliant] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', 'Read,Write,Edit,WebSearch,WebFetch'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2', VL_STATE_FILE: stateFile });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).order, ['m2', 'm1']);
});

test('授权面：research 模式（--tools 无 Write）请求里不含写工具，模型硬要写会被拒', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-res-'));
  const mock = createMockOpenAI();
  mock.scenarios.push({ toolCalls: [{ name: 'Write', arguments: { file_path: 'files/x.md', content: '越权' } }] });
  mock.scenarios.push({ sse: ['{"t":"text","md":"写不了。"}'] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', 'Read,Grep,Glob,WebSearch,WebFetch'], '写一下', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1', VL_CWD: tmp });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  const sent = mock.requests[0].body.tools.map((t) => t.function.name);
  assert.ok(!sent.includes('Write') && !sent.includes('Edit'), 'research 模式不该发写工具');
  const toolMsg = mock.requests[1].body.messages.find((m) => m.role === 'tool');
  assert.match(toolMsg.content, /未授权/);
  assert.ok(!fs.existsSync(path.join(tmp, 'files', 'x.md')), '越权写必须没发生');
});

test('授权面：不传 --tools（none 档）请求里根本没有 tools 字段', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ sse: ['{"t":"text","md":"好"}'] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', ''], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1', VL_CWD: '/tmp' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(mock.requests[0].body.tools, undefined);
});

test('格式闸门不误伤：完全合格的回答（文字+图）一次调用就收货，不多打一次', async () => {
  const mock = createMockOpenAI();
  const compliant = [
    { t: 'text', md: '机翼上下压力差产生升力。' },
    { t: 'view', kind: 'draw', title: '升力从哪来', alt: '机翼剖面', svg: '<svg viewBox="0 0 720 200"><rect x="10" y="10" width="100" height="50"/></svg>' },
  ].map((b) => JSON.stringify(b)).join('\n');
  mock.scenarios.push({ sse: [compliant] });
  const url = await mock.listen();
  const r = await runCli(['-p', '--tools', 'Read,Write,Edit,Grep,Glob,WebSearch,WebFetch'], '飞机为什么能飞？', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(mock.requests.length, 1, '合格的回答不许再打第二次模型');
  assert.ok(!toolUses(r.out).some((c) => c.name === 'ModelSwitch'), '不该有换档事件');
  assert.equal(results(r.out)[0].model, 'm1');
});

test('错误结果带结构化 code：额度类映射 rate_limited，页面提示才对得上', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ status: 429 });
  mock.scenarios.push({ status: 429 });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  const res = results(r.out)[0];
  assert.equal(res.is_error, true);
  assert.equal(res.code, 'rate_limited');
});

test('所有模型都不行：错误走 result 行（带 code），进程干净退出', async () => {
  const mock = createMockOpenAI();
  mock.scenarios.push({ status: 429 });
  mock.scenarios.push({ status: 429 });
  const url = await mock.listen();
  const r = await runCli(['-p'], '问题', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1,m2' });
  await mock.close();
  assert.equal(r.code, 0, '进程本身要干净退出，错误走 result 行');
  const res = results(r.out)[0];
  assert.equal(res.is_error, true);
  assert.match(String(res.result), /额度|429|quota|重试/);
});

test('联网搜索工具：模型调 WebSearch → 垫片抓搜索结果回给模型', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cli3-'));
  const mock = createMockOpenAI();
  mock.scenarios.push({ toolCalls: [{ name: 'WebSearch', arguments: { query: '路由表' } }] });
  mock.scenarios.push({ sse: ['查到了。'] });
  const url = await mock.listen();
  // 本地起一个假 DuckDuckGo：验证垫片真的发了搜索请求并把解析结果回给模型
  const ddg = createMockOpenAI(); // 复用同一个 mock 形状：它对任意请求回剧本
  ddg.requests;
  const http = await import('node:http');
  const ddgServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<div class="result"><h2><a href="https://example.com/a">路由表是什么</a></h2><span class="result__snippet">一张决定往哪发的表。</span></div>');
  });
  await new Promise((r2) => ddgServer.listen(0, '127.0.0.1', r2));
  const ddgUrl = 'http://127.0.0.1:' + ddgServer.address().port + '/html';
  const r = await runCli(['-p', '--tools', 'Read,Write,Edit,Grep,Glob,WebSearch,WebFetch'], '搜搜看', { VL_API_BASE: url, VL_API_KEY: 'k', VL_MODEL_CHAIN: 'm1', VL_CWD: tmp, VL_DDG_URL: ddgUrl });
  await mock.close();
  ddgServer.close();
  const toolMsg = mock.requests[1].body.messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg, '第二轮要有 tool 消息');
  assert.match(toolMsg.content, /路由表是什么/);
  assert.match(toolMsg.content, /example\.com/);
  assert.equal(results(r.out)[0].result, '查到了。');
});
