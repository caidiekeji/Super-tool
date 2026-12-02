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

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = emptyData();
    this._timer = null;
    this._dirty = false;
    this.load();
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
  }

  scheduleSave() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 120);
  }

  flush() {
    if (!this._dirty) return;
    this._dirty = false;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
    fs.renameSync(tmp, this.filePath);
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
    return this.data.files.find((f) => f.path.toLowerCase() === String(p).toLowerCase()) || null;
  }

  getFileById(id) {
    return this.data.files.find((f) => f.id === id) || null;
  }

  upsertFile(info) {
    let row = this.findFileByPath(info.path);
    if (!row) {
      row = { id: this.nextFileId(), ocr_text: '', source_type: 'normal', source_ref: null, blake3: null };
      this.data.files.push(row);
    }
    Object.assign(row, info, { id: row.id });
    this.scheduleSave();
    return row;
  }

  updateFilePath(fileId, newPath) {
    const row = this.getFileById(fileId);
    if (!row) return null;
    row.path = newPath;
    row.name = path.basename(newPath);
    row.ext = path.extname(newPath).replace(/^\./, '').toLowerCase();
    this.scheduleSave();
    return row;
  }

  removeFile(fileId) {
    this.data.files = this.data.files.filter((f) => f.id !== fileId);
    this.data.members = this.data.members.filter((m) => m.file_id !== fileId);
    this.scheduleSave();
  }

  setOcrText(fileId, text) {
    const row = this.getFileById(fileId);
    if (!row) return;
    row.ocr_text = text || '';
    this.scheduleSave();
  }

  /* ---------------- batches / operations ---------------- */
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
    this.scheduleSave();
    return true;
  }

  removeMember(categoryId, fileId) {
    const before = this.data.members.length;
    this.data.members = this.data.members.filter((m) => !(m.category_id === categoryId && m.file_id === fileId));
    this.scheduleSave();
    return this.data.members.length !== before;
  }

  membersOf(categoryId) {
    return this.data.members
      .filter((m) => m.category_id === categoryId)
      .map((m) => this.getFileById(m.file_id))
      .filter(Boolean);
  }

  categoriesOfFile(fileId) {
    return this.data.members
      .filter((m) => m.file_id === fileId)
      .map((m) => this.getCategory(m.category_id))
      .filter(Boolean);
  }

  snapshotMembers() {
    return this.data.members.map((m) => ({ category_id: m.category_id, file_id: m.file_id }));
  }

  restoreMembers(snapshot) {
    if (!Array.isArray(snapshot)) return;
    this.data.members = snapshot.map((m) => ({ category_id: m.category_id, file_id: m.file_id }));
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

  listShots({ limit = 200, source } = {}) {
    let list = this.data.shots;
    if (source) list = list.filter((s) => s.source === source);
    return list.slice(0, limit);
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
