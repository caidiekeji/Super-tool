'use strict';
/**
 * 模块 C：屏幕录制（原 PRD 划入 v1.1，本版补齐）
 * 编码在渲染进程用 MediaRecorder 完成（Chromium 内建 VP9/VP8），
 * 主进程只负责开文件、顺序追加分片、落库。视频不经过 base64，避免大文件爆内存。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* MediaRecorder 产出的 WebM 不带时长元数据，会导致播放器进度条失效、时长显示为无限。
   fix-webm-duration 只补几个字节的 Info/Duration，这里给它一个 Node 侧的 FileReader 垫片。 */
function ensureFileReader() {
  if (typeof globalThis.FileReader !== 'undefined') return;
  globalThis.FileReader = class FileReaderShim {
    readAsArrayBuffer(blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          if (typeof this.onloadend === 'function') this.onloadend();
        })
        .catch(() => {
          if (typeof this.onloadend === 'function') this.onloadend();
        });
    }
  };
}

async function patchDuration(file, ms) {
  if (!ms || ms < 1000) return false;
  const MAX = 512 * 1024 * 1024;
  try {
    const size = fs.statSync(file).size;
    if (size > MAX || size === 0) return false;
    ensureFileReader();
    const fix = require('fix-webm-duration');
    const blob = new Blob([fs.readFileSync(file)], { type: 'video/webm' });
    const out = await fix(blob, ms);
    if (!out || out === blob) return false;
    const buf = Buffer.from(await out.arrayBuffer());
    fs.writeFileSync(file, buf);
    return true;
  } catch (_) {
    return false;
  }
}

function newId() {
  return 'R' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
}

class Recorder {
  constructor({ store, getDir }) {
    this.store = store;
    this.getDir = getDir;
    this.sessions = new Map();
  }

  begin({ mode = 'full', width = 0, height = 0, fps = 30 } = {}) {
    const id = newId();
    const dir = this.getDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.webm`);
    const fd = fs.openSync(file, 'w');
    const rec = {
      id,
      file,
      mode,
      width,
      height,
      fps,
      mime: 'video/webm',
      ms: 0,
      bytes: 0,
      created_at: Date.now(),
      status: 'recording',
    };
    this.sessions.set(id, { fd, rec });
    this.store.addRecording(rec);
    return rec;
  }

  chunk(id, buf) {
    const s = this.sessions.get(id);
    if (!s) return 0;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    try {
      fs.writeSync(s.fd, b, 0, b.length);
      s.rec.bytes += b.length;
    } catch (_) {
      return 0;
    }
    return b.length;
  }

  async end(id, meta = {}) {
    const s = this.sessions.get(id);
    if (!s) return null;
    try {
      fs.closeSync(s.fd);
    } catch (_) {}
    const patched = await patchDuration(s.rec.file, meta.ms || 0);
    let size = s.rec.bytes;
    try {
      size = fs.statSync(s.rec.file).size;
    } catch (_) {}
    const patch = {
      status: 'done',
      ms: meta.ms || 0,
      width: meta.width || s.rec.width,
      height: meta.height || s.rec.height,
      duration: meta.ms || 0,
      bytes: size,
      mime: meta.mime || s.rec.mime,
      durationPatched: patched,
    };
    Object.assign(s.rec, patch);
    this.store.updateRecording(id, patch);
    this.sessions.delete(id);
    return s.rec;
  }

  cancel(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    try {
      fs.closeSync(s.fd);
    } catch (_) {}
    try {
      fs.unlinkSync(s.rec.file);
    } catch (_) {}
    this.sessions.delete(id);
    this.store.removeRecording(id);
    return true;
  }

  list({ limit = 100 } = {}) {
    return this.store.listRecordings({ limit }).map((r) => {
      let exists = false;
      let bytes = r.bytes || 0;
      try {
        const st = fs.statSync(r.file);
        exists = true;
        bytes = st.size;
      } catch (_) {}
      return Object.assign({}, r, { exists, bytes });
    });
  }

  remove(id, { deleteFile = true } = {}) {
    const r = this.store.getRecording(id);
    if (!r) return false;
    if (this.sessions.has(id)) this.cancel(id);
    this.store.removeRecording(id);
    if (deleteFile) {
      try {
        fs.unlinkSync(r.file);
      } catch (_) {}
    }
    return true;
  }
}

module.exports = { Recorder };
