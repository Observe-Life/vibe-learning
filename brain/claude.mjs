#!/usr/bin/env node
// 「假 claude」垫片：对 serve.mjs 学原版 claude -p 的调用面（flags + stdin 提示词 + stream-json 事件流），
// 对内连任何 OpenAI 兼容接口，自己实现工具循环与沙箱（见 tools.mjs）。
// 环境变量：
//   VL_API_BASE     接口基础地址（如 https://…/v1），必填
//   VL_API_KEY      密钥（Bearer）
//   VL_MODEL_CHAIN  模型名单，逗号分隔；遇到额度用完（429 / quota / resource_exhausted）自动换下一个
// 代理：容器里设 NODE_USE_ENV_PROXY=1 + HTTPS_PROXY，抓网页和调接口都会走。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeSandbox } from './tools.mjs';

// serve.mjs 会把原版的全部 flags 都带上来；有值的认下来，纯开关记下不消费（别吞掉后面真正的值）。
const VALUE_FLAGS = new Set(['--tools', '--allowedTools', '--add-dir', '--permission-mode', '--model', '--effort', '--system-prompt', '--output-format', '--fallback-model', '-c']);

function parseArgs(argv) {
  const out = { addDirs: [], bare: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (a === '--add-dir') { if (v != null) out.addDirs.push(v); }
      else if (v != null) out[a] = v;
    } else if (a.startsWith('-')) {
      out.bare.push(a);
    }
  }
  return out;
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const emitDelta = (text) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const emitToolUse = (name, input) => emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const emitError = (message, code) => emit({ type: 'result', subtype: 'error', is_error: true, result: message, ...(code ? { code } : {}) });

function fail(message, code) {
  emitError(message, code);
  process.exit(0); // serve.mjs 靠 result 行分辨错误，进程本身干净退出
}

// ---------- 模型顺序记忆 ----------
// 记住「谁好用」：答成的模型下次排第一，挂过的排最后。记在盘上（数据目录），
// 进程是一次性的，靠文件跨提问、跨重启延续。没配 VL_STATE_FILE / VIBE_LEARNING_HOME 时记忆关闭，行为与上游一致。
const stateFile = () =>
  process.env.VL_STATE_FILE ||
  (process.env.VIBE_LEARNING_HOME ? path.join(process.env.VIBE_LEARNING_HOME, 'model-order.json') : '');

function loadOrder(models) {
  const f = stateFile();
  if (!f) return models.slice();
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!Array.isArray(j?.order)) return models.slice();
    const known = new Set(models);
    const kept = [...new Set(j.order.filter((m) => typeof m === 'string' && known.has(m)))];
    const rest = models.filter((m) => !kept.includes(m));
    return [...kept, ...rest];
  } catch {
    return models.slice(); // 文件坏了当没记过，名单顺序照常
  }
}

function saveOrder(order) {
  const f = stateFile();
  if (!f) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ order, at: new Date().toISOString() }, null, 1) + '\n');
    fs.renameSync(tmp, f); // 原子落盘，两个提问同时写也不会写坏
  } catch {
    /* 记不住不影响回答 */
  }
}

