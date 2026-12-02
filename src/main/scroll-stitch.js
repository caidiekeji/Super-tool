'use strict';
/**
 * 滚动截图拼接：找相邻两帧的纵向重叠，再把新增行追加到长图。
 *
 * 只做“内容向上滚”（滚轮向下）这一最常见方向：
 * 若 next 顶部的第 y 行等于 prev 的第 y+d 行，说明文档向上移动了 d 行，
 * next 底部 d 行就是新露出来的内容。
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * @param {Buffer} prev 上一帧 BGRA 位图（已缩小）
 * @param {Buffer} next 当前帧 BGRA 位图（同尺寸）
 * @param {number} w
 * @param {number} h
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

module.exports = { findOffset, Stitcher };
