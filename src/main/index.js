'use strict';
/**
 * DeskFlow 桌面效率工作台 — 主进程入口
 * 职责：窗口与生命周期、截图捕获编排、IPC 网关、全局快捷键、钉图窗口
 */
const { app, BrowserWindow, ipcMain, dialog, screen, desktopCapturer, globalShortcut, shell, clipboard, nativeImage, Menu, Tray, session, Notification, protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const fsp = fs.promises;
const os = require('os');
const { spawn, spawnSync, execFile } = require('child_process');

const { Store } = require('./store');
const rules = require('./rules');
const organizer = require('./organizer');
const { searchAsync } = require('./search');
const { ShotService } = require('./shots');
const { Recorder } = require('./recorder');
const { Compressor } = require('./compressor');
const { Boards } = require('./boards');
const { ClipStore } = require('./clip');
const { Reminders } = require('./reminders');
const { ScrollSession } = require('./scroll');
const clipImg = require('./clipboard-image');
const ocrEngine = require('./ocr');
const guard = require('./capture-guard');
const updater = require('./updater');

const APP_NAME = 'DeskFlow 桌面效率工作台';
app.setName(APP_NAME);

let mainWindow = null;
let reminders = null;
let reminderWin = null;
let reminderCurrent = null;
let reminderQueue = [];
let reminderTimer = null;
let overlayWindow = null;
let overlayDisplay = null;
let store = null;
let shotService = null;
let boards = null;
let clipStore = null;
let winDrag = null;
let boardFloatWin = null;
let deskLayerWin = null;
let deskWatchTimer = null;
let deskHotId = '';
let deskHits = [];
let deskIgnoring = true;
let desktopIconsHidden = false;
// 只有“本应用主动收起”的图标才在退出时恢复；用户本来隐藏的不要动
let desktopIconsOwned = false;
let appDataDir = null;
const pinWindows = new Set();
let pinClickThrough = false;

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/** 主窗口可见时用页面 toast，隐藏时退化为系统通知，保证每个动作都有反馈 */
function notify(title, body) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    send('toast', { msg: title + (body ? ' · ' + body : ''), type: 'ok' });
    return;
  }
  try {
    if (Notification.isSupported()) new Notification({ title, body: body || '', silent: true }).show();
  } catch (_) {}
}

/* ------------------------- 开机自启（登录项） ------------------------- */
/**
 * Windows 上就是写 HKCU\...\Run，不需要管理员权限。
 * 关键点：登录启动必须带 `--hidden`，否则每次开机都会把工作台窗口弹出来。
 * 写完立刻回读，避免"界面显示已开启、系统里其实没写进去"（安全软件会静默拦截）。
 */
/**
 * 登录项状态读取。
 *
 * 坑：Windows 上 Electron 的 `getLoginItemSettings()` **不带参数时，会用"当前进程的启动参数"去比对**。
 * 我们写入的是 `exe --hidden`，而当前进程是用户双击启动（没有 --hidden），于是回读永远是
 * openAtLogin=false —— 界面就会误报"系统没有接受这次设置"，其实注册表早就写进去了。
 * 正确的读法是带上同样的 path/args，并且再看 launchItems，最后用注册表兜底。
 */
function loginItemStateSync() {
  if (process.platform !== 'win32') return { supported: false, openAtLogin: false };
  try {
    const withArgs = app.getLoginItemSettings({ path: process.execPath, args: ['--hidden'] });
    const items = Array.isArray(withArgs.launchItems) ? withArgs.launchItems : [];
    const self = items.find((it) => String(it.path || '').toLowerCase() === String(process.execPath).toLowerCase());
    const on = !!(withArgs.openAtLogin || (self && self.enabled));
    return { supported: true, openAtLogin: on };
  } catch (_) {
    return { supported: true, openAtLogin: false };
  }
}

/** 注册表兜底：直接看 HKCU\...\Run 里有没有我们这条 */
async function loginItemInRegistry() {
  if (process.platform !== 'win32') return false;
  const r = await runReg(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run']);
  if (!r || !r.ok) return false;
  const exe = String(process.execPath).toLowerCase();
  return String(r.out || '').toLowerCase().includes(exe);
}

const LOGIN_VALUE = 'DeskFlow';
const LOGIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

/** 直接查我们这条 value：比"扫整个 Run 找 exe 路径"更准，也不会被别的同名项干扰 */
async function loginItemValue() {
  if (process.platform !== 'win32') return { exists: false };
  const r = await runReg(['query', LOGIN_RUN_KEY, '/v', LOGIN_VALUE]);
  if (!r || !r.ok) return { exists: false };
  const out = String(r.out || '');
  const exe = String(process.execPath);
  return { exists: out.toLowerCase().includes(exe.toLowerCase()), out };
}

async function loginItemState() {
  if (process.platform !== 'win32') return { supported: false, openAtLogin: false };
  const sync = loginItemStateSync();
  if (sync.openAtLogin) return sync;
  // 参数比对失败时不要立刻下结论：注册表里有就算开了
  const v = await loginItemValue().catch(() => ({ exists: false }));
  if (v.exists) return { supported: true, openAtLogin: true };
  const inReg = await loginItemInRegistry().catch(() => false);
  return { supported: true, openAtLogin: !!inReg };
}

/** 兜底：绕过 Electron 直接写 HKCU\\...\\Run（安全软件更常见的做法是"放行一次注册表写入"） */
async function writeLoginItemDirect(enabled) {
  if (process.platform !== 'win32') return { ok: false };
  const exe = process.execPath;
  if (enabled) {
    const data = `"${exe}" --hidden`;
    const r = await runReg(['add', LOGIN_RUN_KEY, '/v', LOGIN_VALUE, '/t', 'REG_SZ', '/d', data, '/f']);
    return { ok: !!r.ok, error: r.ok ? '' : r.out };
  }
  const r = await runReg(['delete', LOGIN_RUN_KEY, '/v', LOGIN_VALUE, '/f']);
  const absent = /unable to find|找不到|无法找到/i.test(String(r.out || ''));
  return { ok: !!r.ok || absent, error: r.ok ? '' : r.out };
}

async function setAutoLaunch(enabled, hiddenArg = '--hidden') {
  if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 支持开机自启', supported: false };
  if (!app.isPackaged) {
    return { ok: false, error: '开发模式不写登录项（打包安装后可用）', supported: false };
  }
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: process.execPath,
      args: enabled ? [hiddenArg] : [],
    });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), supported: true };
  }
  // 回读：参数一致的 openAtLogin → launchItems → 注册表，三者任一命中就认为成功。
  // 都不行就绕过 Electron 直接写 Run 键再验一次 —— 这一步能覆盖"系统或安全软件只拦了 API"的情况。
  let st = await loginItemState();
  if (!!st.openAtLogin !== !!enabled) {
    await writeLoginItemDirect(!!enabled).catch(() => {});
    st = await loginItemState();
  }
  if (!!st.openAtLogin !== !!enabled) {
    return {
      ok: false,
      error: enabled
        ? '系统没有接受这次设置（可能被安全软件拦截）。已尝试写入登录项，请到「任务管理器 → 启动」里确认 DeskFlow 是否存在'
        : '取消失败：登录项还在，请到「任务管理器 → 启动」里手动禁用',
      supported: true,
      openAtLogin: st.openAtLogin,
    };
  }
  return { ok: true, supported: true, openAtLogin: st.openAtLogin };
}

