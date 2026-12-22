'use strict';
/**
 * 滚动截图拼接（1.16.1 重写）
 *
 * 旧实现的三个硬伤：
 *  1) 固定底栏/吸底工具条：它每一帧都一样，尾部因此永远对不上新帧顶部，整段丢帧；
 *     就算对上了，也会把这条底栏一行一行重复贴进长图。
 *  2) 匹配只在全分辨率上做，4K 一帧要 110ms，抓帧间隔只有 160~380ms，
 *     主线程被吃满 → 滚动掉帧、长截图卡顿。
 *  3) 没有多峰判别：遇到表格、代码行这类重复纹理，会挑到一个「看着也像」的错偏移。
 *
 * 现在的做法：
 *  - 每帧先压成「行签名」（一行约 96 个灰度桶）+ 行内对比度，粗搜只算签名，几十倍便宜；
 *  - 命中后用全分辨率在 ±3 行内精修，保证像素级不漂移；
 *  - 只统计有信息量的行（纯色行不算判据），并要求最优解明显优于次优解，防重复纹理误判；
 *  - 支持 topFixed / bottomFixed：吸顶栏与固定底栏不参与匹配、不追加进长图。
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/* ------------------------------------------------------------ 行签名 */

function bucketCount(w) {
  if (w >= 900) return 96;
  if (w >= 400) return 64;
  return Math.max(12, Math.floor(w / 4));
}

/**
 * 把 BGRA 位图压成行签名：每行 buckets 个灰度均值 + 每行最大最小灰度。
 * 一行只采约 2×buckets 个点，1080 行大约 20 万次读取。
 */
function rowSignature(buf, w, h, opts = {}) {
  const buckets = opts.buckets || bucketCount(w);
  const x0 = clamp(Math.round(w * 0.01), 0, w - 2);
  const x1 = Math.max(x0 + 2, w - Math.max(8, Math.round(w * 0.012))); // 右边留给滚动条
  const span = Math.max(1, x1 - x0);
  const data = new Uint8Array(h * buckets);
  const lo = new Uint8Array(h);
  const hi = new Uint8Array(h);
  const cnt = new Uint16Array(buckets);
  const stepX = Math.max(1, Math.floor(span / (buckets * 2)));
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    let rmin = 255;
    let rmax = 0;
    const base = y * buckets;
    for (let b = 0; b < buckets; b += 1) {
      data[base + b] = 0;
      cnt[b] = 0;
    }
    for (let x = x0; x < x1; x += stepX) {
      const p = (rowOff + x) * 4;
      const g = (buf[p] * 114 + buf[p + 1] * 587 + buf[p + 2] * 299) / 1000;
      const bi = Math.min(buckets - 1, Math.floor(((x - x0) / span) * buckets));
      data[base + bi] += g;
      cnt[bi] += 1;
      if (g < rmin) rmin = g;
      if (g > rmax) rmax = g;
    }
    for (let b = 0; b < buckets; b += 1) {
      if (cnt[b]) data[base + b] = Math.round(data[base + b] / cnt[b]);
    }
    lo[y] = rmin;
    hi[y] = rmax;
  }
  return { buckets, rows: h, data, lo, hi };
}

/** 两行签名的平均绝对差 */
function rowDiff(a, b, ai, bi, buckets) {
  let sum = 0;
  const ao = ai * buckets;
  const bo = bi * buckets;
  for (let k = 0; k < buckets; k += 1) sum += Math.abs(a.data[ao + k] - b.data[bo + k]);
  return sum / buckets;
}

/**
 * 签名打分：新帧 [nextStart, nextStart+strip) 与尾帧 [tailStart, ...) 的平均差。
 * 只统计「新帧这一行本身有对比度」的行——纯白/纯色行怎么对都对得上。
 */
function sigScore(tail, next, tailStart, nextStart, strip, minRange) {
  let total = 0;
  let rows = 0;
  for (let y = 0; y < strip; y += 1) {
    const ty = tailStart + y;
    const ny = nextStart + y;
    if (ty < 0 || ty >= tail.rows || ny < 0 || ny >= next.rows) continue;
    if (next.hi[ny] - next.lo[ny] < minRange) continue;
    total += rowDiff(tail, next, ty, ny, next.buckets);
    rows += 1;
  }
  return { score: rows ? total / rows : 255, rows };
}

/* --------------------------------------------------------- 全分辨率精修 */

