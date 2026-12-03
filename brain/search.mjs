// 搜索与网页正文提取：零依赖，抓回来的 HTML 在这里变成给模型看的纯文本。
// 解析与抓取分开，解析部分喂固定 HTML 就能测。

export function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

const stripTags = (s) => String(s).replace(/<[^>]*>/g, '');

// DuckDuckGo 的结果页 HTML → [{title, url, snippet}]
export function parseDdgs(html) {
  const out = [];
  const blocks = String(html).split(/class="result[s]?[\s"]/).slice(1);
  for (const b of blocks) {
    const link = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    if (!link) continue;
    let href = decodeEntities(link[1]).trim();
    const uddg = /[?&]uddg=([^&]+)/.exec(href);
    if (uddg) href = decodeURIComponent(uddg[1]);
    else if (href.startsWith('//')) href = 'https:' + href;
    if (!/^https?:\/\//.test(href)) continue;
    const title = decodeEntities(stripTags(link[2])).replace(/\s+/g, ' ').trim();
    const snip = /class="result__snippet"[^>]*>([\s\S]*?)<\/span>|class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    const snippet = decodeEntities(stripTags(snip ? snip[1] || snip[2] : '')).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    out.push({ title, url: href, snippet });
    if (out.length >= 8) break;
  }
  return out;
}

// HTML → 纯文本：脚本、样式、导航头尾都去掉，块级标签换成换行。
export function extractText(html, limit = 8000) {
  let s = String(html);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<(nav|header|footer|aside)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|pre)>/gi, '\n');
  s = s.replace(/<(br|hr)[^>]*>/gi, '\n');
  s = s.replace(/<[^>]*>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  if (s.length > limit) s = s.slice(0, limit) + '…';
  return s;
}

const FETCH_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/125 Safari/537.36';

// 搜网页：默认 DuckDuckGo 的 HTML 版（免登录、免密钥）；VL_DDG_URL 可以换成别的入口（测试用）。
export async function webSearch(query, { ddgUrl } = {}) {
  const base = ddgUrl || process.env.VL_DDG_URL || 'https://html.duckduckgo.com/html';
  const url = base + (base.includes('?') ? '&' : '?') + 'q=' + encodeURIComponent(query);
  const res = await fetch(url, { headers: { 'user-agent': FETCH_UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('搜索返回 ' + res.status);
  const results = parseDdgs(await res.text());
  if (!results.length) throw new Error('搜索没有结果');
  return results
    .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? '\n   ' + r.snippet : ''}`)
    .join('\n');
}

// 看网页：抓回来转正文，超长截断。
export async function webFetch(url, limit = 8000) {
  if (!/^https?:\/\//.test(String(url))) throw new Error('只支持 http(s) 网址');
  const res = await fetch(url, { headers: { 'user-agent': FETCH_UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('网页返回 ' + res.status);
  const type = String(res.headers.get('content-type') || '');
  const raw = await res.text();
  if (/html/i.test(type)) return extractText(raw, limit);
  if (/json/i.test(type)) { try { return JSON.stringify(JSON.parse(raw), null, 1).slice(0, limit); } catch { /* 当纯文本 */ } }
  return raw.slice(0, limit);
}