function createMainWindow() {
  const iconImg = appIconImage();
  mainWindow = new BrowserWindow(Object.assign({
    width: 1280,
    height: 840,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    backgroundColor: '#f5f3ed',
    title: APP_NAME,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f5f3ed', symbolColor: '#5c5c53', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      /* 必须关掉后台节流：录制就发生在主窗口的渲染进程里（startRecording 会先 hide() 本窗），
         页面一旦 hidden，Chromium 会停掉 rAF、把 setTimeout 压到 1/s，屏幕流的帧也不再投递。
         实测隐藏 2.5s：默认节流只出 29 帧（录制产物 1 帧/10KB），关掉后 179 帧/76KB。
         代价是隐藏期间定时器仍按原频率跑，主窗口本身没有常驻动画循环，可以接受。 */
      backgroundThrottling: false,
    },
  }, iconImg && !iconImg.isEmpty() ? { icon: iconImg } : {}));
  // 再显式设一次：某些 Windows 版本对 BrowserWindow 构造参数里的 icon 不认，
  // 但 WM_SETICON 走 setIcon 一定生效
  try {
    if (iconImg && !iconImg.isEmpty() && typeof mainWindow.setIcon === 'function') mainWindow.setIcon(iconImg);
  } catch (_) {}
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  const bootT0 = bootPhases ? bootPhases.t0 : Date.now();
  mainWindow.webContents.once('did-finish-load', () => {
    if (bootPhases) bootPhases.didFinishLoad = Date.now() - bootT0;
    if (process.env.DESKFLOW_PERF || process.env.DESKFLOW_E2E) console.log('[boot] did-finish-load', Date.now() - bootT0, 'ms');
  });
  // 首屏 12 秒还没加载完：记一条，用户来报"卡住"时能直接对上
  setTimeout(() => {
    if (!bootPhases || bootPhases.firstPaint) return;
    console.warn('[boot] slow-start', JSON.stringify(bootPhases));
  }, 12000);
  if (process.env.DESKFLOW_E2E) {
    mainWindow.webContents.on('console-message', (_e, level, message) => console.log('[renderer]', message));
  }
  if (process.env.DESKFLOW_SMOKE_OUT) {
    mainWindow.webContents.on('console-message', (_e, level, message) => console.log('[renderer]', level, message));
    mainWindow.webContents.on('preload-error', (_e, p, err) => console.log('[preload-error]', p, err && err.message));
  }
  mainWindow.once('ready-to-show', () => {
    // 冷启动就带 --action=capture / record 时不要亮窗口：亮了就会被截进去
    const quiet = startupHidden || startupAction === 'capture' || startupAction === 'record';
    // 不立刻 show：等渲染层把首帧画出来再显示。
    // 装完第一次启动时，Windows Defender 在扫刚解压的 ~300MB 文件，窗口如果先显示、主线程又被
    // 磁盘/杀软拖住几秒，系统就会给它盖上"未响应"的灰窗（你截图里那个）。
    // 窗口在画完之前一直不可见，就不存在"卡住的可见窗口"；3.5s 兜底保证渲染层异常时仍能看到界面。
    mainWindow.__allowShow = !quiet;
    if (!quiet) {
      // 首帧信号可能比 ready-to-show 还早到（极快的机器），那就现在显示
      if (bootPhases && bootPhases.firstPaint) mainWindow.show();
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.__allowShow && !mainWindow.isVisible()) mainWindow.show();
      }, 3500);
    }
    try {
      applyTitleTheme('light');
    } catch (_) {}
  });
  mainWindow.on('close', (e) => {
    const cfg = store ? store.getConfig() : {};
    if (!app.isQuitting && tray && cfg.closeToTray !== false) {
      e.preventDefault();
      mainWindow.hide();
      notify('DeskFlow 仍在后台', '托盘图标可随时打开；要彻底退出请用托盘菜单「退出」');
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

/* ------------------------- 截图捕获 ------------------------- */

function dataUrlToBuffer(dataUrl) {
  const base64 = String(dataUrl).split(',')[1] || '';
  return Buffer.from(base64, 'base64');
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 抓屏前把主窗口"真正"从合成层上摘掉。
 *
 * 以前的写法是 `if (visible) mainWindow.hide()` 然后立刻抓屏 —— hide() 只是向 DWM 提请求，
 * Windows 还会把最后一帧合成 100~200ms，于是截图里经常出现半透明的 DeskFlow 窗口，
 * 偶尔干脆是一整帧黑色（DWM 正在切换）。这里先把窗口透明度归零再 hide，等合成层稳定，
 * 并且把等待时间记进 perf，出问题能一眼看出是"藏窗没藏干净"还是"抓屏本身失败"。
 */
async function hideMainForCapture() {
  if (!mainWindow || mainWindow.isDestroyed()) return { hidden: false, waited: 0 };
  if (!mainWindow.isVisible()) return { hidden: false, waited: 0 };
  const t0 = Date.now();
  try {
    mainWindow.setOpacity(0);
  } catch (_) {}
  try {
    mainWindow.hide();
  } catch (_) {}
  await wait(process.platform === 'win32' ? 200 : 80);
  try {
    mainWindow.setOpacity(1);
  } catch (_) {}
  return { hidden: true, waited: Date.now() - t0 };
}

/** 抓屏时顺手把"贴在桌面上的自家浮层"收起来：桌面格子层、格子浮窗会被一起拍进去 */
function hideAuxForCapture() {
  const hidden = [];
  [deskLayerWin, boardFloatWin].forEach((w) => {
    try {
      if (w && !w.isDestroyed() && w.isVisible()) {
        w.hide();
        hidden.push(w);
      }
    } catch (_) {}
  });
  return hidden;
}

function restoreAuxAfterCapture(hidden) {
  (hidden || []).forEach((w) => {
    try {
      if (w && !w.isDestroyed()) w.showInactive();
    } catch (_) {}
  });
}

/** 拿一张 PNG 判"是不是废片"（全黑帧） */
function frameHealth(file) {
  try {
    const img = nativeImage.createFromPath(file);
    if (!img || img.isEmpty()) return { black: true, sampled: 0, reason: 'decode' };
    const size = img.getSize();
    // 2880×1800 全量遍历太慢，缩到 640 宽再抽样
    const small = size.width > 640 ? img.resize({ width: 640, quality: 'good' }) : img;
    const stats = guard.lumaStats(small.toBitmap());
    return Object.assign({ black: guard.isMostlyBlack(stats) }, stats);
  } catch (_) {
    return { black: false, sampled: 0 };
  }
}

/** 单次抓屏：宿主脚本 → 原生 → desktopCapturer，任一条成功即返回 */
async function grabDisplayOnce(display) {
  const hosted = await captureDisplayHosted(display).catch(() => null);
  const native = hosted || (process.platform === 'win32' ? null : await captureDisplayNative(display).catch(() => null));
  if (native && native.file) return native;
  const source = await captureScreenOfDisplay(display);
  if (source && !source.thumbnail.isEmpty()) {
    const sz = source.thumbnail.getSize();
    const file = path.join(os.tmpdir(), `deskflow-overlay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    try {
      fs.writeFileSync(file, source.thumbnail.toPNG());
      return { file, width: sz.width, height: sz.height, scale: display.scaleFactor || 1, source: 'capturer' };
    } catch (_) {
      return null;
    }
  }
  return null;
}

/** 取指定显示器的屏幕源；display_id 为空时按显示器顺序回退 */
async function captureScreenOfDisplay(display) {
  const thumbSize = {
    width: Math.max(1, Math.round(display.size.width * display.scaleFactor)),
    height: Math.max(1, Math.round(display.size.height * display.scaleFactor)),
  };
  let sources = [];
  try {
    sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: thumbSize, fetchWindowIcons: false });
  } catch (e) {
    sources = [];
  }
  if (!sources.length) return null;
  const byId = sources.find((s) => s.display_id && String(s.display_id) === String(display.id));
  if (byId) return byId;
  const displays = screen.getAllDisplays();
  const idx = displays.findIndex((d) => d.id === display.id);
  if (idx >= 0 && sources[idx]) return sources[idx];
  return sources[0];
}

/**
 * 物理像素直接抓屏（Windows）：调 capture.ps1 用 GDI CopyFromScreen 取屏幕缓冲区原图。
 * 相比 desktopCapturer 的好处：不经过 Chromium 的缩略图缩放，尺寸/位置一对一，
 * 200% DPI 或多屏也不会出现错位、重复任务栏这类"看起来像另一个桌面"的问题。
 * 非 Windows 或脚本失败时返回 null，调用方回退到 desktopCapturer。
 */
function nativeScript(name) {
  // 打包后 ps1 在 app.asar.unpacked 里（见 build.asarUnpack），asar 里的路径 powershell 读不到
  const base = __dirname.includes('app.asar') ? __dirname.replace('app.asar', 'app.asar.unpacked') : __dirname;
  return path.join(base, '..', 'native', name);
}

/**
 * 枚举可见顶层窗口的物理像素矩形，供覆盖层做“微信式点选窗口”。
 * desktopCapturer 的窗口源只有缩略图、没有屏幕坐标，所以这里走一次 User32。
 * 任何失败都返回空数组：窗口识别是增强能力，不能把截图主流程拖垮。
 */
function listWindowRects(excludePid) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const script = nativeScript('windows.ps1');
  if (!fs.existsSync(script)) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-ExcludePid', String(excludePid || 0)],
      { windowsHide: true, timeout: 3500, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        try {
          const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
          const start = text.indexOf('[');
          const end = text.lastIndexOf(']');
          if (start < 0 || end <= start) return resolve([]);
          const arr = JSON.parse(text.slice(start, end + 1));
          resolve(
            (Array.isArray(arr) ? arr : [])
              .map((w) => ({
                hwnd: Number(w.hwnd) || 0,
                pid: Number(w.pid) || 0,
                x: Number(w.x) || 0,
                y: Number(w.y) || 0,
                w: Number(w.w) || 0,
                h: Number(w.h) || 0,
                title: String(w.title || ''),
                cls: String(w.cls || ''),
              }))
              .filter((w) => w.w >= 60 && w.h >= 40 && w.title)
          );
        } catch (_) {
          resolve([]);
        }
      }
    );
  });
}

/**
 * 某一屏幕坐标下的 UI 元素矩形（物理像素），由内向外最多 5 层。
 * 走 UI Automation：能拿到按钮/输入框/表格这类控件边界，窗口级识别给不了。
 * 单次调用要起一次 PowerShell（100~300ms），所以只在指针停稳后按需调用，
 * 结果在主进程按坐标做短缓存；任何失败都返回空数组，绝不影响截图主流程。
 */
const elementRectCache = new Map();
function listElementRects(physX, physY) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const key = physX + ',' + physY;
  const hit = elementRectCache.get(key);
  if (hit && Date.now() - hit.at < 1200) return Promise.resolve(hit.rects);
  const script = nativeScript('uielements.ps1');
  if (!fs.existsSync(script)) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-X', String(physX), '-Y', String(physY)],
      { windowsHide: true, timeout: 2500, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        let rects = [];
        try {
          const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
          const start = text.indexOf('[');
          const end = text.lastIndexOf(']');
          const raw = start >= 0 && end > start ? JSON.parse(text.slice(start, end + 1)) : JSON.parse(text || '[]');
          const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
          rects = arr
            .map((r) => ({
              x: Number(r.x) || 0,
              y: Number(r.y) || 0,
              w: Number(r.w) || 0,
              h: Number(r.h) || 0,
              name: String(r.name || ''),
              type: String(r.type || ''),
            }))
            .filter((r) => r.w >= 8 && r.h >= 8);
        } catch (_) {
          rects = [];
        }
        // 只留最近 80 个点，避免长截图会话里无限增长
        if (elementRectCache.size > 80) elementRectCache.clear();
        elementRectCache.set(key, { at: Date.now(), rects });
        resolve(rects);
      }
    );
  });
}

/**
 * 常驻抓屏宿主：把"一次截图起一个 powershell"改成"一直开着一个"。
 * 冷启动 + Add-Type + GDI+ 装载是 1~2 秒延迟的大头，去掉它之后单次只剩 BitBlt + PNG 编码。
 */
const capHost = {
  child: null,
  ready: false,
  pending: null,
  buf: '',
  starting: null,
  broken: 0,

  script() {
    return nativeScript('capture-host.ps1');
  },

  ensure() {
    if (process.platform !== 'win32') return Promise.resolve(false);
    if (this.child && this.ready) return Promise.resolve(true);
    if (this.starting) return this.starting;
    const script = this.script();
    if (!fs.existsSync(script)) return Promise.resolve(false);
    this.starting = new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        this.starting = null;
        resolve(v);
      };
      let child;
      try {
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
          windowsHide: true,
        });
      } catch (_) {
        return done(false);
      }
      this.child = child;
      this.ready = false;
      this.buf = '';
      const to = setTimeout(() => {
        try {
          child.kill();
        } catch (_) {}
        done(false);
      }, 5000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.buf += chunk;
        let idx;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          if (line === 'READY') {
            clearTimeout(to);
            this.ready = true;
            done(true);
            continue;
          }
          const pend = this.pending;
          this.pending = null;
          if (!pend) continue;
          if (line.startsWith('OK')) pend.resolve(line.split(/\s+/).slice(1).map(Number));
          else pend.reject(new Error(line.replace(/^ERR\s*/, '') || 'capture failed'));
        }
      });
      child.on('error', () => {
        clearTimeout(to);
        this.ready = false;
        this.child = null;
        done(false);
      });
      child.on('close', () => {
        clearTimeout(to);
        this.ready = false;
        this.child = null;
        this.starting = null;
        const pend = this.pending;
        this.pending = null;
        if (pend) pend.reject(new Error('capture host exited'));
        done(false);
      });
    });
    return this.starting;
  },

  async warm() {
    if (process.platform !== 'win32') return false;
    if (this.ready) return true;
    return this.ensure().catch(() => false);
  },

  async capture(px, py, pw, ph, out, raw) {
    if (!(await this.ensure())) throw new Error('no host');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending && this.pending.reject === reject) this.pending = null;
        this.broken += 1;
        try {
          if (this.child) this.child.kill();
        } catch (_) {}
        reject(new Error('capture timeout'));
      }, 4000);
      this.pending = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      try {
        this.child.stdin.write(`${raw ? 'RAW ' : ''}${px} ${py} ${pw} ${ph} ${out}\n`);
      } catch (e) {
        clearTimeout(timer);
        this.pending = null;
        reject(e);
      }
    });
  },
};

function captureDisplayHosted(display) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const b = display.bounds || { x: 0, y: 0 };
  const scale = display.scaleFactor || 1;
  const px = Math.round(b.x * scale);
  const py = Math.round(b.y * scale);
  const pw = Math.max(2, Math.round((display.size ? display.size.width : b.width) * scale));
  const ph = Math.max(2, Math.round((display.size ? display.size.height : b.height) * scale));
  const out = path.join(os.tmpdir(), `deskflow-native-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
  return capHost
    .capture(px, py, pw, ph, out)
    .then(() => {
      const st = fs.statSync(out);
      if (st.size < 1024) throw new Error('empty');
      const probe = nativeImage.createFromPath(out);
      const sz = probe.getSize();
      if (Math.abs(sz.width - pw) > 2 || Math.abs(sz.height - ph) > 2) throw new Error('size mismatch');
      return { file: out, width: sz.width, height: sz.height, scale, source: 'native' };
    })
    .catch(() => null);
}

/**
 * 抓屏幕上的任意物理像素矩形到文件。滚动截图逐帧调用，必须串行。
 * 优先常驻宿主（快、无窗口缩略图缩放），失败再回退 desktopCapturer。
 */
async function captureRectToFile(display, rect, out) {
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  const w = Math.max(2, Math.round(rect.w));
  const h = Math.max(2, Math.round(rect.h));
  if (process.platform === 'win32') {
    try {
      await capHost.capture(x, y, w, h, out);
      const st = fs.statSync(out);
      if (st.size > 1024) return true;
    } catch (_) {}
  }
  try {
    const scale = display.scaleFactor || 1;
    const originX = Math.round(display.bounds.x * scale);
    const originY = Math.round(display.bounds.y * scale);
    const fullW = Math.max(2, Math.round(display.size.width * scale));
    const fullH = Math.max(2, Math.round(display.size.height * scale));
    const src = await captureScreenOfDisplay(display);
    if (!src || src.thumbnail.isEmpty()) return false;
    const img = src.thumbnail;
    const sz = img.getSize();
    const kx = sz.width / fullW;
    const ky = sz.height / fullH;
    const crop = img.crop({
      x: Math.max(0, Math.round((x - originX) * kx)),
      y: Math.max(0, Math.round((y - originY) * ky)),
      width: Math.max(1, Math.round(w * kx)),
      height: Math.max(1, Math.round(h * ky)),
    });
    if (!crop || crop.isEmpty()) return false;
    // 直接把位图交给拼接器：省掉一轮 PNG 编码 + 落盘 + 读盘 + 解码，
    // 4K 一帧能省几十毫秒，滚动截图不再一帧一卡
    return crop;
  } catch (_) {
    return false;
  }
}

/**
 * 滚动截图专用：向常驻宿主要一帧 BGRA 原始位图（不出 PNG、不回读解码）。
 * 任何异常/尺寸不符返回 null，由调用方回退到 PNG 路径，绝不让滚动截图因此失败。
 */
async function captureRectRaw(display, rect, outRaw) {
  if (process.platform !== 'win32') return null;
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  const w = Math.max(2, Math.round(rect.w));
  const h = Math.max(2, Math.round(rect.h));
  try {
    await capHost.capture(x, y, w, h, outRaw, true);
    const st = fs.statSync(outRaw);
    if (st.size !== w * h * 4) return null;
    const bytes = await fsp.readFile(outRaw);
    try {
      fs.unlinkSync(outRaw);
    } catch (_) {}
    return { bytes, width: w, height: h };
  } catch (_) {
    try {
      fs.unlinkSync(outRaw);
    } catch (_2) {}
    return null;
  }
}

function captureDisplayNative(display) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const script = nativeScript('capture.ps1');
  if (!fs.existsSync(script)) return Promise.resolve(null);
  const b = display.bounds || { x: 0, y: 0 };
  const scale = display.scaleFactor || 1;
  const px = Math.round(b.x * scale);
  const py = Math.round(b.y * scale);
  const pw = Math.max(2, Math.round((display.size ? display.size.width : b.width) * scale));
  const ph = Math.max(2, Math.round((display.size ? display.size.height : b.height) * scale));
  const out = path.join(os.tmpdir(), `deskflow-native-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);

  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    let child;
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-X', String(px), '-Y', String(py), '-W', String(pw), '-H', String(ph), '-Out', out],
        { windowsHide: true }
      );
    } catch (_) {
      return finish(null);
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      finish(null);
    }, 6000);
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const st = fs.statSync(out);
        if (st.size < 1024) throw new Error('empty');
        const probe = nativeImage.createFromPath(out);
        const sz = probe.getSize();
        // 尺寸必须与物理像素一致，否则宁可回退，也不要显示一张错位的图
        if (Math.abs(sz.width - pw) > 2 || Math.abs(sz.height - ph) > 2) throw new Error(`size mismatch ${sz.width}x${sz.height} != ${pw}x${ph}`);
        finish({ file: out, width: sz.width, height: sz.height, scale, source: 'native' });
      } catch (_) {
        try {
          fs.unlinkSync(out);
        } catch (_) {}
        finish(null);
      }
    });
  });
}

let overlayMode = 'capture';
let overlayResolve = null;
let overlayShown = false;
let lastCapturePerf = null;
let pendingMarkShown = null;
let overlayConsumed = false;
let overlayReplacing = false;
let pendingOverlayShot = null;
let currentShotFile = '';
let protocolReady = false;

function settleOverlay(result) {
  const r = overlayResolve;
  overlayResolve = null;
  if (r) r(result);
}

async function openOverlay(mode) {
  const t0 = Date.now();
  const perf = { start: t0 };
  if (overlayWindow) {
    // 上一次截图窗还挂着：直接收掉再开新的（连点截图不应该被"上一张还没关"挡住）
    // 注意：destroy() 会触发旧窗口的 closed 处理器，那里会把主窗口/桌面浮层"还原"回来 ——
    // 正在开的新一轮截图就会把它们拍进去。用 overlayReplacing 让它这一次只做清理、不做还原。
    overlayReplacing = true;
    try {
      if (!overlayWindow.isDestroyed()) overlayWindow.destroy();
    } catch (_) {}
    overlayWindow = null;
    overlayResolve = null;
  }
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);

  // 先把主窗口藏起来再抓屏，避免把工作台自己截进去（hide 要等 DWM 真的摘掉窗口，见 hideMainForCapture）
  const wasVisible = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  const hid = await hideMainForCapture();
  const hidAux = hideAuxForCapture();

  // 抓屏和建窗现在真正并行：以前是 await 抓屏 → 再建窗 → 再加载页面，
  // 三段串行就是用户感觉到的"按了键 1~2 秒才出东西"。
  const tCap = Date.now();
  const shot = { file: '', w: 0, h: 0, source: 'capturer', tCap };
  perf.hideWait = hid.waited;
  const capPromise = (async () => {
    const attempts = [];
    for (let i = 0; i < 3; i += 1) {
      // 第一次抓得快一点（藏窗已经等过了），重抓才多留时间给 DWM
      await wait(i === 0 ? 40 : 160);
      let got = null;
      try {
        got = await grabDisplayOnce(display);
      } catch (_) {}
      if (!got || !got.file) {
        attempts.push({ i, got: false });
        continue;
      }
      const health = frameHealth(got.file);
      attempts.push({ i, got: true, src: got.source, black: !!health.black, mean: Math.round(health.mean || 0) });
      if (health.black) {
        // 三次都黑就别再"兜底存一张黑图"：宁可明确报错，也不让用户拿到一张全黑截图
        try {
          fs.unlinkSync(got.file);
        } catch (_) {}
        continue;
      }
      shot.file = got.file;
      shot.w = got.width;
      shot.h = got.height;
      shot.source = got.source;
      break;
    }
    perf.attempts = attempts;
    perf.capture = Date.now() - tCap;
    if (!shot.file) {
      const allBlack = attempts.length > 0 && attempts.every((a) => a.got && a.black);
      shot.error = allBlack
        ? '连续三次只抓到全黑画面：多为 HDR/独显直连/远程桌面/安全软件拦截抓屏，可先关闭 HDR 或改用「系统抓屏」再试'
        : '没能抓到屏幕画面：锁屏、远程桌面、显示器未就绪或被安全软件拦截都可能导致';
    }
    return shot;
  })();

  perf.prepare = 0;
  overlayMode = mode;
  overlayDisplay = display;
  return new Promise((resolve) => {
    overlayResolve = resolve;
    overlayWindow = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      frame: false,
      transparent: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      // 这几个开关以前是反的：fullscreenable:false + resizable:false 会让 Windows 把窗口
      // 夹到"工作区"（屏幕减去任务栏），覆盖层永远比屏幕矮 48px，画面被压扁、底部露出真任务栏。
      resizable: true,
      movable: false,
      fullscreenable: true,
      fullscreen: true,
      hasShadow: false,
      show: false,
      backgroundColor: '#000000',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    overlayWindow.setAlwaysOnTop(true, 'screen-saver');
    overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    overlayShown = false;
    perf.prepare = Date.now() - t0;

    const want = { x: display.bounds.x, y: display.bounds.y, width: display.bounds.width, height: display.bounds.height };
    const coverDisplay = () => {
      if (!overlayWindow || overlayWindow.isDestroyed()) return;
      try {
        overlayWindow.setBounds(want, false);
      } catch (_) {}
      const b = overlayWindow.getBounds();
      // Windows 会把窗口高度夹到"工作区"（任务栏上方），于是覆盖层比屏幕矮 48px：
      // 画面被压扁，底部露出真正的任务栏，看起来像"两个桌面"。这里重试一次，仍不行就退到真全屏。
      if (b.height < want.height - 1 || b.width < want.width - 1) {
        try {
          if (!overlayWindow.isFullScreen()) overlayWindow.setFullScreen(true);
        } catch (_) {}
      }
    };
    overlayWindow.__wantBounds = want;
    const markShown = () => {
      if (perf.visible) return;
      perf.visible = Date.now() - t0;
      lastCapturePerf = perf;
      if (process.env.DESKFLOW_PERF || process.env.DESKFLOW_E2E) {
        console.log('[perf] overlay', JSON.stringify(perf));
      }
    };
    pendingMarkShown = markShown;
    const reveal = () => {
      if (!overlayWindow || overlayWindow.isDestroyed() || overlayShown) return;
      overlayShown = true;
      markShown();
      coverDisplay();
      overlayWindow.show();
      setTimeout(coverDisplay, 60);
    };

    overlayWindow.loadFile(path.join(__dirname, '..', 'renderer', 'overlay.html'), {
      query: {
        mode,
        img: '',
        w: String(display.size.width),
        h: String(display.size.height),
        scale: String(display.scaleFactor || 1),
      },
    });
    if (process.env.DESKFLOW_E2E) {
      overlayWindow.webContents.on('console-message', (ev, level, message) => console.log('[overlay]', message));
    }
    overlayWindow.once('ready-to-show', () => {
      // 正常流程等渲染层把图画上屏后自己喊 ready；这里只做兜底，8 秒还没动静才强制显示
      setTimeout(reveal, 8000);
    });
    // 页面加载完 + 抓屏完成，两者都好了才推图，避免"推早了渲染层还没监听"
    let imgSent = false;
    // 渲染层可以主动来要图：Windows 上抓屏比建窗快，纯推送偶发丢消息 → 黑屏
    pendingOverlayShot = async () => {
      const r = await capPromise;
      if (!r || !r.file) return { ok: false, error: (r && r.error) || '抓屏失败' };
      currentShotFile = r.file;
      return { ok: true, path: r.file, sw: r.w, sh: r.h, src: r.source, url: 'deskflow://shot/current.png' };
    };
    const sendImage = async () => {
      if (imgSent) return;
      const r = await capPromise;
      if (!r || !r.file) {
        imgSent = true;
        if (overlayWindow && !overlayWindow.isDestroyed()) {
          overlayWindow.webContents.send('overlay:image', { error: (r && r.error) || '抓屏失败' });
        }
        return;
      }
      if (!overlayWindow || overlayWindow.isDestroyed()) return;
      imgSent = true;
      currentShotFile = r.file;
      // 底图一律用 data URL 传：不依赖路径拼接、不依赖协议注册、也不会把 canvas 标脏
      let dataUrl = '';
      let url = 'deskflow://shot/current.png';
      try {
        dataUrl = 'data:image/png;base64,' + (await fsp.readFile(r.file)).toString('base64');
      } catch (_) {}
      try {
        overlayWindow.webContents.send('overlay:image', { path: r.file, sw: r.w, sh: r.h, src: r.source, url, dataUrl });
      } catch (_) {}
    };
    overlayWindow.webContents.once('did-finish-load', () => {
      sendImage();
    });

    // 记下"这个窗口是谁"：连点截图时旧窗口是 destroy() 掉的，它的 closed 事件会在新窗口建好之后
    // 才派发。如果这时无条件 overlayWindow = null，就会把新窗口的引用抹掉（覆盖层关不掉、
    // 取消没反应、下一次截图判断"还挂着窗口"）。所以只清理属于自己的那份状态。
    const selfWin = overlayWindow;
    overlayWindow.on('closed', () => {
      if (overlayWindow === selfWin) { overlayWindow = null; overlayDisplay = null; }
      if (overlayResolve === resolve) settleOverlay(null);
      capPromise.then((r) => {
        if (r && r.file) {
          try {
            fs.unlinkSync(r.file);
          } catch (_) {}
        }
      });
      if (!overlayReplacing) {
        if (wasVisible && !overlayConsumed && mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
        restoreAuxAfterCapture(hidAux);
      }
      overlayReplacing = false;
      overlayConsumed = false;
    });
  });
}


/* ------------------------- 滚动截图 ------------------------- */
let scrollSession = null;
let scrollHud = null;
let scrollFinishing = false;
let scrollKeys = [];

function closeScrollHud() {
  const w = scrollHud;
  scrollHud = null;
  if (!w || w.isDestroyed()) return;
  try {
    w.removeAllListeners('closed');
    w.destroy();
  } catch (_) {}
}

function unregisterScrollKeys() {
  for (const key of scrollKeys) {
    try {
      globalShortcut.unregister(key);
    } catch (_) {}
  }
  scrollKeys = [];
}

function createScrollHud(display, selCss) {
  const wa = display.workArea || { x: display.bounds.x, y: display.bounds.y, width: display.size.width, height: display.size.height };
  const width = 560;
  const height = 64;
  const gap = 20;
  // 尽量把 HUD 放在选区外，减少“内容保护不可用时 HUD 被拼进长图”的概率
  const candidates = [
    { x: wa.x + wa.width - width - gap, y: wa.y + wa.height - height - gap },
    { x: wa.x + gap, y: wa.y + wa.height - height - gap },
    { x: wa.x + wa.width - width - gap, y: wa.y + gap },
    { x: wa.x + gap, y: wa.y + gap },
  ];
  const hit = (a, b) => a && b && a.x < b.x + b.w && a.x + width > b.x && a.y < b.y + b.h && a.y + height > b.y;
  const pick = candidates.find((c) => !hit(c, selCss)) || candidates[0];
  const x = Math.round(pick.x);
  const y = Math.round(pick.y);
  scrollHud = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  scrollHud.setAlwaysOnTop(true, 'screen-saver');
  scrollHud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // 关键：HUD 自己不能被 GDI 抓进滚动画面（Win10 2004+ 的 WDA_EXCLUDEFROMCAPTURE）
  try {
    scrollHud.setContentProtection(true);
  } catch (_) {}
  scrollHud.loadFile(path.join(__dirname, '..', 'renderer', 'scroll-hud.html'));
  scrollHud.once('ready-to-show', () => {
    if (scrollHud && !scrollHud.isDestroyed()) scrollHud.showInactive();
  });
  scrollHud.on('closed', () => {
    scrollHud = null;
    if (scrollSession && !scrollFinishing) cancelScroll(true);
  });
}

function scrollProgress(frames, height, hint, screens) {
  if (!scrollHud || scrollHud.isDestroyed()) return;
  try {
    scrollHud.webContents.send('scroll:progress', { frames, height, hint: hint || '', screens: screens || 0 });
  } catch (_) {}
}

/**
 * 截图页 / 命令面板的「滚动截图」入口：打开覆盖层并进入滚动模式，
 * 框选（或点选窗口）后由覆盖层直接调 scroll:start 接管，不经过普通截图动作。
 */
function startScrollPick() {
  if (scrollSession) return { ok: false, error: 'SCROLL_IN_PROGRESS' };
  openOverlay('scroll').catch(() => {});
  return ok({});
}

async function startScrollCapture(payload) {
  if (scrollSession) return { ok: false, error: '滚动截图已在进行中' };
  const d = overlayDisplay;
  const win = overlayWindow;
  if (!d || !win || win.isDestroyed()) return { ok: false, error: '截图窗口未就绪' };
  const r = (payload && payload.rect) || {};
  const nx = Number(r.nx);
  const ny = Number(r.ny);
  const nw = Number(r.nw);
  const nh = Number(r.nh);
  if (!(nw > 0.005 && nh > 0.005)) return { ok: false, error: '请先框选要滚动截图的区域' };

  const scale = d.scaleFactor || 1;
  const fullW = Math.max(2, Math.round(d.size.width * scale));
  const fullH = Math.max(2, Math.round(d.size.height * scale));
  const x = Math.max(0, Math.min(fullW - 2, Math.round(d.bounds.x * scale + nx * fullW)));
  const y = Math.max(0, Math.min(fullH - 2, Math.round(d.bounds.y * scale + ny * fullH)));
  const w = Math.max(2, Math.min(fullW - (x - Math.round(d.bounds.x * scale)), Math.round(nw * fullW)));
  const h = Math.max(2, Math.min(fullH - (y - Math.round(d.bounds.y * scale)), Math.round(nh * fullH)));

  overlayConsumed = true;
  try {
    win.hide();
  } catch (_) {}
  createScrollHud(d, { x: d.bounds.x + nx * d.size.width, y: d.bounds.y + ny * d.size.height, w: nw * d.size.width, h: nh * d.size.height });
  // 给 DWM 一点时间把覆盖层真正摘掉，否则第一帧会拍到半透明遮罩
  await wait(220);

  const dir = path.join(os.tmpdir(), `deskflow-scroll-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  let session;
  try {
    session = new ScrollSession({
      rect: { x, y, w, h },
      dir,
      capture: async (out) => {
        const raw = await captureRectRaw(d, { x, y, w, h }, out + '.bgra');
        if (raw) return raw;
        return captureRectToFile(d, { x, y, w, h }, out);
      },
      onProgress: (frames, height, hint, screens) => scrollProgress(frames, height, hint, screens),
      onError: (e) => failScroll(e),
    });
  } catch (e) {
    failScroll(e);
    return { ok: false, error: String((e && e.message) || e) };
  }
  session.onLimit = () => {
    finishScroll().catch(() => {});
  };
  scrollSession = session;

  for (const [key, fn] of [
    ['Escape', () => cancelScroll()],
    ['CommandOrControl+Enter', () => finishScroll().catch(() => {})],
  ]) {
    try {
      if (globalShortcut.register(key, fn)) scrollKeys.push(key);
    } catch (_) {}
  }

  try {
    await session.start();
  } catch (e) {
    failScroll(e);
  }
  return ok({});
}

async function completeScroll(result) {
  const shot = shotService.create({ buffer: result.buffer, source: 'scroll', width: result.width, height: result.height });
  await copyBufferToClipboard(result.buffer, path.join(shotService.dirOf(shot.id), 'original.png'));
  notify('滚动截图完成', `${result.width} × ${result.height}`);
  try {
    openEditor(shot.id);
  } catch (_) {}
  overlayConsumed = true;
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.close();
}

function failScroll(e) {
  const msg = String((e && e.message) || e || '未知错误');
  scrollFinishing = true;
  const s = scrollSession;
  scrollSession = null;
  if (s) {
    s.stop();
    s.cleanup();
  }
  unregisterScrollKeys();
  closeScrollHud();
  notify('滚动截图失败', msg);
  overlayConsumed = false;
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.close();
  else showMain();
  scrollFinishing = false;
}

async function finishScroll() {
  if (!scrollSession || scrollFinishing) return { ok: false };
  scrollFinishing = true;
  const s = scrollSession;
  unregisterScrollKeys();
  closeScrollHud();
  scrollProgress(s.frames.length, s.estimatedHeight(), '正在拼接长图…');
  let result = null;
  try {
    result = await s.finish();
  } catch (e) {
    result = null;
  }
  scrollSession = null;
  if (!result) {
    // finish() 内部已经通过 onError 反馈；这里只兜底没有回调的情况
    scrollFinishing = false;
    if (!s.finished) failScroll(new Error('拼接失败'));
    return { ok: false };
  }
  try {
    await completeScroll(result);
    scrollFinishing = false;
    return ok({ width: result.width, height: result.height });
  } catch (e) {
    scrollFinishing = false;
    failScroll(e);
    return { ok: false, error: String(e && e.message) };
  }
}

function cancelScroll(fromHud) {
  if (scrollFinishing) return { ok: false };
  const s = scrollSession;
  scrollSession = null;
  if (s) {
    s.stop();
    s.cleanup();
  }
  unregisterScrollKeys();
  closeScrollHud();
  overlayConsumed = false;
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.close();
  else if (!fromHud) showMain();
  return ok({});
}

async function startRegionCapture() {
  if (scrollSession) return { ok: false, error: '滚动截图进行中，请先完成或取消' };
  // 截图产物与动作（复制/保存/钉图/OCR/编辑）都在 overlay:action 里统一处理
  const res = await openOverlay('capture');
  if (!res) return { ok: false, error: 'CANCELLED' };
  return Object.assign({ ok: true }, res);
}

/**
 * 截完就进系统剪贴板：任何入口（区域/整屏/窗口）都保证 Ctrl+V 可用。
 *
 * 为什么写得这么啰嗦：Windows 上 `clipboard.writeImage` 会**静默失败**——
 * 剪贴板被别的程序短暂占用（微信/输入法/剪贴板管理器/远程桌面）时它不抛错也不写入，
 * 用户看到的就是"截完粘不出来"。所以这里：
 *   1) 写之前先把剪贴板清空（清空同样能暴露占用）；
 *   2) 写完立刻回读像素尺寸与格式，确认真的进去了；
 *   3) 失败重试 3 次（每次 80ms，剪贴板占用通常几十毫秒）；
 *   4) 三次都失败就走 PowerShell 的 System.Windows.Forms.Clipboard::SetImage 兜底；
 *   5) 仍然失败就把错误抛给调用方（界面会明确提示），绝不假装成功。
 */
async function writeImageToClipboard(buf, opts = {}) {
  const img = nativeImage.createFromBuffer(buf);
  if (!img || img.isEmpty()) return { ok: false, error: '图片解码失败' };
  const size = img.getSize();
  for (let i = 0; i < 3; i += 1) {
    try {
      clipboard.clear();
    } catch (_) {}
    const r = await clipImg.writeImageBuffer(buf);
    if (r.ok) {
      // 回读校验：真的能从剪贴板读回一张图才算成功
      const back = await clipImg.readImageBuffer();
      if (back && back.length) return { ok: true, method: r.method, size };
    }
    await wait(80); // 让占用剪贴板的程序（微信/输入法）把句柄放开
  }
  // 兜底：走 .NET 剪贴板（对某些剪贴板管理器更友好）
  if (process.platform === 'win32' && opts.pngPath && fs.existsSync(opts.pngPath)) {
    try {
      const ps = [
        '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command',
        `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; ` +
        `$img=[System.Drawing.Image]::FromFile('${opts.pngPath.replace(/'/g, "''")}'); ` +
        `[System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose(); exit 0`,
      ];
      const r = require('child_process').spawnSync('powershell.exe', ps, { windowsHide: true, timeout: 4000 });
      if (r.status === 0) {
        const back = await clipImg.readImageBuffer();
        if (back && back.length) return { ok: true, method: 'powershell', size };
      }
    } catch (_) {}
  }
  return { ok: false, error: '剪贴板被占用或写入被拦截（可能有剪贴板管理器/安全软件）', size };
}

/** 兼容旧调用：只关心成败 */
async function copyBufferToClipboard(buf, pngPath) {
  const r = await writeImageToClipboard(buf, { pngPath });
  if (!r.ok) notify('没有复制到剪贴板', r.error || '剪贴板被占用，请再截一次');
  return r;
}

async function startFullscreenCapture() {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const wasVisible = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  if (wasVisible) mainWindow.hide();
  await wait(200);
  let source = null;
  let nativeShot = null;
  try {
    nativeShot = await captureDisplayNative(display).catch(() => null);
    if (!nativeShot) source = await captureScreenOfDisplay(display);
  } finally {
    if (wasVisible && mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  }
  if (nativeShot) {
    const buf = fs.readFileSync(nativeShot.file);
    try {
      fs.unlinkSync(nativeShot.file);
    } catch (_) {}
    const shot = shotService.create({ buffer: buf, source: 'fullscreen', width: nativeShot.width, height: nativeShot.height });
    await copyBufferToClipboard(buf, path.join(shotService.dirOf(shot.id), 'original.png'));
    openEditor(shot.id);
    return shot;
  }
  if (!source) throw new Error('未能获取屏幕画面：可能被安全软件拦截，或当前会话没有可捕获的桌面（在「设置 → 运行自检」里可以看到详情）');
  const size = source.thumbnail.getSize();
  if (!size.width || !size.height) throw new Error('屏幕画面为空');
  const pngBuf = source.thumbnail.toPNG();
  const shot = shotService.create({ buffer: pngBuf, source: 'fullscreen', width: size.width, height: size.height });
  await copyBufferToClipboard(pngBuf, path.join(shotService.dirOf(shot.id), 'original.png'));
  openEditor(shot.id);
  return shot;
}

async function listWindowSources() {
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 480, height: 300 },
    fetchWindowIcons: true,
  });
  return sources
    .filter((s) => s.name && s.name !== APP_NAME)
    .map((s) => ({
      id: s.id,
      name: s.name,
      thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : '',
    }));
}

async function captureWindowSource(sourceId) {
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 2560, height: 1600 },
    fetchWindowIcons: false,
  });
  const src = sources.find((s) => s.id === sourceId);
  if (!src || src.thumbnail.isEmpty()) throw new Error('窗口已关闭或无法捕获');
  const size = src.thumbnail.getSize();
  const winBuf = src.thumbnail.toPNG();
  const shot = shotService.create({ buffer: winBuf, source: 'window', width: size.width, height: size.height });
  await copyBufferToClipboard(winBuf, path.join(shotService.dirOf(shot.id), 'original.png'));
  openEditor(shot.id);
  return shot;
}

function openEditor(shotId) {
  const win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#f5f3ed',
    title: '截图编辑 · DeskFlow',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f5f3ed', symbolColor: '#5c5c53', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'editor.html'), { query: { shot: shotId } });
  return win;
}

/* ------------------------- 钉图 ------------------------- */

function createPinWindow({ imagePath, width, height, text }) {
  /* 钉图必须 1:1：以前把宽度硬截到 460px，宽图会被整体缩小，看起来"一钉就变小"。
     现在按图片的逻辑尺寸（物理像素 / 缩放比）铺开，只在超过工作区 80% 时才等比收缩。 */
  let cursor = { x: 0, y: 0 };
  try {
    cursor = screen.getCursorScreenPoint();
  } catch (_) {}
  let disp = null;
  try {
    disp = screen.getDisplayNearestPoint(cursor);
  } catch (_) {}
  const scale = (disp && disp.scaleFactor) || 1;
  const work = (disp && disp.workArea) || { x: 0, y: 0, width: 1920, height: 1080 };
  /* 宽高以磁盘上的真实图片为准：渲染层传进来的尺寸可能是编辑器画布尺寸，
     一旦和图片比例不一致，窗口就会比图高/宽，出现"上下黑边"。 */
  let realW = 0;
  let realH = 0;
  try {
    const img = nativeImage.createFromPath(imagePath);
    if (img && !img.isEmpty()) {
      const sz = img.getSize();
      realW = sz.width;
      realH = sz.height;
    }
  } catch (_) {}
  const pxW = realW || width || 360;
  const pxH = realH || height || 220;
  const logicalW = Math.max(24, Math.round(pxW / scale));
  const logicalH = Math.max(24, Math.round(pxH / scale));
  const capW = Math.max(160, Math.round(work.width * 0.8));
  const capH = Math.max(120, Math.round(work.height * 0.8));
  const fit = Math.min(1, capW / logicalW, capH / logicalH);
  const w = Math.max(80, Math.round(logicalW * fit));
  const h = Math.max(60, Math.round(logicalH * fit));
  // 贴光标右下开，越界就往回收，尽量出现在用户刚刚截的位置
  const x = Math.round(Math.min(Math.max(work.x, cursor.x - w / 2), work.x + work.width - w));
  const y = Math.round(Math.min(Math.max(work.y, cursor.y - h / 2), work.y + work.height - h));
  const win = new BrowserWindow({
    x,
    y,
    width: w,
    height: h,
    minWidth: 80,
    minHeight: 60,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile(path.join(__dirname, '..', 'renderer', 'pin.html'), {
    query: text
      ? { kind: 'text', text: encodeURIComponent(text), w: String(logicalW), h: String(logicalH) }
      : { src: imagePath, w: String(logicalW), h: String(logicalH), scale: String(scale), hk: hotkeyLabel(hotkeyStatus().pin.accel) },
  });
  pinWindows.add(win);
  win.on('closed', () => pinWindows.delete(win));
  return win;
}

let pinHitTimer = null;

/**
 * 穿透 = 鼠标点击不再由钉图窗口接收，直接落到下面的应用（方便一边看图一边操作）。
 * 以前的坑：一开穿透整扇窗都不收点击，连"关闭/取消穿透"的按钮都点不到，等于把自己锁死。
 * 现在改成：只有"图片区域"穿透，顶部那一条（工具条）始终可点；再配合全局键兜底。
 */
function applyPinThrough() {
  pinWindows.forEach((w) => {
    if (w.isDestroyed()) return;
    if (!pinClickThrough) {
      try {
        w.setIgnoreMouseEvents(false);
      } catch (_) {}
      return;
    }
    let pt = null;
    try {
      pt = screen.getCursorScreenPoint();
    } catch (_) {}
    const b = w.getBounds();
    const inToolbar = pt && pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + 44;
    try {
      // 工具条区域永远接收点击，其余区域才穿透
      w.setIgnoreMouseEvents(!inToolbar, { forward: true });
    } catch (_) {}
  });
}

function startPinHitWatch() {
  if (pinHitTimer) return;
  pinHitTimer = setInterval(() => {
    if (!pinClickThrough || !pinWindows.size) {
      stopPinHitWatch();
      return;
    }
    applyPinThrough();
  }, 120);
}

function stopPinHitWatch() {
  if (pinHitTimer) clearInterval(pinHitTimer);
  pinHitTimer = null;
}

function togglePinClickThrough(force) {
  pinClickThrough = typeof force === 'boolean' ? force : !pinClickThrough;
  pinWindows.forEach((w) => {
    if (w.isDestroyed()) return;
    try {
      w.setIgnoreMouseEvents(pinClickThrough, { forward: true });
    } catch (_) {}
    w.webContents.send('pin:through', pinClickThrough);
  });
  send('pin:through', pinClickThrough);
  if (pinClickThrough) {
    startPinHitWatch();
    notify('钉图已开启穿透', '点击会落到下面的窗口；把鼠标移到钉图顶部那条可以恢复操作');
  } else {
    stopPinHitWatch();
    applyPinThrough();
  }
  return pinClickThrough;
}

/* ------------------------- 录屏编排 ------------------------- */

let recorder = null;
let compressor = null;
let recSession = null;
let recTray = null;
let recTimer = null;

function recordingElapsedMs() {
  if (!recSession) return 0;
  const pausedNow = recSession.paused && recSession.pausedAt ? Date.now() - recSession.pausedAt : 0;
  return Math.max(0, Date.now() - recSession.startedAt - (recSession.pausedTotal || 0) - pausedNow);
}

function fmtRecMs(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function refreshRecTrayMenu() {
  if (!recSession || !recTray || recTray.isDestroyed()) return;
  const paused = !!recSession.paused;
  recTray.setToolTip('DeskFlow · ' + (paused ? '已暂停 ' : '录制中 ') + fmtRecMs(recordingElapsedMs()));
  recTray.setContextMenu(
    Menu.buildFromTemplate([
      { label: paused ? '继续录制' : '暂停录制', click: () => toggleRecordingPause() },
      { label: '停止录制并保存', click: () => stopRecording() },
      { label: '取消并删除', click: () => cancelRecording() },
      { type: 'separator' },
      { label: '打开录制文件夹', click: () => shell.openPath(recordingsDir()) },
    ])
  );
}

function startRecUi(rec) {
  recSession = { id: rec.id, startedAt: Date.now(), mode: rec.mode, paused: false, pausedAt: 0, pausedTotal: 0 };
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isVisible()) mainWindow.hide();
  }
  createRecHud();
  refreshTray();
  try {
    recTray = new Tray(trayImage());
    recTray.setToolTip('DeskFlow · 录制中');
    refreshRecTrayMenu();
  } catch (_) {
    recTray = null;
  }
  const tick = () => {
    if (!recSession) return;
    const ms = recordingElapsedMs();
    if (recTray && !recTray.isDestroyed()) {
      recTray.setToolTip('DeskFlow · ' + (recSession.paused ? '已暂停 ' : '录制中 ') + fmtRecMs(ms));
    }
    const payload = { ms, paused: !!recSession.paused };
    send('rec:tick', payload);
    if (recHud && !recHud.isDestroyed()) recHud.webContents.send('rec:tick', payload);
  };
  recTimer = setInterval(tick, 900);
  tick();
  startCursorFeed();
}

function toggleRecordingPause() {
  if (!recSession) return { ok: false, error: '当前没有录制' };
  const now = Date.now();
  if (recSession.paused) {
    recSession.paused = false;
    recSession.pausedTotal += now - (recSession.pausedAt || now);
    recSession.pausedAt = 0;
  } else {
    recSession.paused = true;
    recSession.pausedAt = now;
  }
  const payload = { paused: !!recSession.paused, ms: recordingElapsedMs() };
  send('rec:pauseRequest', payload);
  if (recHud && !recHud.isDestroyed()) recHud.webContents.send('rec:pauseState', payload);
  refreshRecTrayMenu();
  if (recTray && !recTray.isDestroyed()) recTray.setToolTip('DeskFlow · ' + (recSession.paused ? '已暂停 ' : '录制中 ') + fmtRecMs(payload.ms));
  return Object.assign({ ok: true }, payload);
}

/* ---------------- ffmpeg 定位（视频压缩用） ----------------
   优先用户指定 → 安装包内置 → 开发目录 → 系统 PATH，逐一用 -version 验证。 */
let ffmpegCache = null;

function resolveFfmpeg(force) {
  if (ffmpegCache && !force) return ffmpegCache;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const searched = [];
  const candidates = [];
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };
  if (process.env.DESKFLOW_FFMPEG) push(process.env.DESKFLOW_FFMPEG);
  try {
    const cfgPath = store && store.getConfig().ffmpegPath;
    if (cfgPath) push(cfgPath);
  } catch (_) {}
  if (app.isPackaged) push(path.join(process.resourcesPath, 'ffmpeg', exe));
  push(path.join(__dirname, '..', '..', 'assets', 'ffmpeg', exe));
  push(exe);

  for (const bin of candidates) {
    searched.push(bin);
    try {
      const r = spawnSync(bin, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      const text = `${r.stdout || ''}${r.stderr || ''}`;
      const m = /ffmpeg version (\S+)/i.exec(text);
      if (r.status === 0 && m) {
        ffmpegCache = { bin, version: m[1], searched };
        return ffmpegCache;
      }
    } catch (_) {}
  }
  ffmpegCache = { bin: '', version: '', searched };
  return ffmpegCache;
}

function recordingsDir() {
  let base;
  try {
    base = app.getPath('videos');
  } catch (_) {
    base = appDataDir || os.homedir();
  }
  return path.join(base, 'DeskFlow');
}

// 打包后 build/ 不进 asar，窗口图标必须用 assets 里那份，
// 否则 BrowserWindow.icon 指向不存在的文件，Windows 任务栏就是个空白图标
function appIconPath() {
  const candidates = [
    path.join(__dirname, '..', '..', 'assets', 'icon-256.png'),
    path.join(__dirname, '..', '..', 'build', 'icon.png'),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return candidates[1];
}

let appIconCache = null;
/**
 * 任务栏图标：优先用 ICO（带 16/24/32 多尺寸，Windows 取哪个都有货），
 * 退到 PNG。返回 nativeImage 而不是路径，避免 asar 内路径在某些机器上读不到。
 */
function appIconImage() {
  if (appIconCache) return appIconCache;
  const candidates = [
    path.join(__dirname, '..', 'assets', 'icon.ico'),
    path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    path.join(__dirname, '..', '..', 'assets', 'icon-256.png'),
    path.join(__dirname, '..', '..', 'build', 'icon.png'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) {
        appIconCache = img;
        return img;
      }
    } catch (_) {}
  }
  appIconCache = nativeImage.createEmpty();
  return appIconCache;
}

function trayImage() {
  const candidates = [
    path.join(__dirname, '..', '..', 'assets', 'icon-256.png'),
    path.join(__dirname, '..', '..', 'build', 'icon.png'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const img = nativeImage.createFromPath(p);
        if (!img.isEmpty()) return img.resize({ width: 32, height: 32 });
      }
    } catch (_) {}
  }
  return nativeImage.createEmpty();
}

let cursorTimer = null;

function startCursorFeed() {
  if (cursorTimer) clearInterval(cursorTimer);
  startClickFeed();
  cursorTimer = setInterval(() => {
    if (!recSession) return;
    if (recSession.paused) return;
    let cur;
    try {
      cur = screen.getCursorScreenPoint();
    } catch (_) {
      return;
    }
    let disp;
    try {
      disp = screen.getDisplayNearestPoint(cur);
    } catch (_) {
      return;
    }
    const b = disp.bounds || { x: 0, y: 0, width: 1920, height: 1080 };
    const area = disp.workArea || b;
    const payload = {
      x: cur.x,
      y: cur.y,
      dx: b.x,
      dy: b.y,
      dw: b.width,
      dh: b.height,
      wx: area.x,
      wy: area.y,
      ww: area.width,
      wh: area.height,
      dispId: disp.id,
    };
    if (recHud && !recHud.isDestroyed()) recHud.webContents.send('rec:cursor', payload);
    const wins = BrowserWindow.getAllWindows();
    for (const w of wins) {
      if (w.isDestroyed()) continue;
      const url = w.webContents.getURL();
      if (/\/(index|overlay)\.html/.test(url)) {
        try {
          w.webContents.send('rec:cursor', payload);
        } catch (_) {}
      }
    }
  }, 33);
}

function stopCursorFeed() {
  if (cursorTimer) clearInterval(cursorTimer);
  cursorTimer = null;
  stopClickFeed();
}

/* ---- 点击事件：录制时给画面加涟漪 + 局部放大（recordly 那种"跟着点击走"的手感） ---- */
let clickProc = null;

function recBroadcast(channel, payload) {
  if (recHud && !recHud.isDestroyed()) {
    try {
      recHud.webContents.send(channel, payload);
    } catch (_) {}
  }
  BrowserWindow.getAllWindows().forEach((w) => {
    if (w.isDestroyed()) return;
    const url = w.webContents.getURL();
    if (/\/(index|overlay)\.html/.test(url)) {
      try {
        w.webContents.send(channel, payload);
      } catch (_) {}
    }
  });
}

function clickPoint() {
  let cur;
  let disp;
  try {
    cur = screen.getCursorScreenPoint();
    disp = screen.getDisplayNearestPoint(cur);
  } catch (_) {
    return null;
  }
  if (!cur || !disp) return null;
  const b = disp.bounds || { x: 0, y: 0, width: 1920, height: 1080 };
  return { x: cur.x, y: cur.y, dx: b.x, dy: b.y, dw: b.width, dh: b.height, dispId: disp.id, t: Date.now() };
}

function startClickFeed() {
  if (process.platform !== 'win32' || clickProc) return;
  const script = nativeScript('mouse.ps1');
  if (!fs.existsSync(script)) return;
  try {
    clickProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
  } catch (_) {
    clickProc = null;
    return;
  }
  let buf = '';
  clickProc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    const parts = buf.split(/\r?\n/);
    buf = parts.pop() || '';
    parts.forEach((line) => {
      const btn = line.trim();
      if (btn !== 'L' && btn !== 'R') return;
      if (!recSession || recSession.paused) return;
      const p = clickPoint();
      if (p) recBroadcast('rec:click', Object.assign({ button: btn }, p));
    });
  });
  clickProc.on('error', () => {
    clickProc = null;
  });
  clickProc.on('exit', () => {
    clickProc = null;
  });
}

