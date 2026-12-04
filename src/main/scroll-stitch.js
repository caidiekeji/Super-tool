'use strict';
/**
 * 滚动截图拼接：找「长图尾部」与「新帧顶部」的重叠行数，再把新帧多出来的行追加进去。
 *
 * 关键点：偏移是拿已经拼好的长图尾部和当前帧比，比的是原始分辨率像素，
 * 所以每帧误差是 0 或 1 行，不会像「小图估偏移再按比例放大」那样逐帧累积漂移
 * （累积漂移正是长图里出现重复条带、内容错位的主因）。
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * 旧接口：小图整帧找纵向偏移。保留给测试与兜底，主链路已改用 findOverlap。
 * @param {Buffer} prev 上一帧 BGRA 位图（已缩小）
 * @param {Buffer} next 当前帧 BGRA 位图（同尺寸）
 * @returns {{d:number, score:number}} d 为 0 表示没有可靠重叠
 */
function findOffset(prev, next, w, h, opts = {}) {
  if (!prev || !next || prev.length < w * h * 4 || next.length < w * h * 4) return { d: 0, score: 255 };
  const strip = clamp(Math.round(h * (opts.stripRatio || 0.16)), 20, 96);
  const maxD = h - strip - 2;
  if (maxD < 8) return { d: 0, score: 255 };

  // 右侧 18px 留给滚动条：它在滚动时会变，参与匹配会把偏移带偏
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
  // 纯色/重复纹理页面会出现多个几乎一样好的偏移，宁可不拼也不要拼错
  if (second < best.score + 0.8) return { d: 0, score: best.score };
  return best;
}

/**
 * 比对「长图尾部第 p+start 行起」与「当前帧第 start 行起」的 strip 行。
 * 只用有信息量的行计分：纯白/纯色行怎么对都能对上，把它们算进去会把偏移带偏。
 * @returns {{score:number, rows:number}} rows 为有效行数，0 表示这段全是纯色、没有判据
 */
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

/**
 * 在长图尾部里找当前帧顶部的位置，返回两图重叠了多少行。
 *
 * @param {Buffer} tail 长图最后 tailH 行的 BGRA
 * @param {number} tailH tail 的行数（<= 一帧高度）
 * @param {Buffer} next 当前帧 BGRA（宽 w、高 h）
 * @returns {{overlap:number, score:number, start:number}} overlap 为新帧顶部与长图尾部的公共行数
 */
function findOverlap(tail, tailH, next, w, h, opts = {}) {
  const empty = { overlap: 0, score: 255, start: 0 };
  if (!tail || !next) return empty;
  if (tail.length < tailH * w * 4 || next.length < w * h * 4) return empty;

  const minOverlap = Math.max(6, Math.round(h * (opts.minOverlapRatio || 0.04)));
  const maxOverlap = Math.min(Math.round(h * (opts.maxOverlapRatio || 0.995)), tailH);
  if (maxOverlap <= minOverlap) return empty;

  const x0 = 2;
  const x1 = Math.max(x0 + 8, w - 18); // 右边留给滚动条
  const strip = clamp(Math.round(h * (opts.stripRatio || 0.11)), 16, 132);
  const threshold = opts.threshold == null ? 14 : opts.threshold;
  const stepX = Math.max(2, Math.floor((x1 - x0) / 60));
  const fineX = Math.max(1, Math.floor((x1 - x0) / 240));
  const minRows = Math.max(3, Math.floor(strip / 6));

  // 页面常驻的顶栏/吸顶导航、fixed 底栏在滚动时纹丝不动，
  // 只比对最顶上那一条会永远匹配不上；从几个不同起点各试一次，取最能对上的。
  const starts = [];
  for (const ratio of [0, 0.06, 0.12]) {
    const s = Math.round(h * ratio);
    if (s + strip > h) continue;
    if (!starts.includes(s)) starts.push(s);
  }

  // 每个起点先粗搜出一个候选，再逐个精修
  const seeds = [];
  for (const start of starts) {
    const maxOv = Math.min(maxOverlap, tailH);
    const minOv = Math.max(minOverlap, start + strip);
    if (maxOv <= minOv) continue;
    let best = { overlap: 0, score: 255, start };
    // 逐行扫（步长 1）：只跳行不跳列时，错 1 行也能靠分数区分开
    for (let ov = maxOv; ov >= minOv; ov -= 1) {
      const r = scoreBand(tail, next, w, tailH - ov, start, strip, x0, x1, stepX, 3);
      if (r.rows < minRows) continue;
      // ov 从大到小扫：分数打平时保留「重叠更多」的解，宁可少拼一行也不重复贴一段
      if (r.score < best.score - 0.5) best = { overlap: ov, score: r.score, start };
    }
    if (best.score < 254) seeds.push(best);
  }
  if (!seeds.length) return empty;

  // 精修：在候选中逐行、密采样重算，把偏移钉到像素级
  let best = { overlap: 0, score: 255, start: 0 };
  for (const seed of seeds) {
    const lo = Math.max(minOverlap, seed.overlap - 3);
    const hi = Math.min(maxOverlap, seed.overlap + 3);
    for (let ov = lo; ov <= hi; ov += 1) {
      const r = scoreBand(tail, next, w, tailH - ov, seed.start, strip, x0, x1, fineX, 1);
      if (r.rows < minRows) continue;
      if (r.score < best.score - 0.5) best = { overlap: ov, score: r.score, start: seed.start };
    }
  }
  if (best.score >= 254) return empty;

  // 重叠很小的解只看十几行，容易像；给更严的门槛
  const limit = best.overlap < h * 0.12 ? Math.min(threshold, 8) : threshold;
  if (best.score > limit) return { overlap: 0, score: best.score, start: best.start };

  // 复核：换一条更靠下的横带再对一次，防止在重复纹理/大段空白上对到「看着一样」的错行
  const band = clamp(Math.round(h * 0.45), best.start + strip, h - strip);
  if (band + strip <= h && best.overlap > band + 8) {
    const r = scoreBand(tail, next, w, tailH - best.overlap, band, strip, x0, x1, fineX, 1);
    if (r.rows >= minRows && r.score > limit) return { overlap: 0, score: r.score, start: best.start };
  }
  return best;
}

/**
 * 只追加新行，容量按 1.5 倍增长；不会每次 append 都复制整张长图。
 */
class Stitcher {
  constructor(width, height, maxHeight = 20000) {
    this.w = width;
    this.h = height;
    this.maxH = Math.max(height, maxHeight);
    this.buf = Buffer.allocUnsafe(width * height * 4);
    this.height = 0;
  }

  addFirst(buffer) {
    buffer.copy(this.buf, 0, 0, this.w * this.h * 4);
    this.height = this.h;
  }

  _ensure(rows) {
    const need = (this.height + rows) * this.w * 4;
    if (need <= this.buf.length) return;
    let cap = Math.max(this.buf.length * 2, need);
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

  /** 把当前帧底部 rows 行追加到长图，返回实际追加行数 */
  appendBottom(buffer, rows) {
    const d = Math.min(Math.floor(rows), this.h, this.maxH - this.height);
    if (d <= 0) return 0;
    this._ensure(d);
    const srcStart = (this.h - d) * this.w * 4;
    buffer.copy(this.buf, this.height * this.w * 4, srcStart, srcStart + d * this.w * 4);
    this.height += d;
    return d;
  }

  toBitmap() {
    return this.buf.subarray(0, this.height * this.w * 4);
  }
}

module.exports = { findOffset, findOverlap, Stitcher };
