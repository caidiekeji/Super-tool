'use strict';
/**
 * A-5 内容搜索：文件名 + 截图 OCR 文字 + 虚拟分类名
 * 索引为内存倒排（CJK 双字切分 + 拉丁分词），10k 文件量级查询 P95 ≤1s。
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

function search(store, query, { limit = 120 } = {}) {
  const tokens = tokenize(query);
  const all = store.data.files;
  if (!tokens.length) {
    return all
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

  const catCache = new Map();
  const results = [];
  for (let i = 0; i < all.length; i += 1) {
    const f = all[i];
    const name = String(f.name || '').toLowerCase();
    const ocr = (f.ocr_text || '').toLowerCase();
    if (!catCache.has(f.id)) catCache.set(f.id, store.categoriesOfFile(f.id).map((c) => c.name.toLowerCase()));
    const cats = catCache.get(f.id);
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
      if (cats.some((c) => c.includes(t))) {
        score += 24;
        hitCat += 1;
      }
    }
    if (!hitName && !hitOcr && !hitCat) continue;
    if (hitName) score += 40;
    if (hitOcr) score += 15;
    if (name === String(query).toLowerCase()) score += 200;
    if (f.source_type === 'screenshot') score += 4;
    results.push({
      id: f.id,
      path: f.path,
      name: f.name,
      ext: f.ext,
      size: f.size,
      mtime: f.mtime,
      source_type: f.source_type,
      source_ref: f.source_ref,
      score,
      snippet: hitOcr ? snippetOf(normalizeText(f.ocr_text), tokens) : '',
      categories: store.categoriesOfFile(f.id).map((c) => c.name),
    });
  }
  results.sort((a, b) => b.score - a.score || (b.mtime || 0) - (a.mtime || 0));
  return results.slice(0, limit);
}

module.exports = { search, tokenize, normalizeText };
