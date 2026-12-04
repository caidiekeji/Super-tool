'use strict';
const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');
const { findOverlap, Stitcher } = require('./scroll-stitch');

const MAX_FRAMES = 90;
const MAX_HEIGHT = 20000;
const INTERVAL = 380;
const INTERVAL_FAST = 160;
const MATCH_THRESHOLD = 14;

function meanLuma(buf) {
  if (!buf || !buf.length) return 0;
  let sum = 0;
  let n = 0;
  const step = Math.max(4, Math.floor(buf.length / 40000 / 4) * 4);
  for (let i = 0; i + 2 < buf.length; i += step) {
    sum += 0.114 * buf[i] + 0.587 * buf[i + 1] + 0.299 * buf[i + 2];
    n += 1;
  }
  return n ? sum / n : 0;
}

/**
 * 一次滚动截图会话：定时抓同一块屏幕区域，逐帧把新露出的行接到长图上。
 * 抓屏回调由主进程注入（常驻宿主优先，desktopCapturer 兜底），本类只负责节流、对齐和拼接。
 *
 * 对齐方式：拿「已拼长图的最后若干行」和「当前帧的顶部」按原始分辨率逐像素比对，
 * 直接得到重叠行数——不再把小图偏移按比例放大，避免逐帧取整误差累积成重复条带。
 */
class ScrollSession {
  constructor(opts) {
    this.rect = opts.rect; // 物理像素 {x,y,w,h}
    this.capture = opts.capture; // async (outFile) => boolean
    this.onError = opts.onError || (() => {});
    this.onProgress = opts.onProgress || (() => {});
    this.dir = opts.dir;
    this.timer = null;
    this.busy = false;
    this.stopped = false;
    this.finished = false;
    this.frames = [];
    this.stitcher = null;
    this.firstMean = null;
    this.misses = 0;
    this.failures = 0;
    this.skew = 0;
    this.warned = false;
    this.lastAdded = 0;
    this.width = this.rect.w;
    this.height = this.rect.h;
    // 4K 宽度下 2 万行会占 300MB+，按总像素预算收紧，避免拼接把内存打满
    this.maxHeight = Math.min(MAX_HEIGHT, Math.max(this.height, Math.floor(40e6 / Math.max(1, this.width))));
  }

  async start() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.stopped = false;
    await this.tick();
    if (this.stopped || this.finished) return;
    this._schedule(INTERVAL);
  }

  /** 自适应抓帧间隔：一帧里滚得越多说明用户滚得越快，缩短间隔减少接不上的概率 */
  _schedule(delay) {
    if (this.stopped || this.finished) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.tick();
      if (this.stopped || this.finished) return;
      this._schedule(this.lastAdded > this.height * 0.5 ? INTERVAL_FAST : INTERVAL);
    }, delay);
    if (this.timer.unref) this.timer.unref();
  }

  async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    const idx = this.frames.length;
    const file = path.join(this.dir, `frame-${String(idx).padStart(3, '0')}.png`);
    try {
      const ok = await this.capture(file);
      if (this.stopped) return;
      if (!ok || !fs.existsSync(file)) {
        this.failures += 1;
        if (this.failures >= 3) this._fail(new Error('滚动过程中连续抓屏失败'));
        return;
      }
      this.failures = 0;
      const img = nativeImage.createFromPath(file);
      if (!img || img.isEmpty()) throw new Error('帧图片解码失败');
      const size = img.getSize();
      const buf = img.toBitmap();
      // 帧用完即删，不在磁盘上留一堆 PNG
      try {
        fs.unlinkSync(file);
      } catch (_) {}

      // 帧尺寸变了（缩放/窗口跨屏/显示器切换）：拼进去只会错位，直接跳过
      if (this.stitcher && (size.width !== this.width || size.height !== this.height)) {
        this.skew += 1;
        this.misses += 1;
        this._warnIfSlow();
      } else {
        this.width = size.width;
        this.height = size.height;
        this._consumeFrame(buf);
      }

      this.onProgress(this.frames.length, this.estimatedHeight(), this.hint());
      if (this.frames.length >= MAX_FRAMES || this.estimatedHeight() >= this.maxHeight) {
        this.onProgress(this.frames.length, this.estimatedHeight(), '已达到最大长度，正在拼接');
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = null;
        // 由主进程在 busy 结束后调用 finish()
        this.limitReached = true;
      }
    } catch (e) {
      this.failures += 1;
      if (this.failures >= 3) this._fail(e);
    } finally {
      this.busy = false;
    }
  }

  /** 把一帧接到长图上；接不上时记 miss，但不改变已拼内容 */
  _consumeFrame(buf) {
    if (!this.stitcher) {
      this.firstMean = meanLuma(buf);
      this.stitcher = new Stitcher(this.width, this.height, this.maxHeight);
      this.stitcher.addFirst(buf);
      this.frames.push({ append: 0 });
      return;
    }
    const tailH = Math.min(this.stitcher.height, this.height);
    const tail = this.stitcher.tailRows(tailH);
    const r = findOverlap(tail, tailH, buf, this.width, this.height, { threshold: MATCH_THRESHOLD });
    if (!r.overlap) {
      this.lastAdded = 0;
      this.misses += 1;
      this._warnIfSlow();
      return;
    }
    const rows = this.height - r.overlap;
    // 重叠就等于整帧：页面没动（到底了 / 手指没滚），不算失败也不算新增
    if (rows < 2) {
      this.misses = 0;
      return;
    }
    const added = this.stitcher.appendBottom(buf, rows);
    this.lastAdded = added;
    if (added > 0) {
      this.frames.push({ append: added });
      this.misses = 0;
    }
  }

  _warnIfSlow() {
    if (this.misses >= 4 && !this.warned) {
      this.warned = true;
      this.onProgress(this.frames.length, this.estimatedHeight(), '滚动有点快，可能有几行没接上，可以放慢一点');
    }
  }

  hint() {
    if (this.misses >= 4) return `有 ${this.misses} 处没接上，放慢一点滚动`;
    return '';
  }

  estimatedHeight() {
    if (this.stitcher) return this.stitcher.height;
    return this.height;
  }

  _fail(e) {
    if (this.finished) return;
    this.finished = true;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.cleanup();
    this.onError(e);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  cleanup() {
    try {
      fs.rmSync(this.dir, { recursive: true, force: true });
    } catch (_) {}
  }

  async finish() {
    if (this.finished) return null;
    this.finished = true;
    this.stop();
    // 等正在写的那一帧接完，避免读到半截长图
    const t0 = Date.now();
    while (this.busy && Date.now() - t0 < 2500) await new Promise((r) => setTimeout(r, 40));

    if (!this.stitcher || this.frames.length < 2) {
      const black = this.firstMean != null && this.firstMean < 1.5;
      const err = new Error(black
        ? '抓到的是全黑画面：多为 HDR/独显直连/远程桌面/安全软件拦截抓屏，可先关闭 HDR 或改用「系统抓屏」再试'
        : '没有检测到滚动：请在框选区域内用滚轮向下滚动页面，再点“完成”');
      this.cleanup();
      this.onError(err);
      return null;
    }

    const width = this.width;
    const height = this.stitcher.height;
    const image = nativeImage.createFromBitmap(this.stitcher.toBitmap(), { width, height });
    if (!image || image.isEmpty()) {
      const err = new Error('长图编码失败');
      this.cleanup();
      this.onError(err);
      return null;
    }
    const png = image.toPNG();
    this.cleanup();
    return { buffer: png, width, height };
  }
}

module.exports = { ScrollSession, MAX_HEIGHT };