function scoreBand(tail, next, w, p, start, strip, x0, x1, stepX, stepY) {
  let total = 0;
  let rows = 0;
  for (let y = 0; y < strip; y += stepY) {
    const ra = (p + start + y) * w;
    const rb = (start + y) * w;
    let rmin = 255;
    let rmax = 0;
    let diff = 0;
    let n = 0;
    for (let x = x0; x < x1; x += stepX) {
      const a = (ra + x) * 4;
      const b = (rb + x) * 4;
      const l = (next[b] + next[b + 1] + next[b + 2]) / 3;
      if (l < rmin) rmin = l;
      if (l > rmax) rmax = l;
      diff += Math.abs(tail[a] - next[b]) + Math.abs(tail[a + 1] - next[b + 1]) + Math.abs(tail[a + 2] - next[b + 2]);
      n += 3;
    }
    if (n && rmax - rmin >= 8) {
      total += diff / n;
      rows += 1;
    }
  }
  return { score: rows ? total / rows : 255, rows };
}

/* ------------------------------------------------------------ 旧接口 */

/**
 * 旧接口：小图整帧找纵向偏移，保留给单测与兜底逻辑。
 */
function findOffset(prev, next, w, h, opts = {}) {
  if (!prev || !next || prev.length < w * h * 4 || next.length < w * h * 4) return { d: 0, score: 255 };
  const strip = clamp(Math.round(h * (opts.stripRatio || 0.16)), 20, 96);
  const maxD = h - strip - 2;
  if (maxD < 8) return { d: 0, score: 255 };

  const x0 = 2;
  const x1 = Math.max(x0 + 8, w - 18);
  const stepX = Math.max(1, Math.floor((x1 - x0) / 140));
  const stepY = Math.max(1, Math.floor(strip / 20));
  const threshold = opts.threshold == null ? 9 : opts.threshold;

  let best = { d: 0, score: 255 };
  let second = 255;

  for (let d = 6; d <= maxD; d += 1) {
    let sum = 0;
    let n = 0;
    for (let y = 0; y < strip; y += stepY) {
      const rowPrev = (y + d) * w;
      const rowNext = y * w;
      for (let x = x0; x < x1; x += stepX) {
        const a = (rowPrev + x) * 4;
        const b = (rowNext + x) * 4;
        sum += Math.abs(prev[a] - next[b]) + Math.abs(prev[a + 1] - next[b + 1]) + Math.abs(prev[a + 2] - next[b + 2]);
        n += 3;
      }
    }
    const score = n ? sum / n : 255;
    if (score < best.score) {
      second = best.score;
      best = { d, score };
    } else if (score < second) {
      second = score;
    }
  }

  if (best.score > threshold) return { d: 0, score: best.score };
  if (second < best.score + 0.8) return { d: 0, score: best.score };
  return best;
}

/**
 * 判断当前帧是否在「向上回滚」：向上滚 d 行后，上一帧的 [top, top+strip) 会原样出现在
 * 当前帧的 [top+d, top+d+strip)。用行签名做一次便宜的对角线扫描，命中就安静忽略这帧，
 * 避免往回滚一下就被记成"没接上"并弹警告。
 */
function isScrolledUp(prevSig, nextSig, topFixed, bottomFixed) {
  if (!prevSig || !nextSig) return false;
  if (prevSig.rows !== nextSig.rows || prevSig.buckets !== nextSig.buckets) return false;
  const h = nextSig.rows;
  const top = Math.max(0, Math.round(topFixed || 0));
  const bottom = Math.max(0, Math.round(bottomFixed || 0));
  const content = h - top - bottom;
  if (content < 32) return false;
  const strip = Math.max(8, Math.min(56, Math.round(content * 0.07)));
  const minRows = Math.max(3, Math.floor(strip / 5));
  for (let d = 6; d <= content - strip; d += 2) {
    let total = 0;
    let rows = 0;
    for (let y = 0; y < strip; y += 1) {
      const py = top + y;
      const ny = top + d + y;
      if (prevSig.hi[py] - prevSig.lo[py] < 8 || nextSig.hi[ny] - nextSig.lo[ny] < 8) continue;
      total += rowDiff(prevSig, nextSig, py, ny, nextSig.buckets);
      rows += 1;
    }
    if (rows >= minRows && total / rows <= 12) return true;
  }
  return false;
}

/* ------------------------------------------------------------ 主匹配 */

/**
 * 找「长图尾部」与「当前帧顶部」的重叠行数。
 *
 * @param {Buffer} tail  长图最后 tailH 行的 BGRA
 * @param {number} tailH tail 的行数（≤ 一帧高度）
 * @param {Buffer} next  当前帧 BGRA（宽 w、高 h）
 * @param {object} opts  topFixed / bottomFixed / threshold / stripRatio / nextSig / tailSig
 * @returns {{overlap:number, score:number, start:number, ambiguous?:boolean}}
 *          overlap 为「新帧内容区顶部已有多少行在长图里」
 */
