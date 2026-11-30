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

function scriptPath() {
  // 打包后脚本位于 app.asar.unpacked（见 package.json build.asarUnpack）
  const base = __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname;
  return path.join(base, '..', 'native', 'ocr.ps1');
}

function recognize(imagePath, { timeoutMs = 45000 } = {}) {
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
        parsed.text = normalizeText(parsed.text || '');
        parsed.lines = (parsed.lines || []).map((l) => Object.assign({}, l, { text: normalizeText(l.text) }));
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

module.exports = { recognize, probe, scriptPath };
