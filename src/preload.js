'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const EVENTS = ['organizer:progress', 'organizer:rollbackProgress', 'dupes:progress', 'pin:through', 'rec:stop', 'rec:cancel', 'rec:tick', 'rec:finished', 'rec:startRequest',
    'rec:pauseRequest', 'rec:pauseState', 'rec:selectRegion', 'rec:cursor', 'rec:click', 'rec:hudCollapse', 'rec:compress', 'vf:compress', 'toast', 'board:switch', 'desk:hot', 'overlay:image', 'nav:go', 'clip:new', 'clip:state', 'update:state', 'scroll:progress', 'rem:changed', 'rem:show'];

contextBridge.exposeInMainWorld('api', {
  info: () => ipcRenderer.invoke('app:info'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  setTitleTheme: (theme) => ipcRenderer.invoke('win:theme', theme),
  autoLaunch: (enabled) => ipcRenderer.invoke('app:autoLaunch', enabled),
  rendererReady: () => ipcRenderer.invoke('app:rendererReady'),
  getHotkeys: (refresh) => ipcRenderer.invoke('hotkeys:get', !!refresh),
  setHotkeys: (next) => ipcRenderer.invoke('hotkeys:set', next),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  saveFileDialog: (opts) => ipcRenderer.invoke('dialog:saveFile', opts),

  rulesDefaults: () => ipcRenderer.invoke('rules:defaults'),
  rulesValidate: (list) => ipcRenderer.invoke('rules:validate', list),

  scan: (opts) => ipcRenderer.invoke('organizer:scan', opts),
  plan: (opts) => ipcRenderer.invoke('organizer:plan', opts),
  execute: (opts) => ipcRenderer.invoke('organizer:execute', opts),
  batches: () => ipcRenderer.invoke('organizer:batches'),
  batchDetail: (id) => ipcRenderer.invoke('organizer:batchDetail', id),
  rollback: (id) => ipcRenderer.invoke('organizer:rollback', id),
  dupes: (opts) => ipcRenderer.invoke('organizer:dupes', opts),

  listCategories: () => ipcRenderer.invoke('categories:list'),
  createCategory: (opts) => ipcRenderer.invoke('categories:create', opts),
  categoryMembers: (id) => ipcRenderer.invoke('categories:members', id),
  assign: (opts) => ipcRenderer.invoke('categories:assign', opts),
  solidify: (opts) => ipcRenderer.invoke('categories:solidify', opts),
  removeMember: (opts) => ipcRenderer.invoke('categories:removeMember', opts),

  search: (query, limit) => ipcRenderer.invoke('search:query', { query, limit }),

  shotRegion: () => ipcRenderer.invoke('shot:region'),
  shotFullscreen: () => ipcRenderer.invoke('shot:fullscreen'),
  shotWindows: () => ipcRenderer.invoke('shot:windows'),
  shotCaptureWindow: (id) => ipcRenderer.invoke('shot:captureWindow', id),
  shotGet: (id) => ipcRenderer.invoke('shot:get', id),
  shotOpenEditor: (id) => ipcRenderer.invoke('shot:openEditor', id),
  shotSave: (opts) => ipcRenderer.invoke('shot:save', opts),
  shotOcr: (id) => ipcRenderer.invoke('shot:ocr', id),
  shotSetIndex: (opts) => ipcRenderer.invoke('shot:setIndex', opts),
  shotRemoveMany: (ids) => ipcRenderer.invoke('shot:removeMany', ids),
  shotClearAll: () => ipcRenderer.invoke('shot:clearAll'),
  clipList: (opts) => ipcRenderer.invoke('clip:list', opts),
  clipCopy: (id) => ipcRenderer.invoke('clip:copy', id),
  clipRemove: (ids) => ipcRenderer.invoke('clip:remove', ids),
  clipClear: () => ipcRenderer.invoke('clip:clear'),
  clipStatus: () => ipcRenderer.invoke('clip:status'),
  writeText: (text) => ipcRenderer.invoke('clip:writeText', text),
  clipPause: (minutes) => ipcRenderer.invoke('clip:pause', minutes),
  clipResume: () => ipcRenderer.invoke('clip:resume'),
  clipRetention: (days) => ipcRenderer.invoke('clip:retention', days),
  winBounds: () => ipcRenderer.invoke('win:bounds'),
  winMoveStart: () => ipcRenderer.invoke('win:moveStart'),
  winMoveBy: (d) => ipcRenderer.invoke('win:moveBy', d),
  winMoveEnd: () => ipcRenderer.invoke('win:moveEnd'),
  winToggleMax: () => ipcRenderer.invoke('win:toggleMax'),
  ctxMenuInstall: (on) => ipcRenderer.invoke('shell:ctxMenu', on),
  ctxMenuStatus: () => ipcRenderer.invoke('shell:ctxStatus'),
  ctxMenuExport: () => ipcRenderer.invoke('shell:ctxExport'),
  recordRect: (rect) => ipcRenderer.invoke('rec:startRect', rect),
  shotList: (opts) => ipcRenderer.invoke('shot:list', opts),
  shotRemove: (opts) => ipcRenderer.invoke('shot:remove', opts),
  shotPin: (opts) => ipcRenderer.invoke('shot:pin', opts),

  pinToggleThrough: (flag) => ipcRenderer.invoke('pin:toggleThrough', flag),
  pinClose: () => ipcRenderer.invoke('pin:close'),
  pinCopy: (p) => ipcRenderer.invoke('pin:copy', p),
  pinCopyText: (t) => ipcRenderer.invoke('pin:copyText', t),
  pinText: (t) => ipcRenderer.invoke('pin:text', t),
  archiveTargets: () => ipcRenderer.invoke('archive:targets'),
  pinSetAlwaysOnTop: (flag) => ipcRenderer.invoke('pin:setAlwaysOnTop', flag),
  pinZoom: (opts) => ipcRenderer.invoke('pin:zoom', opts),

  recBegin: (opts) => ipcRenderer.invoke('rec:begin', opts),
  recCountdown: (payload) => ipcRenderer.invoke('rec:countdown', payload),
  recCountdownCancel: () => ipcRenderer.invoke('rec:countdownCancel'),
  recAbort: (opts) => ipcRenderer.invoke('rec:abort', opts || {}),
  recPauseToggle: () => ipcRenderer.invoke('rec:pauseToggle'),
  recChunk: (buf) => ipcRenderer.invoke('rec:chunk', buf),
  recEnd: (meta) => ipcRenderer.invoke('rec:end', meta),
  recCancel: () => ipcRenderer.invoke('rec:cancel'),
  remList: () => ipcRenderer.invoke('rem:list'),
  remAdd: (payload) => ipcRenderer.invoke('rem:add', payload),
  remUpdate: (payload) => ipcRenderer.invoke('rem:update', payload),
  remRemove: (id) => ipcRenderer.invoke('rem:remove', id),
  remDone: (id) => ipcRenderer.invoke('rem:done', id),
  remSnooze: (id, minutes) => ipcRenderer.invoke('rem:snooze', { id, minutes }),
  remClearDone: () => ipcRenderer.invoke('rem:clearDone'),
  remCurrent: () => ipcRenderer.invoke('rem:current'),
  remDismiss: () => ipcRenderer.invoke('rem:dismiss'),

  recList: () => ipcRenderer.invoke('rec:list'),
  recRemove: (opts) => ipcRenderer.invoke('rec:remove', opts),
  recReveal: (opts) => ipcRenderer.invoke('rec:reveal', opts),
  recState: () => ipcRenderer.invoke('rec:state'),
  recCompressCaps: () => ipcRenderer.invoke('rec:compressCaps'),
  recCompressPlan: (opts) => ipcRenderer.invoke('rec:compressPlan', opts),
  recCompressStart: (opts) => ipcRenderer.invoke('rec:compressStart', opts),
  vfCaps: () => ipcRenderer.invoke('vf:caps'),
  vfPick: () => ipcRenderer.invoke('vf:pick'),
  vfPlan: (opts) => ipcRenderer.invoke('vf:plan', opts),
  vfStart: (opts) => ipcRenderer.invoke('vf:start', opts),
  vfCancel: (opts) => ipcRenderer.invoke('vf:cancel', opts),
  vfReveal: (opts) => ipcRenderer.invoke('vf:reveal', opts),
  vfOpen: (opts) => ipcRenderer.invoke('vf:open', opts),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (_) {
      return (file && file.path) || '';
    }
  },
  diag: () => ipcRenderer.invoke('diag:run'),
  updateCheck: (force) => ipcRenderer.invoke('update:check', !!force),
  updateDownload: () => ipcRenderer.invoke('update:download'),
  updateSkip: (version) => ipcRenderer.invoke('update:skip', version),
  overlayRegion: () => ipcRenderer.invoke('overlay:region'),

  overlayAction: (payload) => ipcRenderer.invoke('overlay:action', payload),
  overlayImageData: () => ipcRenderer.invoke('overlay:imageData'),
  overlayPull: () => ipcRenderer.invoke('overlay:pull'),
  overlayWindows: () => ipcRenderer.invoke('overlay:windows'),
  overlayElements: (pt) => ipcRenderer.invoke('overlay:elements', pt),
  scrollStart: (payload) => ipcRenderer.invoke('scroll:start', payload),
  scrollDone: () => ipcRenderer.invoke('scroll:done'),
  scrollCancel: () => ipcRenderer.invoke('scroll:cancel'),
  overlayReady: () => ipcRenderer.send('overlay:ready'),
  recHudStop: () => ipcRenderer.invoke('rec:hudStop'),
  recHudCancel: () => ipcRenderer.invoke('rec:hudCancel'),
  recHudMode: (mode) => ipcRenderer.invoke('rec:hudMode', mode),

  overlayConfirm: (payload) => ipcRenderer.send('overlay:confirm', payload),
  overlayCancel: () => ipcRenderer.send('overlay:cancel'),

  boardsList: () => ipcRenderer.invoke('boards:list'),
  boardsEntries: (id) => ipcRenderer.invoke('boards:entries', id),
  boardsCreate: (opts) => ipcRenderer.invoke('boards:create', opts),
  boardsUpdate: (payload) => ipcRenderer.invoke('boards:update', payload),
  boardsRemove: (id) => ipcRenderer.invoke('boards:remove', id),
  boardsReorder: (ids) => ipcRenderer.invoke('boards:reorder', ids),
  boardsAddItems: (id, paths) => ipcRenderer.invoke('boards:addItems', { id, paths }),
  boardsRemoveItem: (id, path) => ipcRenderer.invoke('boards:removeItem', { id, path }),
  boardsDesktop: () => ipcRenderer.invoke('boards:desktop'),
  boardsAutoGroup: () => ipcRenderer.invoke('boards:autoGroup'),
  boardsOpen: (p) => ipcRenderer.invoke('boards:open', p),
  boardsReveal: (p) => ipcRenderer.invoke('boards:reveal', p),
  boardsCopyPath: (p) => ipcRenderer.invoke('boards:copyPath', p),
  boardsFloat: (id) => ipcRenderer.invoke('boards:float', id),
  boardsUnfloat: () => ipcRenderer.invoke('boards:unfloat'),
  deskToggle: (on) => ipcRenderer.invoke('desk:toggle', on),
  deskRects: (rects) => ipcRenderer.invoke('desk:rects', rects),
  deskOrganizePlan: () => ipcRenderer.invoke('desk:organizePlan'),
  deskOrganizeRun: (opts) => ipcRenderer.invoke('desk:organizeRun', opts || {}),
  deskOrganizeUndo: (batchId) => ipcRenderer.invoke('desk:organizeUndo', batchId || null),
  deskIcons: (visible) => ipcRenderer.invoke('desk:icons', visible),
  deskIconsState: () => ipcRenderer.invoke('desk:iconsState'),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch (_) {
      return file && file.path ? file.path : '';
    }
  },

  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  open: (p) => ipcRenderer.invoke('shell:open', p),
  openDir: (kind) => ipcRenderer.invoke('app:openDir', kind),
  seedDemo: () => ipcRenderer.invoke('demo:seed'),

  on: (channel, cb) => {
    if (!EVENTS.includes(channel)) return () => {};
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  platform: process.platform,
});
