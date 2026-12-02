'use strict';
/**
 * 轻量更新检查：只查 GitHub Releases 的最新版本，下载安装包后交给系统安装器。
 * 不引入 electron-updater，避免在未签名/无发布流水线时出现"检查成功但装不上"的假自动更新。
 * 返回结构固定，渲染层只认 { ok, latest, version, url, notes ... }。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');

const DEFAULT_REPO = 'caidiekeji/Super-tool';
const REQUEST_TIMEOUT = 9000;

function parseVersion(v) {
  return String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .map((x) => Number(x) || 0);
}

function compareVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function request(url, { headers = {}, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return reject(e);
    }
    const req = https.get(
      u,
      {
        headers: Object.assign({ 'User-Agent': 'DeskFlow-Updater', Accept: 'application/vnd.github+json' }, headers),
        timeout: REQUEST_TIMEOUT,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects < 5) {
          res.resume();
          return request(new URL(res.headers.location, u).toString(), { headers, redirects: redirects + 1 }).then(resolve, reject);
        }
        const chunks = [];
        res.on('error', reject);
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('检查更新超时')));
    req.on('error', reject);
  });
}

async function checkForUpdates({ currentVersion, repo = DEFAULT_REPO } = {}) {
  const api = `https://api.github.com/repos/${repo}/releases/latest`;
  let res;
  try {
    res = await request(api);
  } catch (e) {
    return { ok: false, error: '无法连接更新服务：' + ((e && e.message) || e) };
  }
  if (res.status === 404) return { ok: false, error: 'NO_RELEASE', repo };
  if (res.status === 403) return { ok: false, error: 'RATE_LIMIT', repo };
  if (res.status < 200 || res.status >= 300) return { ok: false, error: `更新服务返回 ${res.status}`, repo };
  let rel;
  try {
    rel = JSON.parse(res.body.toString('utf8'));
  } catch (_) {
    return { ok: false, error: '更新服务返回了无法解析的内容', repo };
  }
  const version = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
  if (!version) return { ok: false, error: '最新版本缺少版本号', repo };
  const latest = compareVersion(version, currentVersion) > 0;
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const asset = assets.find((a) => /\.exe$/i.test(a.name || '') && !/blockmap$/i.test(a.name || '')) || null;
  return {
    ok: true,
    latest,
    current: currentVersion,
    version,
    tag: rel.tag_name || version,
    page: rel.html_url || `https://github.com/${repo}/releases`,
    notes: String(rel.body || '').slice(0, 2000),
    publishedAt: rel.published_at || '',
    asset: asset ? { name: asset.name, url: asset.browser_download_url, size: asset.size || 0 } : null,
    repo,
  };
}

function download(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return reject(e);
    }
    const go = (target, redirects) => {
      const req = https.get(
        target,
        { headers: { 'User-Agent': 'DeskFlow-Updater' }, timeout: REQUEST_TIMEOUT },
        (res) => {
          const status = res.statusCode || 0;
          if (status >= 300 && status < 400 && res.headers.location && redirects < 6) {
            res.resume();
            return go(new URL(res.headers.location, target).toString(), redirects + 1);
          }
          if (status !== 200) {
            res.resume();
            return reject(new Error(`下载失败：HTTP ${status}`));
          }
          const total = Number(res.headers['content-length'] || 0);
          let got = 0;
          res.on('error', reject);
          const tmp = dest + '.part';
          const out = fs.createWriteStream(tmp);
          res.on('data', (c) => {
            got += c.length;
            if (onProgress) onProgress(got, total);
          });
          res.pipe(out);
          out.on('finish', () => {
            out.close(() => {
              try {
                // Windows 上 rename 不能覆盖已存在的安装包，先删旧文件
                try { fs.unlinkSync(dest); } catch (_) {}
                fs.renameSync(tmp, dest);
                resolve({ file: dest, bytes: got });
              } catch (e) {
                reject(e);
              }
            });
          });
          out.on('error', reject);
        }
      );
      req.on('timeout', () => req.destroy(new Error('下载超时')));
      req.on('error', reject);
    };
    go(u.toString(), 0);
  });
}

module.exports = { DEFAULT_REPO, compareVersion, checkForUpdates, download, parseVersion };