function findOverlap(tail, tailH, next, w, h, opts = {}) {
  const empty = { overlap: 0, score: 255, start: 0 };
  if (!tail || !next) return empty;
  if (tail.length < tailH * w * 4 || next.length < w * h * 4) return empty;
  if (tailH < 8 || h < 8) return empty;

  const topFixed = clamp(Math.round(opts.topFixed || 0), 0, Math.floor(h * 0.35));
  const bottomFixed = clamp(Math.round(opts.bottomFixed || 0), 0, Math.floor(h * 0.35));
  const contentRows = h - topFixed - bottomFixed;
  if (contentRows < 16) return empty;

  // 长图最后一行 = 上一帧的最后一帧内容行，所以「重叠 ov 行」在 tail 的起点是 tailH - ov
  const maxOverlap = Math.min(Math.round(contentRows * (opts.maxOverlapRatio || 0.995)), tailH);
  if (maxOverlap < 8) return empty;

  const minRange = opts.minRange == null ? 8 : opts.minRange;
  const threshold = opts.threshold == null ? 14 : opts.threshold;
  const nextSig = opts.nextSig || rowSignature(next, w, h);
  const tailSig = opts.tailSig || rowSignature(tail, w, tailH);
  const bandStart = topFixed;
  const gapMin = Math.max(6, Math.round(h * 0.015));

  const x0 = 2;
  const x1 = Math.max(x0 + 8, w - Math.max(8, Math.round(w * 0.012)));
  const fineX = Math.max(1, Math.floor((x1 - x0) / 200));

  /** 粗搜签名，返回最优/次优两个「互不相邻」的候选 */
  const coarse = (strip, minOv) => {
    const bandStrip = Math.min(strip, contentRows, maxOverlap);
    if (bandStrip < 6 || maxOverlap <= minOv) return null;
    const minRows = Math.max(2, Math.floor(bandStrip / 6));
    const step = h >= 900 ? 2 : 1;
    let best = { score: 255, overlap: 0 };
    let second = { score: 255, overlap: 0 };
    const all = [];
    for (let ov = maxOverlap; ov >= minOv; ov -= step) {
      const r = sigScore(tailSig, nextSig, tailH - ov, bandStart, bandStrip, minRange);
      if (r.rows < minRows) continue;
      all.push({ overlap: ov, score: r.score });
      if (r.score < best.score) {
        if (best.overlap && Math.abs(ov - best.overlap) >= gapMin) second = best;
        best = { overlap: ov, score: r.score };
      } else if (Math.abs(ov - best.overlap) >= gapMin && r.score < second.score) {
        second = { overlap: ov, score: r.score };
      }
    }
    return best.overlap ? { best, second, bandStrip, minRows, all, maxOverlap } : null;
  };

  /** 在候选附近做全分辨率精修 */
  const refine = (cand, bandStrip, minRows) => {
    let out = { overlap: cand.overlap, score: 255 };
    for (let ov = Math.max(8, cand.overlap - 3); ov <= Math.min(maxOverlap, cand.overlap + 3); ov += 1) {
      const p = tailH - ov - topFixed;
      if (p < 0 || p + topFixed + bandStrip > tailH) continue;
      const r = scoreBand(tail, next, w, p, topFixed, bandStrip, x0, x1, fineX, 1);
      if (r.rows < Math.max(2, Math.floor(minRows / 2))) continue;
      if (r.score < out.score) out = { overlap: ov, score: r.score };
    }
    return out.score < 254 ? out : null;
  };

  /**
   * 复核：在「重叠区」里取三条不同高度的横带分别比对（3% / 50% / 88%）。
   * 真重叠在整段都一致；靠纹理碰巧对上的假峰，换条带就会露馅。
   */
  const verify = (cand, strip) => {
    const stripRows = Math.max(6, Math.min(strip, cand.overlap));
    const span = Math.max(0, cand.overlap - stripRows);
    const spots = [0.03, 0.5, 0.88].map((f) => topFixed + Math.round(span * f));
    let worst = 0;
    let seen = 0;
    const p = tailH - cand.overlap - topFixed;
    for (const band of spots) {
      if (p < 0 || p + band + stripRows > tailH) continue;
      const r = scoreBand(tail, next, w, p, band, stripRows, x0, x1, fineX, 1);
      if (r.rows < 2) continue;
      seen += 1;
      if (r.score > worst) worst = r.score;
    }
    return seen ? worst : 255;
  };

  const dbg = process.env.STITCH_DEBUG ? (...a) => console.log('[stitch]', ...a) : null;

  /**
   * 一遍完整匹配：粗搜 → 精修 → 三带复核 → 次优峰同样精修复核，双峰都成立才判重复纹理。
   * 大滚动（一帧滚过半屏）只剩很窄的重叠，用窄带再试一遍。
   */
  const attempt = (strip, minOv, tight) => {
    const c = coarse(strip, minOv);
    if (!c) return null;
    const limit = tight ? Math.min(threshold, 8) : threshold;
    const best = refine(c.best, c.bandStrip, c.minRows);
    if (!best) return null;
    if (best.score > limit) return { weak: true, score: best.score };
    const worst = verify(best, c.bandStrip);
    if (dbg) dbg('cand', { strip, tight, best, worst, second: c.second });
    if (worst > threshold * 1.3) return { weak: true, score: worst };

    // 平行峰复核：同分/近分的其他偏移若也能通过三带复核，说明是重复纹理，宁可不拼
    const rivals = c.all
      .filter((x) => Math.abs(x.overlap - best.overlap) >= gapMin && x.score <= best.score + 2.5)
      .sort((a, b) => a.score - b.score)
      .slice(0, 3);
    for (const rival of rivals) {
      const alt = refine(rival, c.bandStrip, c.minRows);
      // 只有「和最优几乎一样好」的对立峰才算重复纹理；稍差一点的对立峰属于正常内容
      if (alt && alt.score <= best.score + 1.2 && Math.abs(alt.overlap - best.overlap) >= gapMin) {
        if (dbg) dbg('ambiguous between', best, alt);
        return { ambiguous: true, score: best.score };
      }
    }
    return best;
  };

  const wide = clamp(Math.round(contentRows * (opts.stripRatio || 0.11)), 12, 140);
  const narrow = clamp(Math.round(contentRows * 0.035), 6, 36);
  let res = attempt(wide, Math.max(8, wide), false);
  if (!res || res.weak) {
    const alt = attempt(narrow, Math.max(6, narrow), true);
    if (alt && !alt.weak) res = alt;
    else if (!res && alt) res = alt;
  }
  if (!res || res.weak || res.ambiguous) {
    return { overlap: 0, score: res ? res.score : 255, start: bandStart, ambiguous: !!(res && res.ambiguous) };
  }
  return { overlap: res.overlap, score: res.score, start: bandStart };
}

