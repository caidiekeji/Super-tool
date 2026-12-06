'use strict';
/**
 * 持久化层：JSON 文档存储，表结构与 PRD §2.2 SQLite DDL 一一对应，
 * 便于后续无痛迁移到 SQLite + FTS5（字段名、约束语义保持一致）。
 *
 * batches      -> operation_batches
 * operations   -> operations
 * files        -> files
 * categories   -> virtual_categories
 * members      -> virtual_members
 * shots        -> shots/{id}/manifest.json 的镜像索引
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const SCHEMA_VERSION = 1;

function nowMs() {
  return Date.now();
}

function emptyData() {
  return {
    schema_version: SCHEMA_VERSION,
    seq: { file: 0, operation: 0, category: 0 },
    config: {
      rootDir: '',
      mode: 'move',
      theme: 'dark',
      hotkey: 'Alt+A',
      hotkeys: { capture: 'Alt+A', pin: 'Alt+W', stopRec: 'Alt+R' },
      ocrIndexByDefault: true,
      shotAfterAction: 'done',
      closeToTray: true,
      recFps: 30,
      recMic: false,
      recSysAudio: false,
      recFollow: false,
      recCursorHi: true,
      recCursorStyle: 'ring',
      ffmpegPath: '',
      lastCategoryId: null,
      onboarded: false,
      checkUpdates: true,
      updateSkippedVersion: '',
      clipWatch: true,
      clipRetentionDays: 7,
    },
    batches: [],
    operations: [],
    files: [],
    categories: [],
    members: [],
    shots: [],
    recordings: [],
  };
}

/**
 * 中文 OCR 文本占了绝大多数，而它们没有大写字母：这时 toLowerCase() 会白白复制一整份字符串。
 * 只有真的含 A-Z 才生成小写副本，否则直接复用原串（省掉约一半索引内存）。
 */
function lowerIfNeeded(text) {
  return /[A-Z]/.test(text) ? text.toLowerCase() : text;
}

/* 历史保留上限：批次列表只展示最近 30 条，存储留 40 条即可；
   操作行每条约 200B，且每次整理/回撤都新增，不设上限就是缓慢泄漏。 */