function stopClickFeed() {
  if (!clickProc) return;
  try {
    clickProc.kill();
  } catch (_) {}
  clickProc = null;
}

function finishRecUi(payload) {
  stopCursorFeed();
  if (recTimer) clearInterval(recTimer);
  recTimer = null;
  if (recTray) {
    try {
      recTray.destroy();
    } catch (_) {}
    recTray = null;
  }
  recSession = null;
  destroyRecHud();
  refreshTray();
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }
  if (payload) send('rec:finished', payload);
}

function stopRecording() {
  if (!recSession) return;
  const ms = recordingElapsedMs();
  if (mainWindow && !mainWindow.isDestroyed()) send('rec:stop', { ms });
  else finishRecUi(null);
}

function cancelRecording() {
  if (!recSession) return;
  if (mainWindow && !mainWindow.isDestroyed()) send('rec:cancel');
  else {
    recorder.cancel(recSession.id);
    finishRecUi(null);
  }
}

/* ------------------------- 托盘 / 悬浮录制条 ------------------------- */

let tray = null;

function showMain() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

let countdownWin = null;
let countdownTimer = null;
let countdownRestore = false;
let countdownToken = 0;

function closeRecCountdown() {
  countdownToken += 1;
  if (countdownTimer) clearTimeout(countdownTimer);
  countdownTimer = null;
  if (countdownWin && !countdownWin.isDestroyed()) {
    try {
      countdownWin.close();
    } catch (_) {}
  }
  countdownWin = null;
}

function cancelRecCountdown({ restore = true } = {}) {
  // 倒计时已经结束/窗口已被系统关掉时，迟到的 Esc 不能把录制中的主窗口拉出来
  if (!countdownWin && !countdownTimer) return { ok: false, error: '倒计时已结束' };
  const wasVisible = countdownRestore;
  closeRecCountdown();
  if (restore && wasVisible) showMain();
  return { ok: true };
}

