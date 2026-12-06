'use strict';
/**
 * 本地 OCR（B-4）
 * 引擎：Windows 自带 Windows.Media.Ocr（WinRT），完全离线、不上传、无需下载模型。
 * 通过独立 PowerShell 子进程调用（≈ 子进程隔离，崩溃不拖垮主进程；空闲不常驻）。
 *
 * 与 PRD 的技术偏差已在《PRD 分析与落地说明.md》中登记：
 * alvio-ocr（ONNX Runtime + PP-OCRv6）依赖 ONNX Runtime 动态库，无法在本 Electron 运行时分发；
 * 本实现改用系统 OCR 引擎，代价是拉丁字符小字号识别弱于 PP-OCRv6，收益是零模型体积、零网络。
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { normalizeText } = require('./search');


/**
 * 把识别出的行还原成"有排版"的文本。
 *
 * 之前直接把每行拼成一行（`\n` 又被 normalizeText 的 `\s+ → ' '` 抹平），
 * 结果就是一段没有分段、字挤在一起的长句。这里按行框位置重建：
 *  - 同一视觉行被引擎拆成多段（纵向重叠 > 55%）→ 拼回一行；
 *  - 行间距 > 行高 × 0.9 → 认定为分段，空一行；
 *  - 其余按行换行。
 */
function layoutText(lines) {
  const rows = (lines || []).filter((l) => l && String(l.text || '').trim());
  if (!rows.length) return '';
  const withBox = rows.filter((l) => Array.isArray(l.bbox) && l.bbox.length === 4);
  if (withBox.length !== rows.length) return rows.map((l) => String(l.text).trim()).join('\n');

  const sorted = rows
    .map((l) => ({ text: String(l.text).trim(), x: +l.bbox[0], y: +l.bbox[1], w: +l.bbox[2], h: +l.bbox[3] }))
    .sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));

  const heights = sorted.map((r) => r.h).filter((h) => h > 0).sort((a, b) => a - b);
  const medianH = heights.length ? heights[Math.floor(heights.length / 2)] : 20;

  const out = [];
  let prev = null;
  for (const cur of sorted) {
    if (!prev) {
      out.push(cur.text);
      prev = cur;
      continue;
    }
    const overlap = Math.min(prev.y + prev.h, cur.y + cur.h) - Math.max(prev.y, cur.y);
    const sameLine = overlap > Math.min(prev.h, cur.h) * 0.55;
    if (sameLine) {
      const gap = cur.x - (prev.x + prev.w);
      out[out.length - 1] += (gap > medianH * 0.5 ? ' ' : '') + cur.text;
    } else {
      const gap = cur.y - (prev.y + prev.h);
      out.push((gap > medianH * 0.9 ? '\n' : '\n') + cur.text);
      if (gap > medianH * 1.8) out[out.length - 1] = '\n' + out[out.length - 1];
    }
    prev = cur;
  }
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

function scriptPath() {
  // 打包后脚本位于 app.asar.unpacked（见 package.json build.asarUnpack）
  const base = __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname;
  return path.join(base, '..', 'native', 'ocr.ps1');
}

function recognizeOnce(imagePath, { timeoutMs = 45000 } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'UNSUPPORTED_PLATFORM', detail: '当前构建的本地 OCR 使用 Windows 系统引擎' });
      return;
    }
    if (!fs.existsSync(imagePath)) {
      resolve({ ok: false, error: 'FILE_NOT_FOUND', detail: imagePath });
      return;
    }
    const t0 = Date.now();
    const args = [
      '-NoLogo',
      '-NonInteractive',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath(),
      '-ImagePath',
      imagePath,
    ];
    const child = spawn('powershell.exe', args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      resolve({ ok: false, error: 'TIMEOUT', detail: `超过 ${timeoutMs}ms 未返回` });
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: 'SPAWN_FAILED', detail: e.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const ms = Date.now() - t0;
      const jsonStart = out.indexOf('{');
      if (jsonStart < 0) {
        resolve({ ok: false, error: 'NO_OUTPUT', detail: (err || out).slice(0, 400) });
        return;
      }
      try {
        const parsed = JSON.parse(out.slice(jsonStart));
        if (!parsed.ok) {
          resolve(Object.assign({ ms }, parsed));
          return;
        }
        parsed.lines = (parsed.lines || []).map((l) => Object.assign({}, l, { text: normalizeText(l.text) }));
        // 用行框重建段落，别把整页压成一行
        parsed.text = layoutText(parsed.lines) || normalizeText(parsed.text || '');
        resolve(Object.assign(parsed, { ms }));
      } catch (e) {
        resolve({ ok: false, error: 'PARSE_FAILED', detail: e.message, ms });
      }
    });
  });
}

/** 探测 OCR 引擎可用性与可用语言（诊断面板用） */
function probe({ timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'UNSUPPORTED_PLATFORM', detail: '内嵌 OCR 依赖 Windows 系统引擎（本机为 ' + process.platform + '）' });
      return;
    }
    const t0 = Date.now();
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath(), '-Probe'],
      { windowsHide: true }
    );
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      resolve({ ok: false, error: 'TIMEOUT', detail: `超过 ${timeoutMs}ms 未返回` });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: 'SPAWN_FAILED', detail: e.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const ms = Date.now() - t0;
      const i = out.indexOf('{');
      if (i < 0) return resolve({ ok: false, error: 'NO_OUTPUT', detail: (err || out).slice(0, 300), ms });
      try {
        resolve(Object.assign(JSON.parse(out.slice(i)), { ms }));
      } catch (e) {
        resolve({ ok: false, error: 'PARSE_FAILED', detail: e.message, ms });
      }
    });
  });
}

/* OCR 每次都要起一个 powershell.exe 并加载 WinRT 引擎（冷启动数百毫秒、占内存）。
   并发数不设上限时，连拍/批量导入会让机器瞬间雪崩，因此这里固定 2 并发，其余排队。 */
const OCR_MAX_PARALLEL = 2;
let ocrRunning = 0;
const ocrWaiting = [];

async function recognize(imagePath, opts) {
  if (ocrRunning >= OCR_MAX_PARALLEL) await new Promise((resolve) => ocrWaiting.push(resolve));
  ocrRunning += 1;
  try {
    return await recognizeOnce(imagePath, opts);
  } finally {
    ocrRunning -= 1;
    const next = ocrWaiting.shift();
    if (next) next();
  }
}

module.exports = { recognize, probe, scriptPath, layoutText };
