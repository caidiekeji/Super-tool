/*!
 * api-shim.js —— 把 Electron 版的 window.api.* 契约映射到 Tauri 的 invoke / listen。
 * 目的：overlay.html（1980 行）与 pin.html（192 行）零改动复用，交互逻辑全部留在页面里。
 */
(function () {
  const T = window.__TAURI__;
  if (!T || !T.core) {
    console.warn('[shim] __TAURI__ 不存在，页面将以离线模式运行');
    return;
  }
  const { invoke } = T.core;
  const listen = T.event && T.event.listen;

  // 本地文件 → 可被 WebView2 加载的 asset:// URL；失败时返回空串，调用方会退回 file:///
  window.__assetUrl = function (p) {
    if (!p) return '';
    try {
      if (T.core.convertFileSrc) return T.core.convertFileSrc(String(p));
      return '';
    } catch (_) {
      return '';
    }
  };

  const safe = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      return { ok: false, error: (e && (e.message || e.toString())) || '调用失败' };
    }
  };

  window.api = {
    /* ---------------- 截图覆盖层 ---------------- */
    overlayPull: () =>
      safe(async () => {
        const r = await invoke('overlay_pull');
        if (r && r.ok && r.path) r.url = window.__assetUrl(r.path);
        return r;
      }),
    overlayImageData: () => safe(() => invoke('overlay_image_data')),
    overlayAction: (payload) => safe(() => invoke('overlay_action', { payload: payload || {} })),
    overlayCancel: () => safe(() => invoke('overlay_cancel')),
    overlayReady: () => safe(() => invoke('overlay_ready')),
    overlayProbeReport: (geo) => safe(() => invoke('overlay_probe_report', { payload: geo || {} })),
    overlaySelftest: () => safe(() => invoke('overlay_selftest')),
    recordProbe: (seconds) => safe(() => invoke('record_probe', { seconds: seconds || 5 })),
    shotSelftest: () => safe(() => invoke('shot_selftest')),
    recStart: (audio) => safe(() => invoke('rec_start', { audio: typeof audio === 'boolean' ? audio : null })),
    recStop: () => safe(() => invoke('rec_stop')),
    recStatus: () => safe(() => invoke('rec_status')),
    recList: () => safe(() => invoke('rec_list')),
    recRemove: (path) => safe(() => invoke('rec_remove', { path })),
    openPath: (path) => safe(() => invoke('open_path', { path })),
    logTail: (lines) => safe(() => invoke('log_tail', { lines: lines || 60 })),
    overlayWindows: () => safe(() => invoke('overlay_windows')),
    overlayElements: (at) => safe(() => invoke('overlay_elements', { at: at || {} })),
    archiveTargets: () => safe(() => invoke('archive_targets')),
    scrollStart: (opts) => safe(() => invoke('scroll_start', { opts: opts || {} })),

    /* ---------------- 贴图窗口 ---------------- */
    pinZoom: (p) =>
      safe(() =>
        invoke('pin_zoom', {
          zoom: (p && p.zoom) || 1,
          baseW: (p && p.baseW) || 0,
          baseH: (p && p.baseH) || 0,
        })
      ),
    pinClose: () => safe(() => invoke('pin_close')),
    pinCopy: (src) => safe(() => invoke('pin_copy', { src: src || '' })),
    pinCopyText: (text) => safe(() => invoke('pin_copy_text', { text: text || '' })),
    pinToggleThrough: (flag) => safe(() => invoke('pin_toggle_through', { flag: !!flag })),
    pinSetAlwaysOnTop: (on) => safe(() => invoke('pin_set_always_on_top', { on: !!on })),

    /* ---------------- 事件（Electron ipcRenderer.on 形态） ---------------- */
    on: (channel, cb) => {
      if (!listen) return () => {};
      let un = null;
      listen(channel, (e) => {
        try {
          cb(e.payload);
        } catch (err) {
          console.error('[shim] 事件回调出错', channel, err);
        }
      }).then((f) => {
        un = f;
      });
      return () => un && un();
    },

    /* ---------------- 主界面用到 ---------------- */
    appInfo: () => safe(() => invoke('app_info')),
    diagnose: () => safe(() => invoke('diagnose')),
    probePng: () => safe(() => invoke('probe_png')),
    copyText: (text) => safe(() => invoke('copy_text', { text: String(text || '') })),
    configGet: () => safe(() => invoke('config_get')),
    configSet: (config) => safe(() => invoke('config_set', { config })),
    clipList: (query, limit) => safe(() => invoke('clip_list', { query: query || '', limit: limit || 200 })),
    clipCopy: (id) => safe(() => invoke('clip_copy', { id })),
    clipRemove: (ids) => safe(() => invoke('clip_remove', { ids })),
    clipClear: () => safe(() => invoke('clip_clear')),
    clipStatus: () => safe(() => invoke('clip_status')),
    shotList: (query, limit) => safe(() => invoke('shot_list', { query: query || '', limit: limit || 120 })),
    shotRemove: (ids) => safe(() => invoke('shot_remove', { ids })),
    shotReveal: (path) => safe(() => invoke('shot_reveal', { path })),
    shotCopy: (id) => safe(() => invoke('shot_copy', { id })),
    shotStart: () => safe(() => invoke('overlay_start', { mode: 'capture' })),
    openMain: (view) => safe(() => invoke('open_main', { view: view || null })),
    hideMain: () => safe(() => invoke('hide_main')),
  };

  window.__assetUrlOf = window.__assetUrl;
})();
