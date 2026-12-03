// 沙箱与七个工具。口径照原版 CLAUDE_TOOLS（serve.mjs）：
//   读：项目目录 + --add-dir 登记过的路径；写：只许项目的 files/；没有命令执行。
//   allowedTools：本轮授权的工具名单（来自 serve.mjs 的 --tools）；不给就是全套（兼容手工调用），
//   给了空数组则一个工具都不可用。名单外的工具，模型调用会被拒绝并告知未授权。
// 工具结果一律以字符串回给模型（出错也是字符串，让模型自己调整）。
// 边界判定三层：词法解析（.. 归一）→ 最深已存在祖先的真实路径（符号链接目录解析到真身）→
// 最终组件若是符号链接一律拒绝（悬空链接也不例外）。模型没有任何创建链接的工具，
// 这层防的是本机预置的链接被模型当跳板。
import fs from 'node:fs';
import path from 'node:path';
import { webSearch, webFetch } from './search.mjs';

const bad = (content) => ({ ok: false, content });
const good = (content) => ({ ok: true, content });

const within = (real, roots) => roots.some((root) => real === root || real.startsWith(root + path.sep));

// 判定 p 是否落在 roots（真实路径）内。p 可以还不存在（要新建的文件）：
// 沿目录向上找最深已存在的祖先，取它的真实路径，其余部分按词法接回（那些组件尚不存在，不可能是链接）。
// 最终组件若是符号链接（无论悬空与否），一律判越界。
function judge(p, roots) {
  let cur = path.resolve(String(p));
  const tail = [];
  for (;;) {
    let st = null;
    try { st = fs.lstatSync(cur); } catch { st = null; }
    if (st) {
      if (st.isSymbolicLink()) return { ok: false, full: cur };
      let real = cur;
      try { real = fs.realpathSync(cur); } catch { return { ok: false, full: cur }; }
      const full = path.join(real, ...tail.reverse());
      return { ok: within(full, roots), full };
    }
    const parent = path.dirname(cur);
    if (parent === cur) return { ok: false, full: cur };
    tail.push(path.basename(cur));
    cur = parent;
  }
}

