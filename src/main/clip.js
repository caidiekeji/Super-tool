'use strict';
/**
 * 历史剪贴板（本地）
 * - 轮询系统剪贴板，文本与图片都记；文本超过 8KB 截断，图片存 PNG 到 userData/clipboard
 * - 只留在本机，不上传；默认保留最近 100 条
 * - 与系统剪贴板是"镜像"关系：点某一条就写回系统剪贴板，接着 Ctrl+V 就能粘
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { clipboard, nativeImage } = require('electron');
const clipImg = require('./clipboard-image');

const MAX_ITEMS = 100;
const MAX_TEXT = 8000;

class ClipStore {
  constructor({ dir, retentionDays = 7 } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'clipboard.json');
    this.imgDir = path.join(dir, 'clipboard');
    this.items = [];
    this.lastKey = '';
    this.timer = null;
    this.pausedUntil = 0;
    this.retentionDays = Number(retentionDays) > 0 ? Number(retentionDays) : 7;
    this.load();
    this.trimByAge();
  }

  load() {
    try {
      fs.mkdirSync(this.imgDir, { recursive: true });
      if (fs.existsSync(this.file)) {
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (Array.isArray(data.items)) this.items = data.items.filter((x) => x && x.id);
      }
    } catch (_) {
      this.items = [];
    }
  }

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ items: this.items }, null, 0), 'utf8');
    } catch (_) {}
  }

  list({ limit = MAX_ITEMS, query = '' } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const rows = q ? this.items.filter((x) => (x.text || '').toLowerCase().includes(q)) : this.items;
    return rows.slice(0, Math.min(MAX_ITEMS, Number(limit) || MAX_ITEMS));
  }

  /** 读一次系统剪贴板，有变化就入库（图片走兼容层：新 Electron 没有 readImage） */
  async poll() {
    if (this.isPaused()) return null;
    let kind = 'text';
    let text = '';
    let image = null;
    try {
      const pngBuf = await clipImg.readImageBuffer();
      if (pngBuf && pngBuf.length) {
        kind = 'image';
        image = nativeImage.createFromBuffer(pngBuf);
        if (!image || image.isEmpty()) {
          kind = 'text';
          image = null;
        }
      }
      if (kind === 'text') text = clipboard.readText() || '';
    } catch (_) {
      return null;
    }
    if (kind === 'text' && !text.trim()) return null;
    const sig = kind === 'text' ? 't:' + crypto.createHash('sha1').update(text).digest('hex') : 'i:' + (image ? image.getSize().width + 'x' + image.getSize().height + ':' + image.toPNG().length : '');
    if (sig === this.lastKey) return null;
    this.lastKey = sig;

    // 与最新一条重复就不重复记录
    const head = this.items[0];
    if (head && head.sig === sig) return null;

    const id = 'C' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
    const row = { id, sig, kind, text: kind === 'text' ? text.slice(0, MAX_TEXT) : '', at: Date.now(), thumb: '' };

    if (kind === 'image') {
      try {
        const png = image.toPNG();
        const file = path.join(this.imgDir, id + '.png');
        fs.writeFileSync(file, png);
        row.file = file;
        row.width = image.getSize().width;
        row.height = image.getSize().height;
        // 缩略图给列表用，避免每条都读原图
        const thumb = image.resize({ width: 320 });
        row.thumb = 'data:image/png;base64,' + thumb.toPNG().toString('base64');
      } catch (_) {}
    }

    this.items.unshift(row);
    this.trim();
    this.save();
    return row;
  }

  trim() {
    const drop = this.items.splice(MAX_ITEMS);
    drop.forEach((x) => {
      if (x.file) {
        try {
          // 只删自己的图片目录，防止 clipboard.json 被改写后指向任意文件
          const root = path.resolve(this.imgDir) + path.sep;
          const target = path.resolve(x.file);
          if (target.startsWith(root)) fs.unlinkSync(target);
        } catch (_) {}
      }
    });
  }

  /** 隐私保留期：超过 N 天的条目（含图片）一起清掉 */
  trimByAge() {
    const days = Number(this.retentionDays) || 0;
    if (days <= 0) return { removed: 0 };
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    const old = this.items.filter((x) => Number(x.at || 0) < cutoff);
    if (!old.length) return { removed: 0 };
    const keep = this.items.filter((x) => Number(x.at || 0) >= cutoff);
    old.forEach((x) => {
      if (x.file) {
        try {
          // 只删自己的图片目录，防止 clipboard.json 被改写后指向任意文件
          const root = path.resolve(this.imgDir) + path.sep;
          const target = path.resolve(x.file);
          if (target.startsWith(root)) fs.unlinkSync(target);
        } catch (_) {}
      }
    });
    this.items = keep;
    this.save();
    return { removed: old.length };
  }

  setRetention(days) {
    this.retentionDays = Math.max(1, Math.min(90, Number(days) || 7));
    this.trimByAge();
    return this.retentionDays;
  }

  isPaused() {
    return Date.now() < this.pausedUntil;
  }

  status() {
    const until = this.pausedUntil || 0;
    return {
      watching: !!this.timer && !this.isPaused(),
      paused: this.isPaused(),
      pausedUntil: this.isPaused() ? until : 0,
      retentionDays: this.retentionDays,
      count: this.items.length,
    };
  }

  pause(minutes = 15) {
    const m = Math.max(1, Math.min(24 * 60, Number(minutes) || 15));
    this.pausedUntil = Date.now() + m * 60 * 1000;
    return this.status();
  }

  resume() {
    this.pausedUntil = 0;
    return this.status();
  }

  async copy(id) {
    const row = this.items.find((x) => x.id === id);
    if (!row) return { ok: false, error: '条目不存在' };
    try {
      if (row.kind === 'image' && row.file && fs.existsSync(row.file)) {
        const r = await clipImg.writeImageBuffer(fs.readFileSync(row.file));
        if (!r.ok) return { ok: false, error: r.error || '写入剪贴板失败' };
      } else {
        clipboard.writeText(row.text || '');
      }
      // 写回剪贴板后不要把这条再记一遍
      this.lastKey = row.sig;
      return { ok: true, kind: row.kind };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  remove(ids) {
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    const keep = [];
    this.items.forEach((x) => {
      if (set.has(x.id)) {
        if (x.file) {
          try {
            fs.unlinkSync(x.file);
          } catch (_) {}
        }
      } else {
        keep.push(x);
      }
    });
    const removed = this.items.length - keep.length;
    this.items = keep;
    this.save();
    return { removed };
  }

  clear() {
    const n = this.items.length;
    this.items.forEach((x) => {
      if (x.file) {
        try {
          // 只删自己的图片目录，防止 clipboard.json 被改写后指向任意文件
          const root = path.resolve(this.imgDir) + path.sep;
          const target = path.resolve(x.file);
          if (target.startsWith(root)) fs.unlinkSync(target);
        } catch (_) {}
      }
    });
    this.items = [];
    this.save();
    return { removed: n };
  }

  startWatch(intervalMs = 900) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // 上一轮还没跑完就跳过，避免图片读一半被打断
      if (this.busy) return;
      this.busy = true;
      Promise.resolve(this.poll()).catch(() => {}).then(() => {
        this.busy = false;
      });
    }, intervalMs);
  }

  stopWatch() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { ClipStore, MAX_ITEMS };
