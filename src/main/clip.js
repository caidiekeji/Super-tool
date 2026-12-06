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
    this.thumbDir = path.join(dir, 'clipboard-thumbs');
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
      fs.mkdirSync(this.thumbDir, { recursive: true });
      if (fs.existsSync(this.file)) {
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (Array.isArray(data.items)) this.items = data.items.filter((x) => x && x.id);
      }
      this.migrateInlineThumbs();
    } catch (_) {
      this.items = [];
    }
  }

  /** 旧版本的缩略图是 base64 内联在 clipboard.json 里（100 条能到几百 KB）：迁移成文件，顺便瘦身 */
  migrateInlineThumbs() {
    let changed = 0;
    for (const it of this.items) {
      if (it.thumbFile || typeof it.thumb !== 'string' || !it.thumb.startsWith('data:image/')) continue;
      try {
        const b64 = it.thumb.slice(it.thumb.indexOf(',') + 1);
        const file = path.join(this.thumbDir, it.id + '.png');
        fs.writeFileSync(file, Buffer.from(b64, 'base64'));
        it.thumbFile = file;
        it.thumb = '';
        changed += 1;
      } catch (_) {}
    }
    if (changed) this.save();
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

    let snap = null;
    try {
      snap = await clipImg.readSnapshot();
    } catch (_) {
      return null;
    }
    if (!snap) return null;

    const kind = snap.kind === 'image' ? 'image' : 'text';
    const text = kind === 'text' ? String(snap.text || '') : '';
    if (kind === 'text' && !text.trim()) return null;

    const png = kind === 'image' ? snap.buffer : null;
    if (kind === 'image' && (!png || !png.length)) return null;

    // 签名只看原始字节，不再为了算长度把 4K 图重新编码一遍（原来每 900ms 一次 toPNG）
    const sig =
      kind === 'text'
        ? 't:' + crypto.createHash('sha1').update(text).digest('hex')
        : 'i:' + crypto.createHash('sha1').update(png).digest('hex');
    if (sig === this.lastKey) return null;
    this.lastKey = sig;

    // 与最新一条重复就不重复记录
    const head = this.items[0];
    if (head && head.sig === sig) return null;

    const id = 'C' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
    const row = { id, sig, kind, text: kind === 'text' ? text.slice(0, MAX_TEXT) : '', at: Date.now(), thumb: '' };

    if (kind === 'image') {
      try {
        const file = path.join(this.imgDir, id + '.png');
        fs.writeFileSync(file, png); // 剪贴板里本来就是 PNG 字节，直接落盘
        row.file = file;
        // 只有"确实是新图"时才解码一次，用于取尺寸和生成缩略图
        const image = nativeImage.createFromBuffer(png);
        if (image && !image.isEmpty()) {
          const size = image.getSize();
          row.width = size.width;
          row.height = size.height;
          const thumbFile = path.join(this.thumbDir, id + '.png');
          fs.writeFileSync(thumbFile, image.resize({ width: 320 }).toPNG());
          row.thumbFile = thumbFile; // 列表按需加载，不再把 base64 塞进 IPC
        }
      } catch (_) {}
    }

    this.items.unshift(row);
    this.trim();
    this.save();
    return row;
  }

  /** 删条目自带的图片与缩略图；只认自己目录下的路径，防止 clipboard.json 被改写后指向任意文件 */
  _dropFiles(row) {
    if (!row) return;
    for (const f of [row.file, row.thumbFile]) {
      if (!f) continue;
      try {
        const root = path.resolve(this.imgDir).toLowerCase() + path.sep;
        const rootThumb = path.resolve(this.thumbDir).toLowerCase() + path.sep;
        const target = path.resolve(f).toLowerCase();
        if (target.startsWith(root) || target.startsWith(rootThumb)) fs.unlinkSync(f);
      } catch (_) {}
    }
  }

  trim() {
    const drop = this.items.splice(MAX_ITEMS);
    drop.forEach((x) => this._dropFiles(x));
  }

  /** 隐私保留期：超过 N 天的条目（含图片）一起清掉 */
  trimByAge() {
    const days = Number(this.retentionDays) || 0;
    if (days <= 0) return { removed: 0 };
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    const old = this.items.filter((x) => Number(x.at || 0) < cutoff);
    if (!old.length) return { removed: 0 };
    const keep = this.items.filter((x) => Number(x.at || 0) >= cutoff);
    old.forEach((x) => this._dropFiles(x));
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
        this._dropFiles(x);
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
    this.items.forEach((x) => this._dropFiles(x));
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