const HISTORY_MAX_BATCHES = 40;
const HISTORY_MAX_OPS = 5000;

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = emptyData();
    this._timer = null;
    this._dirty = false;
    this._flushing = null;
    // 内存索引：路径/ID 查找由 O(F) 降为 O(1)，搜索用小写文本与分类映射避免每次查询重算
    this._byPath = new Map();
    this._byId = new Map();
    this._lower = new Map();
    this._membersByCat = null;
    this._catsByFile = null;
    this.load();
  }

  /** 从 data 重建全部内存索引（启动、批量导入后调用） */
  rebuildIndexes() {
    this._byPath.clear();
    this._byId.clear();
    this._lower.clear();
    for (const f of this.data.files) {
      if (!f || f.id == null) continue;
      this._byId.set(f.id, f);
      if (f.path) this._byPath.set(String(f.path).toLowerCase(), f);
      if (f.ocr_text) this._lower.set(f.id, lowerIfNeeded(String(f.ocr_text)));
    }
    this._membersByCat = null;
    this._catsByFile = null;
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        this.data = Object.assign(emptyData(), parsed);
        this.data.seq = Object.assign({ file: 0, operation: 0, category: 0 }, parsed.seq || {});
        this.data.config = Object.assign(emptyData().config, parsed.config || {});
      }
    } catch (e) {
      // 数据文件损坏时保留备份，避免静默丢数据
      try {
        const bak = this.filePath + '.corrupt-' + nowMs();
        fs.copyFileSync(this.filePath, bak);
      } catch (_) {}
      this.data = emptyData();
    }
    this.rebuildIndexes();
    this.pruneHistory();
  }

  scheduleSave() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 120);
  }

  /**
   * 异步落盘：写入在 libuv 线程池完成，主进程不再被整库写阻塞。
   * 串行 + 合并：写盘期间新产生的改动会让循环再写一轮，不会丢；重复调用直接复用同一个 Promise。
   */
  flush() {
    if (this._flushing) return this._flushing;
    if (!this._dirty) return Promise.resolve();
    this._flushing = (async () => {
      try {
        while (this._dirty) {
          this._dirty = false;
          const snapshot = JSON.stringify(this.data);
          await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
          const tmp = this.filePath + '.tmp';
          await fsp.writeFile(tmp, snapshot, 'utf8');
          await fsp.rename(tmp, this.filePath);
        }
      } catch (_) {
        this._dirty = true;
      } finally {
        this._flushing = null;
      }
    })();
    return this._flushing;
  }

  /** 同步落盘：只用于退出/崩溃前这类"必须写完再走"的场景；即便有一轮异步写没结束也照写 */
  flushSync() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, this.filePath);
      this._dirty = false;
    } catch (_) {}
  }


  /* ---------------- config ---------------- */
  getConfig() {
    return Object.assign({}, this.data.config);
  }

  setConfig(patch) {
    this.data.config = Object.assign(this.data.config, patch || {});
    this.scheduleSave();
    return this.data.config;
  }

  /* ---------------- files ---------------- */
  nextFileId() {
    this.data.seq.file += 1;
    return this.data.seq.file;
  }

  findFileByPath(p) {
    if (p == null) return null;
    return this._byPath.get(String(p).toLowerCase()) || null;
  }

  getFileById(id) {
    return this._byId.get(id) || null;
  }

  _setLower(row) {
    if (row && row.id != null && row.ocr_text) this._lower.set(row.id, lowerIfNeeded(String(row.ocr_text)));
    else if (row && row.id != null) this._lower.delete(row.id);
  }

  upsertFile(info) {
    let row = this.findFileByPath(info.path);
    if (!row) {
      row = { id: this.nextFileId(), ocr_text: '', source_type: 'normal', source_ref: null, blake3: null };
      this.data.files.push(row);
      this._byId.set(row.id, row);
    } else if (row.path && String(row.path).toLowerCase() !== String(info.path).toLowerCase()) {
      this._byPath.delete(String(row.path).toLowerCase());
    }
    Object.assign(row, info, { id: row.id });
    if (row.path) this._byPath.set(String(row.path).toLowerCase(), row);
    if (Object.prototype.hasOwnProperty.call(info, 'ocr_text')) this._setLower(row);
    this.scheduleSave();
    return row;
  }

  /** 批量导入：给扫描/索引这类万级写入用，只触发一次保存 */
  upsertFiles(list) {
    const rows = [];
    for (const info of list || []) {
      if (!info || !info.path) continue;
      rows.push(this.upsertFile(info));
    }
    return rows;
  }

  updateFilePath(fileId, newPath) {
    const row = this.getFileById(fileId);
    if (!row) return null;
    if (row.path) this._byPath.delete(String(row.path).toLowerCase());
    row.path = newPath;
    row.name = path.basename(newPath);
    row.ext = path.extname(newPath).replace(/^\./, '').toLowerCase();
    this._byPath.set(String(newPath).toLowerCase(), row);
    this.scheduleSave();
    return row;
  }

  removeFile(fileId) {
    const row = this._byId.get(fileId);
    this.data.files = this.data.files.filter((f) => f.id !== fileId);
    this.data.members = this.data.members.filter((m) => m.file_id !== fileId);
    if (row) {
      this._byId.delete(fileId);
      if (row.path) this._byPath.delete(String(row.path).toLowerCase());
      this._lower.delete(fileId);
    }
    this._membersByCat = null;
    this._catsByFile = null;
    this.scheduleSave();
  }

  /** 清理某个根目录下"已不存在"的索引行，避免索引只增不减把搜索拖慢 */
  pruneMissingUnder(rootDir, seenPaths) {
    let root = path.resolve(String(rootDir || ''));
    if (!root.endsWith(path.sep)) root += path.sep;
    const seen = seenPaths instanceof Set ? seenPaths : new Set(seenPaths || []);
    const rootLower = root.toLowerCase();
    const before = this.data.files.length;
    const keep = [];
    let removed = 0;
    for (const f of this.data.files) {
      const p = String(f.path || '');
      const underRoot = p.toLowerCase().startsWith(rootLower) && f.source_type === 'normal';
      // 只删"磁盘上确实没了"的：深度 0 扫描不会列出子目录文件，不能一概清掉
      if (underRoot && !seen.has(p.toLowerCase()) && !fs.existsSync(p)) {
        removed += 1;
        continue;
      }
      keep.push(f);
    }
    if (removed > 0) {
      this.data.files = keep;
      this.rebuildIndexes();
      this.scheduleSave();
    }
    return { removed, scanned: before };
  }

  setOcrText(fileId, text) {
    const row = this.getFileById(fileId);
    if (!row) return;
    row.ocr_text = text || '';
    this._setLower(row);
    this.scheduleSave();
  }

  /** 供搜索使用：OCR 小写文本在写入时就缓存好，查询期不再对每条文本做 toLowerCase */
  lowerOcrOf(file) {
    if (!file || file.id == null) return '';
    const cached = this._lower.get(file.id);
    if (cached !== undefined) return cached;
    if (!file.ocr_text) return '';
    const v = lowerIfNeeded(String(file.ocr_text));
    this._lower.set(file.id, v);
    return v;
  }

  /* ---------------- batches / operations ---------------- */
  /**
   * 历史裁剪：只保留最近 HISTORY_MAX_BATCHES 个批次及其操作行，并删掉对应 journals 文
   * 件。必须保留 lastOrganizeBatch 指向的批次——「撤销上一次整理」还要用它。
   */
  pruneHistory({ keepBatchId } = {}) {
    const batches = this.data.batches;
    if (!batches.length && !this.data.operations.length) return { batches: 0, ops: 0 };

    const keepBatches = [];
    const keptIds = new Set();
    for (const b of batches) {
      if (keepBatches.length < HISTORY_MAX_BATCHES || (keepBatchId && b.id === keepBatchId)) {
        keepBatches.push(b);
        keptIds.add(b.id);
      }
    }
    const dropped = batches.filter((b) => !keptIds.has(b.id));

    let ops = this.data.operations;
    if (dropped.length || ops.length > HISTORY_MAX_OPS) {
      const keptOps = ops.filter((o) => keptIds.has(o.batch_id));
      // 安全网：即便批次数没超，操作行也不无限增长（取最新的 HISTORY_MAX_OPS 条）
      ops = keptOps.length > HISTORY_MAX_OPS ? keptOps.slice(-HISTORY_MAX_OPS) : keptOps;
    }

    const changedBatches = dropped.length;
    const changedOps = this.data.operations.length - ops.length;
    if (!changedBatches && !changedOps) return { batches: 0, ops: 0 };

    this.data.batches = keepBatches;
    this.data.operations = ops;
    this.scheduleSave();

    if (changedBatches) {
      // 只删本应用 journals 目录下的文件，且文件 id 必须来自被裁掉的批次
      const dir = path.resolve(path.dirname(this.filePath), 'journals') + path.sep;
      for (const b of dropped) {
        try {
          const f = path.resolve(dir, `${b.id}.json`);
          if (f.startsWith(dir) && fs.existsSync(f)) fs.unlinkSync(f);
        } catch (_) {}
      }
    }
    return { batches: changedBatches, ops: changedOps };
  }

  createBatch({ mode, ruleSnapshot }) {
    const id = 'B' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
    const batch = {
      id,
      created_at: nowMs(),
      mode,
      status: 'draft',
      rule_snapshot: JSON.stringify(ruleSnapshot || {}),
      summary: null,
    };
    this.data.batches.unshift(batch);
    this.pruneHistory({ keepBatchId: this.data.config.lastOrganizeBatch });
    this.scheduleSave();
    return batch;
  }

  getBatch(id) {
    return this.data.batches.find((b) => b.id === id) || null;
  }

  updateBatch(id, patch) {
    const b = this.getBatch(id);
    if (!b) return null;
    Object.assign(b, patch);
    this.scheduleSave();
    return b;
  }

  addOperation(op) {
    this.data.seq.operation += 1;
    const row = Object.assign(
      {
        id: this.data.seq.operation,
        batch_id: op.batch_id,
        src_path: op.src_path,
        dst_path: op.dst_path || null,
        op_type: op.op_type,
        file_hash: op.file_hash || null,
        status: 'pending',
        error: null,
      },
      op,
      { id: this.data.seq.operation }
    );
    this.data.operations.push(row);
    this.scheduleSave();
    return row;
  }

  updateOperation(id, patch) {
    const op = this.data.operations.find((o) => o.id === id);
    if (!op) return null;
    Object.assign(op, patch);
    this.scheduleSave();
    return op;
  }

  opsOfBatch(batchId) {
    return this.data.operations.filter((o) => o.batch_id === batchId);
  }

  listBatches(limit = 30) {
    return this.data.batches.slice(0, limit);
  }

  /* ---------------- categories / members ---------------- */
  createCategory(name, parentId = null) {
    this.data.seq.category += 1;
    const row = { id: this.data.seq.category, name, parent_id: parentId || null };
    this.data.categories.push(row);
    this._membersByCat = null;
    this._catsByFile = null;
    this.scheduleSave();
    return row;
  }

  listCategories() {
    return this.data.categories.slice();
  }

  getCategory(id) {
    return this.data.categories.find((c) => c.id === id) || null;
  }

  categoryPath(id) {
    const parts = [];
    let cur = this.getCategory(id);
    let guard = 0;
    while (cur && guard < 20) {
      parts.unshift(cur.name);
      cur = cur.parent_id ? this.getCategory(cur.parent_id) : null;
      guard += 1;
    }
    return parts;
  }

  addMember(categoryId, fileId) {
    if (this.data.members.some((m) => m.category_id === categoryId && m.file_id === fileId)) return false;
    this.data.members.push({ category_id: categoryId, file_id: fileId });
    this._membersByCat = null;
    this._catsByFile = null;
    this.scheduleSave();
    return true;
  }

  removeMember(categoryId, fileId) {
    const before = this.data.members.length;
    this.data.members = this.data.members.filter((m) => !(m.category_id === categoryId && m.file_id === fileId));
    this._membersByCat = null;
    this._catsByFile = null;
    this.scheduleSave();
    return this.data.members.length !== before;
  }

  /** 成员关系倒排：一次构建，读写走 O(1)，成员/分类变更时失效 */
  _buildRelationIndexes() {
    if (this._membersByCat && this._catsByFile) return;
    const byCat = new Map();
    const byFile = new Map();
    const catById = new Map(this.data.categories.map((c) => [c.id, c]));
    for (const m of this.data.members) {
      if (!byCat.has(m.category_id)) byCat.set(m.category_id, []);
      byCat.get(m.category_id).push(m.file_id);
      const cat = catById.get(m.category_id);
      if (!cat) continue;
      if (!byFile.has(m.file_id)) byFile.set(m.file_id, []);
      byFile.get(m.file_id).push(cat);
    }
    this._membersByCat = byCat;
    this._catsByFile = byFile;
  }

  membersOf(categoryId) {
    this._buildRelationIndexes();
    const ids = this._membersByCat.get(categoryId) || [];
    const out = [];
    for (const id of ids) {
      const row = this.getFileById(id);
      if (row) out.push(row);
    }
    return out;
  }

  categoriesOfFile(fileId) {
    this._buildRelationIndexes();
    return this._catsByFile.get(fileId) || [];
  }

  snapshotMembers() {
    return this.data.members.map((m) => ({ category_id: m.category_id, file_id: m.file_id }));
  }

  restoreMembers(snapshot) {
    if (!Array.isArray(snapshot)) return;
    this.data.members = snapshot.map((m) => ({ category_id: m.category_id, file_id: m.file_id }));
    this._membersByCat = null;
    this._catsByFile = null;
    this.scheduleSave();
  }

  /* ---------------- shots ---------------- */
  addShot(shot) {
    this.data.shots.unshift(shot);
    this.scheduleSave();
    return shot;
  }

  updateShot(id, patch) {
    const s = this.data.shots.find((x) => x.id === id);
    if (!s) return null;
    Object.assign(s, patch);
    this.scheduleSave();
    return s;
  }

  getShot(id) {
    return this.data.shots.find((x) => x.id === id) || null;
  }

  listShots({ limit = 200, source, query } = {}) {
    let list = this.data.shots;
    if (source) list = list.filter((s) => s.source === source);
    const q = String(query || '').trim().toLowerCase();
    if (!q) return list.slice(0, limit);

    // 截图本身没有文本字段，能搜的是它挂到文件索引上的 OCR 结果。
    // 一次建好 id → 文本的映射，避免每条截图都在 files 数组里线性找一遍。
    const textById = new Map();
    for (const f of this.data.files) {
      const t = (this._lower && this._lower.get(f.id)) || f.ocr_text || '';
      if (!t) continue;
      textById.set(f.id, String(t).toLowerCase());
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const hit = [];
    for (const s of list) {
      const body = (s.file_id && textById.get(s.file_id)) || '';
      const meta = ((s.name || '') + ' ' + (s.path || '') + ' ' + (s.source || '')).toLowerCase();
      let ok = true;
      for (const t of tokens) {
        if (body.indexOf(t) < 0 && meta.indexOf(t) < 0) { ok = false; break; }
      }
      if (ok) hit.push(s);
      if (hit.length >= limit) break;
    }
    return hit;
  }

  /* ---------------- recordings ---------------- */
  addRecording(rec) {
    this.data.recordings.unshift(rec);
    this.scheduleSave();
    return rec;
  }

  listRecordings({ limit = 100 } = {}) {
    return this.data.recordings.slice(0, limit);
  }

  getRecording(id) {
    return this.data.recordings.find((r) => r.id === id) || null;
  }

  updateRecording(id, patch) {
    const r = this.getRecording(id);
    if (!r) return null;
    Object.assign(r, patch);
    this.scheduleSave();
    return r;
  }

  removeRecording(id) {
    const before = this.data.recordings.length;
    this.data.recordings = this.data.recordings.filter((r) => r.id !== id);
    this.scheduleSave();
    return this.data.recordings.length !== before;
  }

  stats() {
    return {
      files: this.data.files.length,
      shots: this.data.shots.length,
      batches: this.data.batches.length,
      categories: this.data.categories.length,
      ocrIndexed: this.data.files.filter((f) => f.ocr_text).length,
    };
  }
}

module.exports = { Store, nowMs };
