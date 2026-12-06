'use strict';
/**
 * A-5 内容搜索：文件名 + 截图 OCR 文字 + 虚拟分类名
 * 查询期为"预计算小写文本 + 分类倒排"的线性扫描：10k 文件量级 P95 ≤50ms。
 * 不做倒排表是刻意取舍——文件量按万计、查询带 180ms 防抖，预计算后单次只需几毫秒；
 * 真正拖慢查询的是每次对全表 OCR 文本做 toLowerCase 与逐文件过滤成员关系（已由 store 缓存消除）。
 * 存储层保持 files.ocr_text 单字段，后续迁移 SQLite 时直接对应 ocr_fts(text, file_id, source_type)。
 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

/** OCR 结果规范化：WinRT 会在中文字符间插入空格，检索前需要压掉 */
function normalizeText(s) {
  if (!s) return '';
  return String(s)
    .replace(/([\u3400-\u9fff\uf900-\ufaff])\s+(?=[\u3400-\u9fff\uf900-\ufaff])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(q) {
  const text = String(q || '').trim().toLowerCase();
  if (!text) return [];
  const parts = text.split(/[\s,，。;；]+/).filter(Boolean);
  const tokens = new Set();
  parts.forEach((p) => {
    tokens.add(p);
    if (CJK.test(p) && p.length > 2) {
      for (let i = 0; i < p.length - 1; i += 1) tokens.add(p.slice(i, i + 2));
    }
  });
  return Array.from(tokens);
}

function snippetOf(text, tokens, len = 90) {
  if (!text) return '';
  const lower = text.toLowerCase();
  let pos = -1;
  for (const t of tokens) {
    pos = lower.indexOf(t);
    if (pos >= 0) break;
  }
  if (pos < 0) return text.slice(0, len);
  const start = Math.max(0, pos - 24);
  return (start > 0 ? '…' : '') + text.slice(start, start + len) + (text.length > start + len ? '…' : '');
}

function buildContext(store, query, { limit = 120 } = {}) {
  const tokens = tokenize(query);
  const all = store.data.files;
  const catCache = new Map();
  return {
    store,
    tokens,
    all,
    limit,
    qLower: String(query).toLowerCase(),
    catCache,
    catsOf(file) {
      if (catCache.has(file.id)) return catCache.get(file.id);
      const cats = store.categoriesOfFile(file.id) || [];
      const wrapped = cats.map((c) => ({ name: c.name, lower: String(c.name || '').toLowerCase() }));
      catCache.set(file.id, wrapped);
      return wrapped;
    },
  };
}

function recentRows(store, limit) {
  return store.data.files
    .slice()
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
    .slice(0, limit)
    .map((f) => ({
      id: f.id,
      path: f.path,
      name: f.name,
      ext: f.ext,
      size: f.size,
      mtime: f.mtime,
      source_type: f.source_type,
      source_ref: f.source_ref,
      score: 0,
      snippet: '',
      categories: store.categoriesOfFile(f.id).map((c) => c.name),
    }));
}

function scoreRange(ctx, from, to, out) {
  const { all, tokens, qLower } = ctx;
  for (let i = from; i < to; i += 1) {
    const f = all[i];
    const name = String(f.name || '').toLowerCase();
    const ocr = ctx.store.lowerOcrOf ? ctx.store.lowerOcrOf(f) : String(f.ocr_text || '').toLowerCase();
    const cats = ctx.catsOf(f);
    let score = 0;
    let hitName = 0;
    let hitOcr = 0;
    let hitCat = 0;
    for (const t of tokens) {
      if (name.includes(t)) {
        score += 50;
        hitName += 1;
      }
      if (ocr.includes(t)) {
        score += 18;
        hitOcr += 1;
      }
      if (cats.some((c) => c.lower.includes(t))) {
        score += 24;
        hitCat += 1;
      }
    }
    if (!hitName && !hitOcr && !hitCat) continue;
    if (hitName) score += 40;
    if (hitOcr) score += 15;
    if (name === qLower) score += 200;
    if (f.source_type === 'screenshot') score += 4;
    // 片段与分类名留到截断后再算：命中上万条时，逐条跑正则/slice 才是查询慢的主因
    out.push({ f, score, hitOcr, cats });
  }
}

function finalize(ctx, out) {
  out.sort((a, b) => b.score - a.score || (b.f.mtime || 0) - (a.f.mtime || 0));
  return out.slice(0, ctx.limit).map(({ f, score, hitOcr, cats }) => ({
    id: f.id,
    path: f.path,
    name: f.name,
    ext: f.ext,
    size: f.size,
    mtime: f.mtime,
    source_type: f.source_type,
    source_ref: f.source_ref,
    score,
    snippet: hitOcr ? snippetOf(normalizeText(f.ocr_text), ctx.tokens) : '',
    categories: cats.map((c) => c.name),
  }));
}

function search(store, query, opts = {}) {
  const ctx = buildContext(store, query, opts);
  if (!ctx.tokens.length) return recentRows(store, ctx.limit);
  const out = [];
  scoreRange(ctx, 0, ctx.all.length, out);
  return finalize(ctx, out);
}

/**
 * IPC 用：分片扫描并在片间让出事件循环。
 * 十万级索引时单次扫描可能上百毫秒，分片后主进程仍能处理窗口消息（拖动/关闭/托盘）。
 */
async function searchAsync(store, query, opts = {}) {
  const ctx = buildContext(store, query, opts);
  if (!ctx.tokens.length) return recentRows(store, ctx.limit);
  const out = [];
  const CHUNK = 3000;
  for (let i = 0; i < ctx.all.length; i += CHUNK) {
    scoreRange(ctx, i, Math.min(i + CHUNK, ctx.all.length), out);
    if (i + CHUNK < ctx.all.length) await new Promise((r) => setImmediate(r));
  }
  return finalize(ctx, out);
}

module.exports = { search, searchAsync, tokenize, normalizeText };