function startRecCountdown(mode, rect, opts = {}) {
  if (recSession) return { ok: false, error: '已有录制在进行中' };
  if (countdownWin && !countdownWin.isDestroyed()) return { ok: false, error: '倒计时已在进行中' };
  // restore 只用于"取消/失败时把窗口还回来"，与静默录制无关：
  // 托盘菜单在主窗口可见时发起，也要能撤回，否则取消后应用会消失。
  countdownRestore = opts.restore != null
    ? !!opts.restore
    : !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) mainWindow.hide();
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea || display.bounds;
  const w = 280;
  const h = 190;
  countdownWin = new BrowserWindow({
    x: Math.round(area.x + (area.width - w) / 2),
    y: Math.round(area.y + Math.max(24, area.height * 0.18)),
    width: w,
    height: h,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  countdownWin.setAlwaysOnTop(true, 'screen-saver');
  try {
    if (process.platform === 'win32') countdownWin.setContentProtection(true);
  } catch (_) {}
  countdownWin.loadFile(path.join(__dirname, '..', 'renderer', 'countdown.html'));
  // 等首帧再显示，避免透明窗口先闪一块白；showInactive 不抢目标窗口焦点
  const showCountdown = () => {
    if (countdownWin && !countdownWin.isDestroyed() && !countdownWin.isVisible()) countdownWin.showInactive();
  };
  countdownWin.once('ready-to-show', showCountdown);
  countdownWin.webContents.once('did-finish-load', showCountdown);
  const token = ++countdownToken;
  countdownTimer = setTimeout(() => {
    if (token !== countdownToken) return;
    closeRecCountdown();
    send('rec:startRequest', { mode, rect: rect || null });
  }, 3000);
  countdownWin.on('closed', () => {
    countdownWin = null;
    // 用户用 Alt+F4 / 系统关闭按钮关掉倒计时：等同于取消，绝不能继续开录
    if (countdownTimer) {
      clearTimeout(countdownTimer);
      countdownTimer = null;
      countdownToken += 1;
      if (countdownRestore) showMain();
    }
  });
  return { ok: true, seconds: 3 };
}

function requestRecording(mode, opts = {}) {
  if (recSession) {
    stopRecording();
    return;
  }
  // silent：从右键菜单/托盘进来时窗口必须保持隐藏，否则录制画面里会出现工作台
  if (!opts.silent) showMain();
  if (mode === 'region') {
    // 区域录制必须先框选再倒计时；restore 按"发起时主窗口是否可见"决定，
    // 不能只按 silent：托盘菜单在主窗口可见时发起，取消后也应把窗口还回来。
    const wasVisible = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    send('rec:selectRegion', { restore: wasVisible });
    return;
  }
  startRecCountdown(mode, null, { silent: !!opts.silent });
}

/* ------------------------- 更新检查（GitHub Releases） ------------------------- */
let updateState = { ok: false, checking: false, info: null, error: '', progress: 0, downloading: false, downloaded: '' };
let updateTimer = null;

function broadcastUpdate() {
  send('update:state', updateState);
  refreshTray();
}

async function checkUpdates(force = false) {
  const cfg = store.getConfig();
  if (!force && cfg.checkUpdates === false) return { ok: false, error: 'DISABLED' };
  if (updateState.checking) return { ok: true, checking: true, state: updateState };
  updateState = Object.assign({}, updateState, { checking: true, error: '' });
  broadcastUpdate();
  let r;
  try {
    r = await updater.checkForUpdates({ currentVersion: app.getVersion() });
  } catch (e) {
    r = { ok: false, error: (e && e.message) || String(e) };
  }
  updateState.checking = false;
  updateState.ok = !!r.ok;
  if (r.ok) {
    updateState.info = r;
    updateState.error = '';
    if (r.latest && cfg.updateSkippedVersion !== r.version) {
      notify(`发现新版本 ${r.version}`, '设置 → 关于与更新 里可以下载安装');
    }
  } else {
    updateState.info = null;
    updateState.error = r.error || '检查失败';
  }
  broadcastUpdate();
  return updateState;
}

async function downloadUpdate() {
  if (updateState.downloading) return { ok: false, error: '正在下载中' };
  const info = updateState.info;
  if (!info || !info.latest || !info.asset) return { ok: false, error: '没有可下载的新版本' };
  const dir = path.join(app.getPath('temp'), 'DeskFlow-update');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
  const dest = path.join(dir, info.asset.name || `DeskFlow-Setup-${info.version}-x64.exe`);
  updateState.downloading = true;
  updateState.progress = 0;
  updateState.error = '';
  broadcastUpdate();
  try {
    await updater.download(info.asset.url, dest, (got, total) => {
      updateState.progress = total ? Math.min(100, Math.round((got / total) * 100)) : 0;
      if (updateState.progress % 5 === 0) broadcastUpdate();
    });
    updateState.downloading = false;
    updateState.downloaded = dest;
    updateState.progress = 100;
    broadcastUpdate();
    notify('安装包已下载', '正在打开安装程序，按提示完成升级');
    const err = await shell.openPath(dest);
    if (err) return { ok: false, error: '下载完成，但打开安装程序失败：' + err, file: dest };
    return { ok: true, file: dest };
  } catch (e) {
    updateState.downloading = false;
    updateState.error = (e && e.message) || String(e);
    broadcastUpdate();
    return { ok: false, error: updateState.error };
  }
}

function scheduleUpdateCheck() {
  if (updateTimer) clearTimeout(updateTimer);
  const cfg = store.getConfig();
  if (cfg.checkUpdates === false) return;
  updateTimer = setTimeout(() => {
    checkUpdates(false).catch(() => {});
  }, 8000);
}

function recentShotItems(limit) {
  let shots = [];
  try {
    shots = shotService.list({ limit }) || [];
  } catch (_) {}
  const alive = shots.filter((x) => x.exists !== false);
  if (!alive.length) return [{ label: '（还没有截图）', enabled: false }];
  return alive.map((s) => {
    const d = new Date(s.created_at || s.createdAt || Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const tag = s.ocr_status === 'done' || s.ocr_status === 'ok' ? ' · 有文字' : '';
    return {
      label: `${hh}:${mm}  ${s.width}×${s.height}${tag}`,
      click: () => {
        showMain();
        openEditor(s.id);
      },
    };
  });
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: '打开 DeskFlow', click: () => showMain() },
    updateState.info && updateState.info.latest
      ? { label: `发现新版本 ${updateState.info.version}`, click: () => { showMain(); send('nav:go', 'settings'); } }
      : { label: '检查更新', click: () => { showMain(); checkUpdates(true).catch(() => {}); } },
    { label: `最近截图（${shotService.list({ limit: 5 }).length}）`, submenu: recentShotItems(5) },
    { label: '历史截图', click: () => { showMain(); send('nav:go', 'shots'); } },
    { label: `历史剪贴板（${clipStore ? clipStore.items.length : 0}）`, click: () => { showMain(); send('nav:go', 'clipboard'); } },
    { type: 'separator' },
    { label: '区域截图', accelerator: hotkeyLabel(hotkeyStatus().capture.accel) || undefined, click: () => startRegionCapture() },
    { label: '整屏截图', click: () => startFullscreenCapture().catch(() => {}) },
    { type: 'separator' },
    { label: recSession ? (recSession.paused ? '继续录制' : '暂停录制') : '开始整屏录制', click: () => (recSession ? toggleRecordingPause() : requestRecording('full', { silent: true })) },
    { label: recSession ? '停止录制' : '区域录制（框选）', click: () => (recSession ? stopRecording() : requestRecording('region', { silent: true })) },
    { label: '打开录制文件夹', click: () => shell.openPath(recordingsDir()) },
    { type: 'separator' },
    // 兜底出口：格子层出任何问题，用户都能从这里把桌面图标要回来
    {
      label: desktopIconsHidden ? '还原桌面图标' : '收起桌面图标（用格子代替）',
      click: () => {
        setDesktopIcons(desktopIconsHidden).catch(() => {});
      },
    },
    {
      label: '开机自动启动（静默到托盘）',
      type: 'checkbox',
      checked: !!loginItemStateSync().openAtLogin,
      click: async (item) => {
        const r = await setAutoLaunch(!!item.checked);
        if (r.ok) {
          store.setConfig({ autoLaunch: !!item.checked });
          store.flush && store.flush();
          notify(item.checked ? '已加入开机启动' : '已取消开机启动', item.checked ? '登录后静默待在托盘，不弹窗口' : '');
        } else {
          item.checked = !item.checked;
          notify('开机启动设置失败', r.error || '系统拒绝写入');
        }
        if (tray) tray.setContextMenu(buildTrayMenu());
      },
    },
    {
      label: 'Windows 右键菜单',
      type: 'checkbox',
      checked: !!(store.getConfig().shellMenu),
      click: (item) => {
        installContextMenu(!!item.checked).then((r) => {
          if (r.ok) store.setConfig(Object.assign({}, store.getConfig(), { shellMenu: !!item.checked }));
          else notify('右键菜单写入失败', r.error || '注册表被占用');
        });
      },
    },
    { label: '打开数据目录', click: () => shell.openPath(appDataDir) },
    {
      label: '退出',
      click: () => {
        app.isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function createTray() {
  if (tray) return;
  try {
    tray = new Tray(trayImage());
    tray.setToolTip(APP_NAME);
    // 右键才弹菜单：左键留给"打开主界面"，避免 Windows 上左键误弹菜单
    tray.on('right-click', () => {
      try {
        tray.popUpContextMenu(buildTrayMenu());
      } catch (_) {}
    });
    tray.on('double-click', () => showMain());
    tray.on('click', () => showMain());
  } catch (e) {
    tray = null;
    console.error('tray failed', e && e.message);
  }
}

function refreshTray() {
  if (!tray) return;
  try {
    tray.setToolTip(APP_NAME);
    tray.setContextMenu(buildTrayMenu());
  } catch (_) {}
}

let recHud = null;
let hudMode = 'full';
let hudHoldUntil = 0;

function createRecHud() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const w = 236;
  const h = 52;
  const margin = 24;
  const area = display.workArea || display.bounds;
  recHud = new BrowserWindow({
    x: area.x + area.width - w - margin,
    y: area.y + area.height - h - margin,
    width: w,
    height: h,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  recHud.setAlwaysOnTop(true, 'screen-saver');
  // Windows 上让悬浮条不出现在自己录的画面里
  try {
    if (process.platform === 'win32') recHud.setContentProtection(true);
  } catch (_) {}
  recHud.loadFile(path.join(__dirname, '..', 'renderer', 'rec-hud.html'));
  // 建窗时是 show:false（透明窗先显示会闪一块黑），所以必须显式把它亮出来，
  // 且用 showInactive 不抢当前窗口焦点。ready-to-show 在部分透明窗上不触发，再用 did-finish-load 兜一层。
  const revealHud = () => {
    if (recHud && !recHud.isDestroyed() && !recHud.isVisible()) {
      try { recHud.showInactive(); } catch (_) {}
    }
  };
  recHud.once('ready-to-show', revealHud);
  recHud.webContents.once('did-finish-load', revealHud);
  hudMode = 'full';
  // 开录后先完整展示 3 秒，和渲染层里的 2.5 秒自动收起对齐，别让轮询抢跑
  hudHoldUntil = Date.now() + 3000;
  startHudWatch();
  recHud.on('closed', () => {
    recHud = null;
    stopHudWatch();
  });
}

const HUD_FULL = { w: 236, h: 52 };
const HUD_MINI = { w: 48, h: 48 };

function setHudMode(mode) {
  if (!recHud || recHud.isDestroyed()) return;
  hudMode = mode === 'mini' ? 'mini' : 'full';
  const size = hudMode === 'mini' ? HUD_MINI : HUD_FULL;
  const b = recHud.getBounds();
  const display = screen.getDisplayMatching(b);
  const area = display.workArea || display.bounds;
  const margin = 24;
  // 以右下角为锚点缩放，展开时向左上长，光标不会突然被"挤出"窗口
  const x = area.x + area.width - size.w - margin;
  const y = area.y + area.height - size.h - margin;
  recHud.setBounds({ x, y, width: size.w, height: size.h });
}

/* 悬浮条展开/收起改由主进程按光标位置驱动：
   Windows 上透明置顶窗的 DOM mouseenter 经常不触发（窗口被内容保护/透明区域命中判定吃掉），
   结果就是"缩成小红点之后鼠标划过去不弹出来，也点不到停止"。这里用 33ms 的光标轮询做接近检测，
   光标离窗口边 28px 内就展开，离开 90px 才收起。 */
let hudWatchTimer = null;

function startHudWatch() {
  stopHudWatch();
  hudWatchTimer = setInterval(() => {
    if (!recHud || recHud.isDestroyed()) return;
    let cur;
    try {
      cur = screen.getCursorScreenPoint();
    } catch (_) {
      return;
    }
    const b = recHud.getBounds();
    const near = cur.x >= b.x - 28 && cur.x <= b.x + b.width + 28 && cur.y >= b.y - 28 && cur.y <= b.y + b.height + 28;
    const inside = cur.x >= b.x && cur.x <= b.x + b.width && cur.y >= b.y && cur.y <= b.y + b.height;
    if (near && hudMode !== 'full') {
      setHudMode('full');
      if (recHud && !recHud.isDestroyed()) recHud.webContents.send('rec:hudCollapse', false);
      return;
    }
    // 渲染层主动展开（鼠标事件/点小红点）后给 4 秒宽限，别被位置轮询立刻收回
    if (Date.now() < hudHoldUntil) return;
    if (!near && hudMode === 'full' && !inside) {
      const away = cur.x < b.x - 90 || cur.x > b.x + b.width + 90 || cur.y < b.y - 90 || cur.y > b.y + b.height + 90;
      if (away) {
        setHudMode('mini');
        if (recHud && !recHud.isDestroyed()) recHud.webContents.send('rec:hudCollapse', true);
      }
    }
  }, 120); // HUD 展开/收起只跟鼠标位置有关，120ms 足够，省一半 IPC
}

function stopHudWatch() {
  if (hudWatchTimer) clearInterval(hudWatchTimer);
  hudWatchTimer = null;
}

function destroyRecHud() {
  stopHudWatch();
  if (recHud && !recHud.isDestroyed()) {
    try {
      recHud.close();
    } catch (_) {}
  }
  recHud = null;
}


/* ------------------------- 备忘提醒 -------------------------
   到点后在屏幕右下角弹一个小窗：10 分钟后再提醒 / 完成。
   窗口长期复用（hide 而不是 close），避免每次新建窗口的闪白。 */
const REMINDER_W = 360;
const REMINDER_H = 152;

function reminderBounds() {
  let display;
  try {
    display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  } catch (_) {
    display = screen.getPrimaryDisplay();
  }
  const area = display.workArea || display.bounds;
  const margin = 18;
  return {
    x: Math.round(area.x + area.width - REMINDER_W - margin),
    y: Math.round(area.y + area.height - REMINDER_H - margin),
    width: REMINDER_W,
    height: REMINDER_H,
  };
}

function ensureReminderWin() {
  if (reminderWin && !reminderWin.isDestroyed()) return reminderWin;
  const b = reminderBounds();
  reminderWin = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  reminderWin.setAlwaysOnTop(true, 'screen-saver');
  reminderWin.loadFile(path.join(__dirname, '..', 'renderer', 'reminder.html'));
  reminderWin.on('closed', () => {
    reminderWin = null;
    reminderCurrent = null;
    // 被 Alt+F4 之类关掉时，队列里剩下的别丢，重新弹
    if (reminderQueue.length) setTimeout(showNextReminder, 400);
  });
  return reminderWin;
}

function showNextReminder() {
  if (reminderCurrent) return;
  if (!reminderQueue.length) return;
  reminderCurrent = reminderQueue.shift();
  const win = ensureReminderWin();
  if (!win || win.isDestroyed()) {
    reminderCurrent = null;
    return;
  }
  try {
    win.setBounds(reminderBounds());
  } catch (_) {}
  const reveal = () => {
    if (!win || win.isDestroyed() || !reminderCurrent) return;
    try {
      win.webContents.send('rem:show', reminderCurrent);
    } catch (_) {}
    win.showInactive();
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', reveal);
  else reveal();
  try {
    shell.beep();
  } catch (_) {}
}

/* 关掉当前这条（完成后 hide，队列里还有就接着弹下一条） */
function closeReminderCard() {
  reminderCurrent = null;
  if (reminderWin && !reminderWin.isDestroyed()) reminderWin.hide();
  if (reminderQueue.length) setTimeout(showNextReminder, 200);
}

function checkReminders() {
  if (!reminders) return;
  let due = [];
  try {
    due = reminders.takeDue(Date.now());
  } catch (_) {
    return;
  }
  if (!due.length) return;
  reminderQueue.push.apply(reminderQueue, due);
  showNextReminder();
  send('rem:changed');
}

function startReminderTicker() {
  if (reminderTimer) clearInterval(reminderTimer);
  checkReminders();
  // 15 秒粒度：对"分钟级"提醒足够，又不会一直占 CPU
  reminderTimer = setInterval(checkReminders, 15000);
}

/* ------------------------- IPC ------------------------- */

function ok(data) {
  return Object.assign({ ok: true }, data || {});
}
function fail(error) {
  return { ok: false, error: error && error.message ? error.message : String(error) };
}

/* 默认键位对齐截图工具的肌肉记忆：Alt+A 截图（微信同款）、Alt+W 钉图、Alt+R 停止录制。
   如果被别的软件占用（微信、QQ 都可能抢 Alt+A），按候选链自动降级，并把真实生效的键位回显到界面上，
   绝不让用户面对"按了没反应也不知道为什么"。 */
const HOTKEY_DEFAULTS = { capture: 'Alt+A', pin: 'Alt+W', stopRec: 'Alt+R' };
const HOTKEY_FALLBACKS = {
  capture: ['Alt+Shift+A', 'Control+Shift+A', 'Control+Alt+S'],
  pin: ['Alt+Shift+W', 'Control+Alt+P'],
  stopRec: ['Alt+Shift+R', 'Control+Alt+R'],
};

function hotkeySet() {
  const cfg = store.getConfig();
  const h = Object.assign({}, cfg.hotkeys || {});
  return {
    capture: h.capture || cfg.hotkey || HOTKEY_DEFAULTS.capture,
    pin: h.pin || HOTKEY_DEFAULTS.pin,
    stopRec: h.stopRec || HOTKEY_DEFAULTS.stopRec,
  };
}

function tryRegister(accel, handler) {
  try {
    if (!accel) return false;
    if (globalShortcut.isRegistered(accel)) return false;
    return !!globalShortcut.register(accel, handler);
  } catch (_) {
    return false;
  }
}

/**
 * 同一颗录屏热键做「开始 / 停止」切换：
 *  - 录制中 → 停止并保存（原 Alt+R 行为）
 *  - 3 秒倒计时中 → 取消倒计时（不必挪鼠标去点取消）
 *  - 空闲 → 静默发起整屏录制倒计时（窗口保持隐藏，不把工作台录进去）
 * 截图覆盖层/滚动截图进行中时不抢热键，避免录进遮罩或抢走 Esc/确认键。
 */
function toggleRecordingByHotkey() {
  if (recSession) {
    stopRecording();
    return;
  }
  if (countdownWin && !countdownWin.isDestroyed()) {
    cancelRecCountdown({ restore: true });
    return;
  }
  if (scrollSession) return;
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) return;
  requestRecording('full', { silent: true });
}

function applyHotkeys() {
  const h = hotkeySet();
  const handlers = { capture: () => startRegionCapture(), pin: () => togglePinClickThrough(), stopRec: () => toggleRecordingByHotkey() };
  const old = global.__hotkeyAccels || [];
  old.forEach((a) => {
    try {
      globalShortcut.unregister(a);
    } catch (_) {}
  });
  const accels = [];
  const status = {};
  Object.keys(h).forEach((k) => {
    const want = h[k];
    const chain = [want].concat((HOTKEY_FALLBACKS[k] || []).filter((a) => a !== want));
    let ok = false;
    let used = '';
    for (const a of chain) {
      if (tryRegister(a, handlers[k])) {
        ok = true;
        used = a;
        accels.push(a);
        break;
      }
    }
    status[k] = { requested: want, accel: used || want, ok, fallback: ok && used !== want, blocked: !ok };
  });
  global.__hotkeyAccels = accels;
  hotkeyStatusCache = status;
  return status;
}

/**
 * 快捷键的"唯一事实来源"。
 * 以前界面上有三套值在跑：设置页读 config（用户请求的键位）、状态栏读 applyHotkeys 的
 * 实际键位、托盘菜单干脆写死 Control+Shift+A —— 一旦某个键被微信/输入法占用触发降级，
 * 三处显示就对不上。现在所有出口都从这里取：requested 是用户设的，accel 是真正生效的。
 */
let hotkeyStatusCache = null;
function hotkeyStatus(force) {
  if (!force && hotkeyStatusCache) return hotkeyStatusCache;
  return applyHotkeys();
}

function hotkeyLabel(accel) {
  return String(accel || '').replace(/Control/g, 'Ctrl').replace(/Super/g, 'Win');
}

function applyTitleTheme(theme) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (typeof mainWindow.setTitleBarOverlay !== 'function') return;
  const light = theme !== 'dark'; // 1.13.2 起界面固定浅色
  try {
    mainWindow.setTitleBarOverlay({
      color: light ? '#eef2f8' : '#070a0f',
      symbolColor: light ? '#4b5769' : '#93a0b4',
      height: 40,
    });
  } catch (_) {}
}

/* ------------------------- 整理桌面（真收纳，照 DeskBox 的做法） ------------------------- */
/**
 * DeskBox 的核心不是"在桌面上画个框"，而是：格子背后就是一个真实的 Windows 文件夹，
 * 点整理 = 把桌面上可识别的文件真的 move 进 `用户主目录\DeskFlow 收纳\<类型>`，文件夹和临时文件留在原位，
 * 资源管理器里也能看到同样的文件。它不动系统桌面、不接管文件、给逐项预览，还带恢复日志。
 * 这里照这个模型实现：扫描 → 预览 → 事务式移动（带 journal、可撤销）→ 为每个落地的分类建"目录格子"。
 */
const STORAGE_FOLDER = 'DeskFlow 收纳';
const SKIP_EXT = ['tmp', 'part', 'crdownload'];
let desktopOrganizeBusy = false;

function storageRoot() {
  // 收纳目录放在用户主目录，不放桌面：放桌面就会在桌面上多出一个文件夹图标，
  // 用户看到的还是"没整理干净"。文件照样能在资源管理器里打开（托盘有入口）。
  return path.join(app.getPath('home'), STORAGE_FOLDER);
}

function legacyStorageRoot() {
  return path.join(app.getPath('desktop'), STORAGE_FOLDER);
}

/** 1.9.x 早期版本把收纳目录建在了桌面上，这里把它并到新位置并删掉桌面上的残留 */
async function migrateLegacyStorage() {
  const legacy = legacyStorageRoot();
  if (!fs.existsSync(legacy)) return { migrated: 0 };
  const root = storageRoot();
  // 极端配置下桌面就是用户主目录：此时 legacy 与 root 是同一个目录，
  // 不能再“迁移”，否则会把收纳目录里的文件不断复制成 (1)、(2)…
  if (path.resolve(legacy) === path.resolve(root)) return { migrated: 0, sameDir: true };
  let moved = 0;
  const entries = fs.readdirSync(legacy, { withFileTypes: true });
  for (const e of entries) {
    const src = path.join(legacy, e.name);
    let dst = path.join(root, e.name);
    try {
      fs.mkdirSync(root, { recursive: true });
      let n = 1;
      while (fs.existsSync(dst)) {
        const ext = path.extname(e.name);
        const base = path.basename(e.name, ext);
        dst = path.join(root, `${base} (${n})${ext}`);
        n += 1;
      }
      await fsp.rename(src, dst);
      moved += 1;
    } catch (_) {
      try {
        await fsp.cp(src, dst, { recursive: true });
        await fsp.rm(src, { recursive: true, force: true });
        moved += 1;
      } catch (_) {}
    }
  }
  try {
    if (!fs.readdirSync(legacy).length) fs.rmdirSync(legacy);
  } catch (_) {}
  return { migrated: moved };
}

function isWithin(parent, child) {
  if (!parent || !child) return false;
  const rel = process.platform === 'win32'
    ? path.relative(String(parent).toLowerCase(), String(child).toLowerCase())
    : path.relative(String(parent), String(child));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function scanDesktopState() {
  const desktop = app.getPath('desktop');
  const rootDir = storageRoot();
  const scan = await organizer.scanDirectory(desktop, { depth: 0 });
  let folderNames = [];
  try {
    const entries = await fsp.readdir(desktop, { withFileTypes: true });
    folderNames = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => path.join(desktop, e.name))
      .filter((p) => {
        const key = p.toLowerCase();
        return key !== rootDir.toLowerCase() && key !== legacyStorageRoot().toLowerCase();
      })
      .map((p) => path.basename(p));
  } catch (_) {}
  const skippedFiles = [];
  const files = (scan.files || []).filter((f) => {
    if (!f || !f.name) return false;
    if (f.name.startsWith('.')) return false;
    const ext = String(f.ext || '').toLowerCase();
    if (SKIP_EXT.includes(ext)) {
      skippedFiles.push({ name: f.name, reason: '临时文件/下载中，保持不动' });
      return false;
    }
    if (f.path && f.path.startsWith(rootDir)) return false;
    // 1.9.x 的旧收纳目录可能还在桌面；迁移前预览时不要把里面的文件当成桌面文件
    const legacy = legacyStorageRoot();
    if (f.path && legacy && f.path.toLowerCase().startsWith(legacy.toLowerCase())) return false;
    return true;
  });
  return { desktop, rootDir, scan, files, folderNames, skippedFiles };
}

function desktopRuleList() {
  const saved = store.getConfig().rules;
  let list = Array.isArray(saved) && saved.length ? saved.slice() : rules.defaultRules();
  // 桌面一键整理必须有兜底桶；老版本保存的 7 条默认规则没有「其他」，升级后补上
  if (!list.some((r) => r && r.target === rules.UNMATCHED_FOLDER)) {
    list = list.concat([
      {
        id: 'Dother-desktop',
        name: '其他归档',
        enabled: true,
        matchMode: 'all',
        fallback: true,
        conditions: [{ type: 'nameRegex', pattern: '.*' }],
        target: rules.UNMATCHED_FOLDER,
      },
    ]);
  }
  return list;
}

async function buildDesktopOrganizePlan() {
  const state = await scanDesktopState();
  const ruleList = desktopRuleList();
  const plan = organizer.buildPlan({ rootDir: state.rootDir, files: state.files, rules: ruleList, mode: 'move' });
  return {
    rootDir: state.rootDir,
    plan,
    ruleList,
    summary: plan.summary,
    items: plan.items,
    scanned: state.files.length,
    folderCount: state.folderNames.length,
    folderNames: state.folderNames.slice(0, 30),
    skippedFiles: state.skippedFiles.slice(0, 30),
  };
}

async function withDesktopOrganizeLock(task) {
  if (desktopOrganizeBusy) {
    return { ok: false, busy: true, error: '桌面整理正在进行中，请稍候' };
  }
  desktopOrganizeBusy = true;
  try {
    return await task();
  } finally {
    desktopOrganizeBusy = false;
  }
}

async function runDesktopOrganize({ selected = null, confirmed = false } = {}) {
  return withDesktopOrganizeLock(async () => {
    await migrateLegacyStorage(); // 先把早期版本留在桌面上的收纳目录收走
    const { rootDir, plan, ruleList, scanned, folderCount, folderNames, skippedFiles } = await buildDesktopOrganizePlan();
    const selectedSet = Array.isArray(selected) ? new Set(selected) : null;
    const items = plan.items.filter(
      (i) => i.selected !== false && i.status === 'pending' && (!selectedSet || selectedSet.has(i.src))
    );
    if (!items.length) {
      return {
        ok: true,
        nothing: true,
        scanned,
        folderCount,
        folderNames,
        skippedFiles,
        rootDir,
        unmatched: plan.summary.unmatched,
      };
    }

    const byTarget = {};
    items.forEach((i) => {
      if (!i.targetFolder) return;
      byTarget[i.targetFolder] = (byTarget[i.targetFolder] || 0) + 1;
    });
    const targetFolders = Object.keys(byTarget);
    const folderText = targetFolders.map((k) => `· ${k}（${byTarget[k]}）`).join('\n');
    const remainText = [
      folderCount ? `桌面还有 ${folderCount} 个文件夹不会移动，会留在原位。` : '',
      skippedFiles.length ? `另有 ${skippedFiles.length} 个临时文件/下载中文件保持不动。` : '',
    ]
      .filter(Boolean)
      .join('\n');

    // 渲染层已经做过逐文件预览并确认；直接调用主进程时仍保留原生确认框
    if (!confirmed && !process.env.DESKFLOW_E2E) {
      const answer = await dialog.showMessageBox({
        type: 'question',
        buttons: ['开始整理', '取消'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        title: '整理桌面',
        message: `把 ${items.length} 个文件移入收纳目录「${STORAGE_FOLDER}」`,
        detail:
          `${folderText}\n\n` +
          '这是真的移动：文件会进到分类文件夹里（收纳目录在用户主目录，不在桌面）。\n' +
          (remainText ? `${remainText}\n` : '') +
          '每一步都写进恢复日志，随时可以一键撤销。',
      });
      if (answer.response !== 0) return { ok: false, cancelled: true };
    }

    // 以系统实际状态为准，而不是进程内缓存：用户可能在其他地方手动隐藏/显示了图标
    const iconState = await queryDesktopIcons();
    const iconsHiddenBefore = iconState.ok ? Boolean(iconState.hidden) : Boolean(desktopIconsHidden);
    const createdDirs = targetFolders.filter((name) => !fs.existsSync(path.join(rootDir, name)));
    const snapshot = {
      desktop: true,
      rules: ruleList,
      items: items.length,
      rootDir,
      iconsHiddenBefore,
      createdDirs,
      targetFolders,
      folderCount,
      createdAt: Date.now(),
    };
    const batch = store.createBatch({ mode: 'move', ruleSnapshot: snapshot });
    store.updateBatch(batch.id, { status: 'previewed' });
    const res = await organizer.executePlan({
      store,
      appDataDir,
      batchId: batch.id,
      items,
      rootDir,
      mode: 'move',
      onProgress: (p) => send('organizer:progress', Object.assign({ batchId: batch.id }, p)),
    });

    // 每个真的有文件的分类目录 → 一个目录格子（格子读的就是这些真实文件夹）
    const created = [];
    Object.keys(byTarget).forEach((name) => {
      const dir = path.join(rootDir, name);
      try {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
        if (!fs.readdirSync(dir).length) return;
        const exists = boards.all().some((b) => b.kind === 'dir' && b.path === dir);
        if (exists) return;
        const r = boards.create({ name, kind: 'dir', dir });
        if (r && r.ok) created.push(r.board.id);
      } catch (_) {}
    });

    const finalSnapshot = Object.assign({}, snapshot, { createdBoardIds: created });
    store.updateBatch(batch.id, { rule_snapshot: JSON.stringify(finalSnapshot) });
    if ((res.summary && res.summary.done) || created.length) {
      const config = store.getConfig();
      store.setConfig(Object.assign({}, config, { lastOrganizeBatch: batch.id, lastOrganizeAt: Date.now() }));
    }
    store.flush();

    const after = await scanDesktopState();
    const failedItems = (res.results || [])
      .filter((r) => r.status === 'failed')
      .map((r) => ({ name: path.basename(r.src || ''), error: r.error || '未知错误', src: r.src, dst: r.dst }));
    const skippedItems = (res.results || [])
      .filter((r) => r.status === 'skipped')
      .map((r) => ({ name: path.basename(r.src || ''), error: r.error || '已跳过', src: r.src, dst: r.dst }));

    return {
      ok: true,
      batchId: batch.id,
      moved: (res.summary && res.summary.done) || 0,
      failed: (res.summary && res.summary.failed) || 0,
      skipped: (res.summary && res.summary.skipped) || 0,
      failedItems,
      skippedItems,
      rootDir,
      boards: created.length,
      folders: targetFolders,
      unmatched: plan.summary.unmatched,
      folderCount: after.folderNames.length,
      folderNames: after.folderNames.slice(0, 30),
      remainingFiles: after.files.length,
      transientFiles: after.skippedFiles.length,
      iconsHiddenBefore,
      scanned,
    };
  });
}

function cleanupDesktopBatch(batchId) {
  const batch = store.getBatch(batchId);
  if (!batch) return { boardsRemoved: 0, dirsRemoved: 0 };
  let snapshot = {};
  try {
    snapshot = JSON.parse(batch.rule_snapshot || '{}');
  } catch (_) {}
  const rootDir = snapshot.rootDir || storageRoot();
  let dirsRemoved = 0;
  const createdDirs = Array.isArray(snapshot.createdDirs) ? snapshot.createdDirs : [];
  createdDirs.forEach((name) => {
    try {
      const dir = path.join(rootDir, String(name));
      if (!isWithin(rootDir, dir)) return;
      if (fs.statSync(dir).isDirectory() && !fs.readdirSync(dir).length) {
        fs.rmdirSync(dir);
        dirsRemoved += 1;
      }
    } catch (_) {}
  });

  let boardsRemoved = 0;
  const ids = Array.isArray(snapshot.createdBoardIds) ? snapshot.createdBoardIds : [];
  ids.forEach((id) => {
    const b = boards.get(id);
    if (!b || b.kind !== 'dir') return;
    // 只删这一批创建的、且仍指向收纳目录的格子；用户后来改过路径的不动
    if (!b.path || !isWithin(rootDir, b.path)) return;
    // 如果后续批次又往这个目录里放了文件，格子还要留着
    try {
      if (fs.existsSync(b.path) && fs.statSync(b.path).isDirectory() && fs.readdirSync(b.path).length) return;
    } catch (_) {}
    if (boards.remove(id).ok) boardsRemoved += 1;
  });

  try {
    if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory() && !fs.readdirSync(rootDir).length) {
      fs.rmdirSync(rootDir);
    }
  } catch (_) {}
  return { boardsRemoved, dirsRemoved };
}

async function undoDesktopOrganize(explicitBatchId) {
  return withDesktopOrganizeLock(async () => {
    const config = store.getConfig();
    let batchId = explicitBatchId || config.lastOrganizeBatch;
    if (!batchId) {
      const latest = store
        .listBatches(80)
        .find((b) => {
          try {
            const s = JSON.parse(b.rule_snapshot || '{}');
            return s.desktop && (b.status === 'completed' || b.status === 'partial');
          } catch (_) {
            return false;
          }
        });
      batchId = latest && latest.id;
    }
    if (!batchId) return { ok: false, error: '没有可撤销的整理记录' };
    const batch = store.getBatch(batchId);
    if (!batch) return { ok: false, error: '整理记录不存在' };
    let snapshot = {};
    try {
      snapshot = JSON.parse(batch.rule_snapshot || '{}');
    } catch (_) {}
    if (!snapshot.desktop) return { ok: false, error: '这笔记录不是桌面整理批次' };
    const res = await organizer.rollbackBatch({
      store,
      batchId,
      onProgress: (p) => send('organizer:progress', Object.assign({ batchId }, p)),
    });
    const cleanup = cleanupDesktopBatch(batchId);
    const rolledBack = res.status === 'rolled_back';
    const wasLast = !config.lastOrganizeBatch || batchId === config.lastOrganizeBatch;
    // 只有当前图标状态与整理前不同，才需要恢复；相同时保持不动，
    // 避免撤销旧批次把后来批次/用户手动设置的图标状态改掉。
    const sameIconState = Boolean(desktopIconsHidden) === Boolean(snapshot.iconsHiddenBefore);
    // 撤销旧批次时不要碰图标层：后来的整理批次可能正依赖当前状态。
    // 只有撤销“最后一批”且状态确实被这一批改过，才恢复到整理前的显隐。
    const iconsAction = !wasLast || sameIconState ? 'keep' : snapshot.iconsHiddenBefore ? 'hide' : 'show';
    if (rolledBack && wasLast) {
      store.setConfig(Object.assign({}, store.getConfig(), { lastOrganizeBatch: '' }));
    }
    store.flush();
    return Object.assign(
      { ok: true, batchId, cleared: rolledBack && wasLast, iconsAction },
      res,
      cleanup
    );
  });
}

/* ------------------------- Windows 右键菜单（HKCU，无需管理员） ------------------------- */
/**
 * Windows 的"原生右键菜单"两条路：
 *  1) COM Shell Extension（C++ DLL，要注册、要签名、杀软敏感，崩溃会拖垮 explorer）——不做；
 *  2) 注册表动词（HKCU\Software\Classes\...\shell）——采用：免管理员、免签名、可随时删干净。
 *
 * 菜单形态选择"平铺四项"而不是级联子菜单：
 * 级联依赖父键的 SubCommands 值，各 Windows 版本对空值/列表的处理不一致，
 * 这是上一版"写进去了但看不见"的最大嫌疑。平铺没有这层依赖，最稳。
 */
const CTX_VERBS = [
  { id: 'DeskFlowCapture', label: 'DeskFlow 截图', args: '--action=capture', icon: 0 },
  { id: 'DeskFlowRecord', label: 'DeskFlow 录屏', args: '--action=record', icon: 0 },
  { id: 'DeskFlowHistory', label: 'DeskFlow 历史截图', args: '--action=history', icon: 0 },
  { id: 'DeskFlowClipboard', label: 'DeskFlow 历史剪贴板', args: '--action=clipboard', icon: 0 },
];

/** 三处右键位置：桌面空白处、文件夹内空白处、任意文件/文件夹 */
const CTX_ROOTS = [
  'HKCU\\Software\\Classes\\DesktopBackground\\Shell',
  'HKCU\\Software\\Classes\\Directory\\Background\\shell',
  'HKCU\\Software\\Classes\\*\\shell',
];

function ctxExe() {
  return process.execPath;
}

function runReg(args) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn('reg.exe', args, { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, error: String((e && e.message) || e) });
    }
    child.stdout.on('data', (b) => (out += b.toString()));
    child.stderr.on('data', (b) => (err += b.toString()));
    child.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
    child.on('close', (code) => resolve({ ok: code === 0, code, out: (out + err).trim() }));
  });
}

