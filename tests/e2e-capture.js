'use strict';
/**
 * 开发期端到端验证（仅 DESKFLOW_E2E 触发，不进入正式运行路径）
 * 覆盖：区域框选 → 裁切 → 编辑器；整屏截图；钉图；整屏录制；区域选择；运行自检
 */
const path = require('path');
const fs = require('fs');

const OUT = process.env.DESKFLOW_E2E_OUT || '/tmp/deskflow-e2e';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = async function run(ctx) {
  const { app, BrowserWindow, startRegionCapture, startFullscreenCapture, createPinWindow, shotService, openOverlay, boards, openBoardFloat, openDeskLayer, closeDeskLayer, clipboard, isRecording, stopRecordingNow, hotkeyStatus, hotkeyLabel, trayAccel, frameHealth } = ctx;
  fs.mkdirSync(OUT, { recursive: true });
  const results = {};
  const log = [];

  const step = async (name, fn) => {
    try {
      results[name] = await fn();
    } catch (e) {
      results[name] = { error: (e && e.message) || String(e) };
      log.push([name + ':fail', String((e && e.stack) || e).slice(0, 600)]);
    }
  };

  const mainWin = () => BrowserWindow.getAllWindows().find((w) => /\/index\.html/.test(w.webContents.getURL()));

  /* 0. 桌面真整理：移动 → 目录出现 → 撤销后文件回桌面（照 DeskBox 的收纳模型） */
  await step('deskOrganize', async () => {
    const api = global.__deskOrganize;
    if (!api) throw new Error('NO_HOOK');
    const before = fs.readdirSync(app.getPath('desktop'));
    const planned = await api.plan();
    if (!planned.plan.summary.matched) return { skipped: true, before: before.length };
    const [run, busyRun] = await Promise.all([api.run(), Promise.resolve().then(() => api.run())]);
    const rootDir = run.rootDir;
    const folders = fs.existsSync(rootDir) ? fs.readdirSync(rootDir) : [];
    const afterDesktop = fs.readdirSync(app.getPath('desktop'));
    const inFolders = folders.reduce((n, f) => n + (fs.statSync(path.join(rootDir, f)).isDirectory() ? fs.readdirSync(path.join(rootDir, f)).length : 0), 0);
    const other = planned.plan.items.find((i) => i.name === 'c.fig');
    const shortcut = planned.plan.items.find((i) => i.name === 'd.lnk');
    const undo = await api.undo();
    const restored = fs.readdirSync(app.getPath('desktop'));
    return {
      beforeCount: before.length,
      moved: run.moved,
      folders,
      inFolders,
      afterCount: afterDesktop.length,
      desktopShrank: afterDesktop.length < before.length,
      restoredCount: restored.length,
      undoRestored: undo.restored,
      rootGone: !fs.existsSync(rootDir),
      unknownToOther: other && other.targetFolder,
      shortcutMoved: shortcut && shortcut.targetFolder,
      secondRunBusy: busyRun && busyRun.busy === true,
    };
  });

  await wait(1200);

  /* 0.1 桌面整理预览：逐项勾选，不移动文件 */
  await step('deskPreview', async () => {
    const win = mainWin();
    if (!win) return { skipped: true };
    await win.webContents.executeJavaScript(`document.querySelector('[data-view="desktop"]').click(); document.querySelector('#btnAutoGroup').click();`);
    await wait(1000);
    const state = await win.webContents.executeJavaScript(`(() => {
      const root = document.querySelector('#modalRoot');
      const rows = root ? root.querySelectorAll('tbody tr') : [];
      return {
        visible: root && !root.classList.contains('hidden'),
        title: root && root.querySelector('.modal-head h3') ? root.querySelector('.modal-head h3').textContent : '',
        rows: rows.length,
        selected: root ? root.querySelectorAll('input[data-src]:checked').length : 0,
        hasEdit: root ? [...root.querySelectorAll('.modal-foot .btn')].some((b) => b.textContent === '编辑规则') : false,
      };
    })()`);
    if (state.visible) fs.writeFileSync(path.join(OUT, 'desk-preview.png'), (await win.webContents.capturePage()).toPNG());
    const afterUncheck = await win.webContents.executeJavaScript(`(() => {
      const cb = document.querySelector('#modalRoot input[data-src]:checked');
      if (cb) cb.click();
      const el = document.querySelector('#deskPlanCount');
      return el ? el.textContent : '';
    })()`).catch(() => '');
    await win.webContents.executeJavaScript(`document.querySelector('#modalRoot [data-close]')?.click()`).catch(() => {});
    return Object.assign({}, state, { afterUncheck });
  });

  await wait(600);

  /* 1. 区域截图 */
  await step('region', async () => {
    const p = startRegionCapture();
    await wait(2400);
    const overlay = BrowserWindow.getAllWindows().find((w) => /overlay\.html/.test(w.webContents.getURL()));
    if (!overlay) throw new Error('OVERLAY_NOT_CREATED');
    const state = await overlay.webContents.executeJavaScript(
      `(() => {
        const bg = document.getElementById('bg');
        const cv = document.getElementById('cv');
        return {
          iw: innerWidth, ih: innerHeight, nw: bg.naturalWidth, nh: bg.naturalHeight,
          bgDisplay: getComputedStyle(bg).display,
          // canvas 叠在底图上面：它一旦有不透明背景，图就被盖死 → 整屏黑
          cvBg: getComputedStyle(cv).backgroundColor,
          bodyLoading: document.body.classList.contains('loading'),
        };
      })()`
    );
    await overlay.webContents.executeJavaScript(`(() => {
      const cv = document.getElementById('cv');
      const o = (x, y) => ({ bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1 });
      cv.dispatchEvent(new PointerEvent('pointerdown', o(150, 120)));
      cv.dispatchEvent(new PointerEvent('pointermove', o(760, 560)));
      cv.dispatchEvent(new PointerEvent('pointerup', o(760, 560)));
    })()`, true);
    await wait(400);
    const toolbarState = await overlay.webContents.executeJavaScript(`(() => {
      const tb = document.getElementById('toolbar');
      const r = tb.getBoundingClientRect();
      return { visible: !tb.classList.contains('hide'), tools: tb.querySelectorAll('[data-tool]').length, top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width) };
    })()`);
    // 在选区内画一个矩形标注，验证红像素真的画上去了
    await overlay.webContents.executeJavaScript(`(() => {
      document.querySelector('[data-tool="rect"]').click();
      const cv = document.getElementById('cv');
      const o = (x, y) => ({ bubbles: true, clientX: x, clientY: y, pointerId: 2, button: 0, buttons: 1 });
      cv.dispatchEvent(new PointerEvent('pointerdown', o(200, 180)));
      cv.dispatchEvent(new PointerEvent('pointermove', o(520, 420)));
      cv.dispatchEvent(new PointerEvent('pointerup', o(520, 420)));
    })()`, true);
    await wait(400);
    const annoPixels = await overlay.webContents.executeJavaScript(`(() => {
      const cv = document.getElementById('cv');
      const c = cv.getContext('2d');
      const w = cv.width, h = cv.height;
      const d = c.getImageData(0, 0, w, h).data;
      let red = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 180 && d[i + 1] < 90 && d[i + 2] < 90) red++;
      return red;
    })()`);
    fs.writeFileSync(path.join(OUT, '10-overlay.png'), (await overlay.webContents.capturePage()).toPNG());
    await overlay.webContents.executeJavaScript(`document.querySelector('#tbEdit').click()`, true).catch(() => {});
    const res = await Promise.race([p, wait(4000).then(() => ({ timeout: true }))]);
    await wait(1500);
    const latest = shotService.list({ limit: 1 })[0];
    return { overlayState: state, toolbar: toolbarState, annoRedPixels: annoPixels, resOk: res && res.ok, shot: latest && { id: latest.id, w: latest.width, h: latest.height, exists: latest.exists } };
  });

  /* 1.5 剪贴板：区域截图后必须能直接 Ctrl+V（读回系统剪贴板校验，不看提示文案） */
  await step('clipboard', async () => {
    const clipImg = require('../src/main/clipboard-image');
    const buf = await clipImg.readImageBuffer();
    const latest = shotService.list({ limit: 1 })[0] || {};
    const img = buf ? require('electron').nativeImage.createFromBuffer(buf) : null;
    const size = img && !img.isEmpty() ? img.getSize() : { width: 0, height: 0 };
    return {
      empty: !buf,
      bytes: buf ? buf.length : 0,
      w: size.width,
      h: size.height,
      shot: { w: latest.width, h: latest.height },
      matched: !!size.width && size.width === latest.width && size.height === latest.height,
    };
  });

  /* 1.8 截图覆盖层里「录这块区域」：不该再弹一次框选，直接开始录 */
  await step('recordFromOverlay', async () => {
    if (isRecording()) stopRecordingNow();
    await wait(300);
    startRegionCapture();
    await wait(2200);
    const overlay = BrowserWindow.getAllWindows().find((w) => /overlay\.html/.test(w.webContents.getURL()));
    if (!overlay) throw new Error('OVERLAY_NOT_CREATED');
    await overlay.webContents.executeJavaScript(`(() => {
      const cv = document.getElementById('cv');
      const o = (x, y) => ({ bubbles: true, clientX: x, clientY: y, pointerId: 3, button: 0, buttons: 1 });
      cv.dispatchEvent(new PointerEvent('pointerdown', o(200, 160)));
      cv.dispatchEvent(new PointerEvent('pointermove', o(700, 520)));
      cv.dispatchEvent(new PointerEvent('pointerup', o(700, 520)));
    })()`, true);
    await wait(400);
    const hasBtn = await overlay.webContents.executeJavaScript(`!!document.getElementById('tbRecord')`);
    await overlay.webContents.executeJavaScript(`document.getElementById('tbRecord').click()`, true).catch(() => {});
    await wait(2500);
    const rec = require('child_process'); // 占位，避免未使用告警
    return { hasButton: hasBtn, recordingStarted: isRecording(), overlayClosed: !BrowserWindow.getAllWindows().some((w) => /overlay\.html/.test(w.webContents.getURL())) };
  });

  /* 1.9 标题栏拖动：原生拖动没接管时，兜底逻辑要真的把窗口挪动 */
  await step('titlebarDrag', async () => {
    const win = BrowserWindow.getAllWindows().find((w) => /index\.html/.test(w.webContents.getURL()));
    if (!win) throw new Error('MAIN_WINDOW_NOT_FOUND');
    if (win.isMaximized()) win.unmaximize();
    const before = win.getBounds();
    await win.webContents.executeJavaScript(`(() => {
      const bar = document.querySelector('.titlebar');
      const r = bar.getBoundingClientRect();
      const opts = { bubbles: true, button: 0, screenX: 500, screenY: 14, clientX: r.left + 40, clientY: r.top + 10 };
      bar.dispatchEvent(new MouseEvent('mousedown', opts));
    })()`, true);
    await wait(220);
    await win.webContents.executeJavaScript(`(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, screenX: 580, screenY: 34 }));
    })()`, true);
    await wait(500);
    await win.webContents.executeJavaScript(`(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, screenX: 580, screenY: 34 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    })()`, true);
    await wait(400);
    const after = win.getBounds();
    return { before: { x: before.x, y: before.y }, after: { x: after.x, y: after.y }, dx: after.x - before.x, dy: after.y - before.y, moved: after.x !== before.x || after.y !== before.y };
  });

  /* 1.10 截图前必须真的把主窗口藏掉：以前先 showMain 再抓屏，窗口被截进图里 */
  await step('captureHidesMain', async () => {
    const win = mainWin();
    if (!win) throw new Error('MAIN_WINDOW_NOT_FOUND');
    if (!win.isVisible()) win.show();
    await wait(300);
    const visibleBefore = win.isVisible();
    const p = startRegionCapture();
    await wait(1200);
    const visibleDuring = win.isVisible();
    const overlay = BrowserWindow.getAllWindows().find((w) => /overlay\.html/.test(w.webContents.getURL()));
    let shotHealth = null;
    if (overlay) {
      const img = await overlay.webContents.executeJavaScript(`(() => { const b = document.getElementById('bg'); return { nw: b.naturalWidth, nh: b.naturalHeight }; })()`);
      shotHealth = img;
    }
    // 收掉覆盖层，避免影响后续用例
    try {
      if (overlay) overlay.close();
    } catch (_) {}
    if (p && p.catch) p.catch(() => {});
    await wait(600);
    return { visibleBefore, visibleDuring, hidden: visibleBefore && !visibleDuring, shot: shotHealth };
  });

  /* 1.11 快捷键三处显示必须一致（设置 / 状态栏 / 托盘），且拒收会抢打字的组合 */
  await step('hotkeyConsistency', async () => {
    const win = mainWin();
    if (!win) throw new Error('MAIN_WINDOW_NOT_FOUND');
    if (!win.isVisible()) win.show();
    await wait(300);
    const st = hotkeyStatus();
    const accel = hotkeyLabel(st.capture.accel);
    const tray = trayAccel();
    const ui = await win.webContents.executeJavaScript(`(async () => {
      const info = await window.api.getHotkeys();
      const kbd = document.querySelector('kbd.hk[data-hk="capture"]');
      const txt = document.getElementById('hotkeyText');
      const sb = document.getElementById('sbHotkey');
      const rejected = await window.api.setHotkeys({ capture: 'Shift+Z' });
      return {
        kbd: kbd ? kbd.textContent.trim() : '',
        hotkeyText: txt ? txt.textContent.trim() : '',
        statusbar: sb ? sb.textContent.trim() : '',
        statusAccel: info && info.status ? info.status.capture.accel : '',
        rejectOk: !!(rejected && rejected.ok === false),
        rejectMsg: (rejected && rejected.error) || '',
      };
    })()`);
    return {
      accel,
      tray,
      ...ui,
      trayMatches: tray === accel,
      settingsMatches: ui.kbd === accel,
      statusbarMatches: ui.statusbar.includes(accel),
      hotkeyTextMatches: ui.hotkeyText.includes(accel),
    };
  });

  /* 1.12 外壳：整条标题栏有拖动热区；已按用户要求移除"本地运行"与夜间模式；导航图标 22px */
  await step('uiShell', async () => {
    const w = mainWin();
    if (!w) throw new Error('MAIN_WINDOW_NOT_FOUND');
    if (!w.isVisible()) w.show();
    await wait(400);
    const info = await w.webContents.executeJavaScript(`(async () => {
      const drag = document.querySelector('.tb-drag');
      const navs = Array.from(document.querySelectorAll('.nav-item'));
      const svg = navs[0] && navs[0].querySelector('svg');
      const auto = await window.api.autoLaunch();
      return {
        dragRegion: drag ? getComputedStyle(drag).webkitAppRegion : '',
        dragSize: drag ? [drag.getBoundingClientRect().width, drag.getBoundingClientRect().height] : null,
        barWidth: document.querySelector('.titlebar').getBoundingClientRect().width,
        navCount: navs.length,
        navIcon: svg ? [svg.getBoundingClientRect().width, getComputedStyle(svg).strokeWidth] : null,
        hasThemeBtn: !!document.getElementById('btnTheme'),
        hasPrivacyPill: !!document.querySelector('.privacy-pill'),
        hasLocalRunText: document.body.innerText.includes('本地运行'),
        autoLaunch: auto && { supported: !!auto.supported, enabled: !!auto.enabled },
      };
    })()`);
    return info;
  });

  /* 2. 编辑器 */
  await step('editor', async () => {
    const ed = BrowserWindow.getAllWindows().find((w) => /editor\.html/.test(w.webContents.getURL()));
    if (!ed) throw new Error('EDITOR_NOT_OPENED');
    await wait(1500);
    const state = await ed.webContents.executeJavaScript(`(() => {
      const cv = document.querySelector('#cv');
      const c2 = cv.getContext('2d');
      const px = c2.getImageData(Math.floor(cv.width / 2), Math.floor(cv.height / 2), 1, 1).data;
      return { cvW: cv.width, cvH: cv.height, pixel: Array.from(px), tools: document.querySelectorAll('[data-tool]').length };
    })()`);
    fs.writeFileSync(path.join(OUT, '11-editor.png'), (await ed.webContents.capturePage()).toPNG());
    return state;
  });

  /* 2b. 编辑器：画一个矩形图层 → 保存 → 验证 layers.json 与扁平副本 */
  await step('editorZoom', async () => {
    const w = BrowserWindow.getAllWindows().find((x) => /editor\.html/.test(x.webContents.getURL()));
    if (!w) throw new Error('EDITOR_NOT_OPEN');
    return await w.webContents.executeJavaScript(`({ zoom: document.querySelector('#zoomVal').textContent, w: document.querySelector('canvas').width, cssW: document.querySelector('canvas').style.width })`);
  });

  await step('editorSave', async () => {
    const ed = BrowserWindow.getAllWindows().find((w) => /editor\.html/.test(w.webContents.getURL()));
    if (!ed) throw new Error('EDITOR_NOT_OPENED: ' + BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()).join(' | '));
    await ed.webContents.executeJavaScript(`(() => {
      document.querySelector('[data-tool="rect"]').click();
      const cv = document.querySelector('#cv');
      const r = cv.getBoundingClientRect();
      const o = (x, y) => ({ bubbles: true, clientX: r.left + x, clientY: r.top + y, pointerId: 1, button: 0, buttons: 1 });
      cv.dispatchEvent(new PointerEvent('pointerdown', o(40, 40)));
      cv.dispatchEvent(new PointerEvent('pointermove', o(320, 240)));
      cv.dispatchEvent(new PointerEvent('pointerup', o(320, 240)));
      document.querySelector('#btnSave').click();
    })()`, true);
    await wait(2500);
    const id = results.region && results.region.shot && results.region.shot.id;
    const dir = shotService.dirOf(id);
    const layers = JSON.parse(fs.readFileSync(path.join(dir, 'layers.json'), 'utf8'));
    const flat = path.join(dir, 'flat.webp');
    const flatSize = fs.existsSync(flat) ? fs.statSync(flat).size : 0;
    return { layerCount: (layers.layers || []).length, layerType: (layers.layers || [])[0] && layers.layers[0].type, flatSize };
  });

  /* 3. 整屏截图 */
  await step('fullscreen', async () => {
    const s = await startFullscreenCapture();
    return { id: s.id, w: s.width, h: s.height };
  });

  /* 4. 钉图 */
  await step('pin', async () => {
    const s = shotService.list({ limit: 1 })[0];
    createPinWindow({ imagePath: path.join(shotService.dirOf(s.id), 'original.png'), width: s.width, height: s.height });
    await wait(1400);
    const pin = BrowserWindow.getAllWindows().find((w) => /pin\.html/.test(w.webContents.getURL()));
    if (!pin) throw new Error('PIN_NOT_OPENED');
    const st = await pin.webContents.executeJavaScript(`(() => { const i = document.getElementById('img'); return { nw: i.naturalWidth, nh: i.naturalHeight }; })()`);
    fs.writeFileSync(path.join(OUT, '12-pin.png'), (await pin.webContents.capturePage()).toPNG());
    pin.close();
    return st;
  });

  /* 5. 整屏录制 4 秒 */
  await step('recordFull', async () => {
    const w = mainWin();
    await w.webContents.executeJavaScript(`document.querySelector('[data-view="record"]').click()`, true);
    await wait(600);
    await w.webContents.executeJavaScript(`document.querySelector('#recFull').click()`, true);

    const sampleHud = () => {
      const hub = ctx.hudRef && ctx.hudRef();
      if (!hub || hub.isDestroyed()) return null;
      const b = hub.getBounds();
      const wa = require('electron').screen.getDisplayMatching(b).workArea;
      return {
        visible: hub.isVisible(),
        w: b.width,
        h: b.height,
        bottomRightGap: { r: wa.x + wa.width - (b.x + b.width), b: wa.y + wa.height - (b.y + b.height) },
      };
    };

    await wait(1200);
    const hudFull = sampleHud(); // 开录 1.2s：完整控制条
    await wait(2600);
    const hudAuto = sampleHud(); // 3.8s：应已自动收成小红点
    await w.webContents.executeJavaScript(`document.body.dispatchEvent(new Event('x'))`, true).catch(() => {});
    // 模拟鼠标划过：让渲染层展开
    const hub0 = ctx.hudRef && ctx.hudRef();
    if (hub0 && !hub0.isDestroyed()) {
      await hub0.webContents.executeJavaScript(`document.body.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))`, true).catch(() => {});
    }
    await wait(500);
    const hudHover = sampleHud();
    await wait(200);
    const active = await w.webContents.executeJavaScript(`!document.querySelector('#recBanner').classList.contains('hide')`);
    const hudInfo = { full: hudFull, auto: hudAuto, hover: hudHover };
    ctx.stopRecording();
    await wait(3200);
    const r = ctx.recorder.list({ limit: 1 })[0];
    return { active, hud: hudInfo, hudClosed: !ctx.hudRef() || ctx.hudRef().isDestroyed(), rec: { id: r.id, w: r.width, h: r.height, ms: r.ms, bytes: r.bytes, exists: r.exists } };
  });

  /* 6. 区域选择（录制用） */
  await step('regionSelect', async () => {
    const p = openOverlay('select');
    await wait(2200);
    const ov = BrowserWindow.getAllWindows().find((w) => /overlay\.html/.test(w.webContents.getURL()));
    if (!ov) throw new Error('SELECT_OVERLAY_NOT_CREATED');
    const dbg = await ov.webContents.executeJavaScript(`({
      tip: document.getElementById('sizeTip').textContent,
      hint: document.getElementById('hint').textContent,
    })`).catch(() => null);
    // 选区确认会立刻关窗，executeJavaScript 可能回报 frame disposed，属正常竞态
    await ov.webContents
      .executeJavaScript(
        `(() => {
          const cv = document.getElementById('cv');
          const o = (x, y) => ({ bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1 });
          cv.dispatchEvent(new PointerEvent('pointerdown', o(200, 200)));
          cv.dispatchEvent(new PointerEvent('pointermove', o(800, 600)));
          cv.dispatchEvent(new PointerEvent('pointerup', o(800, 600)));
          dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        })()`,
        true
      )
      .catch(() => {});
    const rect = await Promise.race([p, wait(4000).then(() => null)]);
    return { rect, dbg };
  });

  /* 6a. 提取文字：结果就地显示在截图界面上，覆盖层不关、不弹成功提示 */
  await step('ocrPanel', async () => {
    const p = openOverlay('capture').catch((e) => ({ error: String((e && e.message) || e) }));
    let ov = null;
    for (let i = 0; i < 30 && !ov; i++) {
      await wait(300);
      ov = BrowserWindow.getAllWindows().find((w) => /overlay\.html/.test(w.webContents.getURL())) || null;
    }
    if (!ov) {
      const winList = BrowserWindow.getAllWindows().map((x) => x.webContents.getURL());
      const pRes = await Promise.race([p, wait(30).then(() => 'pending')]);
      const ow = ctx.overlayRef && ctx.overlayRef();
      const owInfo = ow ? { destroyed: ow.isDestroyed(), visible: ow.isVisible(), url: ow.webContents.getURL(), bounds: ow.getBounds() } : 'null';
      throw new Error('OCR_OVERLAY_NOT_CREATED ' + JSON.stringify({ winList, pRes, owInfo }));
    }
    await ov.webContents.executeJavaScript(`(() => {
      const cv = document.getElementById('cv');
      const o = (x, y) => ({ bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1 });
      cv.dispatchEvent(new PointerEvent('pointerdown', o(200, 200)));
      cv.dispatchEvent(new PointerEvent('pointermove', o(800, 600)));
      cv.dispatchEvent(new PointerEvent('pointerup', o(800, 600)));
      document.getElementById('tbOcr').click();
    })()`, true);
    await wait(2500);
    const alive = !ov.isDestroyed();
    const state = alive
      ? await ov.webContents.executeJavaScript(`({
          panelVisible: !document.getElementById('ocrPanel').classList.contains('hide'),
          status: document.getElementById('ocrStatus').textContent,
          meta: document.getElementById('ocrMeta').textContent,
        })`).catch(() => null)
      : null;
    // 关掉面板与截图界面
    if (alive) {
      await ov.webContents.executeJavaScript(`document.getElementById('ocrPanel').classList.add('hide'); dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));`, true).catch(() => {});
      await wait(300);
      await ov.webContents.executeJavaScript(`dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`, true).catch(() => {});
    }
    await Promise.race([p, wait(1500)]);
    return { overlayAliveAfterOcr: alive, state };
  });

  /* 6b. 区域录制：框选 600x400，验证裁切后的实际分辨率 */
  await step('recordRegion', async () => {
    const w = mainWin();
    await w.webContents.executeJavaScript("window.api.setConfig({ recFollow: true, recCursorHi: true })", true);
    await wait(200);
    await w.webContents.executeJavaScript(`document.querySelector('#recRegion').click()`, true);
    await wait(2600);
    const ov = BrowserWindow.getAllWindows().find((x) => /overlay\.html/.test(x.webContents.getURL()));
    if (!ov) throw new Error('SELECT_OVERLAY_NOT_CREATED');
    await ov.webContents
      .executeJavaScript(
        `(() => {
          const cv = document.getElementById('cv');
          const o = (x, y) => ({ bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1 });
          cv.dispatchEvent(new PointerEvent('pointerdown', o(200, 200)));
          cv.dispatchEvent(new PointerEvent('pointermove', o(800, 600)));
          cv.dispatchEvent(new PointerEvent('pointerup', o(800, 600)));
          dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        })()`,
        true
      )
      .catch(() => {});
    await wait(3600);
    ctx.stopRecording();
    await wait(3400);
    const r = ctx.recorder.list({ limit: 1 })[0];
    let real = null;
    try {
      const out = require('child_process').execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', r.file], { encoding: 'utf8' });
      const [fw, fh] = out.trim().split(',').map(Number);
      real = { w: fw, h: fh };
    } catch (e) {
      real = { error: (e && e.message) || String(e) };
    }
    return { id: r.id, metaW: r.width, metaH: r.height, real, ms: r.ms, bytes: r.bytes, mode: r.mode };
  });

  /* 7. 录制列表与视频元数据 */
  await step('videoMeta', async () => {
    const w = mainWin();
    await w.webContents.executeJavaScript(`document.querySelector('[data-view="record"]').click()`, true);
    await wait(1500);
    fs.writeFileSync(path.join(OUT, '13-record.png'), (await w.webContents.capturePage()).toPNG());
    const meta = await w.webContents.executeJavaScript(`(async () => {
      const v = document.querySelector('#recList video');
      if (!v) return null;
      await new Promise((r) => { if (v.readyState >= 1) return r(); v.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 2500); });
      return { w: v.videoWidth, h: v.videoHeight, d: v.duration, seekable: v.seekable.length ? v.seekable.end(0) : null };
    })()`, true);
    return meta;
  });

  /* 8. 自检 */
  await step('diag', async () => {
    const w = mainWin();
    await w.webContents.executeJavaScript(`document.querySelector('[data-view="settings"]').click()`, true);
    await wait(600);
    await w.webContents.executeJavaScript(`document.querySelector('#btnDiag').click()`, true);
    for (let i = 0; i < 20; i++) {
      const done = await w.webContents.executeJavaScript(`/正常|异常/.test(document.querySelector('#diagBody').textContent)`);
      if (done) break;
      await wait(500);
    }
    await wait(500);
    fs.writeFileSync(path.join(OUT, '15-diag.png'), (await w.webContents.capturePage()).toPNG());
    const d = await w.webContents.executeJavaScript('window.api.diag()', true);
    return {
      ok: d.ok,
      screens: (d.screenSources || []).length,
      windows: d.windowSources,
      hotkeys: (d.hotkeys || []).map((h) => h.accel + ':' + h.registered),
      boot: d.boot,
      ocr: d.ocr && { ok: d.ocr.ok, error: d.ocr.error, detail: d.ocr.detail },
    };
  });

  await step('windows', async () => (await ctx.listWindowSources()).length);

  /* 8b. 快捷键自定义 */
  await step('hotkeys', async () => {
    const g = await mainWin().webContents.executeJavaScript('window.api.getHotkeys()', true);
    const set = await mainWin().webContents.executeJavaScript("window.api.setHotkeys({ capture: 'Control+Shift+F9' })", true);
    const g2 = await mainWin().webContents.executeJavaScript('window.api.getHotkeys()', true);
    const back = await mainWin().webContents.executeJavaScript(
      "window.api.setHotkeys({ capture: 'Control+Shift+A', pin: 'Control+Alt+P', stopRec: 'Control+Alt+R' })",
      true
    );
    return {
      initial: g && g.hotkeys,
      changed: set && set.ok,
      afterChange: g2 && g2.hotkeys && g2.hotkeys.capture,
      restored: back && back.ok && back.hotkeys.capture,
    };
  });

  /* 9. 托盘常驻：关闭主窗口应收进托盘而非退出 */
  await step('trayClose', async () => {
    const tray = ctx.trayRef && ctx.trayRef();
    const w = mainWin();
    if (!w) throw new Error('MAIN_WINDOW_MISSING');
    w.close();
    await wait(800);
    const after = {
      trayExists: !!tray && !tray.isDestroyed(),
      windowSurvived: !w.isDestroyed(),
      windowVisible: !w.isDestroyed() && w.isVisible(),
    };
    if (!w.isDestroyed()) w.show();
    await wait(400);
    const labels = (ctx.trayMenuLabels && ctx.trayMenuLabels()) || [];
    const restored = {
      menuLabels: labels,
      hasRecentShots: labels.some((l) => /最近截图/.test(l)),
      recentCount: (() => {
        try {
          return ctx.shotService.list({ limit: 5 }).length;
        } catch (_) {
          return -1;
        }
      })(),
    };
    return Object.assign(after, restored);
  });

  /* 11. 桌面格子：只做入口，不动文件 */
  await step('boards', async () => {
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-board-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(dir, 'b.md'), '# hi');
    fs.mkdirSync(path.join(dir, 'sub'));
    const before = fs.readdirSync(dir).sort().join(',');
    const created = boards.create({ kind: 'dir', dir, name: 'E2E' });
    if (!created.ok) throw new Error('BOARD_CREATE_FAILED ' + created.error);
    const entries = boards.entries(boards.get(created.board.id));
    const createdPin = boards.create({ kind: 'pin', name: 'E2E-PIN' });
    const added = boards.addItems(createdPin.board.id, [path.join(dir, 'a.txt')]);
    const after = fs.readdirSync(dir).sort().join(',');
    const pinEntries = boards.entries(boards.get(createdPin.board.id));
    // 移除引用后文件必须还在
    boards.removeItem(createdPin.board.id, path.join(dir, 'a.txt'));
    const afterRemove = fs.existsSync(path.join(dir, 'a.txt'));
    const boardCount = boards.all().length;
    boards.remove(created.board.id);
    boards.remove(createdPin.board.id);
    if (openBoardFloat) {
      const b2 = boards.create({ kind: 'dir', dir, name: 'FLOAT' });
      const fr = openBoardFloat(b2.board.id);
      await wait(900);
      const win = BrowserWindow.getAllWindows().find((w) => /board\.html/.test(w.webContents.getURL()));
      const floatOk = !!(fr.ok && win);
      if (win) win.close();
      boards.remove(b2.board.id);
      return {
        dirSame: before === after, afterRemove, added: added.added,
        dirEntries: (entries.entries || []).length, pinEntries: (pinEntries.entries || []).length,
        boardCount, floatOk,
      };
    }
    return { dirSame: before === after, afterRemove, added: added.added, dirEntries: (entries.entries || []).length, pinEntries: (pinEntries.entries || []).length, boardCount };
  });

  /* 12. 桌面层：透明铺满 + 鼠标穿透 */
  await step('deskLayer', async () => {
    if (!openDeskLayer) return { skipped: true };
    const r = openDeskLayer();
    await wait(1200);
    const win = BrowserWindow.getAllWindows().find((w) => /desktop\.html/.test(w.webContents.getURL()));
    if (!win) throw new Error('DESK_LAYER_NOT_CREATED');
    const b = win.getBounds();
    const disp = require('electron').screen.getPrimaryDisplay();
    const state = await win.webContents.executeJavaScript(`({
      caps: document.querySelectorAll('.cap').length,
      q: !!document.querySelector('#q'),
      transparent: getComputedStyle(document.body).backgroundColor,
    })`).catch(() => null);
    closeDeskLayer();
    await wait(300);
    const closed = !BrowserWindow.getAllWindows().some((w) => /desktop\.html/.test(w.webContents.getURL()));
    return {
      ok: !!r.ok,
      bounds: b, workArea: disp.workArea,
      fullscreen: Math.abs(b.width - disp.workArea.width) <= 2 && Math.abs(b.height - disp.workArea.height) <= 2,
      caps: state && state.caps,
      hasSearch: state && state.q,
      bg: state && state.transparent,
      closed,
    };
  });

  results.log = log;
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(results, null, 2));
  console.log('E2E_RESULT', JSON.stringify(results, null, 2));
  setTimeout(() => app.quit(), 300);
};
