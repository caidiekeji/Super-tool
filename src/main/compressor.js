'use strict';
/**
 * 模块 D：视频压缩（1.15.0 新增）
 *
 * 录屏产物是 MediaRecorder 直出的 WebM（VP9/Opus）：体积大，Windows 上还经常
 * 播不了（微信、PPT、部分播放器）。这里用随包携带的 ffmpeg 重编码成 MP4
 * （H.264 + AAC），按档位下调分辨率与 CRF，典型录屏能压到原来的 1/2 ~ 1/8。
 *
 * 本模块不 require electron：ffmpeg 路径由外部注入，方便 Node 侧单测。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

/* ---------------------------------------------------------------- 档位 */

const PRESETS = [
  {
    key: 'high',
    label: '高画质',
    desc: '保持原尺寸或 1080p，接近原片，适合交付、发客户',
    crf: 22,
    maxHeight: 1080,
    audioKbps: 128,
  },
  {
    key: 'std',
    label: '标准',
    desc: '最高 720p，体积通常降到三分之一，日常分享够用',
    crf: 26,
    maxHeight: 720,
    audioKbps: 96,
  },
  {
    key: 'small',
    label: '小体积',
    desc: '最高 480p，优先省空间，微信、邮件不超限',
    crf: 31,
    maxHeight: 480,
    audioKbps: 64,
  },
  {
    key: 'custom',
    label: '自定义',
    desc: '自己定分辨率上限和画质',
    crf: 26,
    maxHeight: 720,
    audioKbps: 96,
  },
];

const PRESET_MAP = new Map(PRESETS.map((p) => [p.key, p]));
const HEIGHTS = [0, 1080, 720, 540, 480, 360];
const FPS_CAPS = [0, 30, 15];

/* ------------------------------------------------------- 纯函数（可单测） */

function clamp(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function even(n) {
  const v = Math.max(2, Math.round(Number(n) || 0));
  return v % 2 === 0 ? v : v + 1;
}

/** 把用户选择收敛成一组确定参数；非法输入回落到「标准」 */
function normalizeOptions(input) {
  const src = input && typeof input === 'object' ? input : {};
  const custom = src.custom && typeof src.custom === 'object' ? src.custom : {};
  if (src.preset === 'custom') {
    const h = HEIGHTS.includes(Number(custom.maxHeight)) ? Number(custom.maxHeight) : 720;
    const fpsCap = FPS_CAPS.includes(Number(custom.fpsCap)) ? Number(custom.fpsCap) : 0;
    const crf = Math.round(clamp(custom.crf == null ? 26 : custom.crf, 16, 34) * 10) / 10;
    return {
      key: 'custom',
      label: '自定义',
      crf,
      maxHeight: h,
      fpsCap,
      audioKbps: h === 0 || h >= 720 ? 96 : 64,
    };
  }
  const p = PRESET_MAP.get(String(src.preset || 'std')) || PRESET_MAP.get('std');
  return { key: p.key, label: p.label, crf: p.crf, maxHeight: p.maxHeight, fpsCap: 0, audioKbps: p.audioKbps };
}

/** 目标画幅：只缩不放，宽高取偶数（H.264 要求） */
function targetGeometry(width, height, maxHeight) {
  const w = Math.round(Number(width) || 0);
  const h = Math.round(Number(height) || 0);
  if (!w || !h) return { width: 0, height: 0, scaled: false };
  if (!maxHeight || h <= maxHeight) return { width: even(w), height: even(h), scaled: false };
  const nh = even(maxHeight);
  const nw = even(Math.round((w * nh) / h));
  return { width: nw, height: nh, scaled: true };
}

/* CRF → 每像素比特数（bpp）的经验表，取自 1080p 录屏与合成测试片的实测均值。
   仅用于「预计体积」，真实体积在压缩过程中会按实际输出即时修正。 */
const CRF_BPP = [
  [16, 0.075],
  [18, 0.06],
  [20, 0.05],
  [22, 0.04],
  [24, 0.03],
  [26, 0.022],
  [28, 0.016],
  [30, 0.012],
  [31, 0.01],
  [32, 0.009],
  [34, 0.006],
];

function crfBpp(crf) {
  const v = clamp(crf, 16, 34);
  for (let i = 0; i < CRF_BPP.length - 1; i += 1) {
    const [c0, b0] = CRF_BPP[i];
    const [c1, b1] = CRF_BPP[i + 1];
    if (v >= c0 && v <= c1) return b0 + ((v - c0) / (c1 - c0)) * (b1 - b0);
  }
  return 0.022;
}

function estimateBytes({ sourceBytes, durationMs, width, height, fps, opts } = {}) {
  const o = opts || normalizeOptions({});
  const geo = targetGeometry(width, height, o.maxHeight);
  const dur = Math.max(0.5, (Number(durationMs) || 0) / 1000);
  const fpsEff = o.fpsCap ? Math.min(Number(fps) || 30, o.fpsCap) : Number(fps) || 30;
  const px = (geo.width || Number(width) || 1280) * (geo.height || Number(height) || 720);
  const videoKbps = (px * fpsEff * crfBpp(o.crf)) / 1000;
  let out = ((videoKbps + o.audioKbps) * 1000 * dur) / 8;
  const src = Number(sourceBytes) || 0;
  // 已经压得很小的片子不会再凭空变大：预估不超过原文件的 92%
  if (src > 0) out = Math.min(out, src * 0.92);
  return Math.max(64 * 1024, Math.round(out));
}

function buildArgs({ input, output, opts, probe } = {}) {
  const o = opts || normalizeOptions({});
  const info = probe || {};
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', input, '-map', '0:v:0', '-map', '0:a:0?'];
  const filters = [];
  if (o.maxHeight && Number(info.height) && Number(info.height) > o.maxHeight) {
    filters.push(`scale=-2:${even(o.maxHeight)}`);
  }
  if (o.fpsCap && Number(info.fps) && Number(info.fps) > o.fpsCap + 0.5) {
    filters.push(`fps=${o.fpsCap}`);
  }
  if (filters.length) args.push('-vf', filters.join(','));
  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', String(o.crf),
    '-pix_fmt', 'yuv420p',
    '-profile:v', 'high',
    '-c:a', 'aac',
    '-b:a', `${o.audioKbps}k`,
    '-ac', '2',
    '-movflags', '+faststart',
    '-progress', 'pipe:1',
    '-nostats',
    output
  );
  return args;
}