export function makeSandbox({ cwd, addDirs = [], allowedTools } = {}) {
  cwd = path.resolve(cwd || process.cwd());
  const allow = allowedTools === undefined ? null : new Set(allowedTools);
  const realRoots = [...new Set([cwd, ...addDirs.map((p) => path.resolve(p))])]
    .map((r) => { try { return fs.realpathSync(r); } catch { return r; } });
  const writeRoot = path.join(cwd, 'files');

  const canRead = (p) => judge(p, realRoots).ok;
  const canWrite = (p) => judge(p, [writeRoot]).ok;
  const rel = (p) => {
    const r = path.relative(cwd, path.resolve(String(p)));
    return r && !r.startsWith('..') ? r : path.resolve(String(p));
  };

  const T = {
    Read(args) {
      const p = args?.file_path;
      if (!p) return bad('Read 要给 file_path');
      const r = path.resolve(cwd, String(p));
      const j = judge(r, realRoots);
      if (!j.ok) return bad(`读不到 ${rel(j.full)}：只读得到项目文件夹和材料里列出的资料路径，别处的文件读不到。`);
      let st;
      try { st = fs.statSync(r); } catch { return bad(`这个文件不存在：${rel(r)}`); }
      if (!st.isFile()) return bad(`这是目录不是文件：${rel(r)}`);
      try {
        let text = fs.readFileSync(r, 'utf8');
        if (text.length > 60000) text = text.slice(0, 60000) + '…（文件太长，只显示了开头）';
        return good(text);
      } catch (e) {
        return bad('读不了：' + e.message);
      }
    },
    Write(args) {
      const p = args?.file_path;
      if (!p) return bad('Write 要给 file_path');
      const r = path.resolve(cwd, String(p));
      if (!judge(r, [writeRoot]).ok) return bad(`只能往项目的 files/ 里写，${rel(r)} 不在范围里。`);
      try {
        fs.mkdirSync(path.dirname(r), { recursive: true });
        fs.writeFileSync(r, String(args.content ?? ''));
        return good('已写入 ' + rel(r));
      } catch (e) {
        return bad('写不了：' + e.message);
      }
    },
    Edit(args) {
      const p = args?.file_path;
      if (!p) return bad('Edit 要给 file_path');
      const r = path.resolve(cwd, String(p));
      if (!judge(r, [writeRoot]).ok) return bad(`只能改项目的 files/ 里的文件，${rel(r)} 不在范围里。`);
      try {
        const text = fs.readFileSync(r, 'utf8');
        const oldS = String(args.old_string ?? '');
        if (!text.includes(oldS)) return bad('文件里找不到要替换的原文。');
        // 用函数做替换串：String.replace 的字符串替换会解释 $&、$' 这些特殊序列
        fs.writeFileSync(r, text.replace(oldS, () => String(args.new_string ?? '')));
        return good('已改好 ' + rel(r));
      } catch (e) {
        return bad('改不了：' + e.message);
      }
    },
    Grep(args) {
      const pattern = String(args?.pattern ?? '');
      if (!pattern) return bad('Grep 要给 pattern');
      let re;
      try { re = new RegExp(pattern); } catch (e) { return bad('正则写错了：' + e.message); }
      const base = args?.path ? path.resolve(cwd, String(args.path)) : cwd;
      const j = judge(base, realRoots);
      if (!j.ok) return bad('搜索范围超出允许的目录。');
      const hits = [];
      const walk = (d) => {
        let names = [];
        try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of names) {
          if (hits.length >= 50) return;
          if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue;
          const full = path.join(d, e.name);
          if (e.isDirectory()) { walk(full); continue; }
          if (!e.isFile()) continue;
          try {
            if (fs.statSync(full).size > 1024 * 1024) continue;
            const lines = fs.readFileSync(full, 'utf8').split('\n');
            for (let i = 0; i < lines.length && hits.length < 50; i++) {
              if (re.test(lines[i])) hits.push(`${rel(full)}:${i + 1}: ${lines[i].slice(0, 200).trim()}`);
            }
          } catch { /* 二进制或读不了的跳过 */ }
        }
      };
      walk(base);
      return hits.length ? good(hits.join('\n')) : good('没有找到匹配的行。');
    },
    Glob(args) {
      const pattern = String(args?.pattern ?? '');
      if (!pattern) return bad('Glob 要给 pattern');
      const re = new RegExp(
        '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '.') + '$',
      );
      const out = [];
      const walk = (d) => {
        let names = [];
        try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of names) {
          if (out.length >= 100) return;
          if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue;
          const full = path.join(d, e.name);
          if (e.isDirectory()) { walk(full); continue; }
          const r = rel(full);
          if (re.test(r)) out.push(r);
        }
      };
      walk(cwd);
      return out.length ? good(out.sort().join('\n')) : good('没有匹配的文件。');
    },
    async WebSearch(args) {
      const q = String(args?.query ?? '').trim();
      if (!q) return bad('WebSearch 要给 query');
      try {
        return good(await webSearch(q));
      } catch (e) {
        return bad('搜不到（' + e.message + '）。可以稍后再试，或换个说法。');
      }
    },
    async WebFetch(args) {
      const u = String(args?.url ?? '').trim();
      if (!u) return bad('WebFetch 要给 url');
      try {
        return good(await webFetch(u));
      } catch (e) {
        return bad('这个网页打不开（' + e.message + '）。');
      }
    },
  };

  const SCHEMAS = [
    { name: 'Read', description: '读项目里（或材料里列出的路径下）的一个文本文件', parameters: { type: 'object', properties: { file_path: { type: 'string', description: '文件路径，相对项目目录或绝对路径' } }, required: ['file_path'] } },
    { name: 'Write', description: '把内容存成文件。只允许写到项目的 files/ 目录下', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } },
    { name: 'Edit', description: '替换 files/ 里某个文件中的一段原文', parameters: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['file_path', 'old_string', 'new_string'] } },
    { name: 'Grep', description: '在项目文件内容里按正则找行', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] } },
    { name: 'Glob', description: '按模式找文件名，如 **/*.md', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
    { name: 'WebSearch', description: '上网搜索，返回结果列表（标题、网址、摘要）', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'WebFetch', description: '打开一个网页，返回正文文本', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  ];

  return {
    canRead,
    canWrite,
    // 授权面：给了名单就只发名单内的；空名单一个都不发
    schemas: SCHEMAS
      .filter((s) => !allow || allow.has(s.name))
      .map((s) => ({ type: 'function', function: s })),
    // 同步工具返回对象，联网工具返回 Promise；调用方 await 一下都兼容。
    dispatch(name, args) {
      if (allow && !allow.has(name)) return bad('工具未授权：' + name + '。当前模式不允许用它。');
      const t = T[name];
      if (!t) return bad('不认识的工具：' + name);
      try {
        return t(args ?? {});
      } catch (e) {
        return bad('工具出错：' + e.message);
      }
    },
  };
}
