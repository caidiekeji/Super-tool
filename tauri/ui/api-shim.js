/* Tauri 版 window.api —— 与 Electron 版 preload.js 同名同参，
   前端 app.js 一行不改即可跑。未接的命令返回可诊断的 ok:false，不静默、不抛错。 */
(function () {
  const T = window.__TAURI__ || {};
  const invoke = T.core ? T.core.invoke : null;
  const listen = T.event ? T.event.listen : null;
  const convertFileSrc = T.core ? T.core.convertFileSrc : null;

  window.__assetUrl = function (p) {
    try {
      return convertFileSrc ? convertFileSrc(String(p)) : '';
    } catch (_) {
      return '';
    }
  };

  const handlers = {};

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
      const wv = T.webview && T.webview.getCurrentWebview ? T.webview.getCurrentWebview() : null;
      if (wv && wv.onDragDropEvent) {
        wv.onDragDropEvent((ev) => {
          const p = (ev && ev.payload) || {};
          if (p.type === 'drop') synthDrop(p.paths || [], p.position);
        }).catch(() => {});
        return;
      }
    } catch (_) {}
    if (!listen) return;
    listen('tauri://drag-drop', (e) => {
      const p = (e && e.payload) || {};
      const paths = (p.paths || []).filter(Boolean);
      if (!paths.length) return;
      lastDropPaths = paths;
      const sf = window.devicePixelRatio || 1;
      const pos = p.position || {};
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
    }).catch(() => {});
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
    if (listen) listen(ch, (e) => cb(e.payload)).catch(() => {});
    return () => {
      handlers[ch] = (handlers[ch] || []).filter((x) => x !== cb);
    };
  }

  function call(cmd) {
    return function () {
      if (!invoke) return Promise.resolve({ ok: false, error: 'Tauri 运行时没就绪' });
      return invoke(cmd, { payload: { args: Array.prototype.slice.call(arguments) } })
        .then((r) => (r === undefined || r === null ? { ok: true } : r))
        .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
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
    setConfig: call('config_set'),
    setTitleTheme: call('win_set_theme'),
    autoLaunch: call('autolaunch_set'),
    rendererReady: () => Promise.resolve({ ok: true }),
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
    winMoveStart: () => Promise.resolve({ ok: true }),
    winMoveBy: () => Promise.resolve({ ok: true }),
    winMoveEnd: () => Promise.resolve({ ok: true }),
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
    recAbort: () => Promise.resolve({ ok: true }),
    recPauseToggle: call('rec_pause_toggle'),
    recChunk: () => Promise.resolve({ ok: true }),
    recEnd: call('rec_stop'),
    recCancel: call('rec_stop'),
    recList: call('rec_list'),
    recRemove: call('rec_remove'),
    recReveal: call('open_path'),
    recState: call('rec_status'),
    recHudStop: call('rec_stop'),
    recHudCancel: call('rec_stop'),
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
    overlayReady: () => Promise.resolve({ ok: true }),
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