/** 解析 ffmpeg -progress 的一行，返回增量字段（无意义行返回 null） */
function parseProgressLine(line) {
  const m = /^(frame|fps|bitrate|total_size|out_time_us|out_time_ms|out_time|speed|progress)\s*=\s*(.+)$/.exec(
    String(line || '').trim()
  );
  if (!m) return null;
  const key = m[1];
  const raw = m[2].trim();
  if (key === 'progress') return { done: raw === 'end' };
  if (key === 'out_time_us' || key === 'out_time_ms') {
    const us = Number(raw);
    return Number.isFinite(us) ? { timeMs: Math.max(0, us / 1000) } : null;
  }
  if (key === 'out_time') {
    const t = parseClock(raw);
    return t == null ? null : { timeMs: t };
  }
  if (key === 'speed') {
    const s = parseFloat(raw);
    return Number.isFinite(s) ? { speed: s } : null;
  }
  if (key === 'total_size') {
    const b = Number(raw);
    return Number.isFinite(b) ? { outBytes: b } : null;
  }
  if (key === 'fps') {
    const f = parseFloat(raw);
    return Number.isFinite(f) ? { fps: f } : null;
  }
  return null;
}

function parseClock(text) {
  const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(String(text || '').trim());
  if (!m) return null;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
}

/** 从 `ffmpeg -i` 的 stderr 里抠出宽高 / 时长 / 帧率 / 有无音轨 */
function parseProbeText(text) {
  const s = String(text || '');
  const out = { width: 0, height: 0, fps: 0, durationMs: 0, hasAudio: false, videoCodec: '', audioCodec: '' };
  const dur = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(s);
  if (dur) out.durationMs = Math.round((Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3])) * 1000);
  const video = /Stream #[^\n]*Video:\s*([^\n]*)/.exec(s);
  if (video) {
    const line = video[1];
    out.videoCodec = (line.split(/[,\s]+/)[0] || '').trim();
    const wh = /(\d{2,5})x(\d{2,5})/.exec(line);
    if (wh) {
      out.width = Number(wh[1]);
      out.height = Number(wh[2]);
    }
    const fps = /([\d.]+)\s*fps/.exec(line);
    if (fps) out.fps = Math.round(parseFloat(fps[1]) * 100) / 100;
  }
  const audio = /Stream #[^\n]*Audio:\s*([^\n]*)/.exec(s);
  if (audio) {
    out.hasAudio = true;
    out.audioCodec = (audio[1].split(/[,\s]+/)[0] || '').trim();
  }
  return out;
}