/** 把当前用户下的菜单项全部删掉（幂等：不存在的键 reg delete 会返回非 0，忽略即可） */
async function removeContextMenu() {
  if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 支持' };
  const results = [];
  for (const root of CTX_ROOTS) {
    for (const v of CTX_VERBS) {
      const key = `${root}\\${v.id}`;
      const r = await runReg(['delete', key, '/f']);
      results.push({ key, ok: r.ok });
    }
  }
  return { ok: true, removed: results.length };
}

/**
 * 写入菜单并**逐键回读校验**：写完用 `reg query` 把 command 读回来比对，
 * 只有真的读得到才向界面回报成功——避免"提示已安装、实际没写进去"。
 */
async function installContextMenu(on) {
  if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 支持（当前系统是 ' + process.platform + '）' };
  if (!on) {
    const r = await removeContextMenu();
    return { ok: true, installed: false, removed: r.removed || 0 };
  }
  const exe = ctxExe();
  const fail = [];
  for (const root of CTX_ROOTS) {
    for (const v of CTX_VERBS) {
      const key = `${root}\\${v.id}`;
      const cmd = `"${exe}" ${v.args}`;
      await runReg(['add', key, '/ve', '/d', v.label, '/f']);
      await runReg(['add', key, '/v', 'MUIVerb', '/d', v.label, '/f']);
      await runReg(['add', key, '/v', 'Icon', '/d', exe, '/f']);
      // 单层动词不要加 SubCommands，避免被当成"空级联"而不显示
      await runReg(['delete', key, '/v', 'SubCommands', '/f']);
      await runReg(['add', `${key}\\command`, '/ve', '/d', cmd, '/f']);
      const back = await runReg(['query', `${key}\\command`, '/ve']);
      if (!back.ok || !back.out.includes(v.args)) fail.push({ key, reason: back.out || '回读为空' });
    }
  }
  if (fail.length) {
    return {
      ok: false,
      error: `写入 ${CTX_ROOTS.length * CTX_VERBS.length} 项，其中 ${fail.length} 项回读失败（可能被安全软件拦注册表）`,
      fail,
    };
  }
  return { ok: true, installed: true, count: CTX_ROOTS.length * CTX_VERBS.length };
}

/** 兜底：把同样的注册表内容导成一个 .reg，用户双击即可导入（程序被安全软件禁止写注册表时用） */
function exportContextMenuReg() {
  const exe = ctxExe();
  const lines = ['Windows Registry Editor Version 5.00', ''];
  const esc = (t) => String(t).replace(/\\/g, '\\\\');
  for (const root of CTX_ROOTS) {
    for (const v of CTX_VERBS) {
      const key = `${root}\\${v.id}`;
      lines.push(`[${key}]`);
      lines.push(`@="${v.label}"`);
      lines.push(`"MUIVerb"="${v.label}"`);
      lines.push(`"Icon"="${esc(exe)}"`);
      lines.push('');
      lines.push(`[${key}\\command]`);
      lines.push(`@="\\"${esc(exe)}\\ ${v.args}"`);
      lines.push('');
    }
  }
  const file = path.join(app.getPath('desktop'), 'DeskFlow-右键菜单.reg');
  // .reg 必须是 UTF-16LE **且带 BOM**，否则 regedit 会按 ANSI 读，第一行认不出来直接报"不是有效的注册表脚本"
  fs.writeFileSync(file, '\ufeff' + lines.join('\r\n'), 'utf16le');
  return file;
}

/**
 * 系统在"另一个实例被启动时"把 argv 交给我们（右键菜单/开始菜单带参数唤起）。
 * 主窗口已经存在时不再开新进程，直接在当前实例里执行对应动作。
 */
/** 冷启动时 renderer 可能还没加载完，send 会被静默丢掉；这里等它 ready 再发 */
function waitForRenderer(timeout = 4000) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(false);
  if (!mainWindow.webContents.isLoading()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      mainWindow.webContents.once('did-finish-load', () => finish(true));
    } catch (_) {
      return finish(false);
    }
    setTimeout(() => finish(false), timeout);
  });
}

/** 从 argv 里取 --action=（右键菜单 / 快捷方式冷启动都走这里） */
function readActionArgv(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const hit = list.find((a) => typeof a === 'string' && a.startsWith('--action='));
  return hit ? String(hit.split('=')[1] || '').trim() : '';
}

let startupAction = '';
let startupHidden = false;
let bootPhases = null;

/**
 * 右键菜单 / 快捷方式唤起。
 *
 * 1.12 及以前这里第一句就是 showMain()：于是"右键 → 截图"会先把工作台弹出来，
 * 400ms 后才开始抓屏，窗口还在 DWM 合成里就被拍进去（用户看到的"截到了软件窗口"）。
 * 现在 capture / record 一律不抬主窗口；如果窗口本来开着，先按 hideMainForCapture 的
 * 节奏藏干净再动手。只有"历史截图 / 历史剪贴板"这种纯展示动作才开窗。
 */
async function handleActionArgv(argv) {
  const action = readActionArgv(argv);
  if (!action) {
    showMain();
    return;
  }
  if (action === 'capture') {
    await hideMainForCapture();
    startRegionCapture().catch(() => {});
    return;
  }
  if (action === 'record') {
    await hideMainForCapture();
    await waitForRenderer();
    requestRecording('full', { silent: true });
    return;
  }
  showMain();
  setTimeout(() => {
    if (action === 'history') send('nav:go', 'shots');
    else if (action === 'clipboard') send('nav:go', 'clipboard');
  }, 400);
}

/* ------------------------- 桌面原生图标显隐 ------------------------- */
/**
 * 整理桌面要"看得见变化"：先把原生图标层藏起来，再由格子统一呈现。
 * 只动可见性，不动文件；应用退出、收起桌面层都会恢复，避免用户丢了桌面。
 */
function setDesktopIcons(visible) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: '仅 Windows 支持' });
  const wasHidden = desktopIconsHidden;
  const script = nativeScript('desktop-icons.ps1');
  if (!fs.existsSync(script)) return Promise.resolve({ ok: false, error: '缺少脚本' });
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Mode', visible ? 'show' : 'hide'], { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, error: String(e.message || e) });
    }
    const to = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      resolve({ ok: false, error: 'timeout' });
    }, 5000);
    child.stdout.on('data', (b) => {
      out += b.toString();
    });
    child.on('error', (e) => {
      clearTimeout(to);
      resolve({ ok: false, error: String(e.message || e) });
    });
    child.on('close', () => {
      clearTimeout(to);
      const t = out.trim();
      if (t === 'visible' || t === 'hidden') {
        desktopIconsHidden = t === 'hidden';
        if (visible) desktopIconsOwned = false;
        else if (!wasHidden) desktopIconsOwned = true;
        resolve({ ok: true, visible: t === 'visible', hidden: desktopIconsHidden });
      } else {
        resolve({ ok: false, error: t || 'unknown' });
      }
    });
  });
}

function restoreDesktopIcons() {
  if (!desktopIconsOwned || !desktopIconsHidden) return;
  setDesktopIcons(true).catch(() => {});
}

/** 查询桌面原生图标当前是否可见；用于整理前快照，避免把用户原本隐藏的状态记错 */
function queryDesktopIcons() {
  if (process.platform !== 'win32') return Promise.resolve({ ok: true, hidden: false, visible: true });
  const script = nativeScript('desktop-icons.ps1');
  if (!fs.existsSync(script)) return Promise.resolve({ ok: false, error: '缺少脚本' });
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Mode', 'query'], { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, error: String(e.message || e) });
    }
    const to = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      resolve({ ok: false, error: 'timeout' });
    }, 5000);
    child.stdout.on('data', (b) => {
      out += b.toString();
    });
    child.on('error', (e) => {
      clearTimeout(to);
      resolve({ ok: false, error: String(e.message || e) });
    });
    child.on('close', () => {
      clearTimeout(to);
      const t = out.trim();
      if (t === 'visible' || t === 'hidden') {
        desktopIconsHidden = t === 'hidden';
        resolve({ ok: true, hidden: desktopIconsHidden, visible: !desktopIconsHidden });
      } else {
        resolve({ ok: false, error: t || 'unknown' });
      }
    });
  });
}

/* ------------------------- 桌面整理层（透明铺在桌面上） ------------------------- */
/**
 * 一个铺满工作区的透明窗，普通层级（不置顶）：桌面图标照旧能看见，
 * 其他应用窗口照旧能盖住它 —— 这才是 Fences / DeskBox 那种"桌面之上的一层"。
 * 整层默认鼠标穿透，主进程按渲染层上报的胶囊矩形把穿透关掉，鼠标进格子才能点。
 */
/* 把桌面层压到"桌面那一层"：普通窗口之下、壁纸之上（DeskBox 的 WidgetWindowBase 也是这么判定的） */
function attachDeskLayerToDesktop(win) {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
  try {
    const script = nativeScript('desk-layer-zorder.ps1');
    if (!fs.existsSync(script)) return;
    let hwnd;
    try {
      hwnd = win.getNativeWindowHandle();
    } catch (_) {
      return;
    }
    const val = hwnd.length >= 8 ? Number(hwnd.readBigUInt64LE(0)) : Number(hwnd.readUInt32LE(0));
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Hwnd', String(val)], {
      windowsHide: true,
    }).on('error', () => {});
  } catch (_) {}
}

function openDeskLayer() {
  if (deskLayerWin && !deskLayerWin.isDestroyed()) {
    deskLayerWin.showInactive();
    attachDeskLayerToDesktop(deskLayerWin);
    return { ok: true, existed: true };
  }
  const disp = screen.getPrimaryDisplay();
  const b = disp.workArea;
  deskLayerWin = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: true,
    alwaysOnTop: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  deskLayerWin.loadFile(path.join(__dirname, '..', 'renderer', 'desktop.html'));
  deskLayerWin.once('ready-to-show', () => {
    if (!deskLayerWin || deskLayerWin.isDestroyed()) return;
    deskLayerWin.showInactive();
    // 压到桌面那一层：这样开浏览器/微信时格子不会被"飘"在最上面，Win+D 也能跟桌面一起露出来
    attachDeskLayerToDesktop(deskLayerWin);
    setTimeout(() => attachDeskLayerToDesktop(deskLayerWin), 700);
    try {
      deskLayerWin.setIgnoreMouseEvents(true, { forward: true });
    } catch (_) {}
    deskIgnoring = true;
  });
  deskLayerWin.on('closed', () => {
    deskLayerWin = null;
    stopDeskWatch();
  });
  startDeskWatch();
  return { ok: true };
}

function closeDeskLayer() {
  if (deskLayerWin && !deskLayerWin.isDestroyed()) deskLayerWin.close();
  // 桌面层收起 = 桌面上没有格子了，原生图标必须还回去，否则用户面对一张空桌面
  restoreDesktopIcons();
  return { ok: true };
}

function setDeskIgnore(next) {
  if (!deskLayerWin || deskLayerWin.isDestroyed()) return;
  if (next === deskIgnoring) return;
  deskIgnoring = next;
  try {
    deskLayerWin.setIgnoreMouseEvents(next, { forward: true });
  } catch (_) {}
}

function startDeskWatch() {
  if (deskWatchTimer) return;
  deskWatchTimer = setInterval(() => {
    if (!deskLayerWin || deskLayerWin.isDestroyed()) return stopDeskWatch();
    let p = null;
    try {
      p = screen.getCursorScreenPoint();
    } catch (_) {
      return;
    }
    const b = deskLayerWin.getBounds();
    const lx = p.x - b.x;
    const ly = p.y - b.y;
    let hot = '';
    for (const r of deskHits) {
      // 胶囊展开/收起有动画，留 6px 容差，避免边缘抖动
      if (lx >= r.x - 6 && lx <= r.x + r.w + 6 && ly >= r.y - 6 && ly <= r.y + r.h + 6) {
        hot = r.id;
        break;
      }
    }
    setDeskIgnore(!hot);
    if (hot === '__bar__') return;
    if (hot && hot !== deskHotId) {
      deskHotId = hot;
      try {
        deskLayerWin.webContents.send('desk:hot', { id: hot });
      } catch (_) {}
    } else if (!hot && deskHotId) {
      deskHotId = '';
      try {
        deskLayerWin.webContents.send('desk:hot', { id: '' });
      } catch (_) {}
    }
  }, 90);
}

function stopDeskWatch() {
  if (deskWatchTimer) clearInterval(deskWatchTimer);
  deskWatchTimer = null;
  deskHotId = '';
  deskHits = [];
}

/* ------------------------- 桌面浮窗（格子贴在桌面上） ------------------------- */

