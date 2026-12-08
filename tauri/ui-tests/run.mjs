/**
 * 前端契约压测：把所有页面放进真实 Chromium，注入 mock 的 Tauri IPC 跑一遍。
 *
 * 目的：把「装到用户机器上才发现」的运行时错误提前到本地/CI。
 *   1) 页面加载后 window.api 是否存在（浮层页漏引 api-shim.js 就是这么暴露的）
 *   2) 初始化 / 切视图 / 点控件 / 触发后端事件时有没有 TypeError
 *   3) 页面依赖的脚本与样式有没有 404
 *
 * 用法：node ui-tests/run.mjs [--chromium=/path/to/chrome]
 * 依赖：playwright（npm i -D playwright && npx playwright install chromium）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// playwright 可能装在项目本地，也可能是全局（npm i -g playwright），两种都试
const nodeRequire = createRequire(import.meta.url);
function loadPlaywright() {
  try { return nodeRequire('playwright'); } catch (_) {}
  try {
    const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
    return nodeRequire(path.join(root, 'playwright'));
  } catch (_) {
    console.error('找不到 playwright。装一下：npm i -D playwright && npx playwright install chromium');
    process.exit(2);
  }
}
const { chromium } = loadPlaywright();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../ui');
const MOCK = JSON.parse(fs.readFileSync(path.join(HERE, 'mock.json'), 'utf8'));
const PORT = 17893;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

// 假扮 Tauri 的 asset 协议：跨源 host + 回显 origin 的 CORS 头。
// 只有这样才能真实覆盖「crossOrigin + 文件流」这条主路径，
// 否则 __assetUrl 返回 asset:// 时 chromium 直接加载失败，永远只走 data URL 兜底。
const PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/fake-asset') {
    res.writeHead(200, {
      'content-type': 'image/png',
      'access-control-allow-origin': req.headers.origin || '*',
      'cache-control': 'no-store',
    });
    return res.end(PX);
  }
  if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404); return res.end('not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});

const exeArg = process.argv.slice(2).find((a) => a.startsWith('--chromium='));
const CHROME = exeArg ? exeArg.split('=')[1] : (process.env.CHROME_PATH || undefined);

function initScript(mock) {
  const listeners = {};
  let seq = 100;
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: 'main' }, currentWebview: { label: 'main' },
      windows: [{ label: 'main' }], webviews: [{ label: 'main' }],
    },
    invoke: (cmd, a) => {
      if (cmd === 'plugin:event|listen') { if (a && a.event) listeners[a.event] = a.handler; return Promise.resolve(seq++); }
      if (cmd === 'plugin:event|unlisten' || cmd === 'plugin:event|emit') return Promise.resolve();
      if (typeof cmd === 'string' && cmd.startsWith('plugin:')) return Promise.resolve({ ok: true });
      const d = mock[cmd];
      return Promise.resolve(d === undefined ? { ok: true } : JSON.parse(JSON.stringify(d)));
    },
    transformCallback: (fn, once) => {
      const id = seq++;
      window['_' + id] = (payload) => { if (once) delete window['_' + id]; fn(payload); };
      return id;
    },
    convertFileSrc: (p) => 'http://asset.localhost/' + encodeURIComponent(p),
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  window.__mockFire = (ev, payload) => {
    const id = listeners[ev];
    if (id && window['_' + id]) {
      try { window['_' + id]({ event: ev, id: 0, payload }); }
      catch (e) { (window.__fireErrs = window.__fireErrs || []).push(ev + ': ' + (e.stack || e.message)); }
    }
  };
  window.__listeners = () => Object.keys(listeners);
  // 把 asset 地址指向跨源 http（127.0.0.1 与页面 localhost 不同源），
  // 模拟真实环境里 asset.localhost 与 tauri.localhost 不同源的情形。
  // 用只读属性挡住 api-shim.js 的赋值（shim 不是严格模式，赋值静默失败）。
  Object.defineProperty(window, '__assetUrl', {
    configurable: false,
    get: () =>
      (p) => {
        const s = String(p == null ? '' : p).trim();
        if (!s) return '';
        if (/^(data:|blob:|https?:)/i.test(s)) return s;
        return 'http://127.0.0.1:' + location.port + '/fake-asset?p=' + encodeURIComponent(s);
      },
    set: () => {},
  });
  window.__rawErrs = [];
  window.addEventListener('error', (ev) => {
    window.__rawErrs.push((ev.error && ev.error.stack) || (ev.message + ' @ ' + ev.filename + ':' + ev.lineno));
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    window.__rawErrs.push('UNHANDLED ' + ((r && r.stack) || String(r)));
  });
}

const PAYLOADS = [undefined, null, {}, [], '', 0, true,
  { msg: '测试', type: 'ok' }, { percent: 50, speed: '1x', file: '/x/a.mp4', bytes: 100 },
  { rec: { ms: 5000, bytes: 1000 } }, { frames: 10, height: 200, hint: '滚' },
  { x: 1, y: 2 }, { paused: true }, { text: '提醒', dueAt: Date.now() + 60000 }];

async function checkPage(browser, file, opts = {}) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 780 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push('[pageerror] ' + String((e.stack || e.message)).split('\n').slice(0, 4).join(' | ')));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('[console] ' + m.text().slice(0, 240)); });
  page.on('response', (r) => { if (r.status() >= 400) errs.push('[HTTP ' + r.status() + '] ' + r.url().replace('http://localhost:' + PORT, '')); });

  await page.addInitScript(initScript, MOCK);
  await page.goto('http://localhost:' + PORT + '/' + file, { waitUntil: 'load' });
  await page.waitForTimeout(opts.wait ?? 1200);

  const hasApi = await page.evaluate(() => typeof window.api === 'object' && window.api !== null);
  // 光有 window.api 不够：曾被调用但没映射的方法会在点上才炸（copyText 就属于这类）
  const missingMembers = await page.evaluate(() => {
    if (!window.api) return [];
    const need = ['copyText', 'clipList', 'shotList', 'remList', 'vfCaps', 'probeWindowCaps'];
    return need.filter((k) => typeof window.api[k] !== 'function');
  });

  let detail = null;
  if (opts.main) {
    const views = ['search', 'desktop', 'shots', 'clipboard', 'record', 'compress', 'memo', 'settings', 'categories', 'organizer', 'home'];
    for (const v of views) {
      await page.evaluate((v) => { try { switchView(v); } catch (e) { window.__rawErrs.push('switchView ' + v + ': ' + e.message); } }, v);
      await page.waitForTimeout(350);
    }
    const clicked = await page.evaluate(async () => {
      const seen = new Set();
      for (const el of [...document.querySelectorAll('button, .nav-item, [data-act], [data-rem-act]')].slice(0, 160)) {
        const key = (el.id || '') + '|' + (el.textContent || '').trim().slice(0, 20);
        if (seen.has(key)) continue; seen.add(key);
        try { el.click(); } catch (_) {}
        await new Promise((r) => setTimeout(r, 30));
      }
      return { clicked: seen.size };
    });
    detail = { views: views.length, clicked: clicked.clicked };

    // 「页面不崩」不等于「功能正确」：mock 里放了非空数据，就必须真的渲染到 DOM 上。
    // 之前 mock 全是空数组，页面只画了空态，等于没测到列表渲染这条链路。
    detail.renders = await page.evaluate(async () => {
      const out = [];
      const check = async (view, want, label) => {
        try {
          switchView(view);
          await new Promise((r) => setTimeout(r, 800));
          const t = document.body.innerText || '';
          out.push({ label, want, ok: t.includes(want) });
        } catch (e) {
          out.push({ label, want, ok: false, err: e.message });
        }
      };
      await check('memo', '喝水提醒XYZ', '提醒列表');
      await check('record', 'RECXYZ', '录制列表');
      await check('compress', '小体积', '压缩档位');
      return out;
    });
  }

  const fired = await page.evaluate((payloads) => {
    const names = window.__listeners ? window.__listeners() : [];
    for (const n of names) for (const p of payloads) { try { window.__mockFire(n, p); } catch (_) {} }
    return { names: names.length, errs: window.__fireErrs || [] };
  }, PAYLOADS);
  await page.waitForTimeout(400);

  // canvas 污染回归：asset 协议载图 → 画进 canvas → toDataURL 必抛
  // SecurityError: Tainted canvases may not be exported。
  // 这里真的调用一次导出，脏了就报错，避免「页面不崩但保存必失败」再漏出去。
  let taint = null;
  if (opts.taint) {
    taint = await page.evaluate(async (sel) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const el = document.querySelector(sel);
      for (let i = 0; i < 60; i++) {
        if (el && (sel === '#cv' ? el.width > 1 : el.complete && el.naturalWidth)) break;
        await wait(50);
      }
      try {
        if (sel === '#cv') {
          el.toDataURL('image/png');
        } else {
          const c = document.createElement('canvas');
          c.width = 8;
          c.height = 8;
          const ctx = c.getContext('2d');
          if (el && el.naturalWidth) ctx.drawImage(el, 0, 0, 8, 8);
          c.toDataURL('image/png');
        }
        return { ok: true, src: String((el && el.src) || '').slice(0, 26) };
      } catch (e) {
        return {
          ok: false,
          err: e.name + ': ' + e.message,
          src: String((el && el.src) || '').slice(0, 26),
        };
      }
    }, opts.taint);
  }

  const raw = await page.evaluate(() => window.__rawErrs || []);
  const boot = await page.evaluate(() => (window.__bootErrors || []).slice());
  await page.close();
  return { file, hasApi, missingMembers, errs, raw, boot, fired, detail, taint };
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  const pages = [
    { file: 'index.html', main: true, wait: 2500 },
    { file: 'board.html?id=B1' }, { file: 'desktop.html' }, { file: 'rec-hud.html' },
    { file: 'scroll-hud.html' }, { file: 'countdown.html' }, { file: 'reminder.html' },
    { file: 'editor.html?id=x', taint: '#cv' }, { file: 'pin.html?id=x&src=/x/a.png', taint: '#img' }, { file: 'overlay.html', taint: '#bg' },
    { file: 'overlay-probe.html' }, { file: 'cursor-layer.html' },
  ];

  let failed = 0;
  for (const p of pages) {
    const r = await checkPage(browser, p.file, p);
    const problems = [];
    if (!r.hasApi) problems.push('window.api 不存在（页面没引 api-shim.js，或 shim 自己崩在挂载前）');
    if (r.missingMembers && r.missingMembers.length) problems.push('shim 缺方法: ' + r.missingMembers.join(', '));
    if (r.raw.length) problems.push(...r.raw.map((e) => '未捕获: ' + String(e).split('\n')[0]));
    if (r.boot.length) problems.push(...r.boot.map((e) => 'boot-guard: ' + e));
    if (r.fired.errs.length) problems.push(...r.fired.errs.map((e) => '事件处理器: ' + String(e).split('\n')[0]));
    if (r.taint && !r.taint.ok) problems.push('canvas 被污染(' + r.taint.src + '): ' + r.taint.err);
    // 底图必须真的加载进来。至于是 asset 协议还是 data URL 都行，
    // 关键是上面的 taint 检查——画进 canvas 后必须还能导出。
    if (p.taint && p.taint !== '#cv' && r.taint && !r.taint.src) {
      problems.push('底图没有加载到任何 src');
    }
    const httpErrs = r.errs.filter((e) => e.startsWith('[HTTP') && !e.includes('favicon'));
    const other = r.errs.filter((e) => !e.startsWith('[HTTP') && !e.includes('favicon'));
    if (other.length) problems.push(...other.map((e) => e.slice(0, 200)));
    if (httpErrs.length) problems.push(...httpErrs);
    if (problems.length) failed++;
    console.log((problems.length ? 'FAIL' : 'PASS') + '  ' + p.file.padEnd(22) + ' api=' + (r.hasApi ? 'ok' : 'MISSING') + ' listeners=' + r.fired.names);
    for (const x of problems.slice(0, 8)) console.log('        ' + x);
    if (p.main && r.detail) console.log('        视图 ' + r.detail.views + ' 个 · 控件 ' + r.detail.clicked + ' 个');
    if (p.main && r.detail && r.detail.renders) {
      for (const x of r.detail.renders) {
        console.log('        ' + (x.ok ? '渲染OK' : '渲染FAIL') + '  ' + x.label + ' 期望包含「' + x.want + '」' + (x.err ? ' · ' + x.err : ''));
        if (!x.ok) failed++;
      }
    }
    if (p.main) for (const e of r.errs.slice(0, 6)) console.log('        [raw] ' + e);
  }

  await browser.close();
  server.close();
  console.log('\n结果：' + (pages.length - failed) + '/' + pages.length + ' 通过');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
