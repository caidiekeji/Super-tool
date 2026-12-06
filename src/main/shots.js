'use strict';
/**
 * 模块 B：截图存储与索引联动（PRD §3.2 / B-6）
 * 目录：{appData}/shots/{id}/
 *   manifest.json  original.png  layers.json  flat.webp  ocr.json
 * 硬性规则：original.png 永不被标注覆盖，马赛克/模糊作为独立 Layer 参与实时合成（B-3）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { recognize } = require('./ocr');
const { nativeImage } = require('electron');

function newShotId() {
  const t = Date.now().toString(36).toUpperCase();
  const r = crypto.randomBytes(2).toString('hex').toUpperCase();
  return 'S' + t + r;
}

class ShotService {
  constructor({ store, appDataDir }) {
    this.store = store;
    this.appDataDir = appDataDir;
    this.root = path.join(appDataDir, 'shots');
    fs.mkdirSync(this.root, { recursive: true });
    this.ocrQueue = new Map();
  }

  dirOf(id) {
    return path.join(this.root, id);
  }

  manifestOf(id) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dirOf(id), 'manifest.json'), 'utf8'));
    } catch (_) {
      return null;
    }
  }

  writeManifest(id, manifest) {
    fs.writeFileSync(path.join(this.dirOf(id), 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  }

  /**
   * 新建截图：写 original.png / manifest / layers.json，并建立 files 索引行
   * @param {Buffer} pngBuffer
   */
  create({ buffer, source = 'region', width = 0, height = 0, index = true, tags = [] }) {
    const id = newShotId();
    const dir = this.dirOf(id);
    fs.mkdirSync(dir, { recursive: true });
    const original = path.join(dir, 'original.png');
    fs.writeFileSync(original, buffer);
    // 列表用缩略图：4K 原图逐张解码会让截图页滚动掉帧，这里一次性生成 320px 版本
    try {
      const img = nativeImage.createFromBuffer(buffer);
      if (img && !img.isEmpty()) fs.writeFileSync(path.join(dir, 'thumb.png'), img.resize({ width: 320 }).toPNG());
    } catch (_) {}
    fs.writeFileSync(path.join(dir, 'layers.json'), JSON.stringify({ version: 1, layers: [] }, null, 2), 'utf8');

    const fileRow = this.store.upsertFile({
      path: original,
      name: `${id}.png`,
      ext: 'png',
      size: buffer.length,
      mtime: Date.now(),
      blake3: null,
      source_type: 'screenshot',
      source_ref: `shots/${id}`,
    });

    const manifest = {
      id,
      created_at: Date.now(),
      source,
      width,
      height,
      layers_ref: 'layers.json',
      ocr_status: index ? 'pending' : 'skipped',
      file_id: fileRow.id,
      tags,
    };
    this.writeManifest(id, manifest);
    this.store.addShot(
      Object.assign({}, manifest, {
        dir,
        original,
        indexed: !!index,
      })
    );

    if (index) {
      // 异步 OCR，不阻塞截图返回；完成后写入 ocr_fts 等价索引
      this.runOcr(id).catch(() => {});
    }
    return Object.assign({}, manifest, { dir, original, file_id: fileRow.id });
  }

  loadLayers(id) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dirOf(id), 'layers.json'), 'utf8'));
    } catch (_) {
      return { version: 1, layers: [] };
    }
  }

  saveLayers(id, layers) {
    const dir = this.dirOf(id);
    fs.writeFileSync(path.join(dir, 'layers.json'), JSON.stringify({ version: 1, layers }, null, 2), 'utf8');
    const m = this.manifestOf(id);
    if (m) {
      m.updated_at = Date.now();
      this.writeManifest(id, m);
    }
    this.store.updateShot(id, { updated_at: Date.now() });
  }

  /** 导出扁平图（不可逆），返回文件路径 */
  exportFlat(id, webpBuffer) {
    const dir = this.dirOf(id);
    const out = path.join(dir, 'flat.webp');
    fs.writeFileSync(out, webpBuffer);
    const m = this.manifestOf(id);
    if (m) {
      m.exported_at = Date.now();
      this.writeManifest(id, m);
    }
    this.store.updateShot(id, { exported_at: Date.now() });
    return out;
  }

  /** 运行 OCR 并写 ocr.json + 搜索索引 */
  async runOcr(id) {
    if (this.ocrQueue.has(id)) return this.ocrQueue.get(id);
    const job = (async () => {
      const original = path.join(this.dirOf(id), 'original.png');
      if (!fs.existsSync(original)) return { ok: false, error: 'MISSING_ORIGINAL' };
      const shot = this.store.getShot(id);
      const res = await recognize(original);
      const payload = {
        text: res.text || '',
        blocks: (res.lines || []).map((l) => ({ text: l.text, bbox: l.bbox, words: l.words })),
        engine: res.engine || 'Windows.Media.Ocr',
        language: res.languageTag || null,
        ms: res.ms || null,
        ok: !!res.ok,
        error: res.error || null,
      };
      fs.writeFileSync(path.join(this.dirOf(id), 'ocr.json'), JSON.stringify(payload, null, 2), 'utf8');
      const m = this.manifestOf(id);
      if (m) {
        m.ocr_status = res.ok ? 'done' : 'failed';
        m.ocr_ms = res.ms || null;
        this.writeManifest(id, m);
      }
      this.store.updateShot(id, { ocr_status: m ? m.ocr_status : res.ok ? 'done' : 'failed', ocr_ms: res.ms || null });
      if (shot && shot.file_id) {
        this.store.setOcrText(shot.file_id, payload.text);
      }
      return payload;
    })();
    this.ocrQueue.set(id, job);
    try {
      return await job;
    } finally {
      this.ocrQueue.delete(id);
    }
  }

  list({ limit = 200, source = null, query = '' } = {}) {
    return this.store
      .listShots({ limit, source, query })
      .map((s) => {
        // manifest 的内容在入库时已镜像到 shots 行，列表不再逐条同步读 200 个 manifest.json
        const dir = this.dirOf(s.id);
        const original = path.join(dir, 'original.png');
        const thumb = path.join(dir, 'thumb.png');
        return Object.assign({}, s, {
          ocr_status: s.ocr_status || 'pending',
          layers_ref: s.layers_ref || 'layers.json',
          original,
          thumb: fs.existsSync(thumb) ? thumb : original,
          flat: path.join(dir, 'flat.webp'),
          exists: fs.existsSync(original),
        });
      });
  }

  remove(id, { deleteFiles = false } = {}) {
    const shot = this.store.getShot(id);
    if (shot && shot.file_id) this.store.removeFile(shot.file_id);
    this.store.data.shots = this.store.data.shots.filter((s) => s.id !== id);
    this.store.scheduleSave();
    if (deleteFiles) {
      try {
        fs.rmSync(this.dirOf(id), { recursive: true, force: true });
      } catch (_) {}
    }
    return true;
  }
}

module.exports = { ShotService, newShotId };
