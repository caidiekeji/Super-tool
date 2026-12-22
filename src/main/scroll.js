'use strict';
const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');
const { findOverlap, isScrolledUp, Stitcher, rowSignature, rowDiff } = require('./scroll-stitch');

const MAX_FRAMES = 90;
const MAX_HEIGHT = 20000;
const INTERVAL = 360;
const INTERVAL_FAST = 120;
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
    this.upHintAt = 0;
    this.prevSig = null;
    this.pending = null; // 首帧先压着：等算出吸顶/固定底栏，裁掉这两条再入图
    this.staticTop = 0;
    this.staticBottom = 0;
    this.lastWork = 0;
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
      // 只要上一帧确实拼进了新内容就切到高频抓帧：滚轮一下能翻几百像素，等 360ms 往往已经错过衔接处；
      // 停手后 lastAdded 归零自动回到省电间隔。抓帧本身慢（非 Windows 回退路径）就放宽，别让主线程排满
      const fast = this.lastAdded > 0;
      const delay = Math.max(fast ? INTERVAL_FAST : INTERVAL, Math.min(600, this.lastWork * 0.8));
      this._schedule(delay);
    }, delay);
    if (this.timer.unref) this.timer.unref();
  }

  async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    const idx = this.frames.length;
    const file = path.join(this.dir, `frame-${String(idx).padStart(3, '0')}.png`);
    try {
      const tWork = Date.now();
      const got = await this.capture(file);
      if (this.stopped) return;
      if (!got) {
        this.failures += 1;
        if (this.failures >= 3) this._fail(new Error('滚动过程中连续抓屏失败'));
        return;
      }
      this.failures = 0;
      // 抓屏回调可能返回三种东西：
      //   1) { bytes, width, height }：Windows 原生宿主直出的 BGRA 位图（省掉 PNG 编解码，最快）
      //   2) nativeImage：内存位图（非 Windows 的 desktopCapturer 回退）
      //   3) true/false：旧抓屏宿主写 PNG 落盘
      let buf = null;
      let size = null;
      if (got && typeof got === 'object' && got.bytes && got.width > 0 && got.height > 0) {
        size = { width: got.width | 0, height: got.height | 0 };
        buf = got.bytes;
        if (!buf || buf.length < size.width * size.height * 4) throw new Error('帧数据不完整');
      } else {
        let img = got && typeof got === 'object' && typeof got.getSize === 'function' ? got : null;
        if (!img) {
          if (!fs.existsSync(file)) {
            this.failures += 1;
            if (this.failures >= 3) this._fail(new Error('滚动过程中连续抓屏失败'));
            return;
          }
          img = nativeImage.createFromPath(file);
          try {
            fs.unlinkSync(file);
          } catch (_) {}
        }
        if (!img || img.isEmpty()) throw new Error('帧图片解码失败');
        size = img.getSize();
        buf = img.toBitmap();
      }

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

      this.lastWork = Date.now() - tWork;
      this.onProgress(this.frames.length, this.estimatedHeight(), this.hint(), this.screens());
      if (this.frames.length >= MAX_FRAMES || this.estimatedHeight() >= this.maxHeight) {
        this.onProgress(this.frames.length, this.estimatedHeight(), '已达到最大长度，正在拼接', this.screens());
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = null;
        this.limitReached = true;
      }
    } catch (e) {
      this.failures += 1;
      if (this.failures >= 3) this._fail(e);
    } finally {
      this.busy = false;
    }
    // 触顶后由主进程收尾：必须等 busy 落回 false 再调，finish() 才能安全读长图
    if (this.limitReached && !this.finished && typeof this.onLimit === 'function') this.onLimit();
  }

  /**
   * 估计吸顶栏 / 固定底栏：和上一帧逐行比，连续没变的行就是「钉在屏幕上」的。
   * 只认前后两端、且最多各占屏高 35%，避免把内容里的大片留白误当固定栏。
   */
  _updateStatic(sig) {
    const prev = this.prevSig;
    this.prevSig = sig;
    if (!prev || prev.rows !== sig.rows) {
      this.staticTop = 0;
      this.staticBottom = 0;
      return;
    }
    const h = sig.rows;
    const rows = [];
    let changedCount = 0;
    for (let y = 0; y < h; y += 1) {
      const same = rowDiff(prev, sig, y, y, sig.buckets) <= 2;
      rows.push(same);
      if (!same) changedCount += 1;
    }
    // 整屏没变：用户没滚（或到底了），固定栏不变，别把整屏当成两条固定带
    if (changedCount < Math.max(4, h * 0.02)) return;
    let top = 0;
    while (top < h * 0.35 && rows[top]) top += 1;
    let bottom = 0;
    while (bottom < h * 0.35 && rows[h - 1 - bottom]) bottom += 1;
    if (top < 6) top = 0;
    if (bottom < 6) bottom = 0;
    // 不做平滑：连续两帧逐行比对出来的连续未变段已经是硬证据，
    // 平滑会让首帧裁切时用上「还没收敛」的估计值，把 16 行吸顶栏永久留在长图开头
    this.staticTop = top;
    this.staticBottom = bottom;
  }

  /** 把一帧接到长图上；接不上时记 miss，但不改变已拼内容 */
  _consumeFrame(buf) {
    const sig = rowSignature(buf, this.width, this.height);
    const prevSig = this.prevSig;
    this._updateStatic(sig);
    const top = Math.min(this.staticTop, Math.floor(this.height * 0.35));
    const bottom = Math.min(this.staticBottom, Math.floor(this.height * 0.35));
    const content = this.height - top - bottom;
    if (!this.stitcher) {
      if (this.firstMean == null) this.firstMean = meanLuma(buf);
      // 首帧先压着不拼：等第二帧比出吸顶栏/固定底栏，否则这两条会被永久烙在长图开头，
      // 后面每一帧的「长图底行 ↔ 新帧底行」对应关系都会被它们顶偏
      if (!this.pending) {
        this.pending = buf;
        this.frames.push({ append: 0 });
        return;
      }
      this.stitcher = new Stitcher(this.width, this.height, this.maxHeight);
      this.stitcher.addFirst(this.pending, top, this.height - bottom);
      this.pending = null;
      this.frames.push({ append: 0 });
    }

    const tailH = Math.min(this.stitcher.height, this.height);
    const tail = this.stitcher.tailRows(tailH);
    const r = findOverlap(tail, tailH, buf, this.width, this.height, {
      threshold: MATCH_THRESHOLD,
      topFixed: top,
      bottomFixed: bottom,
      nextSig: sig,
    });
    if (!r.overlap) {
      this.lastAdded = 0;
      // 往回滚（翻上去看一眼前面）不是故障：安静忽略这一帧，别计 miss 也别打断用户
      if (isScrolledUp(prevSig, sig, top, bottom)) {
        this.upHintAt = Date.now();
        return;
      }
      this.misses += 1;
      this._warnIfSlow(r.ambiguous);
      return;
    }
    if (process.env.SCROLL_DEBUG) {
      console.log('[scroll]', { frame: this.frames.length, top, bottom, content, overlap: r.overlap, score: Math.round(r.score) });
    }
    const rows = content - r.overlap;
    // 重叠就等于整屏内容：页面没动（到底了 / 手指没滚）
    if (rows < 2) {
      this.lastAdded = 0;
      this.misses = 0;
      return;
    }
    // 只追加内容区里「还没进过长图」的那一段：吸顶栏与固定底栏永远不复制进长图
    const added = this.stitcher.appendRange(buf, top + r.overlap, this.height - bottom);
    this.lastAdded = added;
    if (added > 0) {
      this.frames.push({ append: added });
      this.misses = 0;
    }
  }

  _warnIfSlow(ambiguous) {
    this.ambiguousHits = (this.ambiguousHits || 0) + (ambiguous ? 1 : 0);
    if (this.misses >= 4 && !this.warned) {
      this.warned = true;
      const msg = this.ambiguousHits >= 2
        ? '页面里有大片重复内容（表格/代码行），有几帧不敢硬拼；可以滚动慢一点，一屏一屏来'
        : '滚动有点快，可能有几行没接上，可以放慢一点';
      this.onProgress(this.frames.length, this.estimatedHeight(), msg);
    }
  }

  hint() {
    if (Date.now() - this.upHintAt < 1800) return '正在向上回滚，已忽略；向下滚即可接着拼';
    if (this.misses >= 4) return `有 ${this.misses} 处没接上，放慢一点滚动`;
    return '';
  }

  estimatedHeight() {
    if (this.stitcher) return this.stitcher.height;
    return this.height;
  }

  /** 已拼长图相当于几屏（按选区高度折算，保留 1 位小数） */
  screens() {
    return Math.round((this.estimatedHeight() / Math.max(1, this.height)) * 10) / 10;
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
