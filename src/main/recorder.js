'use strict';
/**
 * 模块 C：屏幕录制
 * 编码在渲染进程用 MediaRecorder 完成：优先原生 MP4（H.264），直接落 .mp4 文件；
 * 只有浏览器不支持 MP4 录制时才退回 WebM，并在收尾时用随包 ffmpeg 转成 MP4。
 * 主进程负责开文件、顺序追加分片、收尾校验/整理封装、落库。视频不经过 base64，避免大文件爆内存。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* 收尾（finalize）做三件事：
   1) 坏文件挡在门外：用随包 ffmpeg 读一遍，读不出画面就明确标坏，不装正常；
   2) 原生 MP4：视频流原样 copy，只把音频（MediaRecorder 只能写 Opus）转成 AAC，
      再加 -movflags +faststart 把索引挪到文件头（微信/网页边下边播）；
   3) 兜底 WebM（浏览器不支持 MP4 录制时）：转成 H.264 + AAC 的 MP4 并替换。
   没有 ffmpeg 时保持原文件字节不动，绝不猜着改。 */
const { spawnSync } = require('child_process');

function probeFile(bin, file) {
  if (!bin) return null;
  try {
    const r = spawnSync(bin, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const text = `${r.stderr || ''}${r.stdout || ''}`;
    const hasVideo = /Stream #[^\n]*Video:/.test(text);
    const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
    const durationMs = m ? Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000) : 0;
    const bad = /Invalid data found|EBML.*invalid|moov atom not found/i.test(text);
    const wh = /(\d{2,5})x(\d{2,5})/.exec(text);
    return {
      hasVideo,
      durationMs,
      bad,
      width: wh ? Number(wh[1]) : 0,
      height: wh ? Number(wh[2]) : 0,
      text,
    };
  } catch (_) {
    return null;
  }
}

function newId() {
  return 'R' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
}

class Recorder {
  constructor({ store, getDir, resolveFfmpeg }) {
    this.store = store;
    this.getDir = getDir;
    this.resolveFfmpeg = resolveFfmpeg || (() => ({ bin: '' }));
    this.sessions = new Map();
  }

  begin({ mode = 'full', width = 0, height = 0, fps = 30, mime = 'video/webm' } = {}) {
    const id = newId();
    const dir = this.getDir();
    fs.mkdirSync(dir, { recursive: true });
    const useMp4 = /mp4/i.test(String(mime || ''));
    const file = path.join(dir, `${id}.${useMp4 ? 'mp4' : 'webm'}`);
    const fd = fs.openSync(file, 'w');
    const rec = {
      id,
      file,
      mode,
      width,
      height,
      fps,
      mime: mime || 'video/webm',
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
    /* 关文件前先落盘，避免进程被结束时长尾还在 page cache 里 */
    try {
      fs.fsyncSync(s.fd);
    } catch (_) {}
    try {
      fs.closeSync(s.fd);
    } catch (_) {}

    const fin = this.finalize(s.rec);
    const finalFile = fin.file || s.rec.file;
    let size = s.rec.bytes;
    try {
      size = fs.statSync(finalFile).size;
    } catch (_) {}
    const patch = {
      file: finalFile,
      status: fin.broken ? 'broken' : 'done',
      broken: !!fin.broken,
      brokenReason: fin.reason || '',
      ms: meta.ms || 0,
      width: meta.width || s.rec.width || fin.width || 0,
      height: meta.height || s.rec.height || fin.height || 0,
      duration: meta.ms || 0,
      bytes: size,
      mime: fin.mime || meta.mime || s.rec.mime,
      durationPatched: !!fin.patched,
    };
    Object.assign(s.rec, patch);
    this.store.updateRecording(id, patch);
    this.sessions.delete(id);
    return s.rec;
  }

  /**
   * 收尾：用 ffmpeg 校验并整理成标准 MP4（见文件头注释）。
   * 返回 { file, mime?, patched, broken, reason, width, height, durationMs }
   */
  finalize(rec) {
    const out = { file: rec.file, patched: false, broken: false, reason: '', width: 0, height: 0, durationMs: 0 };
    const file = rec.file;
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch (_) {
      size = 0;
    }
    if (!size) {
      out.broken = true;
      out.reason = '录制文件是空的（开始录制后立刻中断）';
      return out;
    }
    let bin = '';
    try {
      bin = (this.resolveFfmpeg() || {}).bin || '';
    } catch (_) {
      bin = '';
    }
    const isMp4 = /\.mp4$/i.test(file);

    /* 兜底：不支持原生 MP4 录制的环境录出的是 WebM。
       有 ffmpeg 就转成 H.264 + AAC 的 MP4 并替换原文件；没有就保持原样（绝不猜着改字节）。 */
    if (!isMp4) {
      if (!bin) return out;
      const before = probeFile(bin, file);
      if (!before || !before.hasVideo || before.bad) {
        out.broken = true;
        out.reason = '录制数据不完整，ffmpeg 读不出画面（常见于录制中途程序被关闭或磁盘写满）';
        return out;
      }
      out.width = before.width || 0;
      out.durationMs = before.durationMs || 0;
      const base = file.replace(/\.webm$/i, '');
      const target = base + '.mp4';
      const tmp = base + '.fix.mp4';
      try {
        const r = spawnSync(bin, ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-f', 'mp4', tmp], {
          windowsHide: true,
        });
        if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
          try { fs.unlinkSync(file); } catch (_) {}
          fs.renameSync(tmp, target);
          out.file = target;
          out.mime = 'video/mp4';
          out.patched = true;
        } else {
          try { fs.unlinkSync(tmp); } catch (_) {}
        }
      } catch (_) {
        try { fs.unlinkSync(tmp); } catch (_) {}
      }
      return out;
    }

    /* 原生 MP4：先确认文件真的读得出画面 */
    if (!bin) return out;
    const before = probeFile(bin, file);
    if (!before || !before.hasVideo || before.bad) {
      out.broken = true;
      out.reason = '录制数据不完整，ffmpeg 读不出画面（常见于录制中途程序被关闭或磁盘写满）';
      return out;
    }
    out.width = before.width || 0;
    out.durationMs = before.durationMs || 0;

    /* 音频统一成 AAC（MediaRecorder 写进 MP4 的音频是 Opus，Windows 自带播放器不认），
       视频流原样 copy 不重编码；顺手把索引挪到文件头。 */
    const audioCodec = (/Stream #[^\n]*Audio:\s*([^\s,]+)/.exec(before.text) || [])[1] || '';
    const audioArgs = !audioCodec ? [] : audioCodec === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k'];
    const tmp = file.replace(/\.mp4$/i, '') + '.fix.mp4';
    try {
      const r = spawnSync(bin, ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0', '-c:v', 'copy'].concat(audioArgs, ['-movflags', '+faststart', '-f', 'mp4', tmp]), {
        windowsHide: true,
        timeout: 120000,
      });
      if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > size * 0.5) {
        fs.renameSync(tmp, file);
        out.patched = true;
        out.mime = 'video/mp4';
      } else {
        try { fs.unlinkSync(tmp); } catch (_) {}
      }
    } catch (_) {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
    return out;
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
