'use strict';
/**
 * 取 ffmpeg.exe（Windows x64 静态构建）。
 *
 * 为什么不在仓库里放 64MB 的二进制：它来自 npm 包 @ffmpeg-installer/win32-x64@4.1.0，
 * 内容固定、可校验。构建机按需拉取并校验 SHA-256，仓库只保留说明与哈希。
 * 来源与许可证见 assets/ffmpeg/README.txt（GPL，独立进程调用，不链接本项目代码）。
 *
 * 用法：node tools/fetch-ffmpeg.js [--force]
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const TARBALL = 'https://registry.npmjs.org/@ffmpeg-installer/win32-x64/-/win32-x64-4.1.0.tgz';
const EXPECTED_SHA256 = 'c8abc49e7be62dde8e12972af373959e0076a7b8dc8040eb45978e0608f8781e';
const OUT_DIR = path.join(__dirname, '..', 'assets', 'ffmpeg');
const OUT_FILE = path.join(OUT_DIR, 'ffmpeg.exe');

function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

function existsWithHash() {
  try {
    return fs.existsSync(OUT_FILE) && sha256(OUT_FILE) === EXPECTED_SHA256;
  } catch (_) {
    return false;
  }
}

async function main() {
  const force = process.argv.includes('--force');
  if (!force && existsWithHash()) {
    console.log('[ffmpeg] 已存在且校验通过，跳过');
    return;
  }
  console.log('[ffmpeg] 下载', TARBALL);
  const res = await fetch(TARBALL);
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ffmpeg-'));
  const tgz = path.join(tmp, 'pkg.tgz');
  fs.writeFileSync(tgz, buf);

  // Windows 10+ / Linux / macOS 都自带 tar；用系统 tar 解包，避免引入压缩依赖
  const tar = spawnSync('tar', ['-xzf', tgz, '-C', tmp], { encoding: 'utf8' });
  if (tar.status !== 0) throw new Error('解包失败：' + (tar.stderr || tar.error));
  const src = path.join(tmp, 'package', 'ffmpeg.exe');
  if (!fs.existsSync(src)) throw new Error('压缩包里没有 package/ffmpeg.exe');

  const got = sha256(src);
  if (got !== EXPECTED_SHA256) {
    throw new Error(`ffmpeg 校验不匹配：期望 ${EXPECTED_SHA256}，实际 ${got}`);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.copyFileSync(src, OUT_FILE);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('[ffmpeg] 已就绪', OUT_FILE);
}

main().catch((e) => {
  console.error('[ffmpeg] 失败：' + (e && e.message));
  process.exit(1);
});