function outputNameFor(input, taken) {
  const dir = path.dirname(input);
  const base = path.basename(input, path.extname(input));
  const used = taken instanceof Set ? taken : new Set();
  let name = `${base}-compressed.mp4`;
  let n = 2;
  while (used.has(path.join(dir, name).toLowerCase()) || fs.existsSync(path.join(dir, name))) {
    name = `${base}-compressed-${n}.mp4`;
    n += 1;
  }
  return path.join(dir, name);
}

function newRecordingId() {
  return 'C' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
}

function tailLines(text, n = 6) {
  return String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(-n)
    .join('\n');
}

/* ---------------------------------------------------------------- 主体 */

class Compressor {
  /**
   * @param {object} deps
   * @param {object} deps.store          Store 实例（getRecording/addRecording/updateRecording/removeRecording）
   * @param {() => string} deps.getDir   录制目录
   * @param {() => {bin:string,version:string,searched:string[]}} deps.resolveFfmpeg
   * @param {(id:string)=>boolean} [deps.removeRecording] 删除录制（含文件）
   */
  constructor(deps) {
    this.store = deps.store;
    this.getDir = deps.getDir || (() => '');
    this.resolveFfmpeg = deps.resolveFfmpeg || (() => ({ bin: '', version: '', searched: [] }));
    this.removeRecording = deps.removeRecording || null;
    this.job = null;
  }

  capabilities() {
    const r = this.resolveFfmpeg() || {};
    return {
      available: !!r.bin,
      bin: r.bin || '',
      version: r.version || '',
      searched: r.searched || [],
      presets: PRESETS.map((p) => ({ key: p.key, label: p.label, desc: p.desc, crf: p.crf, maxHeight: p.maxHeight })),
      heights: HEIGHTS,
      fpsCaps: FPS_CAPS,
      busy: !!this.job,
    };
  }

  probe(file) {
    const cap = this.resolveFfmpeg() || {};
    if (!cap.bin) return { width: 0, height: 0, fps: 0, durationMs: 0, hasAudio: false };
    try {
      const r = spawnSync(cap.bin, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      return parseProbeText(`${r.stderr || ''}${r.stdout || ''}`);
    } catch (_) {
      return { width: 0, height: 0, fps: 0, durationMs: 0, hasAudio: false };
    }
  }

  /** 坏文件尽力修复：只重封装不重编码，读不出来就返回空串（不改原文件） */
  repairInput(file) {
    const cap = this.resolveFfmpeg() || {};
    if (!cap.bin) return '';
    if (!/\.(webm|mkv)$/i.test(file)) return '';
    const tmp = path.join(path.dirname(file), `.repair-${path.basename(file)}`);
    try {
      const r = spawnSync(
        cap.bin,
        ['-y', '-hide_banner', '-loglevel', 'error', '-err_detect', 'ignore_err', '-fflags', '+genpts', '-i', file, '-map', '0', '-c', 'copy', '-f', 'webm', tmp],
        { windowsHide: true, timeout: 120000 }
      );
      if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 1024) return tmp;
    } catch (_) {}
    safeUnlink(tmp);
    return '';
  }

  /** 任意视频文件（1.16.0：独立「视频压缩」页）：给出目标画幅与预估体积 */
  planPath(input) {
    const req = input || {};
    const file = String(req.file || '');
    if (!file) throw new Error('没有指定视频文件');
    if (!fs.existsSync(file)) throw new Error('视频文件不存在或已被移动');
    const cap = this.resolveFfmpeg() || {};
    const opts = normalizeOptions(req);
    const p = this.probe(file);
    const sourceBytes = sizeOf(file);
    const geo = targetGeometry(p.width, p.height, opts.maxHeight);
    const estimate = estimateBytes({
      sourceBytes,
      durationMs: p.durationMs,
      width: p.width,
      height: p.height,
      fps: p.fps,
      opts,
    });
    return {
      ok: true,
      available: !!cap.bin,
      file,
      name: path.basename(file),
      preset: opts.key,
      opts,
      source: { bytes: sourceBytes, width: p.width, height: p.height, durationMs: p.durationMs, fps: p.fps, hasAudio: p.hasAudio },
      target: geo,
      estimateBytes: estimate,
      estimateSaved: Math.max(0, sourceBytes - estimate),
      estimateRatio: sourceBytes > 0 ? Math.max(0, 1 - estimate / sourceBytes) : 0,
    };
  }

