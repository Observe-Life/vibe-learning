// mock OpenAI 兼容服务：按预定剧本回 SSE 流或错误。只 mock 外部边界（LLM API），不 mock 被测代码。
import http from 'node:http';

// 剧本元素：
//   { status: 429, message: 'quota' }                 —— 回 HTTP 错误
//   { sse: ['你', '好'] }                              —— 纯文本增量流
//   { toolCalls: [{ name:'Read', arguments:{...} }] }  —— 一次工具调用流
export function createMockOpenAI() {
  const scenarios = [];
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* 忽略 */ }
      requests.push({ url: req.url, headers: req.headers, body: parsed });
      const sc = scenarios.shift();
      if (!sc) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock: 剧本用完了' } }));
        return;
      }
      if (sc.status) {
        res.writeHead(sc.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: sc.message || 'quota exceeded', code: sc.code || 'rate_limit_exceeded' } }));
        return;
      }
      const chunks = sc.sse ? sc.sse.map((delta) => ({ delta })) : sc.toolCalls ? [{ toolCalls: sc.toolCalls, finish: 'tool_calls' }] : [];
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const c of chunks) {
        const d = { id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 0, model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: null }] };
        if (c.delta != null) d.choices[0].delta.content = c.delta;
        if (c.toolCalls) d.choices[0].delta.tool_calls = c.toolCalls.map((t, i) => ({ index: i, id: 'call_' + i, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments ?? {}) } }));
        if (c.finish) d.choices[0].finish_reason = c.finish;
        res.write('data: ' + JSON.stringify(d) + '\n\n');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  let url = '';
  return {
    scenarios,
    requests,
    listen() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          url = 'http://127.0.0.1:' + server.address().port + '/v1';
          resolve(url);
        });
      });
    },
    close() {
      return new Promise((r) => server.close(r));
    },
  };
}
