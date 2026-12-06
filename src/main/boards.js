'use strict';
/**
 * 桌面格子（DeskBox 思路）：
 * - 只做「入口」，不移动、不复制、不改名任何文件，所有条目都指向磁盘上的原始路径。
 * - 两类格子：
 *   dir  目录格子：绑定一个真实目录，实时读取里面的内容（映射，不是收纳）
 *   pin  收藏格子：手动把零散文件/文件夹引用进来，原件留在原处
 * - 布局、颜色、折叠状态都存在配置里，删掉 DeskFlow 也不影响文件。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { shell, app, nativeImage } = require('electron');

const MAX_ENTRIES = 300;
const SKIP = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);

function safeStat(p) {
  try {
    const st = fs.statSync(p);
    return { isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs };
  } catch (_) {
    return null;
  }
}

function baseName(p) {
  return path.basename(p);
}

class Boards {
  constructor({ store }) {
    this.store = store;
    this._iconCache = new Map();
    this._iconPending = new Map();
  }

  all() {
    const cfg = this.store.getConfig();
    return Array.isArray(cfg.boards) ? cfg.boards : [];
  }

  save(list) {
    this.store.setConfig({ boards: list });
  }

  get(id) {
    return this.all().find((b) => b.id === id) || null;
  }

  /** 目录格子的实时内容（只读，绝不改动磁盘） */
  readDir(dir) {
    let dirents = [];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return { ok: false, error: e.code === 'ENOENT' ? '目录不存在或已移动' : String(e.message || e), entries: [] };
    }
    const entries = [];
    for (const d of dirents) {
      if (d.name.startsWith('.') || SKIP.has(d.name.toLowerCase())) continue;
      const full = path.join(dir, d.name);
      const st = safeStat(full);
      entries.push({
        path: full,
        name: d.name,
        isDir: d.isDirectory(),
        size: st ? st.size : 0,
        mtime: st ? st.mtime : 0,
        missing: !st,
      });
      if (entries.length >= MAX_ENTRIES) break;
    }
    entries.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
    return { ok: true, entries };
  }

  /** 收藏格子的引用列表：找不到的文件保留条目并标记 missing，不静默删除 */
  readRefs(items) {
    return (items || []).map((p) => {
      const st = safeStat(p);
      return {
        path: p,
        name: baseName(p) || p,
        isDir: st ? st.isDir : false,
        size: st ? st.size : 0,
        mtime: st ? st.mtime : 0,
        missing: !st,
      };
    });
  }

  entries(board) {
    if (!board) return { ok: false, error: '格子不存在', entries: [] };
    if (board.kind === 'dir') {
      const r = this.readDir(board.path);
      return Object.assign(r, { boardPath: board.path });
    }
    return { ok: true, entries: this.readRefs(board.items) };
  }

  create({ name, kind, dir }) {
    const list = this.all();
    const id = 'B' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const board = {
      id,
      name: (name || '').trim() || (dir ? path.basename(dir) : '新格子'),
      kind: kind === 'pin' ? 'pin' : 'dir',
      path: kind === 'pin' ? '' : dir || '',
      items: [],
      color: ['blue', 'violet', 'cyan', 'green', 'pink', 'amber'][list.length % 6],
      collapsed: false,
      order: list.length,
      createdAt: Date.now(),
    };
    if (board.kind === 'dir' && !board.path) return { ok: false, error: '目录格子需要一个目录' };
    if (board.kind === 'dir') {
      const st = safeStat(board.path);
      if (!st || !st.isDir) return { ok: false, error: '这个目录不可用' };
    }
    list.push(board);
    this.save(list);
    return { ok: true, board };
  }

  update(id, patch) {
    const list = this.all();
    const b = list.find((x) => x.id === id);
    if (!b) return { ok: false, error: '格子不存在' };
    const allow = ['name', 'color', 'collapsed', 'order', 'path'];
    for (const k of allow) {
      if (k in patch && patch[k] !== undefined) b[k] = patch[k];
    }
    if (b.kind === 'dir' && 'path' in patch && patch.path) {
      const st = safeStat(patch.path);
      if (!st || !st.isDir) return { ok: false, error: '目录不可用' };
    }
    this.save(list);
    return { ok: true, board: b };
  }

  remove(id) {
    const list = this.all();
    const next = list.filter((b) => b.id !== id);
    if (next.length === list.length) return { ok: false, error: '格子不存在' };
    this.save(next.map((b, i) => Object.assign(b, { order: i })));
    return { ok: true };
  }

  reorder(ids) {
    const list = this.all();
    const map = new Map(list.map((b) => [b.id, b]));
    const next = [];
    (ids || []).forEach((id) => {
      const b = map.get(id);
      if (b) {
        next.push(b);
        map.delete(id);
      }
    });
    map.forEach((b) => next.push(b));
    this.save(next.map((b, i) => Object.assign(b, { order: i })));
    return { ok: true };
  }

  addItems(id, paths) {
    const list = this.all();
    const b = list.find((x) => x.id === id);
    if (!b) return { ok: false, error: '格子不存在' };
    if (b.kind !== 'pin') return { ok: false, error: '目录格子会实时显示目录内容，拖进来的文件不会移动；要固定零散文件请新建收藏格子' };
    b.items = Array.isArray(b.items) ? b.items : [];
    let added = 0;
    (paths || []).forEach((p) => {
      if (typeof p !== 'string' || !p.trim()) return;
      if (b.items.includes(p)) return;
      b.items.push(p);
      added += 1;
    });
    this.save(list);
    return { ok: true, added, board: b };
  }

  removeItem(id, p) {
    const list = this.all();
    const b = list.find((x) => x.id === id);
    if (!b) return { ok: false, error: '格子不存在' };
    b.items = (b.items || []).filter((x) => x !== p);
    this.save(list);
    return { ok: true, board: b };
  }

  /**
   * @deprecated 1.14.1 起桌面整理改走 index.js 的 runDesktopOrganize（真移动 + 可撤销）。
   * 这里保留旧 IPC 兼容：只建引用格子、不移动文件，不要在新 UI 使用。
   */
  autoGroupDesktop() {
    const groups = [
      { key: 'doc', name: '桌面 · 文档', exts: ['.doc', '.docx', '.pdf', '.txt', '.md', '.xls', '.xlsx', '.ppt', '.pptx', '.csv'], color: 'blue' },
      { key: 'img', name: '桌面 · 图片', exts: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.psd'], color: 'violet' },
      { key: 'zip', name: '桌面 · 压缩包', exts: ['.zip', '.7z', '.rar', '.tar', '.gz'], color: 'amber' },
      { key: 'setup', name: '桌面 · 安装包', exts: ['.exe', '.msi', '.appx', '.msix'], color: 'pink' },
      { key: 'media', name: '桌面 · 音视频', exts: ['.mp4', '.mov', '.mkv', '.avi', '.mp3', '.wav', '.flac'], color: 'cyan' },
    ];
    let desktop = '';
    try {
      desktop = app.getPath('desktop');
    } catch (_) {}
    if (!desktop) return { ok: false, error: '取不到桌面目录' };
    const r = this.readDir(desktop);
    if (!r.ok) return { ok: false, error: r.error };
    const files = r.entries.filter((e) => !e.isDir && !e.missing);
    if (!files.length) return { ok: false, error: '桌面上没有可整理的文件' };

    const list = this.all();
    let made = 0;
    let linked = 0;
    groups.forEach((g, gi) => {
      const hit = files.filter((f) => g.exts.includes(path.extname(f.name).toLowerCase()));
      if (!hit.length) return;
      let board = list.find((b) => b.kind === 'pin' && b.name === g.name);
      if (!board) {
        board = {
          id: 'B' + crypto.randomBytes(4).toString('hex').toUpperCase(),
          name: g.name,
          kind: 'pin',
          path: '',
          items: [],
          color: g.color,
          collapsed: false,
          order: list.length + gi,
          createdAt: Date.now(),
        };
        list.push(board);
        made += 1;
      }
      board.items = board.items || [];
      hit.forEach((f) => {
        if (!board.items.includes(f.path)) {
          board.items.push(f.path);
          linked += 1;
        }
      });
    });
    this.save(list);
    return { ok: true, boards: made, linked, total: files.length };
  }

  /** 桌面目录的映射格子：一键把桌面「收进」一个格子，但文件一个都不动 */
  desktopBoard() {
    let desktop = '';
    try {
      desktop = app.getPath('desktop');
    } catch (_) {}
    if (!desktop) return { ok: false, error: '取不到桌面目录' };
    const exist = this.all().find((b) => b.kind === 'dir' && path.resolve(b.path) === path.resolve(desktop));
    if (exist) return { ok: true, board: exist, existed: true };
    const r = this.create({ name: '桌面', kind: 'dir', dir: desktop });
    return r.existed ? r : Object.assign(r, { existed: false });
  }

  async open(p) {
    if (!p) return { ok: false, error: '路径为空' };
    const err = await shell.openPath(p);
    if (err) return { ok: false, error: err };
    return { ok: true };
  }

  reveal(p) {
    if (!p) return { ok: false, error: '路径为空' };
    shell.showItemInFolder(p);
    return { ok: true };
  }

  /** 图标按「目录 / 扩展名」缓存；同一 key 的并发请求复用同一个 Promise，避免重复抽图标 */
  icon(p, isDir) {
    const key = isDir ? 'dir:' : 'ext:' + (path.extname(p || '').toLowerCase() || 'none');
    if (this._iconCache.has(key)) return Promise.resolve(this._iconCache.get(key));
    if (this._iconPending.has(key)) return this._iconPending.get(key);
    const job = (async () => {
      let url = '';
      try {
        const img = await app.getFileIcon(p, { size: 'normal' });
        if (img && !img.isEmpty()) url = img.toDataURL();
      } catch (_) {
        url = '';
      }
      if (!url) {
        try {
          const fallback = isDir ? path.join(__dirname, '..', '..', 'build', 'icon.png') : '';
          if (fallback && fs.existsSync(fallback)) {
            const img = nativeImage.createFromPath(fallback);
            if (!img.isEmpty()) url = img.toDataURL();
          }
        } catch (_) {}
      }
      if (this._iconCache.size > 400) this._iconCache.clear();
      this._iconCache.set(key, url);
      this._iconPending.delete(key);
      return url;
    })();
    this._iconPending.set(key, job);
    return job;
  }

  /** 图标抽取走系统 Shell，并发太高会拖慢资源管理器：限 4 路 */
  async iconsFor(entries) {
    const list = (entries || []).slice(0, 80);
    const keyOf = (e) => (e.isDir ? 'dir:' : 'ext:' + (path.extname(e.path || '').toLowerCase() || 'none'));
    const uniq = new Map();
    for (const e of list) if (!uniq.has(keyOf(e))) uniq.set(keyOf(e), e);
    const keys = [...uniq.keys()];
    const out = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < keys.length) {
        const key = keys[cursor];
        cursor += 1;
        const e = uniq.get(key);
        out.set(key, await this.icon(e.path, e.isDir));
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, keys.length) }, worker));
    return list.map((e) => ({ path: e.path, icon: out.get(keyOf(e)) || '' }));
  }
}

module.exports = { Boards };