async function chatOnce({ base, key, model, messages, tools }) {
  const res = await fetch(base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ model, messages, tools, stream: true }),
    signal: AbortSignal.timeout(600000),
  });
  if (!res.ok) {
    let message = '接口返回 ' + res.status;
    try { const j = await res.json(); message = j?.error?.message || message; } catch { /* 保留默认 */ }
    const e = new Error(message);
    e.status = res.status;
    e.quota = res.status === 429 || /quota|resource_exhausted|rate.?limit/i.test(message);
    // 该换下一个模型的情况：额度用完，或这个模型暂时答不了（过载/不可用）。网络层故障不算——换模型救不了断网。
    e.rotate = e.quota || res.status === 503 || res.status === 500 || /unavailable|overloaded|high demand/i.test(message);
    throw e;
  }
  // 真流式：边收 SSE 边往外交，模型写一两分钟时页面能看到字一个个出来。
  let text = '';
  const calls = new Map();
  let finish = '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const handleLine = (raw) => {
    const s = raw.trim();
    if (!s.startsWith('data:')) return;
    const payload = s.slice(5).trim();
    if (payload === '[DONE]') return;
    let j;
    try { j = JSON.parse(payload); } catch { return; }
    const d = j?.choices?.[0]?.delta;
    if (d?.content) {
      text += d.content;
      emitDelta(d.content);
    }
    if (Array.isArray(d?.tool_calls)) {
      for (const tc of d.tool_calls) {
        const cur = calls.get(tc.index ?? 0) ?? { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(tc.index ?? 0, cur);
      }
    }
    if (j?.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      handleLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  buf += dec.decode(); // 解码器的尾巴
  if (buf.trim()) handleLine(buf); // 没有 \n 结尾的最后一行也不丢
  const toolCalls = [...calls.values()].map((c) => {
    let input = {};
    try { input = JSON.parse(c.args || '{}'); } catch { input = {}; }
    return { id: c.id || 'call_0', name: c.name, input };
  });
  return { text, toolCalls, finish };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const prompt = await readStdin();
  const base = process.env.VL_API_BASE;
  const key = process.env.VL_API_KEY || '';
  const models = String(process.env.VL_MODEL_CHAIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!base || !models.length) fail('垫片没配好：缺 VL_API_BASE 或 VL_MODEL_CHAIN（deploy/env.example 里有说明）。', 'config');

  // 授权面照原版 CLAUDE_TOOLS：learn 全套、research 只读+联网、none/没给就一个工具都没有。
  const toolNames = String(args['--tools'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const sandbox = makeSandbox({ cwd: process.cwd(), addDirs: args.addDirs, allowedTools: toolNames });
  const isLearn = /\bWrite\b/.test(args['--tools'] || '');
  // 合格的回答：扫完全部行——至少一行 JSON 块，且里面至少有一张图（answer-spec：每个回答都配一张图）。
  // 不能用 some/提前 return：第一行按格式规定就是文字块，短路会漏看后面的图行，把合格答案误判成不合格。
  const answerOk = (text) => {
    let hasJson = false;
    let hasView = false;
    for (const line of String(text).split('\n')) {
      const s = line.trim();
      if (!s.startsWith('{')) continue;
      try {
        const o = JSON.parse(s);
        if (!o || typeof o.t !== 'string') continue;
        hasJson = true;
        if (o.t === 'view') hasView = true;
      } catch { /* 不是 JSON 行，接着扫 */ }
    }
    return hasJson && hasView;
  };
  const TOOL_NOTE = sandbox.schemas.length
    ? '你可以用工具：' + sandbox.schemas.map((s) => s.function.name).join('、') + '。WebSearch/WebFetch 上网查资料，Read/Grep/Glob 读项目里的文件，Write/Edit 只能往项目的 files/ 里存资料；别的目录读不到，也没有命令可跑。'
    : '';
  const messages = [];
  if (args['--system-prompt']) messages.push({ role: 'system', content: String(args['--system-prompt']) });
  if (TOOL_NOTE) messages.push({ role: 'system', content: TOOL_NOTE });
  messages.push({ role: 'user', content: prompt });

  // 模型指针跨轮次保持：换过模型后，后面的轮次继续用换上的那个，不许退回头一个。
  const order = loadOrder(models); // 记忆里学到的顺序（名单的一个排列）
  const failedModels = []; // 这一问里确实答砸了的（额度/过载/格式），殿后
  let modelIdx = 0;
  for (let round = 0; round < 12; round++) {
    let r = null;
    for (;;) {
      try {
        r = await chatOnce({ base, key, model: order[modelIdx], messages, tools: sandbox.schemas.length ? sandbox.schemas : undefined });
        break;
      } catch (e) {
        const reason = e.rotate ? (e.quota ? '额度用完' : '暂时过载') : null;
        if (reason && modelIdx + 1 < order.length) {
          const from = order[modelIdx];
          if (!failedModels.includes(from)) failedModels.push(from);
          modelIdx++;
          emitToolUse('ModelSwitch', { from, to: order[modelIdx], note: `模型 ${from} ${reason}，已换 ${order[modelIdx]} 继续` });
          continue;
        }
        fail(e.rotate
          ? `免费模型这会儿都答不了（试过 ${order.slice(0, modelIdx + 1).join('、')}，额度用完或过载）。过几分钟再试，或在 deploy 的模型名单里调整。`
          : '连不上 AI（' + String(e.message).slice(0, 200) + '）。多半是网络或代理的问题。', e.rotate ? 'rate_limited' : 'network');
      }
    }
    if (r.toolCalls.length) {
      emit({ type: 'assistant', message: { content: r.toolCalls.map((c) => ({ type: 'tool_use', name: c.name, input: c.input })) } });
      messages.push({ role: 'assistant', content: null, tool_calls: r.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) });
      for (const c of r.toolCalls) {
        const out = await sandbox.dispatch(c.name, c.input);
        messages.push({ role: 'tool', tool_call_id: c.id, content: String(out.content ?? '') });
      }
      continue;
    }
    // 格式闸门（只在学习模式）：answer-spec 要求一行一个 JSON 块；连一块都解析不出来的散文，
    // 页面画不出图、目录也记不了——这模型不合格，换下一个重试。全都不合格就把原文交出去，页面自己会当纯文本显示。
    if (isLearn && !answerOk(r.text) && modelIdx + 1 < order.length) {
      const from = order[modelIdx];
      if (!failedModels.includes(from)) failedModels.push(from);
      modelIdx++;
      emitToolUse('ModelSwitch', { from, to: order[modelIdx], note: `模型 ${from} 输出格式不合格，已换 ${order[modelIdx]} 重试` });
      continue;
    }
    // 答成了：把功劳记下来——答成的排第一，这一问里挂过的殿后，其余保持相对顺序。
    const winner = order[modelIdx];
    saveOrder([winner, ...order.filter((m) => m !== winner && !failedModels.includes(m)), ...failedModels.filter((m) => m !== winner)]);
    emit({ type: 'result', subtype: 'success', is_error: false, result: r.text, model: winner });
    process.exit(0);
  }
  fail('工具轮次太多，停了。问题可能太大，换个更具体的问法。');
}

main().catch((e) => fail('垫片内部出错：' + (e?.stack || e?.message || e), 'upstream_error'));
