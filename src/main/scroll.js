'use strict';
const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');
const { findOffset, Stitcher } = require('./scroll-stitch');

const SMALL_W = 480;
const MAX_FRAMES = 90;
const MAX_HEIGHT = 20000;
const INTERVAL = 380;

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
 * 一次滚动截图会话：定时抓同一块屏幕区域，找相邻帧重叠，最后拼成长图。
 * 抓屏回调由主进程注入（常驻宿主优先，desktopCapturer 兜底），本类只负责节流、去重和拼接。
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
    this.prevSmall = null;
    this.firstMean = null;
    this.misses = 0;
    this.failures = 0;
    this.width = this.rect.w;
    this.height = this.rect.h;
    // 4K 宽度下 2 万行会占 300MB+，按总像素预算收紧，避免拼接把内存打满
    this.maxHeight = Math.min(MAX_HEIGHT, Math.max(this.height, Math.floor(40e6 / Math.max(1, this.width))));
  }

  async start() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.stopped = false;
    await this.tick();
    if (this.stopped) return;
    this.timer = setInterval(() => this.tick(), INTERVAL);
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
      this.width = size.width;
      this.height = size.height;
      const small = img.resize({ width: Math.min(SMALL_W, size.width), quality: 'good' });
      const sbuf = small.toBitmap();
      const ss = small.getSize();

      if (!this.prevSmall) {
        this.firstMean = meanLuma(sbuf);
        this.frames.push({ file, append: 0 });
        this.prevSmall = sbuf;
      } else {
        const { d } = findOffset(this.prevSmall, sbuf, ss.width, ss.height, { threshold: 9 });
        const dFull = Math.round((d / ss.height) * size.height);
        // 太小是手抖/页面动画，太大是两次抓屏之间滚过头、没有重叠可用
        if (dFull >= 10 && dFull < size.height * 0.82) {
          this.frames.push({ file, append: dFull });
          this.prevSmall = sbuf;
          this.misses = 0;
        } else {
          this.misses += 1;
          try {
            fs.unlinkSync(file);
          } catch (_) {}
          // 连续多帧都对不上：用户滚太快，提示但仍保留已拼内容
          if (this.misses === 6) this.onProgress(this.frames.length, this.estimatedHeight(), '滚动有点快，可以放慢一点');
        }
      }

      this.onProgress(this.frames.length, this.estimatedHeight());
      if (this.frames.length >= MAX_FRAMES || this.estimatedHeight() >= this.maxHeight) {
        this.onProgress(this.frames.length, this.estimatedHeight(), '已达到最大长度，正在拼接');
        this.stopped = true;
        clearInterval(this.timer);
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

  estimatedHeight() {
    let h = this.height;
    for (const f of this.frames) h += f.append || 0;
    return h;
  }

  _fail(e) {
    if (this.finished) return;
    this.finished = true;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.cleanup();
    this.onError(e);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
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
    // 等正在写的那一帧落盘，避免删目录删到一半
    const t0 = Date.now();
    while (this.busy && Date.now() - t0 < 2500) await new Promise((r) => setTimeout(r, 40));

    if (this.frames.length < 2) {
      const black = this.firstMean != null && this.firstMean < 1.5;
      const err = new Error(black
        ? '抓到的是全黑画面：多为 HDR/独显直连/远程桌面/安全软件拦截抓屏，可先关闭 HDR 或改用「系统抓屏」再试'
        : '没有检测到滚动：请在框选区域内用滚轮向下滚动页面，再点“完成”');
      this.cleanup();
      this.onError(err);
      return null;
    }

    const stitcher = new Stitcher(this.width, this.height, this.maxHeight);
    let first = true;
    for (const f of this.frames) {
      let buf;
      try {
        buf = nativeImage.createFromPath(f.file).toBitmap();
      } catch (_) {
        continue;
      }
      if (first) {
        stitcher.addFirst(buf);
        first = false;
      } else if (f.append > 0) {
        stitcher.appendBottom(buf, f.append);
      }
    }
    if (first) {
      const err = new Error('滚动帧全部解码失败');
      this.cleanup();
      this.onError(err);
      return null;
    }

    const width = this.width;
    const height = stitcher.height;
    const image = nativeImage.createFromBitmap(stitcher.toBitmap(), { width, height });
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