  /** 前端选档位时调用：给出目标画幅、预计体积、可用性 */
  plan(input) {
    const req = input || {};
    const rec = this.store.getRecording(req.id);
    if (!rec) throw new Error('录制不存在');
    const cap = this.resolveFfmpeg() || {};
    const opts = normalizeOptions(req);
    let info = { width: rec.width, height: rec.height, fps: rec.fps, durationMs: rec.ms };
    if (!info.width || !info.height) {
      const p = this.probe(rec.file);
      info = { width: p.width, height: p.height, fps: p.fps || rec.fps, durationMs: p.durationMs || rec.ms };
    }
    const geo = targetGeometry(info.width, info.height, opts.maxHeight);
    const sourceBytes = Number(rec.bytes) || sizeOf(rec.file);
    const durationMs = Number(info.durationMs) || Number(rec.ms) || 0;
    const estimate = estimateBytes({
      sourceBytes,
      durationMs,
      width: info.width,
      height: info.height,
      fps: info.fps,
      opts,
    });
    return {
      ok: true,
      available: !!cap.bin,
      bin: cap.bin || '',
      id: rec.id,
      opts,
      source: { bytes: sourceBytes, width: info.width || 0, height: info.height || 0, durationMs, fps: info.fps || 0 },
      target: geo,
      estimateBytes: estimate,
      estimateSaved: Math.max(0, sourceBytes - estimate),
      estimateRatio: sourceBytes > 0 ? Math.max(0, 1 - estimate / sourceBytes) : 0,
    };
  }