/* ------------------------------------------------------------ 拼接缓冲 */

/**
 * 只追加新行，容量按需增长；不会每次 append 都复制整张长图。
 */
class Stitcher {
  constructor(width, height, maxHeight = 20000) {
    this.w = width;
    this.h = height;
    this.maxH = Math.max(height, maxHeight);
    this.buf = Buffer.allocUnsafe(width * height * 4);
    this.height = 0;
  }

  addFirst(buffer, from = 0, to = this.h) {
    const a = clamp(Math.floor(from), 0, this.h);
    const b = clamp(Math.floor(to), a, this.h);
    const rows = b - a;
    if (rows <= 0) return 0;
    buffer.copy(this.buf, 0, a * this.w * 4, b * this.w * 4);
    this.height = rows;
    return rows;
  }

  _ensure(rows) {
    const need = (this.height + rows) * this.w * 4;
    if (need <= this.buf.length) return;
    const cap = Math.max(this.buf.length * 2, need);
    const next = Buffer.allocUnsafe(cap);
    this.buf.copy(next, 0, 0, this.height * this.w * 4);
    this.buf = next;
  }

  /** 长图最后 n 行的视图（不复制，调用方只读） */
  tailRows(n) {
    const rows = Math.min(Math.floor(n), this.height);
    if (rows <= 0) return Buffer.alloc(0);
    const end = this.height * this.w * 4;
    return this.buf.subarray(end - rows * this.w * 4, end);
  }

  /** 把当前帧 [from, to) 行追加到长图，返回实际追加行数 */
  appendRange(buffer, from, to) {
    const maxRows = this.maxH - this.height;
    const a = clamp(Math.floor(from), 0, this.h);
    let b = clamp(Math.floor(to), 0, this.h);
    if (b - a > maxRows) b = a + maxRows;
    const rows = b - a;
    if (rows <= 0) return 0;
    this._ensure(rows);
    buffer.copy(this.buf, this.height * this.w * 4, a * this.w * 4, b * this.w * 4);
    this.height += rows;
    return rows;
  }

  /** 兼容旧调用：追加帧底部 rows 行 */
  appendBottom(buffer, rows) {
    return this.appendRange(buffer, this.h - Math.floor(rows), this.h);
  }

  toBitmap() {
    return this.buf.subarray(0, this.height * this.w * 4);
  }
}

module.exports = {
  findOffset,
  findOverlap,
  isScrolledUp,
  Stitcher,
  rowSignature,
  rowDiff,
  scoreBand,
  bucketCount,
};
