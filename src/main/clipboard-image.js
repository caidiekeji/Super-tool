'use strict';
/**
 * 图片剪贴板兼容层（这一版最关键的修复）
 *
 * 事实：项目用的 Electron 45 里，`clipboard.writeImage / readImage / availableFormats`
 * **已经不存在了**，剪贴板换成了异步的 Web Clipboard 风格 API：
 *   await clipboard.write([new ClipboardItem({ 'image/png': blob })])
 *   const items = await clipboard.read()   // items[0].types / getType('image/png')
 *
 * 旧代码写的是 `clipboard.writeImage(nativeImage.createFromBuffer(buf))`，
 * 在 function 根本不存在的情况下，外面套的 try/catch 把它吃掉了 ——
 * 于是"截图后复制到剪贴板"从 v1.0 起就一直是个空操作，用户怎么粘都粘不出来。
 *
 * 这里做双向兼容：老版本 Electron 走 writeImage/readImage，新版本走 ClipboardItem，
 * 两条路都做**回读校验**，谁成功算谁，全失败才报错。
 */
const { clipboard, nativeImage } = require('electron');

let ClipboardItemCtor = null;
try {
  ClipboardItemCtor = require('electron').ClipboardItem || (typeof ClipboardItem !== 'undefined' ? ClipboardItem : null);
} catch (_) {
  ClipboardItemCtor = null;
}

const hasLegacyImageApi = () => typeof clipboard.writeImage === 'function';

function blobToBuffer(blob) {
  return blob.arrayBuffer().then((ab) => Buffer.from(ab));
}

/** 写入 PNG（Buffer）。返回 { ok, method, size } */
async function writeImageBuffer(buf) {
  if (!buf || !buf.length) return { ok: false, error: '没有图片数据' };

  // 1) 老 API
  if (hasLegacyImageApi()) {
    try {
      const img = nativeImage.createFromBuffer(buf);
      if (img && !img.isEmpty()) {
        clipboard.clear();
        clipboard.writeImage(img);
        const back = typeof clipboard.readImage === 'function' ? clipboard.readImage() : null;
        if (back && !back.isEmpty()) return { ok: true, method: 'legacy', size: back.getSize() };
        return { ok: true, method: 'legacy-unverified', size: img.getSize() };
      }
    } catch (_) {}
  }

  // 2) 新 API（ClipboardItem）
  if (ClipboardItemCtor && typeof clipboard.write === 'function') {
    try {
      const blob = new Blob([buf], { type: 'image/png' });
      await clipboard.write([new ClipboardItemCtor({ 'image/png': blob })]);
      const items = await clipboard.read();
      const item = items && items[0];
      if (item && Array.isArray(item.types) && item.types.includes('image/png')) {
        const got = await item.getType('image/png');
        return { ok: true, method: 'clipboarditem', size: { width: 0, height: 0, bytes: got && got.size } };
      }
    } catch (_) {}
  }

  return { ok: false, error: '系统剪贴板写入失败（可能被其他程序占用）' };
}

/** 读回剪贴板里的图片，返回 Buffer 或 null */
async function readImageBuffer() {
  if (hasLegacyImageApi() && typeof clipboard.readImage === 'function') {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) return img.toPNG();
    } catch (_) {}
  }
  if (typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read();
      for (const item of items || []) {
        if (!item || !Array.isArray(item.types)) continue;
        const type = item.types.find((t) => /^image\//.test(t));
        if (!type) continue;
        const blob = await item.getType(type);
        if (blob) return await blobToBuffer(blob);
      }
    } catch (_) {}
  }
  return null;
}

/**
 * 一轮轮询用的"轻量快照"：只取类型与字节，不做解码/编码。
 * 返回 { kind:'text'|'image', text?, buffer? } 或 null。
 * 关键点：图片直接给原始 PNG 字节，调用方用哈希做签名，避免每次轮询都 toPNG 一遍。
 */
async function readSnapshot() {
  if (typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read();
      let imgItem = null;
      let imgType = '';
      let text = null;
      for (const it of items || []) {
        if (!it || !Array.isArray(it.types)) continue;
        const t = it.types.find((x) => /^image\//.test(x));
        if (t && !imgItem) {
          imgItem = it;
          imgType = t;
        }
        if (text == null && it.types.includes('text/plain')) {
          try {
            const blob = await it.getType('text/plain');
            if (blob) text = await blob.text();
          } catch (_) {}
        }
      }
      if (imgItem) {
        const blob = await imgItem.getType(imgType);
        if (blob && blob.size) return { kind: 'image', buffer: Buffer.from(await blob.arrayBuffer()) };
      }
      if (text != null) return { kind: 'text', text };
      return null;
    } catch (_) {}
  }
  if (hasLegacyImageApi() && typeof clipboard.readImage === 'function') {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) return { kind: 'image', buffer: img.toPNG() };
    } catch (_) {}
  }
  try {
    return { kind: 'text', text: clipboard.readText() || '' };
  } catch (_) {
    return null;
  }
}

/** 剪贴板里有没有图片（用于剪贴板历史判断"这次复制的是不是图"） */
async function hasImage() {
  if (hasLegacyImageApi() && typeof clipboard.readImage === 'function') {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) return true;
    } catch (_) {}
  }
  if (typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read();
      return (items || []).some((it) => it && Array.isArray(it.types) && it.types.some((t) => /^image\//.test(t)));
    } catch (_) {}
  }
  return false;
}

module.exports = { writeImageBuffer, readImageBuffer, readSnapshot, hasImage, hasLegacyImageApi };
