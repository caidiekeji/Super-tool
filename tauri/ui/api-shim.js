/* Tauri 版 window.api —— 与 Electron 版 preload.js 同名同参，
   前端 app.js 一行不改即可跑。未接的命令返回可诊断的 ok:false，不静默、不抛错。 */
(function () {
  /* 运行时通道：__TAURI__ 只有在 withGlobalTauri 生效时才存在，属于「可选全局」；
     __TAURI_INTERNALS__ 是 Tauri 2 必然注入的内部对象。以前只认前者，一旦它没注入，
     所有调用都退化成「Tauri 运行时没就绪」——界面在、功能全死。这里改成 internals 优先。 */
  const IN = window.__TAURI_INTERNALS__ || null;
  const G = window.__TAURI__ || null;
  const invoke = IN && IN.invoke ? IN.invoke.bind(IN) : G && G.core ? G.core.invoke : null;
  const convertFileSrc = IN && IN.convertFileSrc ? IN.convertFileSrc.bind(IN) : G && G.core ? G.core.convertFileSrc : null;

  function ipcBanner(text) {
    try {
      if (document.getElementById('ipcFail')) return;
      const d = document.createElement('div');
      d.id = 'ipcFail';
      d.textContent = text;
      d.style.cssText =
        'position:fixed;left:0;right:0;top:0;z-index:2147483647;background:#b91c1c;color:#fff;' +
        'font:12px/1.6 system-ui,sans-serif;padding:6px 10px;white-space:pre-wrap;pointer-events:none';
      (document.body || document.documentElement).appendChild(d);
    } catch (_) {}
  }
  if (!invoke) {
    ipcBanner(
      'DeskFlow 没能连上内核：__TAURI_INTERNALS__=' + !!IN + ' / __TAURI__=' + !!G +
      '\n请把这一整行发给开发者，或看 %APPDATA%\\DeskFlow-Next\\logs\\app.log'
    );
    console.error('[api] IPC 通道不可用', { hasInternals: !!IN, hasGlobal: !!G });
  }

  /* 本地绝对路径 → 可加载 URL。WebView2 里 file:/// 一律被拦，只能用 asset 协议。
     约定：宁可返回一个可能 403 的 asset URL，也绝不返回空串——调用方拿到空串就会退回
     file:///，那才是必然失败（诊断面板那条红色报错就来自这种回退）。 */
  window.__assetUrl = function (p) {
    let s = String(p == null ? '' : p).trim();
    if (!s) return '';
    // 已经是可直接加载的 URL
    if (/^(data:|blob:|https?:|asset:)/i.test(s)) return s;
    // 后端/旧代码可能给 file:///C:/x：先剥协议、解转义、去掉盘符前的斜杠，再交给 asset 协议
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/\/+?/i, '');
      try { s = decodeURIComponent(s); } catch (_) {}
      s = s.replace(/^\/([A-Za-z]:)/, '$1');
    }
    if (/^[A-Za-z]:/.test(s)) s = s.replace(/\//g, '\\');
    try {
      const u = convertFileSrc ? convertFileSrc(s) : '';
      if (u) return u;
    } catch (_) {}
    // convertFileSrc 缺失时按 Tauri 的约定手工拼：http://asset.localhost/<encodeURIComponent(绝对路径)>
    if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/')) {
      try {
        return 'http://asset.localhost/' + encodeURIComponent(s);
      } catch (_) {}
    }
    return '';
  };

  const handlers = {};

  /* 事件通道：internals 走 plugin:event|listen（要把 JS 回调换成 callback id），
     没有 internals 时才退回 __TAURI__.event.listen。 */
  function listenNative(ch, cb) {
    if (IN && IN.invoke && IN.transformCallback) {
      const handler = IN.transformCallback((e) => cb(e && e.payload));
      return IN.invoke('plugin:event|listen', { event: ch, target: { kind: 'Any' }, handler })
        .then(() => () => {
          Promise.resolve(IN.invoke('plugin:event|unlisten', { event: ch, eventId: handler })).catch(() => {});
        })
        .catch((e) => {
          console.warn('[api] 订阅失败 ' + ch, e);
          return () => {};
        });
    }
    if (G && G.event && G.event.listen) {
      return G.event.listen(ch, (e) => cb(e && e.payload)).catch(() => () => {});
    }
    return Promise.resolve(() => {});
  }

  /* WebView2 不给 File 真实路径（原版靠 Electron 的 webUtils），改成：
     接 Tauri 的 tauri://drag-drop，拿到 paths 后合成一次 DOM drop 派发到光标下的元素——
     前端那些 e.dataTransfer.files 的写法一行不改也能拿到带 path 的伪 File。 */
  let lastDropPaths = [];
  function synthDrop(paths, position) {
    if (!paths || !paths.length) return;
    lastDropPaths = paths;
    const sf = window.devicePixelRatio || 1;
    const pos = position || {};
    const x = (Number(pos.x) || 0) / sf;
    const y = (Number(pos.y) || 0) / sf;
    const el = document.elementFromPoint(x, y) || document.body;
    let dt = null;
    try {
      dt = new DataTransfer();
      paths.forEach((path) => {
        const name = path.split(/[\\/]/).pop() || path;
        const f = new File([], name);
        try { f.path = path; } catch (_) {}
        dt.items.add(f);
      });
    } catch (err) {
      console.warn('[api] 合成拖放数据失败', err);
      return;
    }
    ['dragenter', 'dragover', 'drop'].forEach((type) => {
      try {
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
      } catch (_) {}
    });
  }

  function dragDropBridge() {
    // 首选 webview 级事件（Tauri 2 的官方入口）
    try {
      const wv = G && G.webview && G.webview.getCurrentWebview ? G.webview.getCurrentWebview() : null;
      if (wv && wv.onDragDropEvent) {
        wv.onDragDropEvent((ev) => {
          const p = (ev && ev.payload) || {};
          if (p.type === 'drop') synthDrop(p.paths || [], p.position);
        }).catch(() => {});
        return;
      }
    } catch (_) {}
    listenNative('tauri://drag-drop', (p) => {
      const payload = p || {};
      if (payload.type && payload.type !== 'drop') return;
      synthDrop((payload.paths || []).filter(Boolean), payload.position);
    });
  }
  dragDropBridge();

  function fire(ch, payload) {
    (handlers[ch] || []).forEach((cb) => {
      try {
        cb(payload);
      } catch (e) {
        console.warn('[api] handler error', ch, e);
      }
    });
  }

  function on(ch, cb) {
    (handlers[ch] = handlers[ch] || []).push(cb);
    listenNative(ch, (payload) => cb(payload));
    return () => {
      handlers[ch] = (handlers[ch] || []).filter((x) => x !== cb);
    };
  }

  let firstFailShown = false;
  function reportFail(cmd, msg) {
    if (firstFailShown) return;
    firstFailShown = true;
    ipcBanner('接口调用失败（' + cmd + '）：' + msg + '\n把这一行发给开发者即可定位。');
  }

  function call(cmd) {
    return function () {
      if (!invoke) {
        reportFail(cmd, 'IPC 通道为空（__TAURI_INTERNALS__ 未注入）');
        return Promise.resolve({ ok: false, error: 'Tauri 运行时没就绪' });
      }
      return invoke(cmd, { payload: { args: Array.prototype.slice.call(arguments) } })
        .then((r) => (r === undefined || r === null ? { ok: true } : r))
        .catch((e) => {
          const msg = String((e && e.message) || e);
          reportFail(cmd, msg);
          return { ok: false, error: msg };
        });
    };
  }

  let missingCount = 0;
  function missing(name) {
    return function () {
      missingCount += 1;
      console.warn('[api] 未接入：' + name);
      return Promise.resolve({ ok: false, error: '这个功能在 Tauri 版还没接上：' + name });
    };
  }

  const api = {
    info: call('app_info'),
    takeStartupFile: () => call('take_startup_file')(),
    // 后端按 args[0] 取字符串（call() 把实参依次塞进 payload.args），不是 {text:...}
    copyText: (t) => call('copy_text')(String(t || '')),
    probeWindowCaps: () => call('probe_window_caps')(),
    setConfig: call('config_set'),
    setTitleTheme: call('win_set_theme'),
    autoLaunch: call('autolaunch_set'),
    rendererReady: () => {
      // 首帧与 DOM 就绪耗时：诊断页要用它回答「为什么启动慢」，
      // 只报一个"已连上"是测不出慢在哪的。
      let firstPaint = null;
      let didFinishLoad = null;
      try {
        const paints = performance.getEntriesByType ? performance.getEntriesByType('paint') : [];
        const fcp = paints.find((p) => p.name === 'first-contentful-paint');
        if (fcp) firstPaint = Math.round(fcp.startTime);
        const t = performance.timing;
        if (t && t.navigationStart > 0 && t.domContentLoadedEventEnd > 0) {
          didFinishLoad = Math.round(t.domContentLoadedEventEnd - t.navigationStart);
        }
      } catch (_) {}
      return call('boot_report')({
        mode: IN ? 'internals' : G ? 'global' : 'none',
        hasInternals: !!IN,
        hasGlobal: !!G,
        ua: (navigator && navigator.userAgent) || '',
        firstPaint,
        didFinishLoad,
      });
    },
    pathForFile: (f) => {
      if (!f) return '';
      if (f.path) return f.path;
      const name = f.name || '';
      const hit = lastDropPaths.find((p) => p === name || p.endsWith('\\' + name) || p.endsWith('/' + name));
      return hit || '';
    },
    getHotkeys: call('hotkey_get'),
    setHotkeys: call('hotkey_set'),
    pickFolder: call('dialog_pick_folder'),
    saveFileDialog: call('dialog_save_file'),

    rulesDefaults: call('org_rules_defaults'),
    rulesValidate: call('org_rules_validate'),

    scan: call('org_scan'),
    plan: call('org_plan'),
    execute: call('org_execute'),
    batches: call('org_batches'),
    batchDetail: call('org_detail'),
    rollback: call('org_rollback'),
    dupes: call('org_dupes'),

    listCategories: call('cat_list'),
    createCategory: call('cat_create'),
    categoryMembers: call('cat_members'),
    assign: call('cat_assign'),
    solidify: call('cat_solidify'),
    removeMember: call('cat_remove_member'),

    search: (q, limit) => call('file_search')({ query: q, limit }),

    shotList: call('shot_list'),
    shotRemove: call('shot_remove'),
    shotRegion: call('overlay_start'),
    shotFullscreen: call('shot_fullscreen'),
    shotPin: call('pin_from_shot'),
    shotCopy: call('shot_copy'),
    shotReveal: (p) => call('shot_reveal')(p),
    shotWindows: call('shot_windows'),
    shotCaptureWindow: call('shot_capture_window'),
    shotGet: call('shot_get'),
    shotOpenEditor: call('shot_open_editor'),
    shotSave: call('shot_save'),
    shotOcr: call('shot_ocr'),
    shotSetIndex: call('shot_set_index'),
    shotRemoveMany: call('shot_remove'),
    shotClearAll: call('shot_clear'),

    clipList: (opts) => call('clip_list')((opts && opts.query) || '', (opts && opts.limit) || 200),
    clipCopy: call('clip_copy'),
    clipRemove: call('clip_remove'),
    clipClear: call('clip_clear'),
    clipStatus: call('clip_status'),
    writeText: call('copy_text'),
    clipPause: () => call('config_set')({ clipWatch: false }),
    clipResume: () => call('config_set')({ clipWatch: true }),
    clipRetention: (days) => call('config_set')({ clipRetentionDays: days }),

    winBounds: call('win_bounds'),
    // 标题栏拖动由 data-tauri-drag-region 交给系统处理（更跟手），这三个只是契约占位
    winMoveStart: () => Promise.resolve({ ok: true, native: true }),
    winMoveBy: () => Promise.resolve({ ok: true, native: true }),
    winMoveEnd: () => Promise.resolve({ ok: true, native: true }),
    winToggleMax: call('win_toggle_max'),
    ctxMenuInstall: call('ctx_install'),
    ctxMenuStatus: call('ctx_status'),
    ctxMenuExport: call('ctx_export'),

    recordRect: (rect) => call('rec_start')({ mode: 'region', rect: rect || null }),
    recBegin: (opts) =>
      call('rec_start')({
        mode: (opts && opts.mode) || 'full',
        rect: (opts && opts.rect) || null,
        fps: (opts && Number(opts.fps)) || 30,
        audio: !!(opts && opts.audio),
      }),
    recCountdown: (p) => call('rec_countdown')(p || {}),
    recCountdownCancel: () => call('rec_countdown_cancel')(),
    recAbort: () => call('rec_abort')(),
    recPauseToggle: call('rec_pause_toggle'),
    // 原生录制直接写 mp4，没有分片上传这回事；保留空实参与 preload 契约对齐
    recChunk: () => Promise.resolve({ ok: true, native: true }),
    recEnd: call('rec_stop'),
    recCancel: call('rec_stop'),
    recList: call('rec_list'),
    recRemove: call('rec_remove'),
    recReveal: call('open_path'),
    recState: call('rec_status'),
    recHudStop: call('rec_stop'),
    // 取消 = 丢弃并删掉半成品（此前误接到 rec_stop，点了会保存）
    recHudCancel: () => call('rec_abort')(),
    recHudMode: (m) => call('rec_hud_mode')({ mode: m }),
    recCompressCaps: call('rec_compress_caps'),
    recCompressPlan: call('rec_compress_plan'),
    recCompressStart: call('rec_compress_start'),
    recCompressCancel: call('rec_compress_cancel'),

    vfCaps: call('vf_caps'),
    vfPick: call('vf_pick'),
    vfPlan: call('vf_plan'),
    vfStart: call('vf_start'),
    vfCancel: call('vf_cancel'),
    vfReveal: call('vf_reveal'),
    vfOpen: call('vf_open'),

    remList: call('memo_list'),
    remAdd: call('memo_add'),
    remUpdate: call('memo_update'),
    remRemove: call('memo_remove'),
    remDone: call('memo_done'),
    remSnooze: (id, minutes) => call('memo_snooze')({ id, minutes }),
    remClearDone: call('memo_clear_done'),
    remCurrent: call('rem_current'),
    remDismiss: call('rem_dismiss'),

    pinToggleThrough: call('pin_toggle_through'),
    pinClose: call('pin_close'),
    pinCopy: call('pin_copy'),
    pinCopyText: call('pin_copy_text'),
    pinText: call('pin_text'),
    pinZoom: call('pin_zoom'),
    pinSetAlwaysOnTop: call('pin_set_always_on_top'),
    archiveTargets: call('archive_targets'),

    overlayRegion: call('overlay_start'),
    overlayAction: call('overlay_action'),
    overlayImageData: call('overlay_image_data'),
    overlayPull: call('overlay_pull'),
    overlayWindows: call('overlay_windows'),
    overlayElements: call('overlay_elements'),
    // overlay.html 加载完的握手：主进程靠 overlayPull 取图，这里只需回 ok
    // overlay-probe.html 的几何自检上报（之前 shim 漏了这一个方法）
    overlayProbeReport: (geo) => call('overlay_probe_report')(geo),
    overlayReady: () => Promise.resolve({ ok: true }),
    // 确认动作统一走 overlayAction，这个入口保持幂等
    overlayConfirm: () => Promise.resolve({ ok: true }),
    overlayCancel: call('overlay_cancel'),
    scrollStart: call('scroll_start'),
    scrollDone: call('scroll_done'),
    scrollCancel: call('scroll_cancel'),

    boardsList: call('board_list'),
    boardsEntries: call('board_entries'),
    boardsCreate: call('board_create'),
    boardsUpdate: call('board_update'),
    boardsRemove: call('board_remove'),
    boardsReorder: call('board_reorder'),
    boardsAddItems: (id, paths) => call('board_add_items')({ id, paths }),
    boardsRemoveItem: (id, path) => call('board_remove_item')({ id, path }),
    boardsDesktop: call('board_desktop'),
    boardsAutoGroup: call('board_auto_group'),
    boardsOpen: (p) => call('shell_open')(p),
    boardsReveal: (p) => call('shell_reveal')(p),
    boardsCopyPath: (p) => call('copy_text')(p),
    boardsFloat: call('board_float'),
    boardsUnfloat: call('board_unfloat'),

    deskOrganizePlan: call('desk_plan'),
    deskOrganizeRun: (opts) => call('desk_run')(opts || {}),
    deskOrganizeUndo: (id) => call('desk_undo')(id || ''),
    deskToggle: call('desk_toggle'),
    deskRects: call('desk_rects'),
    deskIcons: (v) => call('desk_icons')(v === false ? 'hide' : 'show'),
    deskIconsState: () => call('desk_icons')('query'),

    reveal: call('shell_reveal'),
    open: call('shell_open'),
    diag: call('diagnose'),
    mediaDataUrl: call('media_data_url'),
    updateCheck: call('update_check'),
    updateDownload: call('update_download'),
    updateSkip: (v) => call('update_skip')({ version: v }),
    seedDemo: call('seed_demo'),

    on: on,
    platform: 'win32',
    __missing: () => missingCount,
  };

  window.api = api;
  window.API = api;

  // 无边框窗的窗口按钮
  function bindWinCtl() {
    const min = document.getElementById('tbMin');
    const max = document.getElementById('tbMax');
    const close = document.getElementById('tbClose');
    if (min) min.addEventListener('click', () => invoke('win_minimize'));
    if (max) max.addEventListener('click', () => invoke('win_toggle_max'));
    if (close) close.addEventListener('click', () => invoke('win_hide'));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindWinCtl);
  else bindWinCtl();
})();