function openBoardFloat(id) {
  const b = boards.get(id);
  if (!b) return { ok: false, error: '格子不存在' };
  const saved = (store.getConfig().boardFloat || {});
  if (boardFloatWin && !boardFloatWin.isDestroyed()) {
    boardFloatWin.webContents.send('board:switch', id);
    boardFloatWin.show();
    return { ok: true };
  }
  boardFloatWin = new BrowserWindow({
    width: saved.w || 320,
    height: saved.h || 420,
    x: typeof saved.x === 'number' ? saved.x : undefined,
    y: typeof saved.y === 'number' ? saved.y : undefined,
    minWidth: 220,
    minHeight: 120,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  boardFloatWin.loadFile(path.join(__dirname, '..', 'renderer', 'board.html'), { query: { id } });
  boardFloatWin.once('ready-to-show', () => {
    boardFloatWin.showInactive();
    try {
      boardFloatWin.setAlwaysOnTop(true, 'floating');
    } catch (_) {}
  });
  const remember = () => {
    if (!boardFloatWin || boardFloatWin.isDestroyed()) return;
    try {
      const bd = boardFloatWin.getBounds();
      store.setConfig({ boardFloat: { x: bd.x, y: bd.y, w: bd.width, h: bd.height } });
    } catch (_) {}
  };
  boardFloatWin.on('moved', remember);
  boardFloatWin.on('resized', remember);
  boardFloatWin.on('closed', () => {
    boardFloatWin = null;
  });
  return { ok: true };
}

function registerIpc() {
  ipcMain.handle('app:info', () => {
    const cfg = store.getConfig();
    if (!cfg.rootDir) {
      try {
        cfg.rootDir = app.getPath('desktop');
        store.setConfig({ rootDir: cfg.rootDir });
      } catch (_) {}
    }
    return ok({
      config: cfg,
      stats: store.stats(),
      version: app.getVersion(),
      platform: process.platform,
      e2e: !!(process.env.DESKFLOW_E2E || process.env.DESKFLOW_SMOKE_OUT),
      versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
      paths: { appData: appDataDir, shots: path.join(appDataDir, 'shots'), journals: path.join(appDataDir, 'journals'), storage: storageRoot() },
      hotkeyRegistered: !!globalShortcut.isRegistered((cfg.hotkeys && cfg.hotkeys.capture) || cfg.hotkey || 'Alt+A'),
      recordings: store.listRecordings({ limit: 1 }).length,
      update: updateState,
      recording: !!recSession,
      pinClickThrough,
    });
  });

  ipcMain.handle('hotkeys:get', (_e, refresh) => {
    const st = hotkeyStatus(!!refresh);
    return ok({ hotkeys: hotkeySet(), status: st, trayAccel: hotkeyLabel(st.capture.accel) });
  });

  ipcMain.handle('hotkeys:set', (_e, next) => {
    const prev = hotkeySet();
    const merged = Object.assign({}, prev);
    Object.keys(next || {}).forEach((k) => {
      if (k in merged && typeof next[k] === 'string') merged[k] = next[k].trim();
    });
    const dup = Object.values(merged).filter((v, i, arr) => v && arr.indexOf(v) !== i);
    if (dup.length) return { ok: false, error: '两个功能不能用同一个快捷键：' + dup[0] };
    // 全局快捷键必须带 Ctrl/Alt/Win：只有 Shift 的组合（Shift+Z）会抢走全系统正常打字
    for (const k of Object.keys(merged)) {
      const chk = guard.checkAccel(merged[k]);
      if (!chk.ok) return { ok: false, error: chk.error + '（' + merged[k] + '）' };
    }
    store.setConfig({ hotkeys: merged });
    const status = applyHotkeys();
    const bad = Object.keys(status).filter((k) => !status[k].ok);
    if (bad.length) {
      // 全链都注册不上（非法组合 / 被独占）：回滚到上一组可用键位
      store.setConfig({ hotkeys: prev });
      applyHotkeys();
      return { ok: false, error: '这个组合被占用或不可用：' + merged[bad[0]], status };
    }
    const usedFallback = Object.keys(status).filter((k) => status[k].fallback);
    send('hotkeys:changed', { hotkeys: merged, status });
    return ok({
      hotkeys: merged,
      status,
      warning: usedFallback.length ? merged[usedFallback[0]] + ' 被其它软件占用，已改用 ' + status[usedFallback[0]].accel : '',
    });
  });

  // 原生标题栏随主题换色：setTitleBarOverlay 只在 Windows 上有效，其它平台静默跳过
  ipcMain.handle('win:theme', (_e, theme) => {
    applyTitleTheme(theme);
    return ok({ theme });
  });

  ipcMain.handle('app:rendererReady', () => {
    if (bootPhases && !bootPhases.firstPaint) {
      bootPhases.firstPaint = Date.now() - bootPhases.t0;
      if (process.env.DESKFLOW_PERF || process.env.DESKFLOW_E2E) console.log('[boot] first-paint', bootPhases.firstPaint, 'ms');
    }
    // 首帧到了才把窗口显示出来（见 createMainWindow 里的说明）
    try {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.__allowShow && !mainWindow.isVisible()) mainWindow.show();
    } catch (_) {}
    return ok({ at: bootPhases && bootPhases.firstPaint });
  });

  ipcMain.handle('app:autoLaunch', async (_e, enabled) => {
    if (typeof enabled === 'boolean') {
      const r = await setAutoLaunch(enabled);
      if (r.ok) {
        store.setConfig({ autoLaunch: enabled });
        store.flush && store.flush();
      }
      return r.ok ? ok(Object.assign({ enabled }, r)) : Object.assign({ ok: false }, r);
    }
    const st = await loginItemState();
    return ok(Object.assign({ enabled: st.openAtLogin }, st));
  });

  ipcMain.handle('config:set', (_e, patch) => {
    const cfg = store.setConfig(patch || {});
    store.flush();
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'clipWatch') && clipStore) {
      if (patch.clipWatch) clipStore.startWatch(900);
      else clipStore.stopWatch();
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'clipRetentionDays') && clipStore) {
      clipStore.setRetention(patch.clipRetentionDays);
    }
    return ok({ config: cfg });
  });

  ipcMain.handle('dialog:pickFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths.length) return fail('已取消');
    return ok({ path: res.filePaths[0] });
  });

  ipcMain.handle('dialog:saveFile', async (_e, { defaultName, filters, dataUrl }) => {
    const res = await dialog.showSaveDialog(mainWindow, { defaultPath: defaultName, filters: filters || [] });
    if (res.canceled || !res.filePath) return fail('已取消');
    fs.writeFileSync(res.filePath, dataUrlToBuffer(dataUrl));
    return ok({ path: res.filePath });
  });

  /* ---- 规则 ---- */
  ipcMain.handle('rules:defaults', () => ok({ rules: rules.defaultRules() }));
  ipcMain.handle('rules:validate', (_e, rulesList) => {
    const out = (rulesList || []).map((r) => Object.assign({ id: r.id }, rules.validateRule(r)));
    return ok({ results: out });
  });

  /* ---- 模块 A ---- */
  ipcMain.handle('organizer:scan', async (_e, { root, depth = 0 }) => {
    try {
      const res = await organizer.scanDirectory(root, { depth });
      // 扫描即建立文件名索引（只写应用内索引，不改动磁盘）
      // 批量写：单条 upsert 走 O(1) 路径索引，避免 1 万文件 9 秒的主进程阻塞
      const seen = new Set(res.files.map((f) => String(f.path).toLowerCase()));
      store.upsertFiles(
        res.files.map((f) => ({ path: f.path, name: f.name, ext: f.ext, size: f.size, mtime: f.mtime }))
      );
      // 已从磁盘消失的旧路径要清掉，否则索引只增不减，搜索会越用越慢
      store.pruneMissingUnder(root, seen);
      await store.flush();
      res.files = res.files.map((f) => Object.assign({}, f, { previewPath: f.path }));
      return ok(res);
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('organizer:plan', (_e, { rootDir, files, rules: ruleList, mode }) => {
    try {
      const plan = organizer.buildPlan({ rootDir, files, rules: ruleList, mode });
      return ok(plan);
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('organizer:execute', async (_e, { items, rootDir, mode, rules: ruleList }) => {
    try {
      const batch = store.createBatch({ mode, ruleSnapshot: { rules: ruleList || [], items: (items || []).length } });
      store.updateBatch(batch.id, { status: 'previewed' });
      const res = await organizer.executePlan({
        store,
        appDataDir,
        batchId: batch.id,
        items,
        rootDir,
        mode,
        onProgress: (p) => send('organizer:progress', Object.assign({ batchId: batch.id }, p)),
      });
      return ok(res);
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('organizer:batches', () => {
    const list = store.listBatches(50).map((b) => {
      let summary = null;
      try {
        summary = b.summary ? JSON.parse(b.summary) : null;
      } catch (_) {}
      return Object.assign({}, b, { summary, ops: store.opsOfBatch(b.id).length });
    });
    return ok({ batches: list });
  });

  ipcMain.handle('organizer:batchDetail', (_e, batchId) => {
    const b = store.getBatch(batchId);
    if (!b) return fail('批次不存在');
    return ok({ batch: b, operations: store.opsOfBatch(batchId) });
  });

  ipcMain.handle('organizer:rollback', async (_e, batchId) => {
    try {
      const batch = store.getBatch(batchId);
      let snapshot = {};
      try {
        snapshot = JSON.parse((batch && batch.rule_snapshot) || '{}');
      } catch (_) {}
      const res = await organizer.rollbackBatch({
        store,
        batchId,
        onProgress: (p) => send('organizer:rollbackProgress', p),
      });
      let desktop = null;
      if (snapshot.desktop) {
        desktop = cleanupDesktopBatch(batchId);
        if (typeof snapshot.iconsHiddenBefore === 'boolean') {
          await setDesktopIcons(!snapshot.iconsHiddenBefore);
          desktop.iconsRestored = true;
        }
        if (res.status === 'rolled_back') {
          store.setConfig(Object.assign({}, store.getConfig(), { lastOrganizeBatch: '' }));
          store.flush();
        }
      }
      return ok(Object.assign({}, res, { desktop }));
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('organizer:dupes', async (_e, { root, depth = 2 }) => {
    try {
      const res = await organizer.findDuplicates({ store, root, depth, onProgress: (p) => send('dupes:progress', p) });
      return ok(res);
    } catch (e) {
      return fail(e);
    }
  });

  /* ---- 分类 ---- */
  ipcMain.handle('categories:list', () => {
    const cats = store.listCategories().map((c) => {
      const members = store.membersOf(c.id);
      return Object.assign({}, c, {
        path: store.categoryPath(c.id),
        count: members.length,
        size: members.reduce((s, m) => s + (m.size || 0), 0),
        solved: members.some((m) => fs.existsSync(m.path)),
      });
    });
    return ok({ categories: cats });
  });

  ipcMain.handle('categories:create', (_e, { name, parentId }) => {
    if (!name || !String(name).trim()) return fail('分类名不能为空');
    return ok({ category: store.createCategory(String(name).trim(), parentId || null) });
  });

  ipcMain.handle('categories:members', (_e, categoryId) => {
    const members = store.membersOf(categoryId).map((f) => ({
      id: f.id,
      name: f.name,
      path: f.path,
      ext: f.ext,
      size: f.size,
      mtime: f.mtime,
      source_type: f.source_type,
      exists: fs.existsSync(f.path),
    }));
    return ok({ members });
  });

  ipcMain.handle('categories:assign', async (_e, { files, categoryName }) => {
    try {
      const res = await organizer.assignVirtual({ store, appDataDir, files, categoryName });
      return ok(res);
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('categories:solidify', async (_e, { categoryId, rootDir }) => {
    try {
      const res = await organizer.solidifyCategory({
        store,
        appDataDir,
        categoryId,
        rootDir,
        onProgress: (p) => send('organizer:progress', p),
      });
      return ok(res);
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('categories:removeMember', (_e, { categoryId, fileId }) => {
    store.removeMember(categoryId, fileId);
    return ok({});
  });

  /* ---- 搜索 ---- */
  ipcMain.handle('search:query', async (_e, { query, limit }) => {
    const t0 = Date.now();
    // 分片执行：索引很大时也不会把主进程按在那里不动
    const results = await searchAsync(store, query, { limit: limit || 120 });
    return ok({ results, tookMs: Date.now() - t0 });
  });

  /* ---- 模块 B ---- */
  // 渲染层把抓到的图画上屏后会喊一声，这时才把覆盖层显示出来（避免先闪一帧黑底）
  ipcMain.on('overlay:ready', () => {
    if (!overlayWindow || overlayWindow.isDestroyed() || overlayShown) return;
    overlayShown = true;
    if (pendingMarkShown) pendingMarkShown();
    try {
      overlayWindow.show();
    } catch (_) {}
    try {
      overlayWindow.setBounds(overlayWindow.__wantBounds || overlayWindow.getBounds(), false);
      // 和 reveal 一样处理"窗口被任务栏夹矮"：否则底部会露出任务栏，看起来像两个桌面
      const b = overlayWindow.getBounds();
      const want = overlayWindow.__wantBounds;
      if (want && (b.width < want.width - 1 || b.height < want.height - 1) && !overlayWindow.isFullScreen()) {
        overlayWindow.setFullScreen(true);
      }
    } catch (_) {}
  });

  ipcMain.handle('overlay:region', async () => {
    try {
      const rect = await openOverlay('select');
      return rect ? ok({ rect }) : { ok: false, error: 'CANCELLED' };
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('shot:region', async () => {
    try {
      return await startRegionCapture();
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('shot:fullscreen', async () => {
    try {
      return ok({ shot: await startFullscreenCapture() });
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('shot:scrollPick', () => {
    try {
      return startScrollPick();
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('shot:windows', async () => {
    try {
      return ok({ windows: await listWindowSources() });
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('shot:captureWindow', async (_e, sourceId) => {
    try {
      return ok({ shot: await captureWindowSource(sourceId) });
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('shot:get', (_e, shotId) => {
    const shot = store.getShot(shotId);
    if (!shot) return fail('截图不存在');
    const original = path.join(shotService.dirOf(shotId), 'original.png');
    let ocr = null;
    try {
      ocr = JSON.parse(fs.readFileSync(path.join(shotService.dirOf(shotId), 'ocr.json'), 'utf8'));
    } catch (_) {}
    const layers = shotService.loadLayers(shotId);
    return ok({
      shot: Object.assign({}, shot, { original }),
      layers: layers.layers || [],
      ocr,
      manifest: shotService.manifestOf(shotId),
    });
  });

  ipcMain.handle('shot:save', (_e, { id, layers, flatDataUrl }) => {
    try {
      shotService.saveLayers(id, layers || []);
      let flatPath = null;
      if (flatDataUrl) flatPath = shotService.exportFlat(id, dataUrlToBuffer(flatDataUrl));
      return ok({ flatPath, dir: shotService.dirOf(id) });
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('shot:openEditor', (_e, id) => {
    if (!store.getShot(id)) return fail('截图不存在');
    openEditor(id);
    return ok({});
  });

  ipcMain.handle('shot:setIndex', async (_e, { id, index }) => {
    const shot = store.getShot(id);
    if (!shot) return fail('截图不存在');
    const m = shotService.manifestOf(id);
    if (index) {
      if (m) {
        m.ocr_status = 'pending';
        shotService.writeManifest(id, m);
      }
      store.updateShot(id, { ocr_status: 'pending', indexed: true });
      shotService.runOcr(id).catch(() => {});
    } else {
      if (m) {
        m.ocr_status = 'skipped';
        shotService.writeManifest(id, m);
      }
      store.updateShot(id, { ocr_status: 'skipped', indexed: false });
      if (shot.file_id) store.setOcrText(shot.file_id, '');
      try {
        fs.unlinkSync(path.join(shotService.dirOf(id), 'ocr.json'));
      } catch (_) {}
    }
    return ok({});
  });

  ipcMain.handle('shot:ocr', async (_e, id) => {
    const payload = await shotService.runOcr(id);
    return ok({ ocr: payload });
  });

  ipcMain.handle('shot:list', (_e, opts) => ok({ shots: shotService.list(opts || {}) }));
  ipcMain.handle('shot:removeMany', (_e, ids) => {
    const list = Array.isArray(ids) ? ids : [ids];
    let removed = 0;
    list.forEach((id) => {
      try {
        if (shotService.remove(id, { deleteFiles: true })) removed += 1;
      } catch (_) {}
    });
    return ok({ removed });
  });
  ipcMain.handle('shot:clearAll', () => {
    const all = shotService.list({ limit: 100000 }) || [];
    let removed = 0;
    all.forEach((s) => {
      try {
        if (shotService.remove(s.id, { deleteFiles: true })) removed += 1;
      } catch (_) {}
    });
    return ok({ removed });
  });

  /* ---- 历史剪贴板 ---- */
  ipcMain.handle('shell:ctxMenu', async (_e, on) => {
    const r = await installContextMenu(!!on);
    if (r.ok) {
      const cfg = store.getConfig();
      store.setConfig(Object.assign({}, cfg, { shellMenu: !!on }));
    }
    return r.ok ? ok(r) : { ok: false, error: r.error || '写入注册表失败', fail: r.fail };
  });
  // 回读当前状态：菜单项到底在不在
  ipcMain.handle('shell:ctxStatus', async () => {
    if (process.platform !== 'win32') return ok({ supported: false, installed: false });
    let installed = 0;
    for (const root of CTX_ROOTS) {
      for (const v of CTX_VERBS) {
        const r = await runReg(['query', `${root}\\${v.id}\\command`, '/ve']);
        if (r.ok) installed += 1;
      }
    }
    return ok({ supported: true, installed, total: CTX_ROOTS.length * CTX_VERBS.length });
  });
  ipcMain.handle('shell:ctxExport', async () => {
    if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 支持' };
    try {
      const file = exportContextMenuReg();
      return ok({ file });
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('clip:list', (_e, opts) => {
    const items = clipStore ? clipStore.list(opts || {}) : [];
    // 缩略图落盘、按需加载：不再把 base64 塞进 IPC（100 条能到几 MB）
    return ok({
      items: items.map((it) => {
        if (!it.thumbFile) return it;
        const { thumbFile, ...rest } = it;
        return Object.assign(rest, { thumb: pathToFileURL(thumbFile).href });
      }),
    });
  });
  ipcMain.handle('clip:copy', async (_e, id) => {
    const r = clipStore ? await clipStore.copy(id) : { ok: false, error: '剪贴板服务没起来' };
    return r.ok ? ok(r) : fail(r.error || '复制失败');
  });
  ipcMain.handle('clip:remove', (_e, ids) => ok(clipStore ? clipStore.remove(ids) : { removed: 0 }));
  ipcMain.handle('clip:clear', () => ok(clipStore ? clipStore.clear() : { removed: 0 }));
  ipcMain.handle('clip:writeText', (_e, text) => { try { clipboard.writeText(String(text == null ? '' : text)); return ok({}); } catch (e) { return fail(e); } });
  ipcMain.handle('clip:status', () => ok({ status: clipStore ? clipStore.status() : { watching: false, paused: false, retentionDays: 7, count: 0 } }));
  ipcMain.handle('clip:pause', (_e, minutes) => ok({ status: clipStore ? clipStore.pause(minutes) : {} }));
  ipcMain.handle('clip:resume', () => ok({ status: clipStore ? clipStore.resume() : {} }));
  ipcMain.handle('clip:retention', (_e, days) => {
    const d = clipStore ? clipStore.setRetention(days) : 7;
    store.setConfig({ clipRetentionDays: d });
    store.flush();
    return ok({ days: d, status: clipStore ? clipStore.status() : {} });
  });

  /* ---- 窗口拖动（原生拖动失效时的兜底，见 renderer 的 dragFallback） ---- */
  ipcMain.handle('win:bounds', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return ok({ bounds: null });
    return ok({ bounds: mainWindow.getBounds(), maximized: mainWindow.isMaximized() });
  });
  ipcMain.handle('win:moveStart', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return ok({});
    winDrag = { bounds: mainWindow.getBounds() };
    return ok({ bounds: winDrag.bounds });
  });
  ipcMain.handle('win:moveBy', (_e, { dx, dy }) => {
    if (!mainWindow || mainWindow.isDestroyed() || !winDrag) return ok({});
    const b = winDrag.bounds;
    // 别把标题栏拖到屏幕外：留 24px 让用户还能抓回来
    let x = Math.round(b.x + dx);
    let y = Math.round(b.y + dy);
    try {
      const disp = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
      const wa = disp.workArea;
      x = Math.min(Math.max(x, wa.x - b.width + 120), wa.x + wa.width - 120);
      y = Math.min(Math.max(y, wa.y), wa.y + wa.height - 40);
    } catch (_) {}
    mainWindow.setBounds({ x, y, width: b.width, height: b.height });
    return ok({});
  });
  ipcMain.handle('win:toggleMax', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return ok({});
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return ok({ maximized: mainWindow.isMaximized() });
  });
  ipcMain.handle('win:moveEnd', () => {
    winDrag = null;
    return ok({});
  });
  ipcMain.handle('shot:remove', (_e, { id, deleteFiles }) => ok({ removed: shotService.remove(id, { deleteFiles }) }));

  ipcMain.handle('shot:pin', (_e, { id, width, height }) => {
    try {
      const shot = store.getShot(id);
      if (!shot) return fail('截图不存在');
      const dir = shotService.dirOf(id);
      const flat = path.join(dir, 'flat.webp');
      const img = fs.existsSync(flat) ? flat : path.join(dir, 'original.png');
      createPinWindow({ imagePath: img, width, height });
      return ok({});
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('pin:toggleThrough', (_e, force) => ok({ through: togglePinClickThrough(force) }));
  ipcMain.handle('pin:close', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win) win.close();
    return ok({});
  });
  ipcMain.handle('pin:copy', async (_e, imagePath) => {
    try {
      const buf = await fsp.readFile(imagePath);
      const r = await clipImg.writeImageBuffer(buf);
      return r.ok ? ok({}) : fail(r.error || '复制失败');
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('pin:setAlwaysOnTop', (e, flag) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win) win.setAlwaysOnTop(!!flag, 'screen-saver');
    return ok({});
  });
  // 钉图缩放：保持图片比例改窗口大小（窗口本身不缩放画面，1px 对 1px 最清晰）
  ipcMain.handle('pin:copyText', (e, text) => {
    try {
      clipboard.writeText(String(text || ''));
      return ok({});
    } catch (err) {
      return { ok: false, error: String(err && err.message) };
    }
  });

  ipcMain.handle('pin:text', (e, text) => {
    const t = String(text || '').trim();
    if (!t) return { ok: false, error: '没有可贴的文字' };
    if (t.length > 20000) return { ok: false, error: '文字太长（上限 2 万字）' };
    try {
      const win = createPinWindow({ text: t, width: 320, height: 120 });
      return ok({ id: win.id });
    } catch (err) {
      return { ok: false, error: String(err && err.message) };
    }
  });

  ipcMain.handle('pin:zoom', (e, { zoom, baseW, baseH }) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return ok({});
    const z = Math.min(4, Math.max(0.25, Number(zoom) || 1));
    const w = Math.max(80, Math.round((baseW || win.getBounds().width) * z));
    const h = Math.max(56, Math.round((baseH || win.getBounds().height / z) * z));
    const b = win.getBounds();
    win.setBounds({ x: b.x, y: b.y, width: w, height: h });
    return ok({ zoom: z, width: w, height: h });
  });

  /* ---- overlay ---- */
  ipcMain.handle('overlay:imageData', async () => {
    try {
      if (!currentShotFile || !fs.existsSync(currentShotFile)) return { ok: false };
      const buf = await fsp.readFile(currentShotFile);
      return { ok: true, dataUrl: 'data:image/png;base64,' + buf.toString('base64') };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });
  ipcMain.handle('overlay:pull', async () => {
    try {
      return await (pendingOverlayShot ? pendingOverlayShot() : { ok: false });
    } catch (e) {
      return { ok: false, error: String(e && e.message) };
    }
  });

  ipcMain.handle('scroll:start', async (_e, payload) => startScrollCapture(payload));
  ipcMain.handle('scroll:done', async () => finishScroll());
  ipcMain.handle('scroll:cancel', async () => cancelScroll());
  ipcMain.handle('overlay:elements', async (_e, pt) => {
    try {
      const d = overlayDisplay;
      if (!overlayWindow || !d || !pt) return ok({ rects: [] });
      const scale = d.scaleFactor || 1;
      const originX = Math.round(d.bounds.x * scale);
      const originY = Math.round(d.bounds.y * scale);
      const physX = Math.round(originX + (Number(pt.x) || 0) * scale);
      const physY = Math.round(originY + (Number(pt.y) || 0) * scale);
      const raw = await listElementRects(physX, physY);
      const cssW = d.size.width;
      const cssH = d.size.height;
      const rects = [];
      for (const r of raw) {
        const x = (r.x - originX) / scale;
        const y = (r.y - originY) / scale;
        const w = r.w / scale;
        const h = r.h / scale;
        if (w < 8 || h < 8) continue;
        if (x >= cssW - 1 || y >= cssH - 1 || x + w <= 1 || y + h <= 1) continue;
        // 整屏大小的元素（桌面、窗口根节点）没有吸附价值，交给窗口级识别
        if (w >= cssW - 6 && h >= cssH - 6) continue;
        rects.push({ x, y, w, h, name: r.name.slice(0, 40), type: r.type.replace('ControlType.', '') });
      }
      return ok({ rects });
    } catch (e) {
      return ok({ rects: [] });
    }
  });

  ipcMain.handle('overlay:windows', async () => {
    try {
      const d = overlayDisplay;
      if (!overlayWindow || !d) return ok({ windows: [] });
      const scale = d.scaleFactor || 1;
      const originX = Math.round(d.bounds.x * scale);
      const originY = Math.round(d.bounds.y * scale);
      const raw = await listWindowRects(process.pid);
      const cssW = d.size.width;
      const cssH = d.size.height;
      const windows = [];
      for (const w of raw) {
        const x = (w.x - originX) / scale;
        const y = (w.y - originY) / scale;
        const width = w.w / scale;
        const height = w.h / scale;
        if (width < 40 || height < 30) continue;
        if (x >= cssW - 2 || y >= cssH - 2 || x + width <= 2 || y + height <= 2) continue;
        windows.push({
          hwnd: w.hwnd,
          title: w.title.slice(0, 80),
          x,
          y,
          w: width,
          h: height,
        });
      }
      return ok({ windows });
    } catch (e) {
      return ok({ windows: [] });
    }
  });
  ipcMain.handle('overlay:action', async (_e, payload) => {
    const p = payload || {};
    if (process.env.DESKFLOW_E2E) console.log('[main] overlay:action', p.action, p.width, p.height, !!p.rect);
    const mode = overlayMode;
    const rect = p.rect || null;
    // overlayConsumed 只表示“这次确实产出了结果，不要还原主窗口”。
    // 之前一进来就置 true，导致 OCR 后取消、dataUrl 缺失等失败路径也会把主窗口留在隐藏态。
    if (mode === 'select') {
      if (rect && rect.nw && rect.nh) overlayConsumed = true;
      settleOverlay(rect);
      if (overlayWindow) overlayWindow.close();
      return ok({});
    }
    if (!p.dataUrl) {
      settleOverlay(null);
      if (overlayWindow) overlayWindow.close();
      return fail('没有截图数据');
    }
    // 从截图覆盖层直接"录这块区域"：关掉覆盖层，把选区交给录制页
    if (p.action === 'record') {
      const r = rect || null;
      if (r && r.nw && r.nh) overlayConsumed = true;
      settleOverlay(null);
      if (overlayWindow) overlayWindow.close();
      if (!r || !r.nw || !r.nh) return fail('选区无效');
      startRecCountdown('region', r, { restore: true });
      return ok({ started: true, rect: r });
    }

    const buf = dataUrlToBuffer(p.dataUrl);

    // 提取文字：不关覆盖层、不弹成功提示，直接把文字回给截图界面自己展示（微信就是这样）
    if (p.action === 'ocr') {
      const tmp = path.join(os.tmpdir(), `deskflow-ocr-${Date.now()}.png`);
      const t0 = Date.now();
      try {
        fs.writeFileSync(tmp, buf);
        const r = await ocrEngine.recognize(tmp);
        const text = (r && r.text) || '';
        return ok({
          text,
          ms: Date.now() - t0,
          error: text ? null : (r && (r.detail || r.error)) || 'NO_TEXT',
        });
      } catch (e) {
        return fail(e);
      } finally {
        try {
          fs.unlinkSync(tmp);
        } catch (_) {}
      }
    }

    // 走到这里说明截图数据完整、动作会真正执行；等截图真的落盘成功再允许关闭主窗口不还原
    const shot = shotService.create({ buffer: buf, source: 'region', width: p.width, height: p.height });
    overlayConsumed = true;
    settleOverlay({ ok: true, shotId: shot.id });
    if (overlayWindow) overlayWindow.close();

    const cfg = store.getConfig();
    // 不管最后选了什么动作，先把图放进系统剪贴板：截图完就能直接 Ctrl+V
    const clipRes = await writeImageToClipboard(buf, { pngPath: path.join(shotService.dirOf(shot.id), 'original.png') });
    try {
      if (p.action === 'save') {
        const res = await dialog.showSaveDialog({
          defaultPath: path.join(appDataDir, `DeskFlow-${Date.now()}.png`),
          filters: [{ name: 'PNG 图片', extensions: ['png'] }],
        });
        if (!res.canceled && res.filePath) {
          fs.writeFileSync(res.filePath, buf);
          notify('已保存截图', res.filePath);
        }
      } else if (p.action === 'pin') {
        createPinWindow({ imagePath: path.join(shotService.dirOf(shot.id), 'original.png'), width: p.width, height: p.height });
        notify('已钉在桌面', 'Ctrl+Alt+P 切换鼠标穿透');
      } else if (p.action === 'archive') {
        const a = p.archive || {};
        const original = path.join(shotService.dirOf(shot.id), 'original.png');
        if (a.kind === 'cat') {
          const cid = Number(a.id);
          if (!store.getCategory(cid)) throw new Error('分类不存在');
          store.addMember(cid, shot.file_id);
          notify('已归档到分类', store.categoryPath(cid) || '分类');
        } else if (a.kind === 'board') {
          const b = boards.get(a.id);
          if (!b) throw new Error('格子不存在');
          const r = boards.addItems(b.id, [original]);
          if (!r || r.ok === false) throw new Error((r && r.error) || '加入格子失败');
          notify('已放进桌面格子', b.name || '格子');
        } else {
          throw new Error('没有指定归档目标');
        }
      } else if (p.action === 'edit') {
        openEditor(shot.id);
      } else {
        // done：微信式「完成」——已在上面复制到剪贴板，这里只负责提示与后续动作
        if (cfg.shotAfterAction === 'editor') openEditor(shot.id);
        if (clipRes.ok) notify('已截图', `已复制到剪贴板并保存 · ${p.width}×${p.height}`);
        else notify('截图已保存，但没复制到剪贴板', clipRes.error || '剪贴板被占用，请再截一次');
      }
    } catch (e) {
      notify('操作失败', (e && e.message) || String(e));
    }
    return ok({ shotId: shot.id, dir: shotService.dirOf(shot.id) });
  });

  ipcMain.handle('rec:startRect', (_e, rect) => {
    if (!rect || !rect.nw || !rect.nh) return fail('选区无效');
    if (recSession) return fail('已有录制在进行中');
    return ok(startRecCountdown('region', rect));
  });

  ipcMain.handle('rec:countdown', (_e, payload) => {
    const p = payload || {};
    return ok(startRecCountdown(p.mode === 'region' ? 'region' : 'full', p.rect || null, { silent: !!p.silent, restore: p.restore != null ? !!p.restore : undefined }));
  });

  ipcMain.handle('rec:countdownCancel', () => cancelRecCountdown({ restore: true }));

  ipcMain.handle('rec:abort', (_e, opts) => {
    closeRecCountdown();
    // 从托盘静默发起、用户主动取消时不要把主窗口弹出来
    if (!opts || opts.restore !== false) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (!mainWindow.isVisible()) mainWindow.show();
        mainWindow.focus();
      }
    }
    return ok({});
  });

  ipcMain.handle('rec:pauseToggle', () => toggleRecordingPause());

  ipcMain.handle('rec:hudStop', () => {
    stopRecording();
    return ok({});
  });
  ipcMain.handle('rec:hudMode', (_e, mode) => {
    const next = mode === 'mini' ? 'mini' : 'full';
    if (next === 'full') hudHoldUntil = Date.now() + 4000;
    setHudMode(next);
    return ok();
  });

  /* ---- 备忘提醒 ---- */
  const remOk = (data) => Object.assign({ ok: true }, data || {});
  ipcMain.handle('rem:list', () => remOk(reminders ? reminders.list() : { items: [], pending: 0 }));
  ipcMain.handle('rem:add', (_e, payload) => {
    const r = reminders ? reminders.add(payload) : { ok: false, error: '服务未就绪' };
    if (r.ok) send('rem:changed');
    return r;
  });
  ipcMain.handle('rem:update', (_e, payload) => {
    const r = reminders ? reminders.update(payload && payload.id, payload || {}) : { ok: false };
    if (r.ok) send('rem:changed');
    return r;
  });
  ipcMain.handle('rem:remove', (_e, id) => {
    const r = reminders ? reminders.remove(id) : { ok: false };
    if (r.ok) send('rem:changed');
    return r;
  });
  ipcMain.handle('rem:done', (_e, id) => {
    const r = reminders ? reminders.done(id) : { ok: false };
    closeReminderCard();
    send('rem:changed');
    return r;
  });
  ipcMain.handle('rem:snooze', (_e, payload) => {
    const id = payload && payload.id ? payload.id : payload;
    const minutes = (payload && payload.minutes) || 10;
    const r = reminders ? reminders.snooze(id, minutes) : { ok: false };
    closeReminderCard();
    send('rem:changed');
    return r;
  });
  ipcMain.handle('rem:clearDone', () => {
    const r = reminders ? reminders.clearDone() : { ok: false };
    send('rem:changed');
    return r;
  });
  ipcMain.handle('rem:current', () => remOk({ item: reminderCurrent }));
  ipcMain.handle('rem:dismiss', () => {
    // 只收起卡片，不改数据：这条会留在列表里，逾期未处理的标红，随时可补办或删掉
    closeReminderCard();
    return remOk({});
  });

  ipcMain.handle('rec:hudCancel', () => {
    cancelRecording();
    return ok({});
  });

  ipcMain.on('overlay:cancel', () => {
    settleOverlay(null);
    if (overlayWindow) overlayWindow.close();
  });

  /* ---- 录屏 ---- */
  ipcMain.handle('rec:begin', (_e, opts) => {
    try {
      if (recSession) return fail('已有录制在进行中');
      const rec = recorder.begin(opts || {});
      startRecUi(rec);
      return ok({ rec });
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('rec:chunk', (_e, buf) => {
    if (!recSession) return fail('录制已结束');
    const n = recorder.chunk(recSession.id, Buffer.from(buf));
    return ok({ written: n });
  });

  ipcMain.handle('rec:end', async (_e, meta) => {
    try {
      const id = recSession && recSession.id;
      if (!id) return fail('没有进行中的录制');
      const rec = await recorder.end(id, meta || {});
      finishRecUi();
      if (rec && rec.broken) {
        notify('这段录制没写完整', rec.brokenReason || '视频数据损坏，无法播放或压缩');
      }
      return ok({ rec });
    } catch (e) {
      finishRecUi();
      return fail(e);
    }
  });

  ipcMain.handle('rec:cancel', () => {
    try {
      if (recSession) recorder.cancel(recSession.id);
      finishRecUi();
      return ok({});
    } catch (e) {
      finishRecUi();
      return fail(e);
    }
  });

  ipcMain.handle('rec:list', () => ok({ recordings: recorder.list({ limit: 100 }) }));

  /* ---- 独立视频压缩（1.16.0：不依赖录屏，可压任意视频） ---- */
  ipcMain.handle('vf:caps', () => ok(compressor ? compressor.capabilities() : { available: false }));
  ipcMain.handle('vf:pick', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要压缩的视频',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '视频文件', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'wmv', 'flv', 'ts', 'mpg', 'mpeg', '3gp'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return ok({ files: [] });
    return ok({ files: res.filePaths });
  });
  ipcMain.handle('vf:plan', (_e, opts) => {
    try {
      return ok(compressor.planPath(opts || {}));
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('vf:start', (_e, opts) => {
    try {
      const jobId = compressor.start(opts || {}, (ev) => send('vf:compress', ev));
      return ok({ jobId });
    } catch (e) {
      return Object.assign(fail(e), { code: e.code || '', searched: e.searched || [] });
    }
  });
  ipcMain.handle('vf:cancel', (_e, opts) => {
    try {
      return ok({ cancelled: compressor ? compressor.cancel(opts && opts.jobId) : false });
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('vf:reveal', (_e, { file }) => {
    if (file) shell.showItemInFolder(file);
    return ok({});
  });
  ipcMain.handle('vf:open', async (_e, { file }) => {
    if (!file) return fail('没有文件');
    const err = await shell.openPath(file);
    return err ? fail(err) : ok({});
  });

  ipcMain.handle('rec:remove', (_e, { id }) => ok({ removed: recorder.remove(id, { deleteFile: true }) }));
  ipcMain.handle('rec:reveal', (_e, { id }) => {
    const r = store.getRecording(id);
    if (r) shell.showItemInFolder(r.file);
    else shell.openPath(recordingsDir());
    return ok({});
  });
  ipcMain.handle('rec:state', () => ok({ recording: !!recSession, startedAt: recSession ? recSession.startedAt : null, id: recSession ? recSession.id : null, paused: !!(recSession && recSession.paused), ms: recordingElapsedMs() }));

  /* ---- 更新 ---- */
  ipcMain.handle('update:check', (_e, force) => checkUpdates(!!force));
  ipcMain.handle('update:download', () => downloadUpdate());
  ipcMain.handle('update:skip', (_e, version) => {
    store.setConfig({ updateSkippedVersion: String(version || '') });
    store.flush();
    return ok({ skipped: String(version || '') });
  });

  /* ---- 运行自检 ---- */
  ipcMain.handle('diag:run', async () => {
    const out = {
      platform: process.platform,
      e2e: !!(process.env.DESKFLOW_E2E || process.env.DESKFLOW_SMOKE_OUT),
      arch: process.arch,
      packaged: app.isPackaged,
      appVersion: app.getVersion(),
      lastCapturePerf,
      versions: process.versions,
      paths: { appData: appDataDir, recordings: recordingsDir(), shots: path.join(appDataDir, 'shots') },
      hotkeys: [],
      screens: [],
      windowSources: null,
      ocr: null,
      compress: null,
      writable: {},
    };
    try {
      const cap = resolveFfmpeg(true);
      out.compress = {
        available: !!cap.bin,
        bin: cap.bin || '',
        version: cap.version || '',
        searched: cap.searched || [],
      };
    } catch (e) {
      out.compress = { available: false, error: e.message };
    }
    try {
      out.screens = screen.getAllDisplays().map((d) => ({
        id: d.id,
        bounds: d.bounds,
        size: d.size,
        scaleFactor: d.scaleFactor,
        primary: d.id === screen.getPrimaryDisplay().id,
      }));
    } catch (e) {
      out.screensError = e.message;
    }
    // 自检必须报告「真正生效」的键位：以前读的是遗留字段 config.hotkey，
    // 用户改过键之后这里还显示旧值，看起来像"热键没生效"（其实生效的是另一组）。
    const hkStatus = hotkeyStatus();
    out.boot = bootPhases ? Object.assign({}, bootPhases) : null;
    out.hotkeys = ['capture', 'stopRec', 'pin'].map((k) => ({
      name: { capture: '区域截图', stopRec: '开始/停止录制', pin: '钉图穿透' }[k],
      accel: hkStatus[k].accel,
      requested: hkStatus[k].requested,
      registered: !!hkStatus[k].ok,
      fallback: !!hkStatus[k].fallback,
    }));
    try {
      // 抓屏分辨率体检：请求的是物理像素，实际给回来的可能被系统压小（HiDPI 常见）
      let captureCheck = null;
      try {
        const d = screen.getPrimaryDisplay();
        const want = {
          width: Math.round(d.size.width * d.scaleFactor),
          height: Math.round(d.size.height * d.scaleFactor),
        };
        const probe = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: want, fetchWindowIcons: false });
        const got = probe[0] ? probe[0].thumbnail.getSize() : { width: 0, height: 0 };
        captureCheck = {
          display: { w: d.size.width, h: d.size.height, scale: d.scaleFactor },
          want,
          got,
          fullRes: !!got.width && got.width >= want.width * 0.98 && got.height >= want.height * 0.98,
        };
      } catch (e) {
        captureCheck = { error: (e && e.message) || String(e) };
      }

      out.capture = captureCheck;
      const screens = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 32, height: 18 } });
      out.screenSources = screens.map((s) => ({ id: s.id, name: s.name, display_id: s.display_id, empty: s.thumbnail.isEmpty() }));
    } catch (e) {
      out.screenSources = [];
      out.screenSourcesError = e.message;
    }
    try {
      const wins = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 32, height: 18 } });
      out.windowSources = wins.length;
    } catch (e) {
      out.windowSourcesError = e.message;
    }
    try {
      out.ocr = await ocrEngine.probe();
    } catch (e) {
      out.ocr = { ok: false, error: e.message };
    }
    [out.paths.appData, out.paths.recordings].forEach((dir) => {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const probeFile = path.join(dir, '.write-test');
        fs.writeFileSync(probeFile, 'ok');
        fs.unlinkSync(probeFile);
        out.writable[dir] = true;
      } catch (e) {
        out.writable[dir] = false;
      }
    });
    return ok(out);
  });

  /* ---- 桌面格子（只做入口，不动文件） ---- */
  ipcMain.handle('archive:targets', () => {
    const cats = store.listCategories().map((c) => ({
      id: c.id,
      name: c.name,
      path: store.categoryPath(c.id),
      count: store.membersOf(c.id).length,
    }));
    let brds = [];
    try {
      brds = boards.all().map((b) => {
        let count = 0;
        try {
          const r = boards.entries(b);
          count = (r && r.entries && r.entries.length) || 0;
        } catch (_) {}
        return { id: b.id, name: b.name, count };
      });
    } catch (_) {
      brds = [];
    }
    return ok({ categories: cats, boards: brds });
  });

  ipcMain.handle('boards:list', () => {
    const list = boards.all().map((b) => {
      const r = boards.entries(b);
      return Object.assign({}, b, { count: (r.entries || []).length, error: r.ok ? '' : r.error, target: b.kind === 'dir' ? b.path : '' });
    });
    return ok({ boards: list });
  });

  ipcMain.handle('boards:entries', async (_e, id) => {
    const b = boards.get(id);
    const r = boards.entries(b);
    if (!r.ok) return fail(r.error || '读取失败');
    const icons = await boards.iconsFor(r.entries);
    const map = new Map(icons.map((i) => [i.path, i.icon]));
    return ok({ entries: r.entries.map((e) => Object.assign({}, e, { icon: map.get(e.path) || '' })), boardPath: r.boardPath || '' });
  });

  ipcMain.handle('boards:create', (_e, opts) => {
    const r = boards.create(opts || {});
    return r.ok ? ok(r) : fail(r.error);
  });
  ipcMain.handle('boards:update', (_e, payload) => {
    const r = boards.update(payload.id, payload.patch || {});
    return r.ok ? ok(r) : fail(r.error);
  });
  ipcMain.handle('boards:remove', (_e, id) => {
    const r = boards.remove(id);
    return r.ok ? ok(r) : fail(r.error);
  });
  ipcMain.handle('boards:reorder', (_e, ids) => {
    boards.reorder(ids || []);
    return ok({});
  });
  ipcMain.handle('boards:addItems', (_e, payload) => {
    const r = boards.addItems(payload.id, payload.paths || []);
    return r.ok ? ok(r) : fail(r.error);
  });
  ipcMain.handle('boards:removeItem', (_e, payload) => {
    const r = boards.removeItem(payload.id, payload.path);
    return r.ok ? ok(r) : fail(r.error);
  });
  ipcMain.handle('boards:autoGroup', () => {
    const r = boards.autoGroupDesktop();
    return r.ok ? ok(r) : fail(r.error);
  });
  ipcMain.handle('boards:desktop', () => {
    const r = boards.desktopBoard();
    return r.ok ? ok(r) : fail(r.error);
  });
  ipcMain.handle('boards:open', async (_e, p) => {
    const r = await boards.open(p);
    return r.ok ? ok({}) : fail(r.error);
  });
  ipcMain.handle('boards:reveal', (_e, p) => ok(boards.reveal(p)));
  ipcMain.handle('boards:copyPath', (_e, p) => {
    clipboard.writeText(String(p || ''));
    return ok({});
  });
  ipcMain.handle('boards:float', (_e, id) => {
    const r = openBoardFloat(id);
    return r.ok ? ok({}) : fail(r.error);
  });
  ipcMain.handle('desk:toggle', (_e, on) => {
    if (on === false) return closeDeskLayer();
    return openDeskLayer();
  });
  if (process.env.DESKFLOW_E2E) {
    global.__deskOrganize = { run: runDesktopOrganize, undo: undoDesktopOrganize, plan: buildDesktopOrganizePlan };
  }
  ipcMain.handle('desk:organizePlan', async () => {
    try {
      return ok(await buildDesktopOrganizePlan());
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('desk:organizeRun', async (_e, opts) => {
    try {
      const r = await runDesktopOrganize(opts || {});
      return r && r.ok === false ? r : ok(r);
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('desk:organizeUndo', async (_e, batchId) => {
    try {
      const r = await undoDesktopOrganize(typeof batchId === 'string' ? batchId : null);
      return r && r.ok === false ? r : ok(r);
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('desk:icons', async (_e, visible) => {
    const r = await setDesktopIcons(!!visible);
    return r.ok ? ok(r) : fail(r.error || '切换失败');
  });
  ipcMain.handle('desk:iconsState', async () => {
    const r = await queryDesktopIcons();
    return ok({ hidden: r.ok ? Boolean(r.hidden) : Boolean(desktopIconsHidden) });
  });
  ipcMain.handle('desk:rects', (_e, rects) => {
    deskHits = Array.isArray(rects) ? rects.filter((r) => r && r.id) : [];
    return ok({});
  });

  ipcMain.handle('boards:unfloat', () => {
    if (boardFloatWin && !boardFloatWin.isDestroyed()) boardFloatWin.close();
    return ok({});
  });

  /* ---- 系统 ---- */
  ipcMain.handle('shell:reveal', (_e, p) => {
    shell.showItemInFolder(p);
    return ok({});
  });
  ipcMain.handle('shell:open', async (_e, p) => {
    const err = await shell.openPath(p);
    return err ? fail(err) : ok({});
  });
  // 打开数据/收纳目录：目录可能还没建（没截过图、没整理过），先建再开
  ipcMain.handle('app:openDir', async (_e, kind) => {
    const dirs = {
      storage: storageRoot(),
      shots: path.join(appDataDir, 'shots'),
      recordings: recordingsDir(),
      appData: appDataDir,
    };
    const dir = dirs[kind];
    if (!dir) return fail('未知目录');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const err = await shell.openPath(dir);
    return err ? fail(err) : ok({ path: dir });
  });
  ipcMain.handle('shell:openPath', async (_e, p) => {
    const err = await shell.openPath(p);
    return err ? fail(err) : ok({});
  });

  ipcMain.handle('demo:seed', async () => {
    // 生成一份可试用的示例目录（不写入用户桌面）
    const dir = path.join(appDataDir, 'demo-desktop');
    fs.mkdirSync(dir, { recursive: true });
    const samples = [
      ['季度总结-2026Q3.docx', 24000],
      ['产品需求评审.pdf', 180000],
      ['团队合影.jpg', 320000],
      ['会议录屏片段.mp4', 4200000],
      ['接口文档.md', 8200],
      ['图标资源.zip', 960000],
      ['安装向导.exe', 1200000],
      ['临时数据.csv', 15000],
      ['设计稿终稿.png', 540000],
      ['背景音乐.mp3', 3300000],
    ];
    samples.forEach(([name, size], i) => {
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) fs.writeFileSync(p, Buffer.alloc(size, i + 48));
    });
    return ok({ path: dir });
  });
}

/* ------------------------- 构建期回归截图 ------------------------- */

async function runSmoke() {
  try {
    if (mainWindow.webContents.isLoading()) {
      await new Promise((resolve) => mainWindow.webContents.once('did-finish-load', resolve));
    }
    await wait(2600);
    // 用示例目录跑一遍扫描 -> 预览，截取真实状态
    await mainWindow.webContents.executeJavaScript("document.querySelector('#btnSeedDemo').click()");
    await wait(2600);
    const mainPng = await mainWindow.webContents.capturePage();
    fs.writeFileSync(process.env.DESKFLOW_SMOKE_OUT, mainPng.toPNG());

    if (process.env.DESKFLOW_SMOKE_OVERLAY) {
      const opening = startRegionCapture();
      for (let i = 0; i < 30 && !overlayWindow; i += 1) await wait(100);
      await wait(700);
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        const wc = overlayWindow.webContents;
        wc.sendInputEvent({ type: 'mouseDown', x: 200, y: 200, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseMove', x: 820, y: 620, button: 'left' });
        wc.sendInputEvent({ type: 'mouseUp', x: 820, y: 620, button: 'left', clickCount: 1 });
        await wait(400);
        fs.writeFileSync(path.join(path.dirname(process.env.DESKFLOW_SMOKE_OUT), 'overlay.png'), (await overlayWindow.webContents.capturePage()).toPNG());
        await overlayWindow.webContents.executeJavaScript("document.getElementById('tbMore').click()");
        await wait(250);
        fs.writeFileSync(path.join(path.dirname(process.env.DESKFLOW_SMOKE_OUT), 'overlay-more.png'), (await overlayWindow.webContents.capturePage()).toPNG());
        await overlayWindow.webContents.executeJavaScript("document.getElementById('tbCancel').click()");
      }
      await opening.catch(() => {});
      await wait(300);
    }

    if (process.env.DESKFLOW_SMOKE_RECORD) {
      const dirBefore = new Set(fs.readdirSync(recordingsDir()));
      await mainWindow.webContents.executeJavaScript("beginRecording('full', null)");
      await wait(1800);
      toggleRecordingPause();
      await wait(1200);
      toggleRecordingPause();
      await wait(1200);
      stopRecording();
      await wait(3000);
      const newFiles = fs.readdirSync(recordingsDir()).filter((f) => !dirBefore.has(f) && /\.(webm|mp4)$/i.test(f)).map((f) => ({ f, size: fs.statSync(path.join(recordingsDir(), f)).size }));
      console.log('SMOKE_RECORD', JSON.stringify({ newFiles, state: recSession ? 'recording' : 'stopped' }));
    }

    if (process.env.DESKFLOW_SMOKE_RECREGION) {
      // 区域录制走 canvas 逐帧路径，专门验证"隐藏窗口里还在画"
      const before = new Set(fs.readdirSync(recordingsDir()));
      await mainWindow.webContents.executeJavaScript("beginRecording('region', { nx: 0.1, ny: 0.1, nw: 0.6, nh: 0.5 })");
      await wait(3000);
      stopRecording();
      await wait(3000);
      const files = fs.readdirSync(recordingsDir()).filter((f) => !before.has(f) && /\.(webm|mp4)$/i.test(f));
      console.log('SMOKE_RECREGION', JSON.stringify(files.map((f) => ({ f, size: fs.statSync(path.join(recordingsDir(), f)).size }))));
    }

    if (process.env.DESKFLOW_SMOKE_COUNTDOWN) {
      const r = startRecCountdown('full', null, { restore: true });
      await wait(700);
      const cw = BrowserWindow.getAllWindows().find((w) => /countdown\.html/.test(w.webContents.getURL()));
      if (cw) fs.writeFileSync(path.join(path.dirname(process.env.DESKFLOW_SMOKE_OUT), 'countdown.png'), (await cw.webContents.capturePage()).toPNG());
      cancelRecCountdown({ restore: true });
      console.log('SMOKE_COUNTDOWN', JSON.stringify(r));
    }

    if (process.env.DESKFLOW_SMOKE_UI) {
      await mainWindow.webContents.executeJavaScript('openCommandPalette()');
      await wait(500);
      fs.writeFileSync(path.join(path.dirname(process.env.DESKFLOW_SMOKE_OUT), 'command.png'), (await mainWindow.webContents.capturePage()).toPNG());
      await mainWindow.webContents.executeJavaScript('closeCommandPalette(); showOnboarding()');
      await wait(500);
      fs.writeFileSync(path.join(path.dirname(process.env.DESKFLOW_SMOKE_OUT), 'onboarding.png'), (await mainWindow.webContents.capturePage()).toPNG());
      await mainWindow.webContents.executeJavaScript("document.querySelector('#obSkip').click()");
      await wait(300);
    }

    const dir = path.dirname(process.env.DESKFLOW_SMOKE_OUT);
    await mainWindow.webContents.executeJavaScript("document.querySelector('[data-view=\"desktop\"]').click()");
    await wait(1200);
    fs.writeFileSync(path.join(dir, 'desktop.png'), (await mainWindow.webContents.capturePage()).toPNG());

    if (process.env.DESKFLOW_SMOKE_DESK) {
      openDeskLayer();
      await wait(1800);
      if (deskLayerWin && !deskLayerWin.isDestroyed()) {
        fs.writeFileSync(path.join(dir, 'desk-layer.png'), (await deskLayerWin.webContents.capturePage()).toPNG());
        try {
          deskLayerWin.webContents.send('desk:hot', { id: (boards.all()[0] || {}).id || '' });
        } catch (_) {}
        await wait(700);
        fs.writeFileSync(path.join(dir, 'desk-layer-open.png'), (await deskLayerWin.webContents.capturePage()).toPNG());
        // 搜索面板：输入关键字 → 结果列表必须真的出现（不能只有回车盲开）
        await deskLayerWin.webContents.executeJavaScript(`(() => {
          const q = document.getElementById('q');
          q.value = 'e';
          q.dispatchEvent(new Event('input'));
        })()`);
        await wait(700);
        fs.writeFileSync(path.join(dir, 'desk-layer-search.png'), (await deskLayerWin.webContents.capturePage()).toPNG());
      }
      const pinSrc = path.join(__dirname, '..', '..', 'assets', 'sample-screenshot.png');
      if (fs.existsSync(pinSrc)) {
        const pw = createPinWindow({ imagePath: pinSrc, width: 0, height: 0 });
        await new Promise((r) => pw.webContents.once('did-finish-load', r));
        await wait(900);
        const bd = pw.getBounds();
        fs.writeFileSync(path.join(dir, 'pin.png'), (await pw.webContents.capturePage()).toPNG());
        fs.writeFileSync(path.join(dir, 'pin-meta.json'), JSON.stringify({ bounds: bd }));
        pw.close();
      }
      closeDeskLayer();
    }

    if (process.env.DESKFLOW_SMOKE_FLOAT) {
      const first = boards.all()[0];
      if (first) {
        openBoardFloat(first.id);
        await wait(1600);
        if (boardFloatWin && !boardFloatWin.isDestroyed()) {
          fs.writeFileSync(path.join(dir, 'board-float.png'), (await boardFloatWin.webContents.capturePage()).toPNG());
        }
      }
    }

    await mainWindow.webContents.executeJavaScript("document.querySelector('[data-view=\"search\"]').click()");
    await mainWindow.webContents.executeJavaScript(`
      const i = document.querySelector('#searchInput');
      i.value = '会议';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await wait(1100);
    fs.writeFileSync(path.join(dir, 'search.png'), (await mainWindow.webContents.capturePage()).toPNG());

    await mainWindow.webContents.executeJavaScript("document.querySelector('[data-view=\"shots\"]').click()");
    await wait(900);
    fs.writeFileSync(path.join(dir, 'shots.png'), (await mainWindow.webContents.capturePage()).toPNG());

    // 截图历史已合并进「截图」页：直接进入批量管理态
    await mainWindow.webContents.executeJavaScript("document.querySelector('#btnShotSelect').click()");
    await wait(600);
    await mainWindow.webContents.executeJavaScript(`(() => {
      const boxes = [...document.querySelectorAll('#historyList [data-pick]')];
      boxes.slice(0, 2).forEach((b) => { b.checked = true; b.dispatchEvent(new Event('change', { bubbles: true })); });
    })()`);
    await wait(500);
    fs.writeFileSync(path.join(dir, 'shots-batch.png'), (await mainWindow.webContents.capturePage()).toPNG());
    await mainWindow.webContents.executeJavaScript("document.querySelector('#btnShotSelect').click()");

    // 历史剪贴板：塞两条样例后截图
    if (clipStore) {
      clipStore.items.unshift(
        { id: 'CS1', sig: 't:s1', kind: 'text', text: 'DeskFlow 1.11.0 发布说明：\n· 截图后自动进剪贴板\n· 历史剪贴板保留最近 100 条', at: Date.now() - 60000 },
        { id: 'CS2', sig: 't:s2', kind: 'text', text: '会议记录：周五下午三点，讨论桌面整理规则与格子映射', at: Date.now() - 3600000 }
      );
      clipStore.save();
    }
    await mainWindow.webContents.executeJavaScript("document.querySelector('[data-view=\"clipboard\"]').click()");
    await wait(900);
    fs.writeFileSync(path.join(dir, 'clipboard.png'), (await mainWindow.webContents.capturePage()).toPNG());

    await mainWindow.webContents.executeJavaScript("document.querySelector('[data-view=\"record\"]').click()");
    await wait(700);
    fs.writeFileSync(path.join(dir, 'record.png'), (await mainWindow.webContents.capturePage()).toPNG());

    await mainWindow.webContents.executeJavaScript("document.querySelector('[data-view=\"settings\"]').click()");
    await wait(900);
    fs.writeFileSync(path.join(dir, 'settings.png'), (await mainWindow.webContents.capturePage()).toPNG());

    if (process.env.DESKFLOW_SMOKE_EDITOR_OUT) {
      const sample = path.join(__dirname, '..', '..', 'assets', 'sample-screenshot.png');
      if (fs.existsSync(sample)) {
        const shot = shotService.create({ buffer: fs.readFileSync(sample), source: 'region', width: 1440, height: 900, index: false });
        const win = openEditor(shot.id);
        await new Promise((r) => win.webContents.once('did-finish-load', r));
        await wait(2600);
        await win.webContents.executeJavaScript(`
          (async () => {
            const cv = document.querySelector('#cv');
            const r = cv.getBoundingClientRect();
            const opt = { bubbles: true, clientX: r.left + 150, clientY: r.top + 120, pointerId: 1, button: 0 };
            document.querySelector('[data-tool="mosaic"]').click();
            cv.dispatchEvent(new PointerEvent('pointerdown', opt));
            cv.dispatchEvent(new PointerEvent('pointermove', Object.assign({}, opt, { clientX: r.left + 520, clientY: r.top + 210 })));
            cv.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, opt, { clientX: r.left + 520, clientY: r.top + 210 })));
            document.querySelector('[data-tool="rect"]').click();
            cv.dispatchEvent(new PointerEvent('pointerdown', Object.assign({}, opt, { clientX: r.left + 120, clientY: r.top + 400 })));
            cv.dispatchEvent(new PointerEvent('pointermove', Object.assign({}, opt, { clientX: r.left + 760, clientY: r.top + 520 })));
            cv.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, opt, { clientX: r.left + 760, clientY: r.top + 520 })));
          })();
        `);
        await wait(900);
        const edPng = await win.webContents.capturePage();
        fs.writeFileSync(process.env.DESKFLOW_SMOKE_EDITOR_OUT, edPng.toPNG());
      }
    }
  } catch (e) {
    console.error('SMOKE_FAILED', e && e.stack);
  } finally {
    app.quit();
  }
}

/* ------------------------- 生命周期 ------------------------- */

// 截图底图走自定义协议，而不是 file://（Windows 上 file:// 读图偶发失败，黑屏很难查）
try {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'deskflow', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true } },
  ]);
} catch (_) {}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // 截图/录屏唤起时绝对不能先 focus：focus 会把窗口抬到最前，紧接着再 hide，
    // 中间那几帧就会被抓进截图里（"每次都会弹出软件窗口"就是这么来的）。
    const act = readActionArgv(argv);
    const quiet = act === 'capture' || act === 'record';
    if (!quiet && mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    handleActionArgv(argv);
  });

  app.whenReady().then(() => {
    // 启动分段计时：首启"未响应"必须能定位到是哪一段慢，而不是靠猜
    bootPhases = { t0: Date.now() };
    const bootMark = (name) => {
      bootPhases[name] = Date.now() - bootPhases.t0;
      if (process.env.DESKFLOW_PERF || process.env.DESKFLOW_E2E) console.log('[boot]', name, bootPhases[name], 'ms');
    };
    app.setAppUserModelId('com.deskflow.workbench');
    appDataDir = path.join(app.getPath('userData'), 'data');
    fs.mkdirSync(appDataDir, { recursive: true });
    store = new Store(path.join(appDataDir, 'db.json'));
    // 1.4.0 迁移：旧版默认键位和微信抢 Alt 组合，老用户配置里还留着 Ctrl+Shift+A，
    // 只有确认没被手动改过，才升级到新默认，避免悄悄改掉别人的自定义键位。
    try {
      const cfg0 = store.getConfig();
      if (!cfg0.hotkeyMigrated) {
        const hk = cfg0.hotkeys || {};
        const isOldDefault = hk.capture === 'Control+Shift+A' && hk.pin === 'Control+Alt+P' && hk.stopRec === 'Control+Alt+R';
        const badCombo = Object.keys(HOTKEY_DEFAULTS).some((k) => hk[k] && !guard.checkAccel(hk[k]).ok);
        if (isOldDefault || !hk.capture || badCombo) store.setConfig({ hotkeys: Object.assign({}, HOTKEY_DEFAULTS) });
        store.setConfig({ hotkeyMigrated: true, hotkey: (store.getConfig().hotkeys || {}).capture || HOTKEY_DEFAULTS.capture });
        store.flush && store.flush();
      }
      // 1.13.1：老用户可能已经把截图键改成了 Shift+Z 这类"会抢打字"的组合（hotkeyMigrated 已是 true，
      // 上面的分支不会再跑）。这里单独把非法组合换回默认值，并明确告知，不再静默。
      const cur = store.getConfig();
      const curHk = Object.assign({}, cur.hotkeys || {});
      const badKeys = Object.keys(HOTKEY_DEFAULTS).filter((k) => curHk[k] && !guard.checkAccel(curHk[k]).ok);
      if (badKeys.length) {
        const before = badKeys.map((k) => `${k === 'capture' ? '截图' : k === 'pin' ? '钉图' : '停止录制'}=${curHk[k]}`).join('、');
        badKeys.forEach((k) => {
          curHk[k] = HOTKEY_DEFAULTS[k];
        });
        store.setConfig({ hotkeys: curHk, hotkey: curHk.capture });
        store.flush && store.flush();
        setTimeout(() => {
          notify('快捷键已修正', `${before} 会抢走系统或正常打字，已恢复为默认（截图 ${curHk.capture}）`);
        }, 1200);
      }
    } catch (_) {}
    bootMark('config');
    shotService = new ShotService({ store, appDataDir });
    bootMark('shots');
    recorder = new Recorder({ store, getDir: recordingsDir, resolveFfmpeg });
    compressor = new Compressor({
      store,
      getDir: recordingsDir,
      resolveFfmpeg,
      removeRecording: (id) => (recorder ? recorder.remove(id, { deleteFile: true }) : false),
    });
    setTimeout(() => {
      try {
        const n = compressor.sweep();
        if (n) console.log('[compress] 清理残留临时文件', n);
      } catch (_) {}
    }, 5000);
    boards = new Boards({ store });
    reminders = new Reminders({ file: path.join(appDataDir, 'reminders.json') });
    startReminderTicker();
    {
      const c0 = store.getConfig();
      clipStore = new ClipStore({ dir: appDataDir, retentionDays: c0.clipRetentionDays });
      if (c0.clipWatch !== false) clipStore.startWatch(900);
    }
    bootMark('clip');
    // 启动时就把抓屏宿主热起来，第一次按截图键不用再等 PowerShell 冷启动
    setTimeout(() => {
      capHost.warm().catch(() => {});
    }, 3000);

    // 屏幕录制：由主进程直接指定捕获源，不弹 Chromium 自带的选源框
    try {
      session.defaultSession.setDisplayMediaRequestHandler(
        async (request, callback) => {
          try {
            const cursor = screen.getCursorScreenPoint();
            const display = screen.getDisplayNearestPoint(cursor);
            const source = await captureScreenOfDisplay(display);
            if (!source) return callback({});
            const opts = { video: source };
            if (request.audioRequested) {
              if (process.platform === 'win32') opts.audio = 'loopback';
            }
            callback(opts);
          } catch (_) {
            callback({});
          }
        },
        { useSystemPicker: false }
      );
    } catch (e) {
      console.error('setDisplayMediaRequestHandler failed', e && e.message);
    }

    registerIpc();
    // 早期版本在整理/铺层时会收起桌面图标，本版不再这么做。
    // 启动时把遗留的隐藏状态还原一次，否则用户开机会看到一张空桌面，
    // 连快捷方式都找不到。只还原"本产品曾经收起的"那一次，之后不再自动动它。
    if (process.platform === 'win32') {
      queryDesktopIcons()
        .then((s) => (s.ok && s.hidden ? setDesktopIcons(true) : null))
        .catch(() => {});
    }
    // 先读一次 --action=，让 createMainWindow 知道"这次是截图/录屏唤起的，别亮窗口"
    startupAction = process.env.DESKFLOW_E2E || process.env.DESKFLOW_SMOKE_OUT ? '' : readActionArgv(process.argv);
    startupHidden = !process.env.DESKFLOW_E2E && !process.env.DESKFLOW_SMOKE_OUT && process.argv.some((a) => a === '--hidden' || a === '--silent');
    createMainWindow();
    createTray();
    scheduleUpdateCheck();
    bootMark('window+tray');

    // 右键菜单：默认自动装一次（免管理员），失败不打扰启动，只在设置页显示状态
    if (process.platform === 'win32' && store.getConfig().shellMenu !== false) {
      setTimeout(async () => {
        try {
          // 先抽查一个键：已经在就不重复写（避免每次启动都拉 48 个 reg.exe）
          const probe = await runReg(['query', `${CTX_ROOTS[0]}\\${CTX_VERBS[0]}\\command`, '/ve']);
          if (probe.ok) return;
          const r = await installContextMenu(true);
          if (!r.ok) console.error('[ctxMenu] install failed', r.error);
        } catch (_) {}
      }, 6000);
    }

    // 冷启动：由右键菜单 / 带 --action= 的快捷方式拉起（进程原本没在跑）
    if (startupAction) setTimeout(() => handleActionArgv(process.argv), 600);

    if (process.platform === 'win32') {
      Menu.setApplicationMenu(null);
    }

    // 全局快捷键注册会调 RegisterHotKey（Windows 上偶尔要等系统热键表），
    // 放到首屏绘制之后再注册，避免"窗口已出现但还在 5 秒响应窗口内"而被标成未响应。
    setTimeout(() => {
      applyHotkeys();
      bootMark('hotkeys');
    }, 250);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });

    // 仅用于构建期回归截图（不影响正常启动）
    if (process.env.DESKFLOW_SMOKE_OUT) runSmoke();

    // 仅用于开发期端到端验证（不影响正常启动）
    if (process.env.DESKFLOW_E2E) {
      console.log('E2E: hook fired');
      Promise.resolve(require(path.join(__dirname, '..', '..', 'tests', 'e2e-capture.js'))({
        app,
        BrowserWindow,
        startRegionCapture,
        startFullscreenCapture,
        createPinWindow,
        shotService,
        store,
        listWindowSources,
        stopRecording,
        recorder,
        openOverlay,
        boards,
        clipboard,
        isRecording: () => !!recSession,
        stopRecordingNow: () => stopRecording(),
        openBoardFloat,
        openDeskLayer,
        closeDeskLayer,
        trayRef: () => tray,
        overlayRef: () => overlayWindow,
        trayMenuLabels: () => buildTrayMenu().items.map((i) => i.label || ''),
        hudRef: () => recHud,
        hotkeyStatus: () => hotkeyStatus(true),
        hotkeyLabel,
        trayAccel: () => {
          const it = buildTrayMenu().items.find((i) => (i.label || '').includes('区域截图'));
          return (it && it.accelerator) || '';
        },
        hideMainForCapture,
        startupActionRef: () => startupAction,
        frameHealth,
      })).catch((e) => console.error('E2E_HOOK_FAILED', e && (e.stack || e.message)));
    }
  });

  app.whenReady().then(() => {
    // deskflow://shot —— 直接把当前底图的字节回给渲染层
    try {
      console.log('[protocol] ready=', app.isReady());
      protocol.handle('deskflow', async (request) => {
        try {
          const u = new URL(request.url);
          if (u.hostname === 'shot' && currentShotFile && fs.existsSync(currentShotFile)) {
            const buf = await fsp.readFile(currentShotFile);
            return new Response(buf, {
              status: 200,
              headers: {
                'content-type': 'image/png',
                'cache-control': 'no-store',
                // 少了这个头，画进 canvas 后 toDataURL 会抛 SecurityError（Tainted canvases）
                'access-control-allow-origin': '*',
              },
            });
          }
          return new Response('not found', { status: 404 });
        } catch (e) {
          return new Response('error: ' + String((e && e.message) || e), { status: 500 });
        }
      });
      protocolReady = true;
    } catch (e) {
      console.error('protocol handle failed', e && e.message);
    }
  });

  app.on('before-quit', () => {
    restoreDesktopIcons();
  });

  app.on('window-all-closed', () => {
    // 有托盘时常驻后台，只有托盘「退出」才真正结束
    if (process.platform !== 'darwin' && !tray) app.quit();
  });

  app.on('before-quit', () => {
    app.isQuitting = true;
  });

  app.on('will-quit', () => {
    if (compressor) {
      try {
        compressor.dispose();
      } catch (_) {}
    }
    if (recSession && recorder) {
      try {
        recorder.cancel(recSession.id);
      } catch (_) {}
    }
    globalShortcut.unregisterAll();
    // 退出前必须同步写完：异步 flush 可能还没轮到进程就结束了
    if (store) store.flushSync();
  });
}