  /**
   * 开始压缩。emit 收到 {jobId, type:'progress'|'done'|'error'|'cancel', ...}
   * @returns {string} jobId
   */
  /**
   * 开始压缩。emit 收到 {jobId, type:'progress'|'done'|'error'|'cancel', ...}
   * 传 {id} 压某条录屏；传 {file} 压任意视频（独立视频压缩页）。
   * @returns {string} jobId
   */
  start(input, emit) {
    const req = input || {};
    const cb = typeof emit === 'function' ? emit : () => {};
    if (this.job) throw new Error('已有压缩任务在进行，等它完成再试');

    const standalone = !!req.file;
    let rec;
    if (standalone) {
      const file = path.resolve(String(req.file));
      if (!fs.existsSync(file)) throw new Error('视频文件不存在或已被移动');
      rec = { id: req.srcId || newRecordingId(), file, bytes: sizeOf(file), width: 0, height: 0, fps: 0, ms: 0, mode: 'file' };
    } else {
      rec = this.store.getRecording(req.id);
      if (!rec) throw new Error('录制不存在');
      if (!fs.existsSync(rec.file)) throw new Error('原视频文件已不在原位置');
    }

    const cap = this.resolveFfmpeg() || {};
    if (!cap.bin) {
      const err = new Error('没有找到 ffmpeg 压缩组件');
      err.code = 'no-ffmpeg';
      err.searched = cap.searched || [];
      throw err;
    }

    const opts = normalizeOptions(req);

    /* 先用 ffmpeg 摸一次底：录制中断过的 WebM 在解封装阶段就会失败，
       直接丢给编码器只会得到一句 "Invalid data found"，用户看不懂也没法处理。 */
    if (!standalone) {
      const chk = this.probe(rec.file);
      if (!chk.width || chk.bad) {
        const fixed = this.repairInput(rec.file);
        if (fixed) {
          const chk2 = this.probe(fixed);
          if (chk2.width && !chk2.bad) rec.file = fixed;
          else safeUnlink(fixed);
        }
        const after = this.probe(rec.file);
        if (!after.width || after.bad) {
          try {
            this.store.updateRecording(rec.id, { broken: true, brokenReason: '视频数据不完整，ffmpeg 读不出画面' });
          } catch (_) {}
          const err = new Error('这段录制已损坏，没法压缩');
          err.code = 'bad-input';
          err.detail = '文件里的视频数据不完整，常见原因是录制途中程序被关闭、磁盘写满，或文件被其他软件改过。这份文件修复不了，建议重新录一次；之后的版本会在录制结束时自动校验。';
          throw err;
        }
      }
    }

    let info = standalone
      ? { width: 0, height: 0, fps: 0, durationMs: 0 }
      : { width: rec.width, height: rec.height, fps: rec.fps, durationMs: rec.ms };
    if (!info.width || !info.height || !info.durationMs) {
      const p = this.probe(rec.file);
      info = {
        width: info.width || p.width,
        height: info.height || p.height,
        fps: info.fps || p.fps,
        durationMs: info.durationMs || p.durationMs,
      };
    }

    let output = outputNameFor(rec.file);
    if (standalone && req.outDir) {
      const dir = path.resolve(String(req.outDir));
      output = outputNameFor(path.join(dir, path.basename(rec.file)));
    }
    // ffmpeg 靠扩展名选封装格式，临时文件也必须以 .mp4 结尾
    const tmp = path.join(path.dirname(output), `.${path.basename(output, '.mp4')}.part.mp4`);
    const args = buildArgs({ input: rec.file, output: tmp, opts, probe: info });
    const jobId = 'J' + Date.now().toString(36).toUpperCase();
    const startedAt = Date.now();
    const totalMs = Number(info.durationMs) || 0;

    const child = spawn(cap.bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const job = {
      jobId,
      recId: rec.id,
      rec,
      opts,
      output,
      tmp,
      child,
      startedAt,
      totalMs,
      deleteOriginal: !standalone && !!req.deleteOriginal,
      standalone,
      cancelled: false,
      lastEmit: 0,
      outBytes: 0,
      timeMs: 0,
      speed: 0,
      stderr: '',
    };
    this.job = job;

    const pushProgress = (force) => {
      const now = Date.now();
      if (!force && now - job.lastEmit < 180) return;
      job.lastEmit = now;
      const percent = totalMs > 0 ? Math.min(99.4, Math.max(0, (job.timeMs / totalMs) * 100)) : 0;
      const remainMs = job.speed > 0 && totalMs > 0 ? Math.max(0, (totalMs - job.timeMs) / job.speed) : 0;
      const projected = job.timeMs > 0 ? Math.round((job.outBytes / job.timeMs) * totalMs) : 0;
      cb({
        jobId,
        type: 'progress',
        percent: Math.round(percent * 10) / 10,
        timeMs: Math.round(job.timeMs),
        totalMs,
        speed: Math.round(job.speed * 100) / 100,
        elapsedMs: now - startedAt,
        etaMs: Math.round(remainMs),
        outBytes: job.outBytes,
        projectedBytes: projected,
      });
    };

    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const patch = parseProgressLine(line);
        if (!patch) continue;
        if (patch.timeMs != null) job.timeMs = patch.timeMs;
        if (patch.speed != null) job.speed = patch.speed;
        if (patch.outBytes != null) job.outBytes = patch.outBytes;
        if (patch.done) pushProgress(true);
        else pushProgress(false);
      }
    });
    child.stderr.on('data', (chunk) => {
      job.stderr += chunk.toString('utf8');
      if (job.stderr.length > 8000) job.stderr = job.stderr.slice(-8000);
    });

    const finish = (err) => {
      if (this.job === job) this.job = null;
      safeUnlink(job.tmp);
      if (job.cancelled) {
        cb({ jobId, type: 'cancel' });
        return;
      }
      if (err) {
        const e = new Error(err.message || '压缩失败');
        e.stderr = tailLines(job.stderr);
        cb({ jobId, type: 'error', message: e.message, detail: e.stderr, code: err.code || '' });
        return;
      }
      let bytesOut = 0;
      try {
        bytesOut = fs.statSync(job.output).size;
      } catch (_) {
        cb({ jobId, type: 'error', message: '压缩完成但输出文件丢失' });
        return;
      }
      const sourceBytes = Number(job.rec.bytes) || sizeOf(job.rec.file);

      if (job.standalone) {
        cb({
          jobId,
          type: 'done',
          file: job.output,
          name: path.basename(job.output),
          bytes: bytesOut,
          source: { file: job.rec.file, bytes: sourceBytes },
          savedBytes: Math.max(0, sourceBytes - bytesOut),
          ratio: sourceBytes > 0 ? Math.max(0, 1 - bytesOut / sourceBytes) : 0,
          elapsedMs: Date.now() - startedAt,
        });
        return;
      }

      const newRec = {
        id: newRecordingId(),
        file: job.output,
        mode: job.rec.mode || 'full',
        width: targetGeometry(info.width, info.height, opts.maxHeight).width || job.rec.width || 0,
        height: targetGeometry(info.width, info.height, opts.maxHeight).height || job.rec.height || 0,
        fps: opts.fpsCap ? Math.min(Number(info.fps) || 30, opts.fpsCap) : Number(info.fps) || job.rec.fps || 0,
        mime: 'video/mp4',
        ms: Number(info.durationMs) || job.rec.ms || 0,
        duration: Number(info.durationMs) || job.rec.ms || 0,
        bytes: bytesOut,
        created_at: Date.now(),
        status: 'done',
        derivedFrom: job.rec.id,
        compress: {
          preset: opts.key,
          label: opts.label,
          crf: opts.crf,
          maxHeight: opts.maxHeight,
          sourceBytes,
          savedBytes: Math.max(0, sourceBytes - bytesOut),
          ratio: sourceBytes > 0 ? Math.max(0, 1 - bytesOut / sourceBytes) : 0,
          ms: Date.now() - startedAt,
          by: 'ffmpeg',
        },
      };
      this.store.addRecording(newRec);
      this.store.updateRecording(job.rec.id, { compressedTo: newRec.id, compressedAt: Date.now() });
      let removedOriginal = false;
      if (job.deleteOriginal) {
        removedOriginal = true;
        if (this.removeRecording) {
          try {
            this.removeRecording(job.rec.id);
          } catch (_) {}
        } else {
          this.store.removeRecording(job.rec.id);
          safeUnlink(job.rec.file);
        }
      }
      cb({
        jobId,
        type: 'done',
        recording: newRec,
        source: { id: job.rec.id, bytes: sourceBytes },
        savedBytes: newRec.compress.savedBytes,
        ratio: newRec.compress.ratio,
        removedOriginal,
        elapsedMs: Date.now() - startedAt,
      });
    };

    child.on('error', (e) => finish(e));
    child.on('close', (code) => {
      if (code === 0) {
        try {
          fs.renameSync(job.tmp, job.output);
        } catch (e) {
          finish(e);
          return;
        }
        finish(null);
      } else {
        const e = new Error(job.stderr ? 'ffmpeg 编码失败' : `ffmpeg 异常退出（${code}）`);
        e.code = 'ffmpeg-failed';
        finish(e);
      }
    });

    return jobId;
  }

  cancel(jobId) {
    const job = this.job;
    if (!job || (jobId && job.jobId !== jobId)) return false;
    job.cancelled = true;
    try {
      job.child.kill('SIGKILL');
    } catch (_) {}
    return true;
  }

  /** 应用退出前收尾，避免留下半截文件 */
  dispose() {
    if (!this.job) return;
    this.cancel(this.job.jobId);
  }

  /** 清理上次异常退出留下的临时文件（默认只清 1 小时前的，避免误删正在写的） */
  sweep(olderThanMs = 3600 * 1000) {
    const dir = this.getDir();
    if (!dir) return 0;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (_) {
      return 0;
    }
    const now = Date.now();
    let n = 0;
    for (const name of names) {
      if (!/^\..+\.part\.mp4$/i.test(name)) continue;
      if (this.job && path.basename(this.job.tmp) === name) continue;
      const full = path.join(dir, name);
      try {
        if (now - fs.statSync(full).mtimeMs < olderThanMs) continue;
        fs.unlinkSync(full);
        n += 1;
      } catch (_) {}
    }
    return n;
  }
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch (_) {
    return 0;
  }
}

function safeUnlink(file) {
  try {
    fs.unlinkSync(file);
  } catch (_) {}
}

module.exports = {
  Compressor,
  PRESETS,
  HEIGHTS,
  FPS_CAPS,
  normalizeOptions,
  targetGeometry,
  estimateBytes,
  buildArgs,
  parseProgressLine,
  parseProbeText,
  outputNameFor,
  crfBpp,
};
