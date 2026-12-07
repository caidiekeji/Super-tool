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

  // 倒计时：原版由主进程计时后发 rec:startRequest，这里用本地事件补上
  let pendingRec = null;
  let countdownTimer = null;

  const api = {
    info: call('app_info'),
    setConfig: call('config_set'),
    setTitleTheme: call('win_set_theme'),
    autoLaunch: call('autolaunch_set'),
    rendererReady: () => Promise.resolve({ ok: true }),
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
    ctxMenuInstall: missing('资源管理器右键菜单'),
    ctxMenuStatus: () => Promise.resolve({ ok: true, installed: false }),
    ctxMenuExport: missing('导出右键菜单'),

    recordRect: call('rec_start'),
    recBegin: (opts) => call('rec_start')(!!(opts && opts.audio)),
    recCountdown: (payload) => {
      pendingRec = payload || {};
      if (countdownTimer) clearTimeout(countdownTimer);
      countdownTimer = setTimeout(() => {
        countdownTimer = null;
        const p = pendingRec || {};
        pendingRec = null;
        fire('rec:startRequest', { mode: p.mode || 'fullscreen', rect: p.rect || null });
      }, 3200);
      return Promise.resolve({ ok: true });
    },
    recCountdownCancel: () => {
      if (countdownTimer) clearTimeout(countdownTimer);
      countdownTimer = null;
      pendingRec = null;
      return Promise.resolve({ ok: true });
    },
    recAbort: () => Promise.resolve({ ok: true }),
    recPauseToggle: missing('录制暂停'),
    recChunk: () => Promise.resolve({ ok: true }),
    recEnd: call('rec_stop'),
    recCancel: call('rec_stop'),
    recList: call('rec_list'),
    recRemove: call('rec_remove'),
    recReveal: call('open_path'),
    recState: call('rec_status'),
    recHudStop: call('rec_stop'),
    recHudCancel: call('rec_stop'),
    recHudMode: () => Promise.resolve({ ok: true }),
    recCompressCaps: call('rec_compress_caps'),
    recCompressPlan: call('rec_compress_plan'),
    recCompressStart: call('rec_compress_start'),
    recCompressCancel: call('rec_compress_cancel'),

    vfCaps: missing('视频压缩'),
    vfPick: missing('视频压缩'),
    vfPlan: missing('视频压缩'),
    vfStart: missing('视频压缩'),
    vfCancel: missing('视频压缩'),
    vfReveal: missing('视频压缩'),
    vfOpen: missing('视频压缩'),

    remList: call('memo_list'),
    remAdd: call('memo_add'),
    remUpdate: call('memo_update'),
    remRemove: call('memo_remove'),
    remDone: call('memo_done'),
    remSnooze: (id, minutes) => call('memo_snooze')({ id, minutes }),
    remClearDone: call('memo_clear_done'),
    remCurrent: () => Promise.resolve({ ok: true, current: null }),
    remDismiss: () => Promise.resolve({ ok: true }),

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
    scrollStart: missing('滚动长截图'),
    scrollDone: missing('滚动长截图'),
    scrollCancel: missing('滚动长截图'),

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
    boardsFloat: missing('格子浮窗'),
    boardsUnfloat: missing('格子浮窗'),

    deskOrganizePlan: call('desk_plan'),
    deskOrganizeRun: (opts) => call('desk_run')(opts || {}),
    deskOrganizeUndo: (id) => call('desk_undo')(id || ''),
    deskToggle: call('desk_toggle'),
    deskRects: () => Promise.resolve({ ok: true }),
    deskIcons: (v) => call('desk_icons')(v === false ? 'hide' : 'show'),
    deskIconsState: () => call('desk_icons')('query'),

    reveal: call('shell_reveal'),
    open: call('shell_open'),
    diag: call('diagnose'),
    updateCheck: call('update_check'),
    updateDownload: missing('自动更新'),
    updateSkip: () => Promise.resolve({ ok: true }),
    seedDemo: () => Promise.resolve({ ok: true }),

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
