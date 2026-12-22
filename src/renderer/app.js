'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const API = window.api;

const state = {
  config: {},
  stats: {},
  rules: [],
  files: [],
  plan: null,
  filter: 'all',
  categories: [],
  activeCategory: null,
  shots: [],
  recItems: [],
  view: 'desktop',
  scanInfo: null,
  busy: 0,
};

/* ------------------------------ 工具 ------------------------------ */
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
}

function bytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(0) + ' KB';
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtClock(ts) {
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function toFileUrl(p) {
  if (!p) return '';
  const norm = String(p).replace(/\\/g, '/');
  return 'file:///' + encodeURI(norm).replace(/^\/+/, '');
}

function extClass(ext) {
  const e = String(ext || '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'avif', 'ico'].includes(e)) return 'img';
  if (['doc', 'docx', 'pdf', 'txt', 'md', 'rtf', 'epub'].includes(e)) return 'doc';
  if (['xls', 'xlsx', 'csv', 'ppt', 'pptx'].includes(e)) return 'doc';
  if (['mp4', 'mov', 'mkv', 'avi', 'wmv', 'webm', 'm4v'].includes(e)) return 'vid';
  if (['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg'].includes(e)) return 'aud';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'iso'].includes(e)) return 'zip';
  return '';
}

function iconLabel(ext) {
  const e = String(ext || '').trim();
  if (!e) return '·';
  return e.slice(0, 3);
}

function toast(message, type = 'info', title = '') {
  // 历史遗留：调用方混用过 bad / err / danger，CSS 只认后两个。
  // 这里把 err 也收敛成 danger，避免"失败提示长得和三秒就消失的普通提示一样"。
  const kind = type === 'err' || type === 'bad' ? 'danger' : type;
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.setAttribute('role', kind === 'danger' || kind === 'err' ? 'alert' : 'status');
  el.innerHTML = `<div class="bar"></div><div>${title ? `<b>${esc(title)}</b>` : ''}<span>${esc(message)}</span></div>`;
  $('#toasts').appendChild(el);
  // 出错时多留一会儿：用户往往正在看别处，3.6 秒根本来不及
  const life = kind === 'err' || kind === 'danger' ? 7000 : kind === 'warn' ? 5000 : 3600;
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, life);
}

function busy(on, text) {
  if (on) {
    state.busy += 1;
    $('#busyText').textContent = text || '处理中…';
    $('#busy').classList.remove('hidden');
  } else {
    state.busy = Math.max(0, state.busy - 1);
    if (!state.busy) $('#busy').classList.add('hidden');
  }
}

function setBusyText(t) {
  $('#busyText').textContent = t;
}

/* ------------------------------ 弹窗 ------------------------------ */
let modalPrevFocus = null;
function openModal({ title, body, footer = [], width }) {
  const root = $('#modalRoot');
  root.classList.remove('hidden');
  root.innerHTML = '';
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', title || '对话框');
  modal.tabIndex = -1;
  if (width) modal.style.width = width;
  modal.innerHTML = `
    <div class="modal-head">
      <h3>${esc(title)}</h3>
      <button class="icon-btn" data-close="1" title="关闭">
        <svg viewBox="0 0 24 24"><use href="#i-close" /></svg>
      </button>
    </div>
    <div class="modal-body">${body}</div>
    ${footer.length ? '<div class="modal-foot"></div>' : ''}
  `;
  const focusables = () =>
    [...modal.querySelectorAll('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && el.offsetParent !== null);
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    const list = focusables();
    if (!list.length) { e.preventDefault(); return; }
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  const close = () => {
    root.classList.add('hidden');
    root.innerHTML = '';
    document.removeEventListener('keydown', onKey, true);
    if (modalPrevFocus && modalPrevFocus.focus) {
      try { modalPrevFocus.focus(); } catch (_) {}
    }
    modalPrevFocus = null;
  };
  modalPrevFocus = document.activeElement;
  document.addEventListener('keydown', onKey, true);
  modal.querySelector('[data-close]').addEventListener('click', close);
  root.onclick = (e) => {
    if (e.target === root) close();
  };
  const foot = modal.querySelector('.modal-foot');
  (footer || []).forEach((btn) => {
    const b = document.createElement('button');
    b.className = 'btn ' + (btn.cls || 'ghost');
    b.textContent = btn.label;
    b.addEventListener('click', () => btn.onClick && btn.onClick(close));
    foot.appendChild(b);
  });
  root.appendChild(modal);
  // 打开后焦点进弹窗：键盘用户不该还停在背后的页面上
  setTimeout(() => {
    const prefer = modal.querySelector('.btn.danger, .btn.primary') || focusables()[0] || modal;
    try { prefer.focus(); } catch (_) {}
  }, 0);
  return { modal, close };
}

/* 列表加载失败：必须和"还没有内容"分开显示，并留一个重试入口。
   之前 5 处加载失败直接 return 或吞掉异常，界面停在旧数据、
   甚至把失败画成空态——用户以为数据没了。 */
function paintListError(box, what, retry) {
  if (!box) return;
  box.innerHTML = `<div class="empty err" role="alert">
    <p>${esc(what)}没能加载</p>
    <span>可能是主进程正忙或磁盘暂时读不到，数据没有丢。<br />
      <button class="btn tiny ghost" data-retry="1">重试</button></span>
  </div>`;
  const b = box.querySelector('[data-retry]');
  if (b) {
    b.addEventListener('click', () => {
      b.disabled = true;
      b.textContent = '重试中…';
      retry();
    }, { once: true });
  }
}

/* 危险操作统一入口：标题 + 后果 + 数字 + 红色确认键 */
function confirmDestructive({ title, body, confirmLabel = '删除', cancelLabel = '取消' }) {
  return new Promise((resolve) => {
    openModal({
      title,
      body: `<div class="danger-note">${body}</div>`,
      footer: [
        { label: cancelLabel, onClick: (close) => { close(); resolve(false); } },
        { label: confirmLabel, cls: 'danger', onClick: (close) => { close(); resolve(true); } },
      ],
    });
  });
}

/* ------------------------------ 主题 / 导航 ------------------------------ */
function applyTheme() {
  // 1.13.2 起只保留浅色：用户明确要求去掉夜间模式，界面与原生窗口按钮统一浅色
  const t = 'light';
  document.documentElement.setAttribute('data-theme', t);
  // 系统标题栏（最小化/最大化/关闭那块）是原生绘制的，必须同步换色，否则浅色主题下右上角还是一块黑
  try {
    if (window.api && window.api.setTitleTheme) window.api.setTitleTheme(t);
  } catch (_) {}
}

function switchView(view) {
  state.view = view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
  if (view === 'desktop') loadBoards();
  if (view === 'categories') loadCategories();
  if (view === 'shots') loadHistory();
  if (view === 'record') loadRecordings();
  if (view === 'compress') loadVideoCompress();
  if (view === 'settings') { loadSettings(); refreshCtxState(); }
  if (view === 'clipboard') loadClipboard();
  if (view === 'memo') loadReminders();
}

/* ---------------------------- 命令面板（Ctrl+K） ---------------------------- */
function cmdKey(name) {
  const st = state.hotkeyStatus || {};
  return prettyAccel((st[name] && st[name].accel) || '');
}

function commandItems() {
  return [
    { id: 'shot-region', icon: '◻', name: '区域截图', sub: '框选一块屏幕，立即标注或识别文字', key: cmdKey('capture'), run: () => $('#capRegion').click() },
    { id: 'shot-window', icon: '▣', name: '窗口截图', sub: '从窗口列表里选一个，整窗捕获', key: '', run: () => { switchView('shots'); setTimeout(() => $('#capWindow').click(), 30); } },
    { id: 'shot-full', icon: '▤', name: '整屏截图', sub: '捕获当前光标所在显示器', key: '', run: () => $('#capFull').click() },
    { id: 'rec-full', icon: '●', name: '开始整屏录制', sub: '3 秒倒计时后开始，HUD 可暂停', key: '', run: () => startRecording('full') },
    { id: 'rec-region', icon: '◉', name: '开始区域录制', sub: '先框选范围，再倒计时', key: '', run: () => startRecording('region') },
    { id: 'nav-desktop', icon: '▦', name: '桌面整理', sub: '把桌面文件收进真实分类文件夹', key: '', run: () => switchView('desktop') },
    { id: 'nav-search', icon: '⌕', name: '内容搜索', sub: '按文件名和 OCR 文本检索', key: '', run: () => switchView('search') },
    { id: 'nav-compress', icon: '▽', name: '视频压缩', sub: '压成 H.264 的 MP4，微信、PPT 直接播', key: '', run: () => switchView('compress') },
    { id: 'nav-shots', icon: '▧', name: '截图历史', sub: '浏览、编辑、钉图、重新识别', key: '', run: () => switchView('shots') },
    { id: 'nav-clipboard', icon: '▤', name: '历史剪贴板', sub: '找回复制过的文字和图片', key: '', run: () => switchView('clipboard') },
    { id: 'nav-memo', icon: '🔔', name: '备忘提醒', sub: '定个时间，到点在右下角弹出', key: '', run: () => { switchView('memo'); setTimeout(() => { const el = $('#remText'); if (el) el.focus(); }, 60); } },
    { id: 'nav-settings', icon: '⚙', name: '设置', sub: '快捷键、隐私、更新与自检', key: '', run: () => switchView('settings') },
    { id: 'clip-pause', icon: '⏸', name: '暂停记录剪贴板 15 分钟', sub: '临时复制密码或隐私内容时用', key: '', run: () => pauseClipboard(15) },
    { id: 'clip-resume', icon: '▶', name: '恢复记录剪贴板', sub: '结束临时暂停', key: '', run: () => resumeClipboard() },
    { id: 'check-update', icon: '↻', name: '检查更新', sub: '从 GitHub Releases 获取最新安装包', key: '', run: () => checkUpdates(true) },
    { id: 'data-dir', icon: '⌂', name: '打开数据目录', sub: '截图、缩略图、配置与日志都在本机', key: '', run: () => API.open(state.paths && state.paths.appData) },
    { id: 'diag', icon: '✚', name: '运行自检', sub: '检查抓屏、热键、OCR 和目录权限', key: '', run: () => runDiagFromCommand() },
  ];
}

let cmdIndex = 0;
let cmdRows = [];

function renderCommandList() {
  const q = ($('#cmdInput').value || '').trim().toLowerCase();
  cmdRows = commandItems().filter((c) => !q || (c.name + ' ' + c.sub + ' ' + c.id).toLowerCase().includes(q));
  if (cmdIndex >= cmdRows.length) cmdIndex = Math.max(0, cmdRows.length - 1);
  const box = $('#cmdList');
  if (!cmdRows.length) {
    box.innerHTML = '<div class="cmd-empty">没有匹配的功能</div>';
    return;
  }
  box.innerHTML = cmdRows
    .map((c, i) => `<button class="cmd-item${i === cmdIndex ? ' active' : ''}" data-i="${i}">
      <span class="cmd-ico">${esc(c.icon)}</span>
      <span class="cmd-name">${esc(c.name)}<span class="cmd-sub">${esc(c.sub)}</span></span>
      ${c.key ? `<span class="cmd-key">${esc(c.key)}</span>` : ''}
    </button>`)
    .join('');
}

function openCommandPalette() {
  const root = $('#cmdRoot');
  if (!root) return;
  root.classList.remove('hidden');
  $('#cmdInput').value = '';
  cmdIndex = 0;
  renderCommandList();
  setTimeout(() => $('#cmdInput').focus(), 20);
}

function closeCommandPalette() {
  $('#cmdRoot').classList.add('hidden');
}

function runCommand(i) {
  const c = cmdRows[i];
  if (!c) return;
  closeCommandPalette();
  try {
    c.run();
  } catch (e) {
    toast((e && e.message) || String(e), 'err');
  }
}

function bindCommandPalette() {
  const root = $('#cmdRoot');
  if (!root) return;
  $('#cmdInput').addEventListener('input', () => { cmdIndex = 0; renderCommandList(); });
  $('#cmdList').addEventListener('click', (e) => {
    const b = e.target.closest('.cmd-item');
    if (b) runCommand(Number(b.dataset.i));
  });
  root.addEventListener('mousedown', (e) => {
    if (e.target === root) closeCommandPalette();
  });
  document.addEventListener('keydown', (e) => {
    const open = !root.classList.contains('hidden');
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (open) closeCommandPalette();
      else openCommandPalette();
      return;
    }
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); closeCommandPalette(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); cmdIndex = Math.min(cmdRows.length - 1, cmdIndex + 1); renderCommandList(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); cmdIndex = Math.max(0, cmdIndex - 1); renderCommandList(); }
    else if (e.key === 'Enter') { e.preventDefault(); runCommand(cmdIndex); }
  });
}

async function runDiagFromCommand() {
  switchView('settings');
  setTimeout(() => {
    const btn = $('#btnDiag');
    if (btn) btn.click();
  }, 40);
}

/* ---------------------------- 首次引导 ---------------------------- */
function maybeShowOnboarding() {
  if (state.e2e || state.config.onboarded === true) return;
  showOnboarding();
}

function showOnboarding() {
  const body = `
    <div class="onboard-step active" data-step="0">
      <div class="onboard-hero">
        <span class="logo-badge">DF</span>
        <div><b>DeskFlow 已就绪</b><p class="hint" style="margin:2px 0 0">先花 30 秒确认三件事，之后所有功能都能用 Ctrl+K 找到。</p></div>
      </div>
      <div class="onboard-list">
        <div class="onboard-line"><span>截图快捷键</span><kbd class="hk" id="obCapture" tabindex="-1">Alt+A</kbd></div>
        <div class="onboard-line"><span>录屏倒计时</span><span class="dim">3 秒，按 Esc 可取消</span></div>
        <div class="onboard-line"><span>命令面板</span><span><kbd>Ctrl</kbd> + <kbd>K</kbd></span></div>
      </div>
      <p class="hint">如果截图键被微信/QQ 占用，DeskFlow 会自动换一个可用的组合，并在界面上显示真实键位。</p>
    </div>
    <div class="onboard-step" data-step="1">
      <h3 style="margin-top:0">默认习惯</h3>
      <p class="hint">之后可以在「设置」里随时改。</p>
      <label class="check" style="margin:10px 0"><input type="checkbox" id="obClip" checked /> 记录剪贴板历史（只存本机，默认保留 7 天）</label><br />
      <label class="check" style="margin:10px 0"><input type="checkbox" id="obUpdate" checked /> 启动时检查更新（发现新版本只提示，不自动安装）</label>
    </div>
    <div class="onboard-step" data-step="2">
      <h3 style="margin-top:0">可以开始了</h3>
      <p class="hint">推荐先截一张：框选后可以直接标注、打码、提取文字，或按 Ctrl+R 把这块区域录下来。</p>
      <div class="onboard-list">
        <div class="onboard-line"><span>整理桌面</span><span class="dim">先预览，再执行，随时撤销</span></div>
        <div class="onboard-line"><span>窗口 / 滚动截图</span><span class="dim">截图覆盖层里悬停窗口或右键选择</span></div>
      </div>
    </div>`;
  const m = openModal({ title: '3 步开始使用 DeskFlow', width: '620px', body });
  m.modal.insertAdjacentHTML('beforeend', `<div class="modal-foot">
    <div class="onboard-dots"><i class="on"></i><i></i><i></i></div>
    <button class="btn ghost" id="obSkip">跳过</button>
    <button class="btn ghost hidden" id="obPrev">上一步</button>
    <button class="btn primary" id="obNext">下一步</button>
  </div>`);
  let step = 0;
  const paint = () => {
    $$('.onboard-step', m.modal).forEach((n) => n.classList.toggle('active', Number(n.dataset.step) === step));
    $$('.onboard-dots i', m.modal).forEach((n, i) => n.classList.toggle('on', i <= step));
    $('#obPrev', m.modal).classList.toggle('hidden', step === 0);
    $('#obNext', m.modal).textContent = step === 2 ? '先截一张' : '下一步';
    if (step === 0) {
      const st = state.hotkeyStatus || {};
      const cap = st.capture || {};
      const k = $('#obCapture', m.modal);
      if (k) {
        k.textContent = prettyAccel(cap.accel || cap.requested || 'Alt+A');
        k.classList.toggle('warn', !!cap.fallback);
        k.classList.toggle('bad', cap.ok === false);
      }
    }
  };
  const finish = async (capture) => {
    await API.setConfig({ onboarded: true });
    state.config.onboarded = true;
    m.close();
    if (capture) setTimeout(() => { const b = $('#capRegion'); if (b) b.click(); }, 160);
  };
  $('#obSkip', m.modal).addEventListener('click', () => finish(false));
  const closeBtn = m.modal.querySelector('[data-close]');
  if (closeBtn) closeBtn.addEventListener('click', () => finish(false));
  $('#obPrev', m.modal).addEventListener('click', () => { step = Math.max(0, step - 1); paint(); });
  $('#obNext', m.modal).addEventListener('click', () => {
    if (step < 2) { step += 1; paint(); return; }
    finish(true);
  });
  const clip = $('#obClip', m.modal);
  const upd = $('#obUpdate', m.modal);
  clip.checked = state.config.clipWatch !== false;
  upd.checked = state.config.checkUpdates !== false;
  clip.addEventListener('change', () => { API.setConfig({ clipWatch: clip.checked }); state.config.clipWatch = clip.checked; });
  upd.addEventListener('change', () => { API.setConfig({ checkUpdates: upd.checked }); state.config.checkUpdates = upd.checked; });
  paint();
}


/* ---------------------------- 历史剪贴板 ---------------------------- */
let clipItems = [];

function fmtClipTime(t) {
  const d = new Date(t);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return (sameDay ? '' : d.getMonth() + 1 + '/' + d.getDate() + ' ') + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

let clipPausedUntil = 0;

function paintClipStatus(st) {
  if (!st) return;
  clipPausedUntil = st.pausedUntil || 0;
  if ($('#clipRetention')) $('#clipRetention').value = String(st.retentionDays || 7);
  const pill = $('#clipState');
  const btn = $('#btnClipPause');
  if (!pill || !btn) return;
  if (st.paused && clipPausedUntil) {
    const left = Math.max(0, Math.ceil((clipPausedUntil - Date.now()) / 60000));
    pill.textContent = `已暂停 · 约 ${left} 分钟`;
    pill.classList.add('warn');
    btn.textContent = '恢复记录';
    btn.dataset.mode = 'resume';
  } else if (st.watching === false) {
    pill.textContent = '未记录';
    pill.classList.remove('warn');
    btn.textContent = '开始记录';
    btn.dataset.mode = 'start';
  } else {
    pill.textContent = '记录中';
    pill.classList.remove('warn');
    btn.textContent = '暂停 15 分钟';
    btn.dataset.mode = 'pause';
  }
}

async function pauseClipboard(minutes = 15) {
  const r = await API.clipPause(minutes);
  if (!r || !r.ok) return toast((r && r.error) || '暂停失败', 'err');
  paintClipStatus(r.status);
  toast(`已暂停记录剪贴板 ${minutes} 分钟，恢复后不会补记暂停期间的内容`, 'ok');
}

async function resumeClipboard() {
  const r = await API.clipResume();
  if (!r || !r.ok) return toast((r && r.error) || '恢复失败', 'err');
  paintClipStatus(r.status);
  toast('已恢复记录剪贴板', 'ok');
}

async function loadClipboard() {
  const q = ($('#clipSearch').value || '').trim();
  const box0 = $('#clipList');
  let res = null;
  try {
    res = await API.clipList({ limit: 100, query: q });
  } catch (_) {}
  if (!res || !res.ok) return paintListError(box0, '剪贴板记录', loadClipboard);
  clipItems = res.items || [];
  try {
    const st = await API.clipStatus();
    if (st && st.ok) paintClipStatus(st.status);
  } catch (_) {}
  const box = $('#clipList');
  if (!clipItems.length) {
    box.innerHTML = '<div class="empty"><p>还没有记录</p><span>复制一段文字或一张图，这里就会出现；数据只在本机。</span></div>';
    return;
  }
  box.innerHTML = clipItems.map((c) => `
    <div class="clip-item" data-id="${esc(c.id)}">
      <div class="clip-kind ${c.kind}">${c.kind === 'image' ? '图片' : '文字'}</div>
      <div class="clip-body">
        ${c.kind === 'image'
          ? `<img class="clip-thumb" src="${c.thumb || toFileUrl(c.file || '')}" alt="" />`
          : `<div class="clip-text">${esc((c.text || '').slice(0, 300))}</div>`}
        <div class="clip-meta">${fmtClipTime(c.at)}${c.kind === 'image' && c.width ? ` · ${c.width}×${c.height}` : ''}</div>
      </div>
      <div class="clip-actions">
        <button class="btn tiny primary" data-act="copy" data-id="${esc(c.id)}">复制</button>
        ${c.kind === 'text' ? `<button class="btn tiny ghost" data-act="pin" data-id="${esc(c.id)}" title="把这段文字钉在桌面上，随时对照">贴桌面</button>` : ''}
        <button class="btn tiny ghost" data-act="del" data-id="${esc(c.id)}">删除</button>
      </div>
    </div>`).join('');
}

$('#btnClipPause').addEventListener('click', async () => {
  const mode = $('#btnClipPause').dataset.mode || 'pause';
  if (mode === 'resume') return resumeClipboard();
  if (mode === 'start') {
    await API.setConfig({ clipWatch: true });
    return loadClipboard();
  }
  return pauseClipboard(15);
});
$('#clipRetention').addEventListener('change', async (e) => {
  const r = await API.clipRetention(Number(e.target.value));
  if (r && r.ok) toast(`剪贴板记录只保留 ${r.days} 天`, 'ok');
});
setInterval(async () => {
  if (!clipPausedUntil) return;
  if (Date.now() < clipPausedUntil) {
    paintClipStatus({ paused: true, pausedUntil: clipPausedUntil, watching: false, retentionDays: Number($('#clipRetention') && $('#clipRetention').value) || 7 });
    return;
  }
  clipPausedUntil = 0;
  try {
    const r = await API.clipStatus();
    if (r && r.ok) paintClipStatus(r.status);
  } catch (_) {}
}, 30000);
$('#clipSearch').addEventListener('input', () => {
  clearTimeout(state.clipTimer);
  state.clipTimer = setTimeout(loadClipboard, 160);
});
$('#btnClipClear').addEventListener('click', async () => {
  const go = await confirmDestructive({
    title: '清空全部剪贴板记录？',
    body: '<p style="margin:0">会删除本机保存的所有复制记录，<b>无法恢复</b>。</p>'
      + '<p style="margin:8px 0 0">已粘贴到文档里的内容不受影响；之后的复制会重新记录。</p>',
    confirmLabel: '清空记录',
  });
  if (!go) return;
  const r = await API.clipClear();
  toast(r && r.ok ? `已清空 ${r.removed || 0} 条` : '清空失败', r && r.ok ? 'ok' : 'danger');
  loadClipboard();
});
$('#clipList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = btn.dataset.id;
  if (btn.dataset.act === 'copy') {
    const r = await API.clipCopy(id);
    toast(r && r.ok ? '已写回剪贴板，Ctrl+V 就能粘' : '复制失败', r && r.ok ? 'ok' : 'danger');
    return;
  }
  if (btn.dataset.act === 'pin') {
    const item = clipItems.find((c) => String(c.id) === String(id));
    if (!item || !item.text) return toast('这条记录里没有可贴的文字', 'danger');
    const r = await API.pinText(item.text);
    toast(r && r.ok ? '已贴到桌面，可拖动 / 滚轮缩放 / 2 旋转 / 3 翻转' : (r && r.error) || '贴到桌面失败', r && r.ok ? 'ok' : 'danger');
    return;
  }
  if (btn.dataset.act === 'del') {
    await API.clipRemove([id]);
    loadClipboard();
  }
});

/* 主进程唤起视图（右键菜单 / 托盘） */
API.on('nav:go', (view) => {
  if (view) switchView(view);
});

/* ---------------------------- 桌面格子 ---------------------------- */
/* 只做入口：任何操作都只记路径，绝不调用 rename/copy/move。 */
state.boards = [];
state.boardEntries = {}; // id -> entries

const BOARD_COLORS = {
  blue: '#4c8dff', violet: '#8b7bf0', cyan: '#2bb6c8',
  green: '#2fa36b', pink: '#e469a0', amber: '#e0a13b',
};

async function loadBoards() {
  const res = await API.boardsList();
  if (!res || !res.ok) {
    toast(res && res.error ? res.error : '读取格子失败', 'danger');
    return;
  }
  state.boards = res.boards || [];
  state.boardEntries = {};
  await Promise.all(
    state.boards.map(async (b) => {
      const r = await API.boardsEntries(b.id);
      state.boardEntries[b.id] = r && r.ok ? r.entries || [] : [];
    })
  );
  renderBoards();
}

function renderBoards() {
  const grid = $('#boardGrid');
  const empty = $('#boardEmpty');
  if (!grid) return;
  if (!state.boards.length) {
    grid.innerHTML = '';
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  grid.classList.remove('hidden');
  grid.innerHTML = state.boards
    .map((b) => {
      const entries = state.boardEntries[b.id] || [];
      const tone = BOARD_COLORS[b.color] || BOARD_COLORS.blue;
      const cells = entries.slice(0, 60).map((e) => `
        <button class="board-cell${e.missing ? ' missing' : ''}" data-board="${b.id}" data-path="${esc(e.path)}" title="${esc(e.path)}">
          ${e.icon ? `<img src="${e.icon}" alt="" />` : '<i class="cell-ph"></i>'}
          <span>${esc(e.name)}</span>
        </button>`).join('');
      const more = entries.length > 60 ? `<div class="board-more">还有 ${entries.length - 60} 项，在资源管理器里看全部</div>` : '';
      const body = b.collapsed
        ? `<div class="board-capsule">${esc(b.name)} · ${entries.length} 项<span>展开</span></div>`
        : `<div class="board-cells">${cells || `<div class="board-blank">${b.kind === 'dir' ? '这个目录是空的' : '把文件拖进来，或右键桌面文件「发送到」这里'}</div>`}</div>${more}`;
      return `<section class="board-card${b.collapsed ? ' collapsed' : ''}${b.error ? ' has-error' : ''}" data-board="${b.id}" style="--tone:${tone}">
        <header class="board-head">
          <i class="board-dot"></i>
          <b class="board-name" data-act="rename" title="双击改名">${esc(b.name)}</b>
          <span class="board-meta">${b.kind === 'dir' ? '映射目录' : '收藏'} · ${entries.length} 项</span>
          <div class="board-acts">
            <button class="icon-btn sm" data-act="float" title="浮到桌面（置顶小窗）">浮窗</button>
            <button class="icon-btn sm" data-act="reveal" title="在资源管理器中打开原目录">目录</button>
            <button class="icon-btn sm" data-act="refresh" title="刷新">↻</button>
            <button class="icon-btn sm" data-act="collapse" title="${b.collapsed ? '展开' : '收成胶囊'}">${b.collapsed ? '展开' : '胶囊'}</button>
            <button class="icon-btn sm" data-act="remove" title="删除格子（不影响文件）">✕</button>
          </div>
        </header>
        ${b.error ? `<div class="board-err">${esc(b.error)}</div>` : ''}
        ${body}
        <footer class="board-foot">${b.kind === 'dir' ? esc(b.path) : '只记录路径，原件留在原处'} · 拖文件进来不会移动任何文件</footer>
      </section>`;
    })
    .join('');
}

function boardById(id) {
  return state.boards.find((b) => b.id === id) || null;
}

async function refreshBoard(id) {
  const r = await API.boardsEntries(id);
  if (r && r.ok) state.boardEntries[id] = r.entries || [];
  const res = await API.boardsList();
  if (res && res.ok) state.boards = res.boards || [];
  renderBoards();
}

async function newBoard(kind) {
  if (kind === 'pin') {
    const r = await API.boardsCreate({ kind: 'pin', name: '收藏' });
    if (!r || !r.ok) return toast((r && r.error) || '创建失败', 'danger');
    await loadBoards();
    return toast('收藏格子已创建，把文件拖进去即可', 'ok');
  }
  const pick = await API.pickFolder();
  if (!pick || !pick.ok || !pick.path) return;
  const r = await API.boardsCreate({ kind: 'dir', dir: pick.path, name: pick.path.split(/[\\/]/).filter(Boolean).pop() });
  if (!r || !r.ok) return toast((r && r.error) || '创建失败', 'danger');
  await loadBoards();
  toast('目录格子已创建，只是映射，文件没动', 'ok');
}


async function autoGroupDesktop() {
  busy(true, '正在扫描桌面…');
  const plan = await API.deskOrganizePlan();
  busy(false);
  if (!plan || !plan.ok) return toast((plan && plan.error) || '扫描桌面失败', 'danger');
  const items = Array.isArray(plan.items) ? plan.items : [];
  const pending = items.filter((i) => i.status === 'pending');
  if (!pending.length) {
    const extra = plan.folderCount ? `；${plan.folderCount} 个文件夹不会移动` : '';
    return toast(`桌面上没有可整理的文件（共扫描到 ${plan.scanned || 0} 个文件${extra}）`, 'warn', 6000);
  }
  showDesktopPlan(plan, pending);
}

function showDesktopPlan(plan, pending) {
  const selected = new Set(pending.map((i) => i.src));
  const rows = plan.items
    .map((it) => {
      const disabled = it.status !== 'pending';
      const target = it.targetFolder ? `<span class="chip">${esc(it.targetFolder)}</span>` : '<span class="dim">留在桌面</span>';
      return `<tr data-src="${esc(it.src)}" class="${disabled ? 'excluded' : ''}">
        <td class="col-check"><input type="checkbox" data-src="${esc(it.src)}" ${selected.has(it.src) ? 'checked' : ''} ${disabled ? 'disabled' : ''} /></td>
        <td><div class="file-cell"><span class="file-ico ${extClass(it.ext)}">${esc(iconLabel(it.ext))}</span><div style="min-width:0"><div class="file-name" title="${esc(it.src)}">${esc(it.name)}</div>${it.conflictWith && it.conflictWith.length ? `<div class="file-sub" style="color:var(--warn)">冲突：${esc(it.conflictWith.join('、'))}</div>` : ''}</div></div></td>
        <td class="col-size num dim">${bytes(it.size)}</td>
        <td>${target}</td>
        <td class="dim">${it.ruleName ? esc(it.ruleName) : '<span class="dim">未命中</span>'}</td>
      </tr>`;
    })
    .join('');

  const folderNote = plan.folderCount
    ? `<div class="hint" style="margin-top:8px">桌面还有 <b>${plan.folderCount}</b> 个文件夹不会移动，会留在原位${plan.folderNames && plan.folderNames.length ? `：${esc(plan.folderNames.slice(0, 6).join('、'))}${plan.folderCount > 6 ? '…' : ''}` : ''}。</div>`
    : '';
  const skippedNote = plan.skippedFiles && plan.skippedFiles.length
    ? `<div class="hint">另有 ${plan.skippedFiles.length} 个临时文件/下载中文件保持不动。</div>`
    : '';
  const body = `
    <div class="desk-plan-head">
      <div><b>${pending.length}</b> 个文件将被移动，收纳到 <span class="mono">${esc(plan.rootDir || 'DeskFlow 收纳')}</span></div>
      <div class="desk-plan-actions"><button class="btn tiny ghost" id="deskPlanAll">全不选</button><span class="hint" id="deskPlanCount">已选 ${pending.length} 个</span></div>
    </div>
    <div class="table-wrap" style="max-height:46vh;margin-top:10px">
      <table class="table">
        <thead><tr><th class="col-check"></th><th>文件</th><th class="col-size">大小</th><th>目标</th><th>命中规则</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${folderNote}${skippedNote}
    <div class="hint" style="margin-top:8px">这是真的移动，不是只建格子；执行前会再核对一遍内容哈希，撤销时也会核对，改过的文件不会被覆盖。</div>`;
  const m = openModal({
    title: '预览：整理桌面',
    width: '880px',
    body,
    footer: [
      { label: '取消' },
      {
        label: '编辑规则',
        onClick: (close) => {
          close();
          switchView('organize');
          toast('在「规则」里改分类和目标文件夹，回到桌面再点整理即可生效', 'info', 6000);
        },
      },
      {
        label: '开始整理',
        cls: 'primary',
        onClick: async (close) => {
          const chosen = [...selected];
          if (!chosen.length) return;
          close();
          await runDesktopOrganize(chosen);
        },
      },
    ],
  });
  const primary = m.modal.querySelector('.modal-foot .btn.primary');
  const countEl = m.modal.querySelector('#deskPlanCount');
  const allBtn = m.modal.querySelector('#deskPlanAll');
  const update = () => {
    if (countEl) countEl.textContent = `已选 ${selected.size} 个`;
    if (primary) primary.disabled = selected.size === 0;
    if (allBtn) allBtn.textContent = selected.size ? '全不选' : '全选';
  };
  m.modal.querySelectorAll('input[data-src]').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) selected.add(cb.dataset.src);
      else selected.delete(cb.dataset.src);
      update();
    });
  });
  if (allBtn) {
    allBtn.addEventListener('click', () => {
      const on = selected.size === 0;
      selected.clear();
      m.modal.querySelectorAll('input[data-src]').forEach((cb) => {
        if (cb.disabled) return;
        cb.checked = on;
        if (on) selected.add(cb.dataset.src);
      });
      update();
    });
  }
  update();
}

async function runDesktopOrganize(selected) {
  busy(true, '正在移动文件…');
  const run = await API.deskOrganizeRun({ selected, confirmed: true });
  busy(false);
  if (!run || !run.ok) {
    if (run && run.cancelled) return toast('已取消，文件没动', 'warn');
    return toast((run && run.error) || '整理失败', 'danger');
  }
  await loadBoards();
  const d = run;
  if (d.nothing) return toast('没有选中需要整理的文件', 'warn');

  // 整理只搬文件，不再顺手收起桌面原生图标。
  // 快捷方式按规则留在桌面，一旦图标被整体收起，它们就跟着一起"看不见"，
  // 用户会以为是被整理走了。想让桌面只剩格子，走「铺到桌面」那个主动入口。
  if (d.moved) {
    const st = await API.deskIconsState();
    updateDeskActions(!!(st && st.hidden));
  }
  const btn = $('#btnUndoOrganize');
  if (btn && d.moved) btn.classList.remove('hidden');

  const bits = [`已整理 ${d.moved || 0} 个文件`];
  if (d.failed) bits.push(`失败 ${d.failed} 个`);
  if (d.skipped) bits.push(`跳过 ${d.skipped} 个`);
  if (d.folderCount) bits.push(`${d.folderCount} 个文件夹保留原位`);
  if (d.remainingFiles) bits.push(`桌面仍有 ${d.remainingFiles} 个文件`);
  if (d.transientFiles) bits.push(`${d.transientFiles} 个临时文件未动`);
  toast(bits.join('，'), d.failed || d.skipped ? 'warn' : 'ok', 8000);
  if ((d.failedItems && d.failedItems.length) || (d.skippedItems && d.skippedItems.length)) {
    showOrganizeIssues(d);
  }
}

function showOrganizeIssues(d) {
  const rows = [...(d.failedItems || []), ...(d.skippedItems || [])].slice(0, 100);
  const body = `
    <div class="hint">有 ${rows.length} 个文件没有整理成功，仍留在桌面或原位置。原因如下：</div>
    <div class="table-wrap" style="max-height:42vh;margin-top:10px">
      <table class="table"><thead><tr><th>文件</th><th>原因</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td class="file-name" title="${esc(r.src || r.name)}">${esc(r.name || r.src)}</td><td>${esc(r.error || '未知错误')}</td></tr>`).join('')}
      </tbody></table>
    </div>`;
  openModal({ title: '整理结果：有文件未完成', width: '720px', body, footer: [{ label: '知道了', cls: 'primary' }] });
}

async function undoOrganize() {
  let list = [];
  try {
    const res = await API.batches();
    list = (res && res.batches ? res.batches : []).filter((b) => {
      try {
        const s = JSON.parse(b.rule_snapshot || '{}');
        return s.desktop && ['completed', 'partial', 'executing'].includes(b.status);
      } catch (_) {
        return false;
      }
    });
  } catch (_) {}
  if (!list.length) return undoOrganizeBatch(null);
  if (list.length === 1) return undoOrganizeBatch(list[0].id);
  const rows = list.slice(0, 20)
    .map((b) => {
      const s = b.summary && typeof b.summary === 'object' ? b.summary : {};
      return `<button class="batch-row" data-batch="${esc(b.id)}" style="display:flex;width:100%;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--surface);text-align:left;margin-bottom:8px">
        <span><b>${esc(fmtTime(b.created_at))}</b><span class="hint" style="display:block">已移动 ${s.done || 0} 个 · ${b.status === 'partial' ? '部分完成' : b.status === 'executing' ? '中断' : '已完成'}</span></span>
        <span class="dim">选择撤销</span>
      </button>`;
    })
    .join('');
  const m = openModal({
    title: '选择要撤销的整理批次',
    width: '680px',
    body: `<div class="hint" style="margin-bottom:10px">每次整理都有独立记录，可以只撤销其中一批；撤销前会核对内容哈希，改过的文件不会被覆盖。</div>${rows}`,
    footer: [{ label: '取消' }],
  });
  m.modal.querySelectorAll('[data-batch]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.batch;
      m.close();
      undoOrganizeBatch(id);
    });
  });
}

async function undoOrganizeBatch(batchId) {
  busy(true, '正在撤销…');
  const r = await API.deskOrganizeUndo(batchId);
  busy(false);
  if (!r || !r.ok) return toast((r && r.error) || '撤销失败', 'danger');
  await loadBoards();
  const skipped = Array.isArray(r.skipped) ? r.skipped : [];
  const failed = Array.isArray(r.failed) ? r.failed : [];
  // 回到整理前的图标状态；如果期间用户又整理过别的批次，保持当前状态不动
  if (r.iconsAction === 'hide') {
    await API.deskIcons(false);
    updateDeskActions(true);
  } else if (r.iconsAction === 'show') {
    await API.deskIcons(true);
    updateDeskActions(false);
  }
  if (r.cleared) {
    const btn = $('#btnUndoOrganize');
    if (btn) btn.classList.add('hidden');
  }
  const bits = [`已撤销：${r.restored || 0} 个文件回到桌面`];
  if (skipped.length) bits.push(`${skipped.length} 个跳过`);
  if (failed.length) bits.push(`${failed.length} 个失败`);
  toast(bits.join('，'), skipped.length || failed.length ? 'warn' : 'ok', 7000);
  if (skipped.length || failed.length) {
    showOrganizeIssues({ failedItems: failed.map((x) => ({ name: (x.path || '').split(/[\\/]/).pop(), error: x.reason })), skippedItems: skipped.map((x) => ({ name: (x.path || '').split(/[\\/]/).pop(), error: x.reason })) });
  }
}

/** 桌面图标当前是否被收起：决定按钮显示"整理桌面"还是"显示桌面图标" */
function updateDeskActions(hidden) {
  const restore = $('#btnRestoreDesk');
  if (restore) restore.classList.toggle('hidden', !hidden);
  const group = $('#btnAutoGroup');
  if (group) group.classList.toggle('hidden', !!hidden);
}

async function restoreDesktop() {
  busy(true, '正在显示桌面图标…');
  const icons = await API.deskIcons(true);
  const r = await API.deskToggle(false);
  busy(false);
  deskLayerOn = false;
  const btn = $('#btnDeskLayer');
  if (btn) btn.classList.remove('primary');
  updateDeskActions(false);
  const okAll = Boolean(icons && icons.ok && r && r.ok);
  toast(
    okAll ? '桌面图标已显示（文件仍在收纳目录，点「撤销整理」才会搬回）' : '显示桌面图标失败，请重试',
    okAll ? 'ok' : 'danger',
    6000
  );
}

let deskLayerOn = false;
async function toggleDeskLayer() {
  const r = await API.deskToggle(!deskLayerOn);
  if (!r || r.ok === false) return toast((r && r.error) || '桌面层打不开', 'danger');
  deskLayerOn = !deskLayerOn;
  const btn = $('#btnDeskLayer');
  if (btn) btn.classList.toggle('primary', deskLayerOn);
  if (deskLayerOn) {
    // 铺层只是多一层入口，绝不碰桌面原生图标：
    // 桌面层本身是穿透的透明窗，原生图标照旧看得见；快捷方式这类不整理的东西
    // 必须留在原位可见。想把图标收起来是独立动作，由用户自己决定。
    const st = await API.deskIconsState();
    updateDeskActions(!!(st && st.hidden));
    toast('桌面层已铺上：原生图标照旧显示，鼠标移到格子上会展开，可按名字搜索', 'ok');
  } else {
    toast('桌面层已收起，桌面图标未受影响', 'ok');
  }
}

async function useDesktopBoard() {
  const r = await API.boardsDesktop();
  if (!r || !r.ok) return toast((r && r.error) || '创建失败', 'danger');
  await loadBoards();
  toast(r.existed ? '桌面格子已经在了' : '桌面已收进格子，文件仍在桌面原位', 'ok');
}

function bindBoardEvents() {
  const grid = $('#boardGrid');
  if (!grid || grid.dataset.bound) return;
  grid.dataset.bound = '1';

  grid.addEventListener('click', async (e) => {
    const card = e.target.closest('.board-card');
    if (!card) return;
    const id = card.dataset.board;
    const act = e.target.closest('[data-act]');
    if (act) {
      const a = act.dataset.act;
      if (a === 'float') {
        const r = await API.boardsFloat(id);
        if (r && r.ok === false) toast(r.error || '打不开浮窗', 'danger');
      } else if (a === 'reveal') {
        const b = boardById(id);
        if (b && b.path) API.boardsReveal(b.path);
      } else if (a === 'refresh') {
        refreshBoard(id);
      } else if (a === 'collapse') {
        const b = boardById(id);
        await API.boardsUpdate({ id, patch: { collapsed: !b.collapsed } });
        await refreshBoard(id);
      } else if (a === 'remove') {
        const b = boardById(id);
        if (!window.confirm(`删除格子「${b.name}」？只是移除这个入口，磁盘上的文件不会动。`)) return;
        await API.boardsRemove(id);
        await loadBoards();
      } else if (a === 'rename') {
        const b = boardById(id);
        const next = window.prompt('格子名称', b.name);
        if (!next) return;
        await API.boardsUpdate({ id, patch: { name: next.trim() } });
        await refreshBoard(id);
      }
      return;
    }
    const cell = e.target.closest('.board-cell');
    if (cell) e.preventDefault();
  });

  grid.addEventListener('dblclick', (e) => {
    const cell = e.target.closest('.board-cell');
    if (!cell) return;
    API.boardsOpen(cell.dataset.path);
  });

  grid.addEventListener('contextmenu', (e) => {
    const cell = e.target.closest('.board-cell');
    if (!cell) return;
    e.preventDefault();
    showBoardMenu(e.clientX, e.clientY, cell.dataset.board, cell.dataset.path);
  });

  grid.addEventListener('dragover', (e) => {
    const card = e.target.closest('.board-card');
    if (card) card.classList.add('drop');
    e.preventDefault();
  });
  grid.addEventListener('dragleave', (e) => {
    const card = e.target.closest('.board-card');
    if (card) card.classList.remove('drop');
  });
  grid.addEventListener('drop', async (e) => {
    const card = e.target.closest('.board-card');
    if (!card) return;
    e.preventDefault();
    card.classList.remove('drop');
    const id = card.dataset.board;
    const paths = Array.from(e.dataTransfer.files || [])
      .map((f) => (API.pathForFile ? API.pathForFile(f) : f.path))
      .filter(Boolean);
    if (!paths.length) return;
    const r = await API.boardsAddItems(id, paths);
    if (!r || !r.ok) return toast((r && r.error) || '添加失败', 'danger');
    await refreshBoard(id);
    toast(`已固定 ${r.added} 个位置，文件没有被移动`, 'ok');
  });

  document.addEventListener('click', (e) => {
    const menu = $('#boardMenu');
    if (menu && !menu.contains(e.target)) menu.classList.remove('open');
  });
}

function showBoardMenu(x, y, boardId, p) {
  const menu = $('#boardMenu');
  const b = boardById(boardId);
  if (!menu) return;
  const items = [
    ['open', '打开'],
    ['reveal', '打开所在文件夹'],
    ['copy', '复制路径'],
  ];
  if (b && b.kind === 'pin') items.push(['unpin', '从格子移除（不删文件）']);
  menu.innerHTML = items.map(([k, t]) => `<button data-act="${k}">${t}</button>`).join('');
  menu.style.left = Math.min(x, window.innerWidth - 200) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 140) + 'px';
  menu.classList.add('open');
  menu.onclick = async (ev) => {
    const act = ev.target.dataset.act;
    if (!act) return;
    menu.classList.remove('open');
    if (act === 'open') API.boardsOpen(p);
    if (act === 'reveal') API.boardsReveal(p);
    if (act === 'copy') {
      await API.boardsCopyPath(p);
      toast('路径已复制', 'ok');
    }
    if (act === 'unpin') {
      await API.boardsRemoveItem(boardId, p);
      await refreshBoard(boardId);
      toast('已从格子移除，文件还在原处', 'ok');
    }
  };
}

/* ------------------------------ 规则 ------------------------------ */
function renderRules() {
  const box = $('#ruleList');
  if (!state.rules.length) {
    box.innerHTML = '<p class="hint" style="padding:8px 4px">暂无规则，点击下方新增或恢复默认。</p>';
    return;
  }
  box.innerHTML = state.rules
    .map((r, idx) => {
      const conds = (r.conditions || [])
        .map((c, ci) => {
          let valueHtml = '';
          if (c.type === 'ext') {
            valueHtml = `<input data-c="${ci}" data-k="values" value="${esc((c.values || []).join(', '))}" placeholder="jpg, png, pdf" />`;
          } else if (c.type === 'nameRegex') {
            valueHtml = `<input data-c="${ci}" data-k="pattern" value="${esc(c.pattern || '')}" placeholder="^Invoice_.*\\.pdf$" />`;
          } else if (c.type === 'size') {
            valueHtml = `<div class="cond-pair">
                <input type="number" min="0" data-c="${ci}" data-k="min" value="${c.min ? Math.round(c.min / 1024 / 1024) : ''}" placeholder="最小 MB" />
                <input type="number" min="0" data-c="${ci}" data-k="max" value="${c.max ? Math.round(c.max / 1024 / 1024) : ''}" placeholder="最大 MB" />
              </div>`;
          } else if (c.type === 'mtime') {
            valueHtml = `<div class="cond-pair">
                <input type="date" data-c="${ci}" data-k="from" value="${c.from ? new Date(c.from).toISOString().slice(0, 10) : ''}" />
                <input type="date" data-c="${ci}" data-k="to" value="${c.to ? new Date(c.to).toISOString().slice(0, 10) : ''}" />
              </div>`;
          }
          const typeLabel = { ext: '扩展名', nameRegex: '文件名正则', size: '大小', mtime: '修改时间' }[c.type] || c.type;
          return `<div class="rule-cond">
              <select data-c="${ci}" data-k="type">
                ${['ext', 'nameRegex', 'size', 'mtime']
                  .map((t) => `<option value="${t}" ${c.type === t ? 'selected' : ''}>${{ ext: '扩展名', nameRegex: '文件名正则', size: '大小', mtime: '修改时间' }[t]}</option>`)
                  .join('')}
              </select>
              ${valueHtml}
              <button class="icon-x" data-act="delCond" data-ri="${idx}" data-ci="${ci}" title="删除条件">×</button>
            </div>`;
        })
        .join('');
      return `<div class="rule-card ${r.enabled === false ? 'off' : ''}" data-ri="${idx}">
        <div class="rule-top">
          <input class="rule-name" data-k="name" value="${esc(r.name)}" />
          <label class="check"><input type="checkbox" data-k="enabled" ${r.enabled !== false ? 'checked' : ''} /></label>
        </div>
        <div class="rule-target"><span>目标</span><input data-k="target" value="${esc(r.target)}" /></div>
        <div class="rule-meta">
          <select class="input" style="height:26px;font-size:11px;padding:0 6px;width:110px" data-k="matchMode">
            <option value="all" ${r.matchMode !== 'any' ? 'selected' : ''}>全部满足</option>
            <option value="any" ${r.matchMode === 'any' ? 'selected' : ''}>任一满足</option>
          </select>
          <span>${(r.conditions || []).length} 个条件</span>
        </div>
        ${conds}
        <button class="btn tiny dashed" data-act="addCond" data-ri="${idx}">+ 条件</button>
      </div>`;
    })
    .join('');
}

let rulesSaveTimer = null;
function saveRules() {
  clearTimeout(rulesSaveTimer);
  rulesSaveTimer = setTimeout(() => {
    API.setConfig({ rules: state.rules });
  }, 350);
}

$('#ruleList').addEventListener('input', (e) => {
  const card = e.target.closest('.rule-card');
  if (!card) return;
  const ri = Number(card.dataset.ri);
  const rule = state.rules[ri];
  if (!rule) return;
  const k = e.target.dataset.k;
  if (!k) return;
  const ci = e.target.dataset.c;
  if (ci != null) {
    const cond = rule.conditions[Number(ci)];
    const key = e.target.dataset.k;
    if (key === 'values') cond.values = e.target.value.split(/[,，\s]+/).map((s) => s.replace(/^\./, '').toLowerCase()).filter(Boolean);
    else if (key === 'min' || key === 'max') cond[key] = Math.round(Number(e.target.value || 0) * 1024 * 1024);
    else if (key === 'from' || key === 'to') cond[key] = e.target.value ? new Date(e.target.value + 'T00:00:00').getTime() : 0;
    else cond[key] = e.target.value;
  } else if (k === 'name' || k === 'target' || k === 'matchMode') {
    rule[k] = e.target.value;
  }
  saveRules();
});

$('#ruleList').addEventListener('change', (e) => {
  const card = e.target.closest('.rule-card');
  if (!card) return;
  const ri = Number(card.dataset.ri);
  const rule = state.rules[ri];
  if (!rule) return;
  const k = e.target.dataset.k;
  if (k === 'enabled') {
    rule.enabled = e.target.checked;
    card.classList.toggle('off', !rule.enabled);
  } else if (k === 'type') {
    const ci = Number(e.target.dataset.c);
    const type = e.target.value;
    rule.conditions[ci] = { type };
    if (type === 'ext') rule.conditions[ci].values = ['jpg'];
    if (type === 'nameRegex') rule.conditions[ci].pattern = '';
    renderRules();
  }
  saveRules();
});

$('#ruleList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const ri = Number(btn.dataset.ri);
  const rule = state.rules[ri];
  if (!rule) return;
  if (btn.dataset.act === 'delCond') {
    rule.conditions.splice(Number(btn.dataset.ci), 1);
    renderRules();
    saveRules();
  }
  if (btn.dataset.act === 'addCond') {
    rule.conditions = rule.conditions || [];
    rule.conditions.push({ type: 'ext', values: ['png'] });
    renderRules();
    saveRules();
  }
});

$('#btnAddRule').addEventListener('click', () => {
  state.rules.push({
    id: 'U' + Date.now().toString(36),
    name: '新规则',
    enabled: true,
    matchMode: 'all',
    conditions: [{ type: 'ext', values: ['pdf'] }],
    target: '新文件夹',
  });
  renderRules();
  saveRules();
  $('#ruleList').scrollTop = 99999;
});

$('#btnResetRules').addEventListener('click', async () => {
  const res = await API.rulesDefaults();
  state.rules = res.rules;
  renderRules();
  saveRules();
  toast('已恢复默认规则', 'ok');
});

/* ------------------------------ 扫描 / 预览 ------------------------------ */
function renderScanMeta(info) {
  if (!info) {
    $('#scanMeta').innerHTML = '';
    return;
  }
  const parts = [
    `<span class="meta-pill">扫描用时 <b>${info.durationMs} ms</b></span>`,
    `<span class="meta-pill">文件 <b>${info.files.length}</b></span>`,
    `<span class="meta-pill">合计 <b>${bytes(info.files.reduce((s, f) => s + f.size, 0))}</b></span>`,
  ];
  if (info.skipped && info.skipped.length) {
    parts.push(`<span class="meta-pill warn">跳过 <b>${info.skipped.length}</b>（权限/不可读）</span>`);
  }
  $('#scanMeta').innerHTML = parts.join('');
}

async function scan() {
  const root = state.config.rootDir;
  if (!root) {
    toast('请先选择目标目录', 'warn');
    return;
  }
  busy(true, '正在读取目录元数据（只读，不改动文件）…');
  try {
    const depth = $('#depthToggle').checked ? 3 : 0;
    const res = await API.scan({ root, depth });
    if (!res.ok) throw new Error(res.error);
    state.files = res.files;
    state.scanInfo = res;
    renderScanMeta(res);
    await buildPlan();
    if (!res.files.length) toast('目录里没有可整理的文件', 'warn');
    else toast(`扫描完成：${res.files.length} 个文件 / ${res.durationMs} ms`, 'ok');
  } catch (e) {
    toast(e.message || String(e), 'err', '扫描失败');
  } finally {
    busy(false);
  }
}

async function buildPlan() {
  if (!state.files.length) {
    state.plan = null;
    renderPreview();
    return;
  }
  const res = await API.plan({ rootDir: state.config.rootDir, files: state.files, rules: state.rules, mode: 'move' });
  if (!res.ok) {
    toast(res.error, 'err', '生成预览失败');
    return;
  }
  state.plan = res;
  renderPreview();
}

function renderPreview() {
  const plan = state.plan;
  const table = $('#previewTable');
  const empty = $('#previewEmpty');
  if (!plan || !plan.items.length) {
    table.classList.add('hidden');
    empty.classList.remove('hidden');
    $('#planStats').textContent = '—';
    $('#btnExecute').disabled = true;
    return;
  }
  empty.classList.add('hidden');
  table.classList.remove('hidden');

  let items = plan.items;
  if (state.filter === 'matched') items = items.filter((i) => i.status === 'pending');
  if (state.filter === 'conflict') items = items.filter((i) => i.conflictWith.length);
  if (state.filter === 'unmatched') items = items.filter((i) => i.status === 'unmatched');
  const slice = items.slice(0, 400);

  $('#previewBody').innerHTML = slice
    .map((it) => {
      const cls = [it.selected === false ? 'excluded' : '', it.conflictWith.length ? 'conflict' : ''].filter(Boolean).join(' ');
      const target = it.targetFolder ? `<span class="chip">${esc(it.targetFolder)}</span>` : '<span class="dim">保持不动</span>';
      const rule = it.ruleName ? esc(it.ruleName) : '<span class="dim">未命中</span>';
      const conflict = it.conflictWith.length
        ? `<div class="file-sub" style="color:var(--warn)">冲突：${esc(it.conflictWith.join('、'))}</div>`
        : '';
      return `<tr class="${cls}" data-src="${esc(it.src)}">
        <td class="col-check"><input type="checkbox" data-act="sel" ${it.selected ? 'checked' : ''} ${it.status === 'unmatched' ? 'disabled' : ''} /></td>
        <td>
          <div class="file-cell">
            <span class="file-ico ${extClass(it.ext)}">${esc(iconLabel(it.ext))}</span>
            <div style="min-width:0">
              <div class="file-name" title="${esc(it.src)}">${esc(it.name)}</div>
              ${conflict}
            </div>
          </div>
        </td>
        <td class="col-size num dim">${bytes(it.size)}</td>
        <td class="col-time num dim">${fmtTime(it.mtime)}</td>
        <td>${target}</td>
        <td class="dim">${rule}</td>
      </tr>`;
    })
    .join('');

  const selected = plan.items.filter((i) => i.selected && i.status !== 'unmatched');
  const selSize = selected.reduce((s, i) => s + i.size, 0);
  $('#planStats').innerHTML = [
    `<span>已选 <b class="num">${selected.length}</b> / ${plan.items.length}</span>`,
    `<span>合计 <b class="num">${bytes(selSize)}</b></span>`,
    plan.summary.conflicts ? `<span style="color:var(--warn)">冲突 ${plan.summary.conflicts}</span>` : '',
    plan.summary.unmatched ? `<span class="dim">未命中 ${plan.summary.unmatched}</span>` : '',
    items.length > 400 ? `<span class="dim">（列表仅显示前 400 条）</span>` : '',
  ]
    .filter(Boolean)
    .join('');
  $('#btnExecute').disabled = selected.length === 0;
  const allSel = selected.length === plan.items.filter((i) => i.status !== 'unmatched').length;
  const box = $('#checkAll');
  box.checked = allSel && selected.length > 0;
  box.indeterminate = !allSel && selected.length > 0;
}

$('#previewBody').addEventListener('change', (e) => {
  if (!e.target.matches('[data-act="sel"]')) return;
  const tr = e.target.closest('tr');
  const item = state.plan.items.find((i) => i.src === tr.dataset.src);
  if (!item) return;
  item.selected = e.target.checked;
  tr.classList.toggle('excluded', !item.selected);
  renderPreview();
});

$('#checkAll').addEventListener('change', (e) => {
  const on = e.target.checked;
  state.plan.items.forEach((i) => {
    if (i.status !== 'unmatched') i.selected = on;
  });
  renderPreview();
});

$('#previewFilter').addEventListener('click', (e) => {
  const b = e.target.closest('.seg-item');
  if (!b) return;
  state.filter = b.dataset.filter;
  $$('#previewFilter .seg-item').forEach((x) => x.classList.toggle('active', x === b));
  renderPreview();
});

$('#btnClearPlan').addEventListener('click', () => {
  state.plan = null;
  state.files = [];
  state.scanInfo = null;
  renderPreview();
  renderScanMeta(null);
});

$('#btnQuickOrganize').addEventListener('click', async () => {
  const res = await API.rulesDefaults();
  state.rules = res.rules || [];
  renderRules();
  saveRules();
  await scan();
  if (state.plan && state.plan.items && state.plan.items.length) {
    toast('已用推荐规则生成方案，确认预览后再点「执行整理」', 'ok', 5000);
  } else {
    toast('推荐规则已恢复，当前目录没有可整理的文件', 'info', 4000);
  }
});
$('#btnScan').addEventListener('click', scan);
$('#btnPickRoot').addEventListener('click', async () => {
  const res = await API.pickFolder();
  if (!res.ok) return;
  state.config.rootDir = res.path;
  await API.setConfig({ rootDir: res.path });
  $('#rootPath').textContent = res.path;
  toast('目标目录已切换', 'ok');
});
$('#btnOpenRoot').addEventListener('click', () => API.open(state.config.rootDir));
$('#btnBoardPin').addEventListener('click', () => newBoard('pin'));
$('#btnAutoGroup').addEventListener('click', autoGroupDesktop);

/* 标题栏拖动兜底（只在原生拖动确实没接管时才动手，避免和系统抢着搬窗口）：
   原生拖动生效时，窗口位置会跟着鼠标变；我们先让原生试 120ms，
   期间位置没变、鼠标却动了 → 判定原生没接管，再切到手动 setBounds。 */
function bindWindowDrag() {
  const bar = document.querySelector('.titlebar');
  if (!bar) return;
  let st = null;

  const isInteractive = (el) =>
    !!el.closest('button, input, select, a, .no-drag, .icon-btn, .seg, .seg-item, .tb-right');

  bar.addEventListener('mousedown', async (e) => {
    if (e.button !== 0) return;
    if (isInteractive(e.target)) return;
    st = { sx: e.screenX, sy: e.screenY, bounds: null, manual: false, checked: false, maximized: false };
    try {
      const r = await API.winBounds();
      if (r && r.ok) {
        st.bounds = r.bounds;
        st.maximized = !!r.maximized;
      }
    } catch (_) {}
    if (!st.manual) st.readyAt = Date.now() + 120;
  });

  window.addEventListener('mousemove', async (e) => {
    if (!st) return;
    const dx = e.screenX - st.sx;
    const dy = e.screenY - st.sy;
    if (!st.manual) {
      if (Math.abs(dx) + Math.abs(dy) < 5) return;
      if (Date.now() < (st.readyAt || 0)) return;
      if (st.checked) return;
      st.checked = true;
      // 原生有没有搬窗口？搬了就不插手
      try {
        const r = await API.winBounds();
        if (r && r.ok && st.bounds && r.bounds &&
            (r.bounds.x !== st.bounds.x || r.bounds.y !== st.bounds.y)) {
          st = null;
          return;
        }
      } catch (_) {}
      st.manual = true;
      await API.winMoveStart();
    }
    API.winMoveBy({ dx, dy }).catch(() => {});
  });

  window.addEventListener('mouseup', () => {
    if (st && st.manual) API.winMoveEnd().catch(() => {});
    st = null;
  });

  // 双击标题栏 = 最大化/还原（系统对 hidden titlebar 不处理）
  bar.addEventListener('dblclick', (e) => {
    if (isInteractive(e.target)) return;
    API.winToggleMax().catch(() => {});
  });
}
bindWindowDrag();

$('#btnDeskLayer').addEventListener('click', toggleDeskLayer);
if ($('#btnOrganizeRules')) $('#btnOrganizeRules').addEventListener('click', () => switchView('organize'));
if ($('#btnRestoreDesk')) $('#btnRestoreDesk').addEventListener('click', restoreDesktop);
if ($('#btnUndoOrganize')) $('#btnUndoOrganize').addEventListener('click', undoOrganize);
// 启动时对齐真实状态：上次退出前如果桌面图标还收着，按钮要直接显示"显示桌面图标"
if (API.deskIconsState) {
  API.deskIconsState().then((r) => {
    if (r && r.ok) updateDeskActions(!!r.hidden);
  }).catch(() => {});
}
bindBoardEvents();
$('#btnSeedDemo').addEventListener('click', async () => {
  const res = await API.seedDemo();
  if (!res.ok) return toast(res.error, 'err');
  state.config.rootDir = res.path;
  await API.setConfig({ rootDir: res.path });
  $('#rootPath').textContent = res.path;
  toast('已生成示例目录，正在扫描', 'ok');
  scan();
});

async function executePlan(mode) {
  if (!state.plan) return;
  const items = state.plan.items.filter((i) => i.selected && i.status !== 'unmatched');
  if (!items.length) return toast('没有勾选任何文件', 'warn');
  if (mode === 'move') {
    const go = await new Promise((resolve) => {
      openModal({
        title: '确认执行整理',
        body: `<p style="margin:0 0 8px;color:var(--text-2)">即将移动 <b>${items.length}</b> 个文件到「${esc(state.config.rootDir)}」下的分类文件夹。</p>
          <p class="hint" style="margin:0">执行记录会写入批次日志，可在「执行记录与回撤」里整体回撤；回撤只恢复未变更的文件，已变更的文件会被跳过并报告。</p>`,
        footer: [
          { label: '取消', onClick: (close) => { close(); resolve(false); } },
          { label: '确认执行', cls: 'primary', onClick: (close) => { close(); resolve(true); } },
        ],
      });
    });
    if (!go) return;
  }
  busy(true, mode === 'move' ? '正在执行整理…' : '正在建立虚拟分类…');
  try {
    const res = await API.execute({ items, rootDir: state.config.rootDir, mode, rules: state.rules });
    if (!res.ok) throw new Error(res.error);
    showExecuteResult(res, mode);
    await loadBatches();
    await scanQuiet();
  } catch (e) {
    toast(e.message || String(e), 'err', '执行失败');
  } finally {
    busy(false);
  }
}

async function scanQuiet() {
  const res = await API.scan({ root: state.config.rootDir, depth: $('#depthToggle').checked ? 3 : 0 });
  if (res.ok) {
    state.files = res.files;
    state.scanInfo = res;
    renderScanMeta(res);
    await buildPlan();
  }
}

function showExecuteResult(res, mode) {
  const s = res.summary;
  const rows = (res.results || [])
    .filter((r) => r.status !== 'done')
    .slice(0, 60)
    .map((r) => `<div>${esc(r.src)}<br /><span style="color:var(--danger)">${esc(r.error || r.status)}</span></div>`)
    .join('');
  openModal({
    title: mode === 'virtual' ? '虚拟分类已建立' : '整理完成',
    body: `<div class="meta-row" style="margin-top:0">
        <span class="meta-pill">成功 <b>${s.done}</b></span>
        <span class="meta-pill">跳过 <b>${s.skipped}</b></span>
        <span class="meta-pill warn">失败 <b>${s.failed}</b></span>
        <span class="meta-pill">耗时 <b>${s.durationMs} ms</b></span>
      </div>
      <p class="hint">批次号 <span class="mono">${esc(res.batchId)}</span>，可在下方「执行记录与回撤」中查看明细或回撤。</p>
      ${rows ? `<div class="report">${rows}</div>` : ''}`,
    footer: [{ label: '知道了', cls: 'primary', onClick: (close) => close() }],
  });
}

$('#btnExecute').addEventListener('click', () => executePlan('move'));
$('#btnVirtualMode').addEventListener('click', () => {
  openModal({
    title: '仅建立虚拟分类',
    body: `<p style="margin:0 0 8px;color:var(--text-2)">不移动任何文件，只按规则把文件登记到虚拟分类里。之后可在「分类」页固化成真实文件夹。</p>
      <p class="hint" style="margin:0">虚拟分类可以单独撤销，撤销不会影响磁盘上的文件。</p>`,
    footer: [
      { label: '取消', onClick: (close) => close() },
      { label: '建立分类', cls: 'primary', onClick: (close) => { close(); executePlan('virtual'); } },
    ],
  });
});

/* ------------------------------ 批次 ------------------------------ */
async function loadBatches() {
  let res = null;
  try {
    res = await API.batches();
  } catch (_) {}
  if (!res || !res.ok) return paintListError($('#batchList'), '执行记录', loadBatches);
  const box = $('#batchList');
  if (!res.batches.length) {
    box.innerHTML = '<p class="hint" style="padding:4px 2px">还没有执行记录。</p>';
    return;
  }
  const statusText = {
    draft: '草稿', previewed: '已预览', executing: '执行中', completed: '已完成',
    partial: '部分完成', failed: '失败', rolled_back: '已回撤', partially_rolled_back: '部分回撤',
  };
  const statusCls = {
    completed: 'ok', partial: 'warn', failed: 'danger', rolled_back: 'brand', partially_rolled_back: 'warn', executing: 'brand',
  };
  box.innerHTML = res.batches
    .map((b) => {
      const s = b.summary || {};
      const canRollback = ['completed', 'partial', 'partially_rolled_back', 'rolled_back'].includes(b.status) && b.ops > 0 && b.status !== 'rolled_back';
      return `<div class="batch">
        <span class="batch-id">${esc(b.id)}</span>
        <div class="batch-main">
          <div class="batch-title">
            <span class="badge ${statusCls[b.status] || ''}">${statusText[b.status] || b.status}</span>
            <span>${b.mode === 'virtual' ? '虚拟分类' : '移动整理'}</span>
            <span class="dim">${fmtTime(b.created_at)}</span>
          </div>
          <div class="batch-meta">${
            s.total != null
              ? `成功 ${s.done || 0} · 跳过 ${s.skipped || 0} · 失败 ${s.failed || 0} · ${s.durationMs || 0} ms`
              : `操作 ${b.ops} 条`
          }</div>
        </div>
        <div class="batch-actions">
          <button class="btn tiny ghost" data-act="detail" data-id="${esc(b.id)}">明细</button>
          ${canRollback ? `<button class="btn tiny danger" data-act="rollback" data-id="${esc(b.id)}">回撤</button>` : ''}
        </div>
      </div>`;
    })
    .join('');
}

$('#batchList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = btn.dataset.id;
  if (btn.dataset.act === 'detail') {
    const res = await API.batchDetail(id);
    if (!res.ok) return toast(res.error, 'err');
    const rows = res.operations
      .slice(0, 300)
      .map((o) => {
        const stateTxt = { done: '已执行', skipped: '跳过', failed: '失败', rolled_back: '已回撤', pending: '待执行' }[o.status] || o.status;
        return `<div><span class="mono">#${o.id}</span> <span class="badge ${o.status === 'done' ? 'ok' : o.status === 'failed' ? 'danger' : ''}">${stateTxt}</span>
          <div class="dupe-path">${esc(o.src_path)}${o.dst_path ? ' → ' + esc(o.dst_path) : ''}</div>
          ${o.error ? `<div style="color:var(--danger)">${esc(o.error)}</div>` : ''}</div>`;
      })
      .join('');
    openModal({
      title: '批次明细 · ' + id,
      body: `<div class="report" style="max-height:420px">${rows || '<p class="hint">没有操作记录</p>'}</div>`,
      footer: [{ label: '关闭', onClick: (close) => close() }],
    });
    return;
  }
  if (btn.dataset.act === 'rollback') {
    const go = await new Promise((resolve) => {
      openModal({
        title: '确认回撤',
        body: `<p style="margin:0 0 8px;color:var(--text-2)">将按操作逆序把文件移回原位。</p>
          <p class="hint" style="margin:0">回撤前会比对文件内容哈希：你改动过的文件会跳过并报告，不会被覆盖。</p>`,
        footer: [
          { label: '取消', onClick: (close) => { close(); resolve(false); } },
          { label: '回撤', cls: 'danger', onClick: (close) => { close(); resolve(true); } },
        ],
      });
    });
    if (!go) return;
    busy(true, '正在回撤…');
    try {
      const res = await API.rollback(id);
      if (!res.ok) throw new Error(res.error);
      const skipped = (res.skipped || []).map((s) => `<div>${esc(s.path)}<br /><span style="color:var(--warn)">${esc(s.reason)}</span></div>`).join('');
      openModal({
        title: '回撤结果',
        body: `<div class="meta-row" style="margin-top:0">
            <span class="meta-pill">已恢复 <b>${res.restored}</b></span>
            <span class="meta-pill warn">跳过 <b>${res.skipped.length}</b></span>
            <span class="meta-pill">失败 <b>${res.failed.length}</b></span>
            <span class="meta-pill">${esc(res.status === 'rolled_back' ? '完全回撤' : '部分回撤')}</span>
          </div>
          ${skipped ? `<div class="report">${skipped}</div>` : '<p class="hint">全部文件均已恢复原位置。</p>'}`,
        footer: [{ label: '好', cls: 'primary', onClick: (close) => close() }],
      });
      await loadBatches();
      await scanQuiet();
    } catch (err) {
      toast(err.message || String(err), 'err', '回撤失败');
    } finally {
      busy(false);
    }
  }
});

$('#btnRefreshBatches').addEventListener('click', loadBatches);

/* ------------------------------ 分类 ------------------------------ */
async function loadCategories() {
  const res = await API.listCategories();
  if (!res.ok) return;
  state.categories = res.categories;
  const box = $('#catList');
  if (!res.categories.length) {
    box.innerHTML = '<p class="hint" style="padding:8px 4px">还没有分类。执行「仅建立虚拟分类」或在此新建。</p>';
    return;
  }
  box.innerHTML = res.categories
    .map(
      (c) => `<div class="cat-item ${state.activeCategory === c.id ? 'active' : ''}" data-id="${c.id}">
        <span>${esc(c.path.join(' / '))}</span><span class="count">${c.count}</span>
      </div>`
    )
    .join('');
  if (state.activeCategory) await loadMembers(state.activeCategory);
}

$('#catList').addEventListener('click', (e) => {
  const item = e.target.closest('.cat-item');
  if (!item) return;
  state.activeCategory = Number(item.dataset.id);
  $$('#catList .cat-item').forEach((x) => x.classList.toggle('active', x === item));
  loadMembers(state.activeCategory);
});

async function loadMembers(id) {
  let res = null;
  try {
    res = await API.categoryMembers(id);
  } catch (_) {}
  if (!res || !res.ok) {
    const tb = $('#catMembers');
    if (tb) {
      tb.innerHTML = `<tr><td colspan="4"><div class="empty err" role="alert">
        <p>分类内容没能加载</p>
        <span>数据没有丢。<button class="btn tiny ghost" data-retry="1">重试</button></span></div></td></tr>`;
      const b = tb.querySelector('[data-retry]');
      if (b) b.addEventListener('click', () => { b.disabled = true; b.textContent = '重试中…'; loadMembers(id); }, { once: true });
    }
    return;
  }
  const cat = state.categories.find((c) => c.id === id);
  $('#catTitle').textContent = cat ? cat.path.join(' / ') : '分类';
  $('#catHint').textContent = `${res.members.length} 个文件 · ${bytes(res.members.reduce((s, m) => s + (m.size || 0), 0))}`;
  $('#btnSolidify').disabled = res.members.length === 0;
  $('#catEmpty').classList.toggle('hidden', res.members.length > 0);
  $('#catStats').textContent = res.members.length ? `固化将在目标目录下创建「${cat ? cat.path.join('/') : ''}」并移动文件` : '—';
  $('#catMembers').innerHTML = res.members
    .map(
      (m) => `<tr>
        <td><div class="file-cell">
          <span class="file-ico ${extClass(m.ext)}">${esc(iconLabel(m.ext))}</span>
          <div style="min-width:0">
            <div class="file-name" title="${esc(m.path)}">${esc(m.name)}</div>
            <div class="file-sub">${m.exists ? '' : '文件已不在原位置'} ${m.source_type === 'screenshot' ? '· 截图' : ''}</div>
          </div>
        </div></td>
        <td class="col-size num dim">${bytes(m.size)}</td>
        <td class="col-time num dim">${fmtTime(m.mtime)}</td>
        <td class="col-act">
          <button class="btn tiny ghost" data-act="open" data-path="${esc(m.path)}">打开</button>
          <button class="btn tiny ghost" data-act="rm" data-fid="${m.id}">移除</button>
        </td>
      </tr>`
    )
    .join('');
}

$('#catMembers').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  if (btn.dataset.act === 'open') return API.open(btn.dataset.path);
  if (btn.dataset.act === 'rm') {
    await API.removeMember({ categoryId: state.activeCategory, fileId: Number(btn.dataset.fid) });
    await loadMembers(state.activeCategory);
    await loadCategories();
  }
});

$('#btnNewCategory').addEventListener('click', () => {
  openModal({
    title: '新建分类',
    body: `<div class="field"><label>分类名称</label><input class="input" id="newCatName" placeholder="例如：合同 / 截图素材" /></div>
      <p class="hint">虚拟分类只是索引关系，不会在磁盘上创建文件夹。</p>`,
    footer: [
      { label: '取消', onClick: (close) => close() },
      {
        label: '创建',
        cls: 'primary',
        onClick: async (close) => {
          const name = $('#newCatName').value.trim();
          if (!name) return toast('分类名不能为空', 'warn');
          const res = await API.createCategory({ name });
          close();
          if (!res.ok) return toast(res.error, 'err');
          toast('分类已创建', 'ok');
          state.activeCategory = res.category.id;
          await loadCategories();
        },
      },
    ],
  });
  setTimeout(() => $('#newCatName') && $('#newCatName').focus(), 30);
});

$('#btnSolidify').addEventListener('click', async () => {
  const id = state.activeCategory;
  if (!id) return;
  const cat = state.categories.find((c) => c.id === id);
  const go = await new Promise((resolve) => {
    openModal({
      title: '固化分类到磁盘',
      body: `<p style="margin:0 0 8px;color:var(--text-2)">将在「${esc(state.config.rootDir)}」下创建 <b>${esc(cat ? cat.path.join('/') : '')}</b>，并把这 ${cat ? cat.count : 0} 个文件移进去。</p>
        <p class="hint" style="margin:0">固化会生成一个新的移动批次，可整体回撤；回撤后虚拟分类关系自动恢复。</p>`,
      footer: [
        { label: '取消', onClick: (close) => { close(); resolve(false); } },
        { label: '固化', cls: 'primary', onClick: (close) => { close(); resolve(true); } },
      ],
    });
  });
  if (!go) return;
  busy(true, '正在固化…');
  try {
    const res = await API.solidify({ categoryId: id, rootDir: state.config.rootDir });
    if (!res.ok) throw new Error(res.error);
    toast(res.message || `已固化 ${res.summary ? res.summary.done : 0} 个文件`, 'ok');
    await loadCategories();
    await loadBatches();
    await scanQuiet();
  } catch (e) {
    toast(e.message || String(e), 'err', '固化失败');
  } finally {
    busy(false);
  }
});

/* ------------------------------ 搜索 ------------------------------ */
let searchTimer = null;
let searchSeq = 0;
$('#searchInput').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  searchTimer = setTimeout(() => runSearch(q), 180);
});

async function runSearch(q) {
  const seq = ++searchSeq;
  if (!q) {
    $('#searchTook').textContent = '';
    $('#searchResults').innerHTML = `<div class="empty"><p>输入关键词开始搜索</p><span>支持中文双字与英文单词组合，OCR 文本与文件名同权重检索。</span></div>`;
    return;
  }
  $('#searchTook').textContent = '搜索中…';
  const res = await API.search(q, 120);
  // 连续输入时只认最后一次：慢的旧请求回来不许覆盖新结果
  if (seq !== searchSeq) return;
  if (!res.ok) return toast(res.error, 'err');
  $('#searchTook').textContent = `${res.results.length} 条 · ${res.tookMs} ms`;
  if (!res.results.length) {
    $('#searchResults').innerHTML = `<div class="empty"><p>没有找到匹配内容</p><span>截图需要先完成 OCR（保存后几秒内自动完成）。</span></div>`;
    return;
  }
  const hl = (text) => {
    let out = esc(text);
    q.split(/\s+/).filter(Boolean).forEach((t) => {
      const safe = esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(safe, 'gi'), (m) => `<mark>${m}</mark>`);
    });
    return out;
  };
  $('#searchResults').innerHTML = res.results
    .map((r) => {
      const isImg = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(String(r.ext).toLowerCase());
      const thumb = isImg
        ? `<img class="thumb" src="${toFileUrl(r.path)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'thumb',textContent:'无预览'}))" />`
        : `<div class="thumb">${esc(iconLabel(r.ext))}</div>`;
      return `<div class="result">
        ${thumb}
        <div class="result-main">
          <div class="result-title">
            <span class="name">${hl(r.name)}</span>
            ${r.source_type === 'screenshot' ? '<span class="badge brand">截图 OCR</span>' : ''}
            ${r.categories.length ? `<span class="badge">${esc(r.categories.join(' / '))}</span>` : ''}
          </div>
          <div class="result-meta">
            <span>${fmtTime(r.mtime)}</span><span>${bytes(r.size)}</span><span class="mono">${esc(r.path)}</span>
          </div>
          ${r.snippet ? `<div class="result-snippet">${hl(r.snippet)}</div>` : ''}
        </div>
        <div class="result-actions">
          <button class="btn tiny ghost" data-act="open" data-path="${esc(r.path)}">打开</button>
          <button class="btn tiny ghost" data-act="reveal" data-path="${esc(r.path)}">定位</button>
          ${r.source_type === 'screenshot' ? `<button class="btn tiny ghost" data-act="edit" data-ref="${esc(r.source_ref)}">编辑</button>` : ''}
        </div>
      </div>`;
    })
    .join('');
}

$('#searchResults').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  if (btn.dataset.act === 'open') API.open(btn.dataset.path);
  if (btn.dataset.act === 'reveal') API.reveal(btn.dataset.path);
  if (btn.dataset.act === 'edit') {
    const id = String(btn.dataset.ref || '').split('/').pop();
    if (id) API.shotOpenEditor(id);
  }
});

/* ------------------------------ 截图 ------------------------------ */
async function loadShots() {
  // 兼容旧调用点：截图页已经和「历史」合并，刷新历史就是刷新截图页
  return loadHistory();
}

function showCaptureError(message, retry) {
  const m = openModal({
    title: '截图没有成功',
    width: '520px',
    body: `<p class="hint" style="margin:0 0 10px;line-height:1.7">${esc(message || '抓屏失败')}</p>
      <div class="onboard-list">
        <div class="onboard-line"><span>先试一次</span><span class="dim">关闭 HDR / 独显直连后重试</span></div>
        <div class="onboard-line"><span>还是不行</span><span class="dim">运行自检，确认抓屏链路和热键</span></div>
      </div>`,
  });
  m.modal.insertAdjacentHTML('beforeend', `<div class="modal-foot">
    <button class="btn ghost" id="capErrDiag">运行自检</button>
    <button class="btn ghost" id="capErrCopy">复制诊断信息</button>
    <button class="btn ghost" data-err-close>关闭</button>
    <button class="btn primary" id="capErrRetry">重试</button>
  </div>`);
  m.modal.querySelector('[data-err-close]').addEventListener('click', m.close);
  $('#capErrRetry', m.modal).addEventListener('click', () => { m.close(); setTimeout(retry, 120); });
  $('#capErrDiag', m.modal).addEventListener('click', () => {
    m.close();
    switchView('settings');
    setTimeout(() => { const b = $('#btnDiag'); if (b) b.click(); }, 120);
  });
  $('#capErrCopy', m.modal).addEventListener('click', async () => {
    try {
      const r = await API.diag();
      await API.writeText(JSON.stringify(r, null, 2));
      toast('诊断信息已复制', 'ok');
    } catch (e) {
      toast('复制失败：' + ((e && e.message) || e), 'err');
    }
  });
}

$('#capRegion').addEventListener('click', async () => {
  const res = await API.shotRegion();
  if (!res.ok) {
    if (res.error === 'CANCELLED') return;
    if (res.error === 'CAPTURE_IN_PROGRESS' || res.error === 'SCROLL_IN_PROGRESS') return toast('已有截图进行中', 'warn');
    showCaptureError(res.error, () => $('#capRegion').click());
  }
});
$('#capFull').addEventListener('click', async () => {
  const res = await API.shotFullscreen();
  if (!res.ok) {
    if (res.error === 'CANCELLED') return;
    if (res.error === 'CAPTURE_IN_PROGRESS' || res.error === 'SCROLL_IN_PROGRESS') return toast('已有截图进行中', 'warn');
    return showCaptureError(res.error, () => $('#capFull').click());
  }
  toast('整屏截图已打开编辑器', 'ok');
  setTimeout(loadShots, 800);
});
$('#capWindow').addEventListener('click', async () => {
  busy(true, '正在枚举窗口…');
  try {
    const res = await API.shotWindows();
    busy(false);
    if (!res.ok) throw new Error(res.error);
    if (!res.windows.length) return toast('没有可捕获的窗口', 'warn');
    const picker = openModal({
      title: '选择要捕获的窗口',
      width: '880px',
      body: `<div class="win-list">${res.windows
        .map(
          (w) => `<button class="win-item" data-id="${esc(w.id)}">
            ${w.thumb ? `<img src="${w.thumb}" alt="" />` : '<div class="win-item" style="height:90px"></div>'}
            <span title="${esc(w.name)}">${esc(w.name)}</span>
          </button>`
        )
        .join('')}</div>`,
      footer: [{ label: '取消', onClick: (close) => close() }],
    });
    picker.modal.addEventListener('click', async (ev) => {
      const item = ev.target.closest('.win-item');
      if (!item) return;
      const id = item.dataset.id;
      picker.close();
      const r = await API.shotCaptureWindow(id);
      if (!r.ok) return toast(r.error, 'err');
      toast('窗口截图已打开编辑器', 'ok');
      setTimeout(loadShots, 800);
    });
  } catch (e) {
    busy(false);
    toast(e.message || String(e), 'err', '枚举窗口失败');
  }
});

/* ------------------------------ 历史 ------------------------------ */
let shotSelectMode = false;
const shotPicked = new Set();

if ($('#historySearch')) {
  let shotSearchTimer = 0;
  $('#historySearch').addEventListener('input', () => {
    clearTimeout(shotSearchTimer);
    shotSearchTimer = setTimeout(loadHistory, 200);
  });
}

function setShotSelectMode(on) {
  shotSelectMode = !!on;
  if (!shotSelectMode) shotPicked.clear();
  $('#btnShotSelect').classList.toggle('primary', shotSelectMode);
  $('#btnShotSelect').textContent = shotSelectMode ? '退出批量' : '批量管理';
  $('#btnShotDelete').classList.toggle('hidden', !shotSelectMode);
  $('#btnShotClear').classList.toggle('hidden', !shotSelectMode);
  $('#btnShotAll').classList.toggle('hidden', !shotSelectMode);
  $('#btnShotAll').textContent = '全选';
  loadHistory();
}

async function loadHistory() {
  const source = $('#historyFilter').value || undefined;
  const query = ($('#historySearch') && $('#historySearch').value.trim()) || undefined;
  let res = null;
  try {
    res = await API.shotList({ limit: 200, source, query });
  } catch (_) {}
  if (!res || !res.ok) return paintListError($('#historyList'), '截图历史', loadHistory);
  state.shots = res.shots || [];
  const box = $('#historyList');
  if (!res.shots.length) {
    stopHistoryPoll();
    box.innerHTML = query
      ? `<div class="empty"><p>没有匹配「${esc(query)}」的截图</p><span>搜索的是截图里 OCR 识别到的文字；刚截的图可能要等识别完成。</span></div>`
      : '<div class="empty"><p>还没有截图</p><span>按 Alt + A 或点上方「区域截图」；截完会自动出现在这里，可回看、编辑、钉图。</span></div>';
    return;
  }
  box.innerHTML = res.shots
    .map(
      (s) => `<div class="tl-item${shotPicked.has(s.id) ? ' picked' : ''}" data-row="${esc(s.id)}">
        ${shotSelectMode ? `<label class="tl-pick"><input type="checkbox" data-pick="${esc(s.id)}" ${shotPicked.has(s.id) ? 'checked' : ''} /></label>` : ''}
        <div class="tl-time">${fmtClock(s.created_at)}<br /><span style="font-size:10px">${new Date(s.created_at).toLocaleDateString()}</span></div>
        <div class="tl-body">
          <img class="tl-thumb" src="${toFileUrl(s.thumb || s.original)}" alt="" loading="lazy" />
          <div class="tl-main">
            <div class="tl-title">
              <span class="mono">${esc(s.id)}</span>
              <span class="badge">${{ region: '区域', fullscreen: '整屏', window: '窗口', scroll: '滚动' }[s.source] || s.source}</span>
              <span class="badge ${s.ocr_status === 'done' ? 'ok' : ''}">${
                { done: '已识别', pending: '识别中', failed: '识别失败', skipped: '未索引' }[s.ocr_status] || s.ocr_status
              }</span>
              ${s.width ? `<span class="dim">${s.width}×${s.height}</span>` : ''}
            </div>
            <div class="shot-meta">${fmtTime(s.created_at)} · ${s.ocr_status === 'skipped' ? '未建文字索引' : s.ocr_ms ? 'OCR ' + s.ocr_ms + ' ms' : s.ocr_status === 'failed' ? 'OCR 未成功' : 'OCR 待完成'}</div>
          </div>
          <div class="tl-actions">
            <button class="btn tiny ghost" data-act="edit" data-id="${esc(s.id)}">编辑</button>
            <button class="btn tiny ghost" data-act="pin" data-id="${esc(s.id)}">钉图</button>
            <button class="btn tiny ghost" data-act="ocr" data-id="${esc(s.id)}">重新识别</button>
            <button class="btn tiny ghost" data-act="reveal" data-id="${esc(s.id)}">定位</button>
            <button class="btn tiny ghost" data-act="remove" data-id="${esc(s.id)}">删除</button>
          </div>
        </div>
      </div>`
    )
    .join('');
  scheduleHistoryPoll();
}

/* 有截图还在 OCR 时自动轮询刷新状态，不用切视图 */
let historyPollTimer = 0;
function stopHistoryPoll() {
  if (historyPollTimer) { clearTimeout(historyPollTimer); historyPollTimer = 0; }
}
function scheduleHistoryPoll() {
  stopHistoryPoll();
  const pending = (state.shots || []).some((s) => s.ocr_status === 'pending');
  if (!pending) return;
  historyPollTimer = setTimeout(() => {
    historyPollTimer = 0;
    if (state.view === 'shots' && !shotSelectMode) loadHistory();
  }, 1500);
}

$('#historyFilter').addEventListener('change', loadHistory);
$('#btnShotSelect').addEventListener('click', () => setShotSelectMode(!shotSelectMode));
async function refreshCtxState() {
  try {
    const r = await API.ctxMenuStatus();
    const el = $('#ctxState');
    if (!el) return;
    if (!r || !r.ok || !r.supported) {
      el.textContent = '当前系统不支持（仅 Windows）';
      return;
    }
    el.textContent = r.installed === r.total
      ? `已安装 ${r.installed}/${r.total} 项`
      : r.installed > 0
        ? `部分安装 ${r.installed}/${r.total} 项，建议点「安装（重新写入）」`
        : '未安装';
  } catch (_) {}
}
$('#btnCtxInstall').addEventListener('click', async () => {
  const r = await API.ctxMenuInstall(true);
  if (r && r.ok) toast(`已写入右键菜单 ${r.count || ''} 项，桌面空白处右键试试`, 'ok', 5000);
  else toast((r && r.error) || '安装失败', 'danger', 6000);
  refreshCtxState();
});
$('#btnCtxExport').addEventListener('click', async () => {
  const r = await API.ctxMenuExport();
  toast(r && r.ok ? '已导出到桌面：DeskFlow-右键菜单.reg（双击导入）' : (r && r.error) || '导出失败', r && r.ok ? 'ok' : 'danger', 6000);
});
$('#btnCtxRemove').addEventListener('click', async () => {
  const r = await API.ctxMenuInstall(false);
  toast(r && r.ok ? '已从右键菜单移除' : (r && r.error) || '移除失败', r && r.ok ? 'ok' : 'danger');
  refreshCtxState();
});
$('#historyList').addEventListener('change', (e) => {
  const cb = e.target.closest('[data-pick]');
  if (!cb) return;
  const id = cb.dataset.pick;
  if (cb.checked) shotPicked.add(id);
  else shotPicked.delete(id);
  const row = cb.closest('.tl-item');
  if (row) row.classList.toggle('picked', cb.checked);
});
$('#btnShotAll').addEventListener('click', () => {
  const all = state.shots || [];
  const allPicked = all.length > 0 && all.every((s) => shotPicked.has(s.id));
  shotPicked.clear();
  if (!allPicked) all.forEach((s) => shotPicked.add(s.id));
  $('#btnShotAll').textContent = allPicked ? '全选' : '取消全选';
  loadHistory();
});
$('#btnShotDelete').addEventListener('click', async () => {
  if (!shotPicked.size) return toast('先勾选要删除的截图', 'warn');
  const n = shotPicked.size;
  const go = await confirmDestructive({
    title: '删除选中的截图？',
    body: `<p style="margin:0">将删除 <b class="num">${n}</b> 张截图，同时删除磁盘上的原图与缩略图，<b>无法恢复</b>。</p>`,
    confirmLabel: '删除',
  });
  if (!go) return;
  const r = await API.shotRemoveMany([...shotPicked]);
  shotPicked.clear();
  toast(r && r.ok ? `已删除 ${r.removed || n} 张（含磁盘文件）` : '删除失败', r && r.ok ? 'ok' : 'danger');
  loadHistory();
});
$('#btnShotClear').addEventListener('click', async () => {
  const go = await confirmDestructive({
    title: '清空截图历史？',
    body: '<p style="margin:0">会删除历史里全部截图及其磁盘文件，<b>无法恢复</b>。</p>'
      + '<p style="margin:8px 0 0">已经保存到其他文件夹、或贴在桌面上的图片不会被动。</p>',
    confirmLabel: '清空历史',
  });
  if (!go) return;
  const r = await API.shotClearAll();
  toast(r && r.ok ? `已清空 ${r.removed || 0} 张历史截图` : '清空失败', r && r.ok ? 'ok' : 'danger');
  shotPicked.clear();
  loadHistory();
});
$('#historyList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) {
    const thumb = e.target.closest('.tl-thumb');
    const row = thumb && thumb.closest('.tl-item');
    if (row && !shotSelectMode) return API.shotOpenEditor(row.dataset.row);
    return;
  }
  const id = btn.dataset.id;
  const shot = state.shots.find((s) => s.id === id);
  if (btn.dataset.act === 'edit') return API.shotOpenEditor(id);
  if (btn.dataset.act === 'pin') return API.shotPin({ id, width: shot ? shot.width : 420, height: shot ? shot.height : 260 });
  if (btn.dataset.act === 'reveal') return API.reveal(shot ? shot.original : '');
  if (btn.dataset.act === 'ocr') {
    toast('正在重新识别…', 'info');
    const res = await API.shotOcr(id);
    if (res.ok && res.ocr.ok) toast(`识别完成：${(res.ocr.text || '').slice(0, 30)}…`, 'ok');
    else toast((res.ocr && (res.ocr.detail || res.ocr.error)) || '识别失败', 'err');
    loadHistory();
    return;
  }
  if (btn.dataset.act === 'remove') {
    openModal({
      title: '删除截图',
      body: '<p style="margin:0;color:var(--text-2)">将同时删除磁盘上的截图目录（原图、图层、OCR 文本）。此操作不可撤销。</p>',
      footer: [
        { label: '取消', onClick: (close) => close() },
        {
          label: '删除',
          cls: 'danger',
          onClick: async (close) => {
            close();
            await API.shotRemove({ id, deleteFiles: true });
            toast('已删除', 'ok');
            loadHistory();
            loadShots();
          },
        },
      ],
    });
  }
});

/* ------------------------------ 设置 ------------------------------ */
let APPVER = '';
function appVer() { return 'v' + (APPVER || '1.8.0'); }

async function loadSettings() {
  const info = await API.info();
  if (!info.ok) return;
  if (info.version) APPVER = info.version;
  state.stats = info.stats;
  $('#dataDir').textContent = info.paths.appData;
  $('#journalDir').textContent = info.paths.journals;
  const hk = (info.config.hotkeys && info.config.hotkeys.capture) || info.config.hotkey || 'Alt+A';
  if ($('#hotkeyText')) $('#hotkeyText').textContent = prettyAccel(hk);
  const ver = appVer();
  if ($('#sbVersion')) $('#sbVersion').textContent = ver;
  if ($('#updateVersion')) $('#updateVersion').textContent = 'v' + info.version;
  paintUpdate(info.update || {});
  $$('#clipWatchSeg .seg-item').forEach((b) => b.classList.toggle('active', (info.config.clipWatch !== false) === (b.dataset.watch === 'on')));
  if ($('#settingsClipRetention')) $('#settingsClipRetention').value = String(info.config.clipRetentionDays || 7);
  $$('#updateCheckSeg .seg-item').forEach((b) => b.classList.toggle('active', (info.config.checkUpdates !== false) === (b.dataset.check === 'on')));
  renderStats();
}

function paintUpdate(u) {
  const st = $('#updateState');
  const btn = $('#btnDownloadUpdate');
  const notes = $('#updateNotes');
  if (!st) return;
  const info = u && u.info;
  if (u && u.checking) {
    st.textContent = '正在检查…';
    st.classList.remove('warn', 'danger');
  } else if (u && u.downloading) {
    st.textContent = `正在下载 ${u.progress || 0}%`;
    st.classList.remove('danger');
    st.classList.add('warn');
  } else if (info && info.latest) {
    st.textContent = `发现 v${info.version}`;
    st.classList.remove('danger');
    st.classList.add('warn');
  } else if (info && info.ok) {
    st.textContent = `已是最新 · v${info.current}`;
    st.classList.remove('warn', 'danger');
  } else if (u && u.error === 'NO_RELEASE') {
    st.textContent = '更新源暂无正式发布，当前为手动更新版本';
    st.classList.remove('warn', 'danger');
  } else if (u && u.error === 'RATE_LIMIT') {
    st.textContent = 'GitHub 接口暂时限流，请稍后再试';
    st.classList.remove('danger');
    st.classList.add('warn');
  } else if (u && u.error) {
    st.textContent = `检查失败：${u.error}`;
    st.classList.remove('warn');
    st.classList.add('danger');
  } else {
    st.textContent = '尚未检查';
  }
  if (btn) btn.classList.toggle('hidden', !(info && info.latest && info.asset));
  if (btn && u && u.downloading) {
    btn.disabled = true;
    btn.textContent = `下载中 ${u.progress || 0}%`;
  } else if (btn) {
    btn.disabled = false;
    btn.textContent = '下载并安装';
  }
  if (notes) {
    if (info && info.notes) {
      notes.textContent = info.notes;
      notes.classList.remove('hidden');
    } else {
      notes.classList.add('hidden');
    }
  }
}

async function checkUpdates(manual = false) {
  const btn = $('#btnCheckUpdate');
  if (btn) btn.disabled = true;
  paintUpdate({ checking: true });
  try {
    const r = await API.updateCheck(!!manual);
    paintUpdate(r || {});
    if (manual) {
      if (r && r.ok && r.info && r.info.latest) toast(`发现新版本 ${r.info.version}`, 'ok');
      else if (r && r.ok) toast('当前已是最新版本', 'ok');
      else if (r && r.error === 'RATE_LIMIT') toast('GitHub 接口暂时限流，请稍后再试', 'warn');
      else toast((r && r.error === 'NO_RELEASE') ? '更新源还没有正式 Release，当前只能手动安装' : (r && r.error) || '检查失败', 'warn');
    }
    return r;
  } catch (e) {
    if (manual) toast((e && e.message) || String(e), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderStats() {
  const s = state.stats || {};
  const grid = $('#settingsStats');
  if (grid) {
    grid.innerHTML = `
    <div><b>${s.files || 0}</b><span>已索引文件</span></div>
    <div><b>${s.ocrIndexed || 0}</b><span>含 OCR 文本</span></div>
    <div><b>${s.shots || 0}</b><span>截图</span></div>
    <div><b>${s.batches || 0}</b><span>执行批次</span></div>`;
  }
  if ($('#sbStats')) $('#sbStats').textContent = `已索引 ${s.files || 0} · 截图 ${s.shots || 0}`;
}

$('#btnCheckUpdate').addEventListener('click', () => checkUpdates(true));
$('#btnDownloadUpdate').addEventListener('click', async () => {
  busy(true, '正在下载安装包…');
  try {
    const r = await API.updateDownload();
    if (!r || !r.ok) toast((r && r.error) || '下载失败', 'err', 6000);
    else toast('安装程序已打开，按提示完成升级', 'ok', 6000);
  } finally {
    busy(false);
    const info = await API.info();
    if (info.ok) paintUpdate(info.update || {});
  }
});
$('#clipWatchSeg').addEventListener('click', async (e) => {
  const b = e.target.closest('.seg-item');
  if (!b) return;
  const on = b.dataset.watch === 'on';
  await API.setConfig({ clipWatch: on });
  state.config.clipWatch = on;
  $$('#clipWatchSeg .seg-item').forEach((x) => x.classList.toggle('active', x === b));
  toast(on ? '已开启剪贴板记录' : '已关闭剪贴板记录', 'ok');
});
$('#settingsClipRetention').addEventListener('change', async (e) => {
  const r = await API.clipRetention(Number(e.target.value));
  if (r && r.ok) toast(`剪贴板记录只保留 ${r.days} 天`, 'ok');
});
$('#updateCheckSeg').addEventListener('click', async (e) => {
  const b = e.target.closest('.seg-item');
  if (!b) return;
  const on = b.dataset.check === 'on';
  await API.setConfig({ checkUpdates: on });
  state.config.checkUpdates = on;
  $$('#updateCheckSeg .seg-item').forEach((x) => x.classList.toggle('active', x === b));
  toast(on ? '启动时会检查更新' : '已关闭启动检查更新', 'ok');
});
$('#btnOpenData').addEventListener('click', async () => {
  const info = await API.info();
  if (info.ok) API.open(info.paths.appData);
});
$('#btnOpenShots').addEventListener('click', async () => {
  const info = await API.info();
  if (info.ok) API.open(info.paths.shots);
});
async function openDir(kind, label) {
  const r = await API.openDir(kind).catch(() => null);
  if (!r || r.ok === false) toast(`打不开${label}：${(r && r.error) || '系统未返回原因'}`, 'err', 5000);
}
if ($('#btnOpenShotsDir')) $('#btnOpenShotsDir').addEventListener('click', () => openDir('shots', '截图目录'));
if ($('#btnOpenRecDir')) $('#btnOpenRecDir').addEventListener('click', () => openDir('recordings', '录制文件夹'));
if ($('#btnOpenStorage')) $('#btnOpenStorage').addEventListener('click', () => openDir('storage', '收纳目录'));
$('#btnFindDupes').addEventListener('click', async () => {
  busy(true, '正在比对内容哈希…');
  try {
    const res = await API.dupes({ root: state.config.rootDir, depth: 2 });
    if (!res.ok) throw new Error(res.error);
    const body = $('#dupesBody');
    if (!res.groups.length) {
      body.innerHTML = `<p class="hint">扫描 ${res.scanned} 个文件，没有发现内容重复的文件。</p>`;
    } else {
      body.innerHTML = res.groups
        .map(
          (g) => `<div class="dupe-group">
            <div class="dupe-head"><span>${g.files.length} 个相同文件 · 每个 ${bytes(g.size)}</span><span class="badge warn">可释放 ${bytes(g.wasted)}</span></div>
            ${g.files.map((f) => `<div class="dupe-path" title="${esc(f.path)}">${esc(f.path)}</div>`).join('')}
          </div>`
        )
        .join('');
    }
    toast(`检测完成：${res.groups.length} 组重复`, res.groups.length ? 'warn' : 'ok');
  } catch (e) {
    toast(e.message || String(e), 'err', '检测失败');
  } finally {
    busy(false);
  }
});

/* ------------------------------ 录屏 ------------------------------ */
function askConfirm(title, body, okLabel) {
  return new Promise((resolve) => {
    openModal({
      title,
      width: '440px',
      body: `<p class="hint" style="margin:0;line-height:1.7">${esc(body)}</p>`,
      footer: [
        { label: '取消', cls: 'ghost', onClick: (close) => { close(); resolve(false); } },
        { label: okLabel || '确定', cls: 'danger', onClick: (close) => { close(); resolve(true); } },
      ],
    });
  });
}

const rec = {
  mediaRecorder: null,
  stream: null,
  micStream: null,
  strip: null,
  id: null,
  startedAt: 0,
  mode: 'full',
  mime: '',
  width: 0,
  height: 0,
  clockTimer: null,
  cursor: null,
  clicks: [],
  paused: false,
  ms: 0,
};

function pickRecMime() {
  const candidates = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  if (typeof MediaRecorder === 'undefined') return '';
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch (_) {}
  }
  return '';
}

/* ---------------- 录屏里的鼠标样式 ----------------
   三种画法，都按输出宽度等比缩放，录制 4K 也不会糊：
   ring  细环（默认，最不挡内容）
   spot  光斑（大范围柔光，像聚光灯）
   arrow 真箭头（最还原系统指针，汇报视频更自然）
*/
function angleOf(cur) {
  return Number(cur && cur.angle) || 0;
}

function drawCursor(c2d, px, py, outW, angle) {
  const style = state.config.recCursorStyle || 'ring';
  const u = outW / 1000; // 统一缩放单位
  c2d.save();
  if (style === 'spot') {
    const r = Math.max(18, 70 * u);
    const g = c2d.createRadialGradient(px, py, 2, px, py, r);
    g.addColorStop(0, 'rgba(255,255,255,0.34)');
    g.addColorStop(0.55, 'rgba(255,255,255,0.12)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    c2d.fillStyle = g;
    c2d.beginPath();
    c2d.arc(px, py, r, 0, Math.PI * 2);
    c2d.fill();
    c2d.beginPath();
    c2d.arc(px, py, Math.max(3, 7 * u), 0, Math.PI * 2);
    c2d.fillStyle = 'rgba(255,255,255,0.95)';
    c2d.fill();
  } else if (style === 'arrow') {
    const k = Math.max(0.9, 1.9 * u);
    c2d.translate(px, py);
    c2d.scale(k, k);
    c2d.beginPath();
    c2d.moveTo(0, 0);
    c2d.lineTo(0, 15);
    c2d.lineTo(3.6, 11.4);
    c2d.lineTo(6.2, 17);
    c2d.lineTo(8.6, 15.9);
    c2d.lineTo(6.1, 10.4);
    c2d.lineTo(11, 10.2);
    c2d.closePath();
    c2d.fillStyle = 'rgba(255,255,255,0.96)';
    c2d.fill();
    c2d.lineWidth = 1.1;
    c2d.strokeStyle = 'rgba(12,16,24,0.85)';
    c2d.stroke();
  } else {
    const r = Math.max(8, 20 * u);
    c2d.beginPath();
    c2d.arc(px, py, r, 0, Math.PI * 2);
    c2d.fillStyle = 'rgba(255,255,255,0.10)';
    c2d.fill();
    c2d.beginPath();
    c2d.arc(px, py, r, 0, Math.PI * 2);
    c2d.strokeStyle = 'rgba(255,255,255,0.95)';
    c2d.lineWidth = Math.max(1.6, 2.4 * u);
    c2d.stroke();
    c2d.beginPath();
    c2d.arc(px, py, r + Math.max(2, 4 * u), 0, Math.PI * 2);
    c2d.strokeStyle = 'rgba(76,141,255,0.55)';
    c2d.lineWidth = Math.max(1.2, 1.6 * u);
    c2d.stroke();
    c2d.beginPath();
    c2d.arc(px, py, Math.max(2, 3.2 * u), 0, Math.PI * 2);
    c2d.fillStyle = 'rgba(255,255,255,0.92)';
    c2d.fill();
  }
  c2d.restore();
}

/**
 * 区域裁切 / 跟随取景 / 鼠标高亮：
 * 用 MediaStreamTrackProcessor 读原始帧 → 画进离屏 canvas（裁切 + 画高亮圈）→ canvas.captureStream 出视频轨。
 * 说明：不走 VideoTrackGenerator（Electron 45 里没有这个 API，之前按它写的裁切实际会静默退化为整屏）。
 */
/**
 * 区域录制：把整屏流裁成选区大小，再交给 MediaRecorder 编码。
 * 以前用的是 MediaStreamTrackProcessor + VideoFrame，Electron 45 里这个 API 不可用（或直接被裁掉），
 * 结果 cropTrack 返回 null，代码悄悄退回"整屏录制"——选区等于白框。这是错的。
 * 现在改成最稳的老办法：<video> 播放整屏流 + requestAnimationFrame 逐帧 drawImage 到 canvas，
 * 用 canvas.captureStream(fps) 出片。这套在 Electron / Chromium 里没有兼容性坑，也是 ShareX、OBS 那类
 * 工具的共同思路（先拿到整屏帧，再按选区裁，绝不"先录整屏、后期再裁"）。
 */
async function cropTrack(track, rect, opts) {
  const o = opts || {};
  const follow = !!o.follow;
  const highlight = !!o.highlight;
  const getCursor = typeof o.getCursor === 'function' ? o.getCursor : () => null;
  const fps = Number(state.config.recFps) || 30;

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  video.srcObject = new MediaStream([track]);
  document.body.appendChild(video);
  try {
    await video.play();
  } catch (_) {}

  // 等首帧：有的机器 getDisplayMedia 给流之后要几十到几百毫秒才有画面
  for (let i = 0; i < 120 && !video.videoWidth; i += 1) await new Promise((r) => setTimeout(r, 25));
  let vw = video.videoWidth;
  let vh = video.videoHeight;
  if (!vw || !vh) {
    video.srcObject = null;
    video.remove();
    return null;
  }

  const r = rect || { nx: 0, ny: 0, nw: 1, nh: 1 };
  const rx = r.nx * vw;
  const ry = r.ny * vh;
  const rw = Math.max(16, r.nw * vw);
  const rh = Math.max(16, r.nh * vh);

  // 跟随 / 高亮是逐帧重绘，4K 全屏时把最长边压到 2560：
  // 既给"推近"留出解析力余量，也避免编码器被 4K 30fps 拖死。
  let outW = Math.max(16, Math.round(rw)) & ~1;
  let outH = Math.max(16, Math.round(rh)) & ~1;
  const MAX_OUT = 2560;
  if (follow || highlight) {
    const k = Math.min(1, MAX_OUT / outW, MAX_OUT / outH);
    if (k < 1) {
      outW = Math.max(16, Math.round(outW * k)) & ~1;
      outH = Math.max(16, Math.round(outH * k)) & ~1;
    }
  }

  // 放大上限由"原图 / 输出"的解析力余量决定：1080p 屏最多 1.4×，4K 屏可到 1.7×+
  const headroom = rw / outW;
  const maxZoom = Math.min(1.8, Math.max(1.4, headroom * 1.15));
  const ZOOM_LEVELS = Array.from(new Set([maxZoom, 1.5, 1.25].map((z) => Math.round(z * 100) / 100)))
    .filter((z) => z <= maxZoom + 0.001)
    .sort((a, b) => b - a);

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  canvas.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(canvas);
  const c2d = canvas.getContext('2d', { alpha: false });
  if (!c2d || !canvas.captureStream) {
    video.srcObject = null;
    video.remove();
    canvas.remove();
    return null;
  }
  const stream = canvas.captureStream(fps);
  const outTrack = stream.getVideoTracks()[0];

  let stopped = false;
  let raf = 0;
  let zoom = 1;
  let zoomVel = 0;
  let zoomTarget = 1;
  let zoomLevel = 1;
  let zoomUntil = 0;
  let camX = rx + rw / 2;
  let camY = ry + rh / 2;
  let camVX = 0;
  let camVY = 0;
  let curSX = null;
  let curSY = null;
  let curVX = 0;
  let curVY = 0;
  let groupStart = 0;
  let groupLast = 0;
  let groupClicks = [];
  let groupCX = rx + rw / 2;
  let groupCY = ry + rh / 2;
  const startedAt = Date.now();
  let lastFrameAt = 0;
  const getClicks = typeof o.getClicks === 'function' ? o.getClicks : () => [];

  const boundsOf = (list) => {
    let x1 = Infinity;
    let y1 = Infinity;
    let x2 = -Infinity;
    let y2 = -Infinity;
    list.forEach((c) => {
      x1 = Math.min(x1, c.x);
      y1 = Math.min(y1, c.y);
      x2 = Math.max(x2, c.x);
      y2 = Math.max(y2, c.y);
    });
    return { w: x2 - x1, h: y2 - y1, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 };
  };

  // 一组点击能被完整框进画面时，选最深的那一档；框不下就退到浅一档
  const pickZoom = (bw, bh) => {
    for (const z of ZOOM_LEVELS) {
      if (bw <= (rw / z) * 0.84 && bh <= (rh / z) * 0.84) return z;
    }
    return ZOOM_LEVELS[ZOOM_LEVELS.length - 1] || 1;
  };

  const render = () => {
    if (stopped) return;
    raf = requestAnimationFrame(render);
    if (video.videoWidth && (video.videoWidth !== vw || video.videoHeight !== vh)) {
      vw = video.videoWidth;
      vh = video.videoHeight;
    }
    if (video.readyState < 2) return;
    try {
      const cur = getCursor(vw, vh);
      const clicks = getClicks(vw, vh) || [];
      const now = Date.now();
      const dt = lastFrameAt ? Math.min(0.05, Math.max(0.001, (now - lastFrameAt) / 1000)) : 0.016;
      lastFrameAt = now;

      // 光标路径平滑：录到的高亮圈和镜头都用平滑后的位置，避免 33ms 采样带来的细微抖动
      let drawCur = null;
      if (cur) {
        if (curSX === null || Math.abs(cur.x - curSX) > vw * 0.5 || Math.abs(cur.y - curSY) > vh * 0.5) {
          curSX = cur.x;
          curSY = cur.y;
          curVX = 0;
          curVY = 0;
        } else {
          const kK = 260;
          const kD = 30;
          curVX += (-kK * (curSX - cur.x) - kD * curVX) * dt;
          curVY += (-kK * (curSY - cur.y) - kD * curVY) * dt;
          curSX += curVX * dt;
          curSY += curVY * dt;
          if (Math.abs(curSX - cur.x) < 0.4 && Math.abs(curVX) < 1.5) { curSX = cur.x; curVX = 0; }
          if (Math.abs(curSY - cur.y) < 0.4 && Math.abs(curVY) < 1.5) { curSY = cur.y; curVY = 0; }
        }
        drawCur = { x: curSX, y: curSY, angle: cur.angle };
      }

      // 只认落在录制区域里的点击；开录前 2.5 秒保持全画幅（OpenScreen 的起手留白）
      const fresh = clicks.filter((c) => (
        now - c.t >= 0 && now - c.t < 120 &&
        c.x >= rx && c.x <= rx + rw && c.y >= ry && c.y <= ry + rh
      ));
      if (follow && now - startedAt > 2500 && fresh.length) {
        if (!groupStart || now - groupLast > 1400) {
          groupStart = now;
          groupClicks = [];
        }
        fresh.forEach((c) => {
          if (!groupClicks.some((g) => Math.abs(g.t - c.t) < 1 && g.x === c.x && g.y === c.y)) {
            groupClicks.push(c);
          }
        });
        if (groupClicks.length > 32) groupClicks = groupClicks.slice(-32);
        groupLast = now;
        const b = boundsOf(groupClicks);
        zoomLevel = pickZoom(b.w, b.h);
        groupCX = b.cx;
        groupCY = b.cy;
        zoomUntil = now + 900;
      }
      zoomTarget = follow && now < zoomUntil ? zoomLevel : 1;

      // 弹簧：比线性插值更像 Recordly/OpenScreen 的镜头，且与帧率无关
      const zK = 170;
      const zD = 24;
      zoomVel += (-zK * (zoom - zoomTarget) - zD * zoomVel) * dt;
      zoom += zoomVel * dt;
      if (Math.abs(zoom - zoomTarget) < 0.0015 && Math.abs(zoomVel) < 0.02) {
        zoom = zoomTarget;
        zoomVel = 0;
      }
      zoom = Math.max(1, Math.min(maxZoom * 1.02, zoom));

      const viewW = rw / zoom;
      const viewH = rh / zoom;

      // 推近后以点击簇为主、光标为辅，镜头既跟手又不会离开刚点的位置
      let tx = rx + rw / 2;
      let ty = ry + rh / 2;
      if (follow && zoom > 1.01 && drawCur) {
        // 以"点击簇"为锚、光标做少量牵引：点完立刻甩鼠标时，镜头不会被带离刚点的位置
        tx = groupCX * 0.72 + drawCur.x * 0.28;
        ty = groupCY * 0.72 + drawCur.y * 0.28;
      }
      const cK = 210;
      const cD = 30;
      camVX += (-cK * (camX - tx) - cD * camVX) * dt;
      camVY += (-cK * (camY - ty) - cD * camVY) * dt;
      camX += camVX * dt;
      camY += camVY * dt;

      const halfW = viewW / 2;
      const halfH = viewH / 2;
      camX = Math.max(rx + halfW, Math.min(rx + rw - halfW, camX));
      camY = Math.max(ry + halfH, Math.min(ry + rh - halfH, camY));

      let sx = camX - viewW / 2;
      let sy = camY - viewH / 2;
      sx = Math.max(rx, Math.min(rx + rw - viewW, sx));
      sy = Math.max(ry, Math.min(ry + rh - viewH, sy));

      c2d.imageSmoothingEnabled = true;
      c2d.imageSmoothingQuality = 'high';
      c2d.drawImage(video, sx, sy, viewW, viewH, 0, 0, outW, outH);

      const mapX = (px) => ((px - sx) * outW) / viewW;
      const mapY = (py) => ((py - sy) * outH) / viewH;

      clicks.forEach((c) => {
        const age = now - c.t;
        if (age < 0 || age > 620) return;
        const k = age / 620;
        const px = mapX(c.x);
        const py = mapY(c.y);
        if (px < -80 || py < -80 || px > outW + 80 || py > outH + 80) return;
        const base = Math.max(14, outW / 40);
        c2d.save();
        c2d.beginPath();
        c2d.arc(px, py, base * (0.5 + k * 1.6), 0, Math.PI * 2);
        c2d.strokeStyle = `rgba(255,255,255,${0.85 * (1 - k)})`;
        c2d.lineWidth = Math.max(2, outW / 400);
        c2d.stroke();
        c2d.beginPath();
        c2d.arc(px, py, base * (0.5 + k * 1.6) + 4, 0, Math.PI * 2);
        c2d.strokeStyle = `rgba(59,130,246,${0.5 * (1 - k)})`;
        c2d.stroke();
        c2d.restore();
      });

      if (highlight && cur) {
        // 高亮圈必须贴住真实光标（系统光标还在画面里），平滑只用于镜头
        const px = mapX(cur.x);
        const py = mapY(cur.y);
        if (px >= -80 && py >= -80 && px <= outW + 80 && py <= outH + 80) {
          drawCursor(c2d, px, py, outW, angleOf(cur));
        }
      }
    } catch (e) {
      console.log('CROP frame error', e && e.message);
    }
  };
  render();

  outTrack.contentHint = 'detail';
  return {
    track: outTrack,
    width: outW,
    height: outH,
    stop() {
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch (_) {}
      try {
        video.srcObject = null;
      } catch (_) {}
      video.remove();
      canvas.remove();
    },
  };
}

function stopAllTracks() {
  if (rec.strip) {
    try {
      rec.strip.stop();
    } catch (_) {}
  }
  [rec.stream, rec.micStream].forEach((st) => {
    if (st) st.getTracks().forEach((t) => t.stop());
  });
  rec.strip = null;
  rec.stream = null;
  rec.micStream = null;
}

async function startRecording(mode, presetRect, opts = {}) {
  if (rec.id) return toast('已经在录制中');
  let rect = presetRect || null;
  if (mode === 'region' && !presetRect) {
    const r = await API.overlayRegion();
    if (!r.ok) {
      const cancelled = r.cancelled || r.error === 'CANCELLED';
      if (cancelled) toast('已取消录制', 'info');
      else toast((r && r.error) || '无法打开选区', 'err');
      API.recAbort({ restore: opts.restore !== false });
      return;
    }
    rect = r.rect;
  }
  const res = await API.recCountdown({ mode, rect, restore: opts.restore !== false });
  if (!res || !res.ok) return toast((res && res.error) || '无法开始倒计时', 'err');
  toast('3 秒后开始录制，按 Esc 可取消', 'info', 2600);
}

async function beginRecording(mode, rect) {
  if (rec.id) return toast('已经在录制中');
  if (mode === 'region' && !rect) {
    toast('区域录制缺少选区，请重新框选', 'warn');
    API.recAbort();
    return;
  }
  const fps = Number(state.config.recFps) || 30;
  let displayStream;
  try {
    displayStream = await Promise.race([
      navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: fps },
        audio: !!state.config.recSysAudio,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('获取屏幕画面超时（4 秒）')), 4000)),
    ]);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    toast('无法开始录制：' + msg + '。若是被安全软件拦截，请在「设置 → 运行自检」里看捕获链路。', 'err', 6000);
    API.recAbort();
    return;
  }

  const srcTrack = displayStream.getVideoTracks()[0];
  const settings = srcTrack.getSettings ? srcTrack.getSettings() : {};
  let outTrack = srcTrack;
  const needFollow = !!state.config.recFollow;
  const needHighlight = !!state.config.recCursorHi;
  const cropRect = rect || (needFollow || needHighlight ? { nx: 0, ny: 0, nw: 1, nh: 1 } : null);
  let croppedW = 0;
  let croppedH = 0;
  const outW = rect ? Math.round(rect.nw * (settings.width || 0)) : settings.width || 0;
  const outH = rect ? Math.round(rect.nh * (settings.height || 0)) : settings.height || 0;
  if (cropRect) {
    const cropped = await cropTrack(srcTrack, cropRect, {
      follow: needFollow,
      highlight: needHighlight,
      width: outW,
      height: outH,
      getCursor: (w, h) => {
        const c = rec.cursor;
        if (!c || !c.dw) return null;
        const sc = w / c.dw;
        return { x: (c.x - c.dx) * sc, y: (c.y - c.dy) * sc };
      },
      getClicks: (w) => {
        const out = [];
        const now = Date.now();
        rec.clicks.forEach((c) => {
          if (now - c.t > 1500 || !c.dw) return;
          const sc = w / c.dw;
          out.push({ x: (c.x - c.dx) * sc, y: (c.y - c.dy) * sc, t: c.t });
        });
        return out;
      },
    });
    if (cropped) {
      rec.strip = cropped;
      outTrack = cropped.track;
      // 成片尺寸以裁切结果为准（视频真实分辨率可能和 getSettings 报的不一致）
      croppedW = cropped.width || 0;
      croppedH = cropped.height || 0;
    } else if (rect) {
      // 区域录制失败就明确失败，绝不"退化成整屏"糊弄过去（那正是之前录出全屏的原因）
      try { displayStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      toast('区域录制初始化失败：拿不到屏幕帧。请重试一次；仍失败请把「设置 → 运行自检」结果发我。', 'err', 7000);
      API.recAbort();
      return;
    }
  }

  const tracks = [outTrack];
  if (state.config.recMic) {
    try {
      rec.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      rec.micStream.getAudioTracks().forEach((t) => tracks.push(t));
    } catch (e) {
      toast('麦克风打开失败，将只录画面：' + (e.message || e), 'warn');
    }
  }
  displayStream.getAudioTracks().forEach((t) => tracks.push(t));

  const width = croppedW || outW;
  const height = croppedH || outH;

  const begin = await API.recBegin({ mode, width, height, fps });
  if (!begin.ok) {
    stopAllTracks();
    API.recAbort();
    return toast(begin.error, 'err');
  }

  rec.stream = displayStream;
  rec.id = begin.rec.id;
  rec.startedAt = Date.now();
  rec.clicks.length = 0;
  rec.mode = mode;
  rec.width = width;
  rec.height = height;
  rec.mime = pickRecMime();

  const outStream = new MediaStream(tracks);
  // 码率跟着输出尺寸走：1080p 8Mbps，2560 宽约 11Mbps，避免推近后细节被压糊
  const videoBitsPerSecond = Math.min(24_000_000, Math.max(8_000_000, Math.round(width * height * fps * 0.1)));
  const opts = { videoBitsPerSecond };
  if (rec.mime) opts.mimeType = rec.mime;
  try {
    rec.mediaRecorder = new MediaRecorder(outStream, opts);
  } catch (e) {
    API.recCancel();
    stopAllTracks();
    rec.id = null;
    API.recAbort();
    return toast('本机不支持 WebM 录制：' + (e.message || e), 'err');
  }

  /* 分片必须"排队等写完"：onstop 会和最后一个 dataavailable 抢跑，
     以前最后的 arrayBuffer + IPC 还没落地，主进程就把文件关了，尾部直接丢。 */
  rec.chunkQueue = [];
  rec.mediaRecorder.ondataavailable = (ev) => {
    if (!ev.data || !ev.data.size) return;
    const p = ev.data
      .arrayBuffer()
      .then((buf) => API.recChunk(buf))
      .catch(() => null);
    rec.chunkQueue.push(p);
  };
  rec.mediaRecorder.onstop = async () => {
    const ms = rec.ms || Math.max(0, Date.now() - rec.startedAt);
    try {
      await Promise.all(rec.chunkQueue || []);
      rec.chunkQueue = [];
      const r = await API.recEnd({ ms, width: rec.width, height: rec.height, mime: rec.mime || 'video/webm' });
      if (r && r.ok === false) toast('保存录制失败：' + (r.error || '未知错误'), 'danger');
    } catch (_) {}
    stopAllTracks();
    rec.id = null;
    rec.mediaRecorder = null;
    rec.paused = false;
    if (rec.clockTimer) clearInterval(rec.clockTimer);
    rec.clockTimer = null;
    $('#recBanner').classList.add('hide');
    loadRecordings();
  };

  rec.mediaRecorder.start(1000);
  rec.paused = false;
  rec.ms = 0;
  $('#recBanner').classList.remove('hide');
  $('#recBanner').classList.remove('paused');
  setRecPauseLabel(false);
  rec.clockTimer = setInterval(() => renderRecClock(rec.ms || 0), 500);
  renderRecClock(0);
  toast(mode === 'region' ? '区域录制已开始，窗口已隐藏' : '整屏录制已开始，窗口已隐藏', 'ok');
}

function renderRecClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  $('#recClock').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function setRecPauseLabel(paused) {
  const b = $('#recPauseBtn');
  if (b) b.textContent = paused ? '继续录制' : '暂停';
}

function finishRecording(cancel) {
  if (!rec.mediaRecorder) {
    if (cancel) API.recCancel();
    return;
  }
  if (cancel) {
    try {
      rec.mediaRecorder.onstop = null;
      rec.mediaRecorder.stop();
    } catch (_) {}
    API.recCancel();
    stopAllTracks();
    rec.id = null;
    rec.mediaRecorder = null;
    if (rec.clockTimer) clearInterval(rec.clockTimer);
    rec.clockTimer = null;
    $('#recBanner').classList.add('hide');
    return;
  }
  try {
    rec.mediaRecorder.stop();
  } catch (_) {}
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

async function loadRecordings() {
  const box = $('#recList');
  const res = await API.recList();
  if (!res.ok) return;
  const list = res.recordings || [];
  state.recItems = list;
  if (!list.length) {
    box.innerHTML = `<div class="empty"><p>还没有录制</p><span>点上面的整屏或区域录制开始，停止后自动保存到「视频 / DeskFlow」。</span></div>`;
    return;
  }
  box.innerHTML = list
    .map((r) => {
      const running = cmpRun.jobId && cmpRun.recId === r.id;
      const badge = r.broken
        ? '<span class="badge danger" title="录制没写完整，视频数据不完整，无法播放或压缩">文件损坏</span>'
        : r.derivedFrom
        ? `<span class="badge ok">压缩版${r.compress && r.compress.ratio > 0 ? ` · 省 ${Math.round(r.compress.ratio * 100)}%` : ''}</span>`
        : r.compressedTo
        ? '<span class="badge">已压缩</span>'
        : '';
      return `<div class="rec-card">
        ${r.exists && !r.broken ? `<video src="${toFileUrl(r.file)}" controls preload="metadata"></video>` : `<div class="rec-missing">${
          r.broken ? esc(r.brokenReason || '录制没写完整，无法播放') : '文件已不在原位置'
        }</div>`}
        <div class="rec-meta">
          <b class="mono">${esc(r.id)}</b>
          <span>${fmtDur(r.ms)} · ${bytes(r.bytes)} · ${r.width || '?'}×${r.height || '?'}${r.mode === 'region' ? ' · 区域' : ''} · ${
        r.mime === 'video/mp4' ? 'MP4' : 'WebM'
      } ${badge}</span>
          <span class="hint">${fmtTime(r.created_at)}</span>
        </div>
        <div class="rec-actions">
          <button class="btn small ghost" data-act="compress" data-id="${esc(r.id)}" ${running || r.broken ? 'disabled' : ''} title="${
        r.broken ? esc(r.brokenReason || '文件损坏，无法压缩') : ''
      }">${running ? '压缩中…' : '压缩成 MP4'}</button>
          <button class="btn small ghost" data-act="reveal" data-id="${esc(r.id)}">打开位置</button>
          <button class="btn small ghost" data-act="remove" data-id="${esc(r.id)}">删除</button>
        </div>
      </div>`;
    })
    .join('');
}

/* ------------------------------ 视频压缩 ------------------------------
   1.15.0：录制产物（WebM）在条目上直接压成 MP4。压缩在主进程跑，弹窗只是遥控器，
   关掉弹窗任务也会继续，结束时用 toast 提示并刷新列表。 */
const CMP_LABEL = { high: '高画质', std: '标准', small: '小体积', custom: '自定义' };
const cmpRun = { jobId: '', recId: '', item: null, sel: null, modal: null, body: null, foot: null, plan: null, timer: null };

function cmpTitle(sel) {
  const s = sel || {};
  if (s.preset !== 'custom') return CMP_LABEL[s.preset] || '标准';
  const h = Number(s.custom && s.custom.maxHeight) || 0;
  return `自定义 · ${h ? h + 'p' : '原尺寸'}`;
}

function cmpEta(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return s + ' 秒';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function closeCmpModal() {
  if (!cmpRun.modal) return;
  const x = cmpRun.modal.querySelector('[data-close]');
  if (x) x.click();
  cmpRun.modal = null;
  cmpRun.body = null;
  cmpRun.foot = null;
}

function cmpFoot(btns) {
  if (!cmpRun.foot) return;
  cmpRun.foot.innerHTML = '';
  btns.forEach((b) => {
    const el = document.createElement('button');
    el.className = 'btn ' + (b.cls || 'ghost');
    el.textContent = b.label;
    if (b.disabled) el.disabled = true;
    el.addEventListener('click', () => b.onClick && b.onClick());
    cmpRun.foot.appendChild(el);
  });
}

function showNoFfmpeg(caps) {
  openModal({
    title: '压缩组件不可用',
    width: '480px',
    body: `<p style="margin:0;line-height:1.7">视频压缩需要用内置的 ffmpeg 重新编码，这台机器上没有找到它。</p>
      <p class="hint" style="line-height:1.7">请安装完整版 DeskFlow（安装包里自带该组件）。开发环境可以把 <code>ffmpeg.exe</code> 放到 <code>assets/ffmpeg/</code>，或设置环境变量 <code>DESKFLOW_FFMPEG</code> 指向它。</p>
      <p class="hint">已查找：${esc((caps && caps.searched && caps.searched.join('  ·  ')) || '—')}</p>`,
    footer: [{ label: '知道了', cls: 'primary', onClick: (close) => close() }],
  });
}

function showBadRecording(res) {
  openModal({
    title: '这段录制已损坏',
    width: '480px',
    body: `<p style="margin:0;line-height:1.7">${esc((res && res.error) || '视频数据不完整，读不出画面')}。</p>
      <p class="hint" style="line-height:1.7">${esc(
        (res && res.detail) ||
          '常见原因是录制途中程序被关闭、磁盘写满，或文件被其他软件改过。修复不了，只能重新录一次。'
      )}</p>
      <p class="hint">新版本会在录制结束时自动校验并尽量修复，不再让坏文件走到压缩这一步。</p>`,
    footer: [
      { label: '关闭', cls: 'ghost', onClick: (close) => close() },
      {
        label: '重新录一次',
        cls: 'primary',
        onClick: (close) => {
          close();
          switchView('record');
        },
      },
    ],
  });
}

async function openCompressModal(item) {
  if (!item) return;
  const caps = await API.recCompressCaps();
  if (!caps.ok) {
    toast('读取压缩组件失败', 'err');
    return;
  }
  if (!caps.available) {
    showNoFfmpeg(caps);
    return;
  }
  cmpRun.item = item;
  const active = cmpRun.jobId && cmpRun.recId === item.id;
  if (!active) cmpRun.sel = { preset: 'std', custom: { maxHeight: 720, crf: 26, fpsCap: 0 } };
  cmpRun.plan = null;
  const m = openModal({
    title: '压缩视频',
    width: '520px',
    body: '<div id="cmpBody"></div>',
    footer: [{ label: '关闭', cls: 'ghost', onClick: (close) => close() }],
  });
  cmpRun.modal = m.modal;
  cmpRun.body = m.modal.querySelector('.modal-body');
  cmpRun.foot = m.modal.querySelector('.modal-foot');
  if (cmpRun.jobId && cmpRun.recId === item.id) renderCmpRunning();
  else renderCmpSetup();
}

async function refreshCmpEstimate() {
  if (!cmpRun.item || !$('#cmpEstimate')) return;
  const res = await API.recCompressPlan({ id: cmpRun.item.id, preset: cmpRun.sel.preset, custom: cmpRun.sel.custom });
  if (!res.ok || !$('#cmpEstimate')) return;
  cmpRun.plan = res;
  $('#cmpEstimate').textContent = bytes(res.estimateBytes);
  $('#cmpSave').textContent = `省 ${Math.round(res.estimateRatio * 100)}%`;
  $('#cmpTarget').textContent = res.target.width
    ? `MP4 · ${res.target.width}×${res.target.height}`
    : `MP4 · ${res.source.width || '?'}×${res.source.height || '?'}`;
}

function renderCmpSetup() {
  const item = cmpRun.item;
  if (!item || !cmpRun.body) return;
  const sel = cmpRun.sel;
  const busy = !!cmpRun.jobId;
  const presets = [
    { key: 'high', label: '高画质' },
    { key: 'std', label: '标准' },
    { key: 'small', label: '小体积' },
    { key: 'custom', label: '自定义' },
  ];
  cmpRun.body.innerHTML = `
    <div class="cmp-src">
      <b class="mono">${esc(item.id)}</b>
      <span>${fmtDur(item.ms)} · ${bytes(item.bytes)} · ${item.width || '?'}×${item.height || '?'} · ${
    item.mime === 'video/mp4' ? 'MP4' : 'WebM'
  }</span>
    </div>
    <div class="cmp-block">
      <div class="cmp-title">压缩档位</div>
      <div class="seg cmp-seg" id="cmpPreset">
        ${presets
          .map((p) => `<button class="seg-item ${sel.preset === p.key ? 'active' : ''}" data-preset="${p.key}">${p.label}</button>`)
          .join('')}
      </div>
      <p class="hint" id="cmpHint"></p>
    </div>
    <div class="cmp-custom ${sel.preset === 'custom' ? '' : 'hide'}" id="cmpCustom">
      <div class="cmp-row"><span>分辨率上限</span>
        <select id="cmpHeight" class="input small">
          ${[
            [0, '保持原尺寸'],
            [1080, '1080p'],
            [720, '720p'],
            [540, '540p'],
            [480, '480p'],
            [360, '360p'],
          ]
            .map(([v, t]) => `<option value="${v}" ${Number(sel.custom.maxHeight) === v ? 'selected' : ''}>${t}</option>`)
            .join('')}
        </select>
        <em></em>
      </div>
      <div class="cmp-row"><span>帧率上限</span>
        <select id="cmpFps" class="input small">
          <option value="0" ${Number(sel.custom.fpsCap) === 0 ? 'selected' : ''}>保持原帧率</option>
          <option value="30" ${Number(sel.custom.fpsCap) === 30 ? 'selected' : ''}>30 fps</option>
          <option value="15" ${Number(sel.custom.fpsCap) === 15 ? 'selected' : ''}>15 fps</option>
        </select>
        <em></em>
      </div>
      <div class="cmp-row"><span>画质</span>
        <input type="range" id="cmpCrf" min="18" max="32" step="1" value="${Number(sel.custom.crf)}" />
        <em id="cmpCrfVal">${Number(sel.custom.crf)}</em>
      </div>
    </div>
    <div class="cmp-est">
      <div><span>输出</span><b id="cmpTarget">—</b></div>
      <div><span>预计体积</span><b id="cmpEstimate">—</b></div>
      <div><span>体积变化</span><b id="cmpSave" class="cmp-save">—</b></div>
    </div>
    <label class="check"><input type="checkbox" id="cmpDelete" /> 压缩完成后删除原视频</label>
    ${busy ? '<p class="hint">已有一个压缩任务在跑，等它结束再开始新的。</p>' : ''}
  `;

  const hint = $('#cmpHint');
  const paintHint = () => {
    const map = {
      high: '保持原尺寸（超过 1080p 会降到 1080p），几乎看不出画质损失。',
      std: '最高 720p，体积通常降到三分之一，演示、分享都够清晰。',
      small: '最高 480p，优先省空间，适合发微信、塞进邮件。',
      custom: '自己定分辨率上限和画质，数值越小体积越小、细节越少。',
    };
    if (hint) hint.textContent = map[sel.preset] || '';
  };
  paintHint();

  $$('#cmpPreset .seg-item').forEach((b) =>
    b.addEventListener('click', () => {
      sel.preset = b.dataset.preset;
      $$('#cmpPreset .seg-item').forEach((x) => x.classList.toggle('active', x === b));
      $('#cmpCustom').classList.toggle('hide', sel.preset !== 'custom');
      paintHint();
      refreshCmpEstimate();
    })
  );
  const height = $('#cmpHeight');
  if (height) height.addEventListener('change', () => { sel.custom.maxHeight = Number(height.value); refreshCmpEstimate(); });
  const fps = $('#cmpFps');
  if (fps) fps.addEventListener('change', () => { sel.custom.fpsCap = Number(fps.value); refreshCmpEstimate(); });
  const crf = $('#cmpCrf');
  if (crf) {
    crf.addEventListener('input', () => {
      sel.custom.crf = Number(crf.value);
      $('#cmpCrfVal').textContent = crf.value;
      clearTimeout(cmpRun.timer);
      cmpRun.timer = setTimeout(refreshCmpEstimate, 220);
    });
  }

  cmpFoot([
    { label: '取消', cls: 'ghost', onClick: () => closeCmpModal() },
    { label: '开始压缩', cls: 'primary', disabled: busy, onClick: () => startCompress() },
  ]);
  refreshCmpEstimate();
}

async function startCompress() {
  if (!cmpRun.item) return;
  const del = $('#cmpDelete');
  const res = await API.recCompressStart({
    id: cmpRun.item.id,
    preset: cmpRun.sel.preset,
    custom: cmpRun.sel.custom,
    deleteOriginal: !!(del && del.checked),
  });
  if (!res.ok) {
    if (res.code === 'no-ffmpeg') showNoFfmpeg(res);
    else if (res.code === 'bad-input') showBadRecording(res);
    else toast(res.error || '压缩启动失败', 'err');
    return;
  }
  cmpRun.jobId = res.jobId;
  cmpRun.recId = cmpRun.item.id;
  if (cmpRun.body) renderCmpRunning();
  if (state.view === 'record') loadRecordings();
}

function renderCmpRunning() {
  if (!cmpRun.body) return;
  cmpRun.body.innerHTML = `
    <div class="cmp-run-head">
      <b>正在压缩</b>
      <span class="hint">${esc(cmpTitle(cmpRun.sel))} · MP4 / H.264</span>
    </div>
    <div class="cmp-bar"><i id="cmpBar" style="width:0%"></i></div>
    <div class="cmp-nums"><b id="cmpPct">0%</b><span id="cmpMeta">正在分析画面…</span></div>
    <p class="hint">压缩在主进程后台进行，可以先关掉这个窗口去做别的；完成后会提示并加入「最近录制」。</p>
  `;
  cmpFoot([
    { label: '后台运行', cls: 'ghost', onClick: () => closeCmpModal() },
    { label: '取消压缩', cls: 'danger', onClick: () => API.recCompressCancel({ jobId: cmpRun.jobId }) },
  ]);
}

function renderCmpDone(ev) {
  if (!cmpRun.body) return;
  const rec = ev.recording || {};
  const before = Number(ev.source && ev.source.bytes) || 0;
  const after = Number(rec.bytes) || 0;
  const bigger = after >= before;
  const delta = Math.abs(before - after);
  const pct = bigger
    ? `+${Math.round((after / Math.max(1, before) - 1) * 100)}%`
    : `省 ${Math.round((ev.ratio || 0) * 100)}%`;
  cmpRun.body.innerHTML = `
    <div class="cmp-run-head">
      <b>${bigger ? '压缩完成，但体积变大了' : '压缩完成'}</b>
      <span class="hint">${esc(cmpTitle(cmpRun.sel))} · MP4</span>
    </div>
    <div class="cmp-diff">
      <div><span>原始</span><b>${bytes(before)}</b></div>
      <div><span>压缩后</span><b>${bytes(after)}</b></div>
      <div><span>${bigger ? '增加' : '省下'}</span><b class="${bigger ? '' : 'cmp-save'}">${bytes(delta)} · ${pct}</b></div>
    </div>
    <p class="hint">${
      bigger
        ? '这段画面本身已经很省，换「小体积」档或再降一档分辨率会更小。'
        : '已加入「最近录制」，MP4（H.264）在 Windows 播放器、微信、PPT 里都能直接播。'
    }${ev.removedOriginal ? ' 原视频已按选择删除。' : ''}</p>
  `;
  cmpFoot([
    { label: '打开位置', cls: 'ghost', onClick: () => API.recReveal({ id: rec.id }) },
    { label: '完成', cls: 'primary', onClick: () => closeCmpModal() },
  ]);
}

function renderCmpError(ev) {
  if (!cmpRun.body) return;
  cmpRun.body.innerHTML = `
    <div class="cmp-run-head"><b>压缩失败</b><span class="hint">${esc(ev.message || '未知错误')}</span></div>
    <p class="hint">${esc(ev.detail || '可以先重试一次；如果一直失败，换「小体积」档试试，或检查磁盘剩余空间。')}</p>
  `;
  cmpFoot([
    { label: '关闭', cls: 'ghost', onClick: () => closeCmpModal() },
    { label: '重试', cls: 'primary', onClick: () => renderCmpSetup() },
  ]);
}

function onCmpEvent(ev) {
  if (!ev || !ev.jobId) return;
  if (ev.type === 'progress') {
    const bar = $('#cmpBar');
    const pct = $('#cmpPct');
    const meta = $('#cmpMeta');
    if (bar) bar.style.width = Math.max(1, Math.min(100, ev.percent)) + '%';
    if (pct) pct.textContent = Math.round(ev.percent) + '%';
    if (meta) {
      const parts = [];
      if (ev.speed > 0) parts.push(ev.speed.toFixed(1).replace(/\.0$/, '') + '× 速度');
      if (ev.projectedBytes) parts.push('预计 ' + bytes(ev.projectedBytes));
      if (ev.etaMs > 1000) parts.push('剩余 ' + cmpEta(ev.etaMs));
      parts.push('已用 ' + fmtDur(ev.elapsedMs));
      meta.textContent = parts.join(' · ');
    }
    return;
  }
  if (ev.jobId !== cmpRun.jobId) return;
  if (ev.type === 'done') {
    cmpRun.jobId = '';
    renderCmpDone(ev);
    if (state.view === 'record') loadRecordings();
    const rec = ev.recording || {};
    toast(`压缩完成：${bytes(ev.source && ev.source.bytes)} → ${bytes(rec.bytes)}`, 'ok', '视频压缩');
  } else if (ev.type === 'error') {
    cmpRun.jobId = '';
    renderCmpError(ev);
    if (state.view === 'record') loadRecordings();
    toast(ev.message || '压缩失败', 'err', '视频压缩');
  } else if (ev.type === 'cancel') {
    cmpRun.jobId = '';
    toast('已取消压缩', 'info');
    if (cmpRun.body) renderCmpSetup();
    if (state.view === 'record') loadRecordings();
  }
}

if ($('#recFull')) {
  $('#recFull').addEventListener('click', () => startRecording('full'));
  $('#recRegion').addEventListener('click', () => startRecording('region'));
  $('#recPauseBtn').addEventListener('click', () => API.recPauseToggle());
  $('#recStopBtn').addEventListener('click', () => finishRecording(false));
  $$('#recFpsSeg .seg-item').forEach((b) =>
    b.addEventListener('click', async () => {
      $$('#recFpsSeg .seg-item').forEach((x) => x.classList.toggle('active', x === b));
      state.config.recFps = Number(b.dataset.fps);
      await API.setConfig({ recFps: Number(b.dataset.fps) });
    })
  );
  $('#recMic').addEventListener('change', async (e) => {
    state.config.recMic = e.target.checked;
    await API.setConfig({ recMic: e.target.checked });
  });
  $('#recSysAudio').addEventListener('change', async (e) => {
    state.config.recSysAudio = e.target.checked;
    await API.setConfig({ recSysAudio: e.target.checked });
  });
  if ($('#recFollow')) {
    $('#recFollow').addEventListener('change', async (e) => {
      state.config.recFollow = e.target.checked;
      await API.setConfig({ recFollow: e.target.checked });
      toast(e.target.checked ? '区域录制将跟随鼠标移动取景' : '区域录制固定取景', 'info');
    });
  }
  if ($('#recCursorSeg')) {
    $$('#recCursorSeg .seg-item').forEach((b) =>
      b.addEventListener('click', async () => {
        $$('#recCursorSeg .seg-item').forEach((x) => x.classList.toggle('active', x === b));
        state.config.recCursorStyle = b.dataset.cursor;
        await API.setConfig({ recCursorStyle: b.dataset.cursor });
        toast('鼠标样式：' + b.textContent, 'ok');
      })
    );
  }
  if ($('#recCursorHi')) {
    $('#recCursorHi').addEventListener('change', async (e) => {
      state.config.recCursorHi = e.target.checked;
      await API.setConfig({ recCursorHi: e.target.checked });
    });
  }
  $('#recList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'compress') {
      const item = (state.recItems || []).find((r) => r.id === btn.dataset.id);
      if (item) openCompressModal(item);
      return;
    }
    if (btn.dataset.act === 'reveal') API.recReveal({ id: btn.dataset.id });
    if (btn.dataset.act === 'remove') {
      const ok = await askConfirm('删除录制文件？', '文件会从磁盘删除，不能恢复。', '删除');
      if (!ok) return;
      await API.recRemove({ id: btn.dataset.id });
      loadRecordings();
    }
  });
}

/* ------------------------------ 运行自检 ------------------------------ */
function diagRow(label, ok, detail) {
  return `<div class="diag-row"><span class="diag-flag ${ok === true ? 'ok' : ok === false ? 'danger' : ''}">${
    ok === true ? '正常' : ok === false ? '异常' : '—'
  }</span><b>${esc(label)}</b><span class="mono">${esc(detail || '')}</span></div>`;
}

async function runDiag() {
  const box = $('#diagBody');
  box.innerHTML = '<p class="hint">正在检查…</p>';
  const res = await API.diag();
  if (!res.ok) {
    box.innerHTML = `<p class="hint">自检失败：${esc(res.error)}</p>`;
    return;
  }
  const d = res;
  const screenOk = Array.isArray(d.screenSources) && d.screenSources.length > 0 && d.screenSources.some((s) => !s.empty);
  const ocrOk = d.ocr && d.ocr.ok;
  const rows = [
    diagRow('运行方式', null, (d.packaged ? '已安装版本' : '开发运行') + ' · v' + d.appVersion + ' · ' + d.platform + '/' + d.arch),
    diagRow(
      '抓屏分辨率',
      d.capture && d.capture.fullRes !== undefined ? !!d.capture.fullRes : null,
      d.capture && d.capture.got
        ? `抓到的画面 ${d.capture.got.width}×${d.capture.got.height} · 屏幕物理 ${d.capture.want.width}×${d.capture.want.height}（${d.capture.display.w}×${d.capture.display.h} @${d.capture.display.scale}x）`
        : (d.capture && d.capture.error) || '未知'
    ),
    diagRow('屏幕捕获源', screenOk, `${(d.screenSources || []).length} 个源 / ${(d.screens || []).length} 块显示器`),
    diagRow('窗口捕获源', typeof d.windowSources === 'number' ? d.windowSources > 0 : null, `${d.windowSources == null ? '未知' : d.windowSources} 个可捕获窗口`),
    diagRow('热键注册', (d.hotkeys || []).every((h) => h.registered), (d.hotkeys || []).map((h) => `${h.accel}${h.registered ? '✓' : '✗'}`).join('  ')),
    diagRow('本地 OCR', ocrOk, ocrOk ? `引擎 ${d.ocr.activeTag || '默认'} · 可用语言 ${(d.ocr.engines || []).length} 个 · ${d.ocr.ms}ms` : (d.ocr && (d.ocr.detail || d.ocr.error)) || '不可用'),
    diagRow(
      '视频压缩组件',
      d.compress ? !!d.compress.available : null,
      d.compress
        ? d.compress.available
          ? `ffmpeg ${d.compress.version} · ${d.compress.bin}`
          : '未找到 ffmpeg，压缩功能不可用'
        : '未知'
    ),
    diagRow(
      '启动耗时',
      d.boot && d.boot.firstPaint ? (d.boot.firstPaint < 4000 ? true : null) : null,
      d.boot
        ? `首帧 ${d.boot.firstPaint || '—'}ms · 页面加载完 ${d.boot.didFinishLoad || '—'}ms · 窗口创建 ${d.boot['window+tray'] || '—'}ms`
        : '无记录（本次是旧版本启动）'
    ),
    diagRow('录制目录可写', d.writable[d.paths.recordings] === true, d.paths.recordings),
    diagRow('数据目录可写', d.writable[d.paths.appData] === true, d.paths.appData),
  ];
  box.innerHTML = rows.join('') + `<p class="hint" style="margin-top:8px">Electron ${esc(d.versions.electron)} · Chromium ${esc(d.versions.chrome)} · Node ${esc(d.versions.node)}</p>`;
}

if ($('#btnDiag')) $('#btnDiag').addEventListener('click', runDiag);

/* ------------------------------ 初始化 ------------------------------ */
function bindBehaviorSettings() {
  const after = $$('#shotAfterSeg .seg-item');
  const close = $$('#closeSeg .seg-item');
  if (!after.length) return;
  after.forEach((b) =>
    b.addEventListener('click', async () => {
      after.forEach((x) => x.classList.toggle('active', x === b));
      state.config.shotAfterAction = b.dataset.after;
      await API.setConfig({ shotAfterAction: b.dataset.after });
      toast(b.dataset.after === 'editor' ? '截图后将直接打开编辑器' : '截图后复制到剪贴板并保存', 'ok');
    })
  );
  close.forEach((b) =>
    b.addEventListener('click', async () => {
      close.forEach((x) => x.classList.toggle('active', x === b));
      state.config.closeToTray = b.dataset.close === 'tray';
      await API.setConfig({ closeToTray: state.config.closeToTray });
      toast(state.config.closeToTray ? '关闭主窗口后仍在托盘运行' : '关闭主窗口即退出', 'ok');
    })
  );
}

/* ---------------- 快捷键自定义 ---------------- */
const HK_DEFAULT = { capture: 'Alt+A', pin: 'Alt+W', stopRec: 'Alt+R' };

function accelFromEvent(e) {
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  const k = e.key;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(k)) return null;
  if (!mods.length) return { error: '至少要带 Ctrl / Alt / Shift 中的一个' };
  let key = null;
  if (/^[a-zA-Z]$/.test(k)) key = k.toUpperCase();
  else if (/^[0-9]$/.test(k)) key = k;
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(k)) key = k;
  else if (k === 'Escape') return { cancel: true };
  const named = {
    ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    '-': '-', '=': '=', ',': ',', '.': '.', '/': '/', ';': ';', "'": "'", '[': '[', ']': ']', '\\': '\\', '`': '`',
    Backspace: 'Backspace', Tab: 'Tab', Enter: 'Return', Delete: 'Delete', Home: 'Home', End: 'End',
    PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert',
  };
  if (!key) key = named[k] || null;
  if (!key) return { error: '这个键不支持，换个字母 / 数字 / F 键' };
  return { accel: mods.concat(key).join('+') };
}

const prettyAccel = (a) => String(a || '').replace(/Control/g, 'Ctrl').replace(/Super/g, 'Win');
let PIN_KEY = 'Alt+W';

/**
 * 快捷键显示只认一份数据：主进程 hotkeys:get 回来的 status。
 * status[k] = { requested（用户设的）, accel（真正生效的）, ok, fallback, blocked }
 * 以前状态栏读实际键位、设置页读 config、托盘写死，降级后三处不一致。
 */
function paintHotkeyLabels(status) {
  const st = status || {};
  state.hotkeyStatus = st;
  $$('kbd.hk, kbd.hk-inline').forEach((n) => {
    const it = st[n.dataset.hk];
    if (!it) return;
    n.textContent = prettyAccel(it.accel || it.requested);
    n.dataset.requested = prettyAccel(it.requested || '');
    n.title = it.fallback
      ? `原键位 ${prettyAccel(it.requested)} 被占用，实际使用 ${prettyAccel(it.accel)}`
      : it.ok
        ? '点一下改键'
        : '这个组合注册失败，请换一个';
  });
  const cap = st.capture || {};
  const label = prettyAccel(cap.accel || cap.requested || '');
  const hkText = $('#hotkeyText');
  if (hkText) {
    hkText.textContent = cap.fallback ? `${prettyAccel(cap.requested)} → ${label}（已降级）` : label;
    hkText.classList.toggle('warn', !!cap.fallback);
    hkText.classList.toggle('bad', !!cap.blocked || cap.ok === false);
  }
  if (cap.fallback && !window.__hkNoticeShown) {
    window.__hkNoticeShown = true;
    toast(`截图快捷键 ${prettyAccel(cap.requested)} 被占用，已改用 ${label}`, 'warn', 7000);
  }
  PIN_KEY = prettyAccel((st.pin && st.pin.accel) || 'Alt+W');
  const recKey = $('#recStopKey');
  if (recKey) recKey.textContent = prettyAccel((st.stopRec && st.stopRec.accel) || 'Alt+R');
  const sb = $('#sbHotkey');
  if (sb) {
    sb.dataset.state = cap.blocked ? 'blocked' : cap.fallback ? 'fallback' : 'ok';
    sb.textContent = cap.blocked ? '截图热键未生效' : cap.fallback ? `截图键降级为 ${label}` : `截图 ${label}`;
  }
}

async function bindHotkeySettings() {
  const nodes = $$('kbd.hk');
  if (!nodes.length) return;
  let status = {};
  const paintStatus = (st) => {
    nodes.forEach((n) => {
      const k = n.dataset.hk;
      const it = (st || {})[k];
      n.classList.toggle('bad', !!(it && !it.ok));
      n.classList.toggle('warn', !!(it && it.ok && it.fallback));
      const hint = !it ? '点一下改键' : !it.ok ? '整条候选链都被占用，请换一个组合' : it.fallback ? `原键位 ${prettyAccel(it.requested)} 被占用，已临时改用 ${prettyAccel(it.accel)}` : '点一下改键';
      n.title = hint;
      const row = n.closest('.hk-row');
      if (row) {
        const dot = row.querySelector('.hk-state');
        if (dot) {
          dot.dataset.state = !it ? 'unknown' : !it.ok ? 'blocked' : it.fallback ? 'fallback' : 'ok';
          dot.textContent = !it ? '未注册' : !it.ok ? '被占用' : it.fallback ? '降级生效' : '已生效';
        }
      }
    });
  };
  try {
    // 打开设置时强制重注册一次：别的软件可能在上次注册之后抢走了某个键
    const r = await API.getHotkeys(true);
    if (r && r.ok) {
      status = r.status || {};
      nodes.forEach((n) => {
        const k = n.dataset.hk;
        const it = status[k];
        if (!it) n.textContent = prettyAccel((r.hotkeys || {})[k] || HK_DEFAULT[k]);
      });
      paintHotkeyLabels(status);
      paintStatus(status);
    }
  } catch (_) {}

  nodes.forEach((node) => {
    node.addEventListener('click', () => {
      if (node.classList.contains('capturing')) return;
      const key = node.dataset.hk;
      const before = node.textContent;
      node.classList.add('capturing');
      node.textContent = '按下组合键…';

      const finish = () => {
        node.classList.remove('capturing');
        node.removeEventListener('keydown', onKey, true);
        window.removeEventListener('blur', onBlur, true);
      };
      const onBlur = () => {
        finish();
        node.textContent = before;
      };
      const onKey = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const res = accelFromEvent(e);
        if (!res) return;
        if (res.cancel) {
          finish();
          node.textContent = before;
          return;
        }
        if (res.error) {
          toast(res.error, 'warn');
          return;
        }
        finish();
        const out = await API.setHotkeys({ [key]: res.accel });
        if (out && out.ok) {
          const st = out.status || {};
          try { node.blur(); } catch (_) {}
          paintHotkeyLabels(st);
          paintStatus(st);
          toast(out.warning || '已改为 ' + prettyAccel(res.accel), out.warning ? 'warn' : 'ok');
        } else {
          node.textContent = before;
          toast((out && out.error) || '改键失败', 'danger');
        }
      };
      node.addEventListener('keydown', onKey, true);
      window.addEventListener('blur', onBlur, true);
      node.focus();
    });
  });

  const reset = $('#btnHkReset');
  if (reset) {
    reset.addEventListener('click', async () => {
      const out = await API.setHotkeys(HK_DEFAULT);
      if (out && out.ok) {
        nodes.forEach((n) => n.classList.remove('danger'));
        paintHotkeyLabels(out.status || {});
        toast('已恢复默认快捷键', 'ok');
      } else {
        toast((out && out.error) || '恢复失败', 'danger');
      }
    });
  }
}

async function bindAutoLaunch() {
  const seg = $('#autoLaunchSeg');
  const state = $('#autoLaunchState');
  if (!seg) return;
  const paint = (r) => {
    const on = !!(r && r.enabled);
    seg.querySelectorAll('.seg-item').forEach((b) => b.classList.toggle('active', (b.dataset.auto === 'on') === on));
    if (!state) return;
    if (r && r.supported === false) {
      state.textContent = r.error || '当前系统不支持（仅 Windows 安装版可用）';
      state.dataset.state = 'off';
    } else {
      state.textContent = on
        ? '已写入系统登录项：下次开机静默进入托盘'
        : r && r.error
          ? '未写入：系统未确认，可按提示手动开启'
          : '未开启：只能手动启动';
      state.dataset.state = on ? 'on' : 'off';
    }
  };
  try {
    paint(await API.autoLaunch());
  } catch (_) {}
  seg.querySelectorAll('.seg-item').forEach((b) =>
    b.addEventListener('click', async () => {
      const want = b.dataset.auto === 'on';
      const r = await API.autoLaunch(want);
      // 只认主进程回读到的真实状态：不能拿"想设成什么"去画界面，
      // 否则会出现"文案说已写入、toast 说没成功"的自相矛盾
      const truth = r && typeof r.openAtLogin === 'boolean' ? r.openAtLogin : !!(r && r.ok && want);
      paint({ enabled: truth, supported: r && r.supported, error: r && r.error });
      if (r && r.ok) toast(want ? '已加入开机启动，登录后静默在托盘' : '已取消开机启动', 'ok');
      else toast((r && r.error) || '设置失败', 'danger');
    })
  );
}

function bindNav() {
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
}

let lastActiveRefresh = 0;
async function refreshStats() {
  try {
    const info = await API.info();
    if (info && info.ok) { state.stats = info.stats || {}; renderStats(); }
  } catch (_) {}
}
/** 窗口重新获得焦点（比如刚截完图从托盘唤回）时，刷新当前页的列表与统计 */
function refreshActiveView() {
  const now = Date.now();
  if (now - lastActiveRefresh < 400) return;
  lastActiveRefresh = now;
  if (state.view === 'shots') loadHistory();
  else if (state.view === 'record') loadRecordings();
  else if (state.view === 'desktop') loadBoards();
  refreshStats();
}

/** 首帧就绪就通知主进程：主进程据此才 show 窗口，Windows 不会把"还没画完"的窗口标成未响应 */
function signalFirstPaint() {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      try {
        if (API.rendererReady) API.rendererReady();
      } catch (_) {}
    });
  });
}

async function init() {
  bindNav();
  bindCommandPalette();
  bindBoardEvents();
  bindBehaviorSettings();
  // 先让骨架画出来（上面三个都是纯前端绑定，几十毫秒），再去做要等 IPC 的事情
  signalFirstPaint();
  await bindAutoLaunch();
  await bindHotkeySettings();
  const info = await API.info();
  if (info.ok) {
    state.config = info.config || {};
    state.stats = info.stats || {};
    state.paths = info.paths || {};
    if (state.paths.storage && $('#deskSub')) {
      $('#deskSub').textContent = `把桌面文件收进「${state.paths.storage}\\类型」真实文件夹，每个文件夹再映射成一个格子摆在桌面上。每一步都可撤销。`;
    }
    state.e2e = !!info.e2e;
    if (info.version) {
      APPVER = info.version;
      if ($('#sbVersion')) {
        $('#sbVersion').textContent = 'v' + info.version + (info.versions && info.versions.electron ? ' · Electron ' + info.versions.electron : '');
      }
    }
    applyTheme();
    // 重启后仍能撤销上次整理：按钮不能因为没整理过就消失
    if (state.config.lastOrganizeBatch) {
      const ub = $('#btnUndoOrganize');
      if (ub) ub.classList.remove('hidden');
    }
    $('#rootPath').textContent = state.config.rootDir || '（未选择）';
    $$('#shotAfterSeg .seg-item').forEach((b) => b.classList.toggle('active', (state.config.shotAfterAction || 'done') === b.dataset.after));
    $$('#closeSeg .seg-item').forEach((b) => b.classList.toggle('active', (state.config.closeToTray !== false) === (b.dataset.close === 'tray')));
    if ($('#recMic')) $('#recMic').checked = !!state.config.recMic;
    if ($('#recSysAudio')) $('#recSysAudio').checked = !!state.config.recSysAudio;
    if ($('#recFollow')) $('#recFollow').checked = !!state.config.recFollow;
    if ($('#recCursorHi')) $('#recCursorHi').checked = state.config.recCursorHi !== false;
    if ($('#recCursorSeg')) {
      const st = state.config.recCursorStyle || 'ring';
      $$('#recCursorSeg .seg-item').forEach((b) => b.classList.toggle('active', b.dataset.cursor === st));
    }
    $$('#recFpsSeg .seg-item').forEach((b) => b.classList.toggle('active', Number(b.dataset.fps) === (Number(state.config.recFps) || 30)));
    state.rules = Array.isArray(state.config.rules) && state.config.rules.length ? state.config.rules : (await API.rulesDefaults()).rules;
    renderStats();
    if ($('#sbVersion')) $('#sbVersion').textContent = appVer() + (info.versions && info.versions.electron ? ' · Electron ' + info.versions.electron : '');
    // 不要用 config 里的"请求值"覆盖：降级时它会和状态栏的真实键位打架
    const hkInfo = await API.getHotkeys().catch(() => null);
    if (hkInfo && hkInfo.ok) paintHotkeyLabels(hkInfo.status || {});
  }
  renderRules();
  // 首屏之后再做"看一眼就够"的工作：批次列表要读 journal 目录、桌面格子要扫文件夹，
  // 这些曾经和窗口显示抢同一个渲染帧，表现为"装完第一次打开就未响应"。
  setTimeout(() => {
    renderPreview();
    loadBatches().catch(() => {});
    if (document.querySelector('#view-desktop.active')) loadBoards().catch(() => {});
  }, 80);

  API.on('organizer:progress', (p) => {
    if (p && p.total) setBusyText(`处理中 ${p.current} / ${p.total}…`);
  });
  API.on('update:state', (u) => paintUpdate(u || {}));
  API.on('toast', (p) => {
    if (!p) return;
    toast(p.msg, p.type || 'ok');
    if (state.view === 'shots') { loadShots(); refreshStats(); }
    if (state.view === 'record') loadRecordings();
  });
  // 截图/录屏时主窗口是隐藏的，回来后列表和状态栏统计要自动反映刚才产生的内容
  window.addEventListener('focus', refreshActiveView);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshActiveView(); });
  API.on('rec:startRequest', async (p) => {
    try {
      await beginRecording((p && p.mode) || 'full', (p && p.rect) || null);
    } catch (e) {
      toast('无法直接开始录制，请在「录屏」页点按钮：' + (e.message || e), 'warn');
      API.recAbort();
      switchView('record');
    }
  });
  API.on('rec:selectRegion', async (p) => {
    try {
      await startRecording('region', null, { restore: !(p && p.restore === false) });
    } catch (e) {
      toast('无法打开区域选择：' + (e.message || e), 'err');
      API.recAbort();
    }
  });
  API.on('rec:tick', (p) => {
    if (!p) return;
    rec.ms = Number(p.ms) || 0;
    rec.paused = !!p.paused;
    if (rec.paused) $('#recClock').textContent = '已暂停';
    else renderRecClock(rec.ms);
  });
  API.on('rec:pauseRequest', (p) => {
    const next = !!(p && p.paused);
    setRecPauseLabel(next);
    if (!rec.mediaRecorder) return;
    try {
      if (next && rec.mediaRecorder.state === 'recording') rec.mediaRecorder.pause();
      if (!next && rec.mediaRecorder.state === 'paused') rec.mediaRecorder.resume();
    } catch (_) {}
    rec.paused = next;
    $('#recBanner').classList.toggle('paused', next);
    $('#recClock').textContent = next ? '已暂停' : fmtDur(rec.ms);
    toast(next ? '录制已暂停' : '继续录制', 'info', 2200);
  });
  API.on('rec:cursor', (p) => {
    rec.cursor = p;
  });
  API.on('rec:click', (p) => {
    if (!p) return;
    const now = Date.now();
    rec.clicks.push({ x: p.x, y: p.y, dx: p.dx, dy: p.dy, dw: p.dw, dh: p.dh, button: p.button, t: p.t || now });
    // 只保留 1.5s 内的点击，避免长录制时数组无限膨胀
    while (rec.clicks.length && now - rec.clicks[0].t > 1500) rec.clicks.shift();
  });
  API.on('rec:stop', (p) => {
    if (p && Number(p.ms)) rec.ms = Number(p.ms);
    finishRecording(false);
  });
  API.on('rec:cancel', () => finishRecording(true));
  API.on('rec:finished', (p) => {
    $('#recBanner').classList.add('hide');
    if (p && p.rec) {
      toast(`录制已保存：${fmtDur(p.rec.ms)} · ${bytes(p.rec.bytes)}`, 'ok');
      if (state.view === 'record') loadRecordings();
    }
  });
  API.on('rec:compress', onCmpEvent);
  setTimeout(maybeShowOnboarding, 500);
  API.on('pin:through', (on) => {
    if (on) toast(`钉图已开启鼠标穿透（${PIN_KEY} 取消）`, 'info');
    else toast('钉图已恢复可交互', 'info');
  });
}


/* ---------------------------- 备忘提醒 ---------------------------- */
let remItems = [];

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Date → <input type="datetime-local"> 需要的本地时间串 */
function toLocalInput(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + 'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function remDayLabel(ts) {
  const now = new Date();
  const d = new Date(ts);
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day1 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day1 - day0) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === 2) return '后天';
  if (diff === -1) return '昨天';
  return d.getMonth() + 1 + '月' + d.getDate() + '日';
}

function remClock(ts) {
  const d = new Date(ts);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function setRemWhen(ts) {
  const el = $('#remWhen');
  if (el) el.value = toLocalInput(ts);
}

function quickRemTime(kind) {
  const now = Date.now();
  if (kind === 'tonight') {
    const d = new Date();
    d.setHours(20, 0, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (kind === 'tomorrow') {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.getTime();
  }
  return now + (Number(kind) || 10) * 60000;
}

async function loadReminders() {
  const box = $('#remList');
  if (!box) return;
  let res = null;
  try {
    res = await API.remList();
  } catch (_) {}
  if (!res || !res.ok) {
    // 失败不能画成"还没有提醒"：用户会以为自己的提醒丢了
    remItems = [];
    if ($('#remPending')) $('#remPending').textContent = '';
    paintListError(box, '提醒', loadReminders);
    return;
  }
  remItems = res.items || [];
  const pending = remItems.filter((r) => !r.done).length;
  if ($('#remPending')) $('#remPending').textContent = pending ? pending + ' 条待提醒' : '暂无待提醒';
  renderReminders();
}

function renderReminders() {
  const box = $('#remList');
  if (!box) return;
  const live = remItems.filter((r) => !r.done);
  const done = remItems.filter((r) => r.done);
  if (!live.length && !done.length) {
    box.innerHTML = '<div class="empty"><p>还没有提醒</p><span>上面写一句话、选个时间，到点会在右下角弹出来。</span></div>';
    return;
  }
  const now = Date.now();
  const row = (r) => {
    const overdue = !r.done && r.dueAt <= now;
    const soon = !r.done && !overdue && r.dueAt - now <= 2 * 3600 * 1000;
    const cls = r.done ? 'done' : overdue ? 'overdue' : soon ? 'soon' : '';
    return `<div class="memo-row ${cls}" data-rem-id="${esc(r.id)}">
      <div class="when"><b>${remClock(r.dueAt)}</b>${remDayLabel(r.dueAt)}${overdue ? ' · 已逾期' : ''}</div>
      <div class="what" title="${esc(r.text)}">${esc(r.text)}</div>
      <div class="acts">
        ${r.done ? '' : '<button class="btn tiny ghost" data-rem-act="done">完成</button><button class="btn tiny ghost" data-rem-act="snooze">推迟 10 分</button>'}
        <button class="btn tiny ghost danger" data-rem-act="del">删除</button>
      </div>
    </div>`;
  };
  box.innerHTML =
    (live.length ? `<div class="memo-group-label">待提醒</div>` + live.map(row).join('') : '') +
    (done.length ? `<div class="memo-group-label">已完成</div>` + done.slice(0, 30).map(row).join('') : '');
}

async function addReminder() {
  const textEl = $('#remText');
  const whenEl = $('#remWhen');
  const text = (textEl.value || '').trim();
  const when = whenEl.value ? new Date(whenEl.value).getTime() : 0;
  if (!text) {
    toast('先写点什么，再定时间', 'warn');
    textEl.focus();
    return;
  }
  if (!when || Number.isNaN(when)) {
    toast('时间没选对', 'warn');
    whenEl.focus();
    return;
  }
  const res = await API.remAdd({ text, dueAt: when });
  if (!res || !res.ok) {
    toast((res && res.error) || '没加上，再试一次', 'danger');
    return;
  }
  textEl.value = '';
  setRemWhen(Date.now() + 30 * 60000);
  toast('已加上：' + remDayLabel(when) + ' ' + remClock(when), 'ok');
  loadReminders();
}

function bindReminders() {
  const textEl = $('#remText');
  const box = $('#remList');
  if (!textEl || !box) return;
  setRemWhen(Date.now() + 30 * 60000);

  $('#btnRemAdd').addEventListener('click', addReminder);
  textEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      addReminder();
    }
  });
  $$('#view-memo .mchip').forEach((b) =>
    b.addEventListener('click', () => {
      setRemWhen(quickRemTime(b.dataset.remQuick));
      if (!(textEl.value || '').trim()) textEl.focus();
    })
  );
  $('#btnRemClearDone').addEventListener('click', async () => {
    await API.remClearDone();
    loadReminders();
    toast('已清除完成的提醒', 'ok');
  });
  box.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-rem-act]');
    if (!btn) return;
    const row = btn.closest('[data-rem-id]');
    if (!row) return;
    const id = row.dataset.remId;
    const act = btn.dataset.remAct;
    if (act === 'done') await API.remDone(id);
    else if (act === 'snooze') await API.remSnooze(id, 10);
    else if (act === 'del') await API.remRemove(id);
    loadReminders();
  });

  API.on('rem:changed', () => {
    if (state.view === 'memo') loadReminders();
  });
}


bindReminders();

init();

/* ===================== 视频压缩（1.16.0 · 独立页，可压任意视频） ===================== */
const VF_PRESETS = {
  high: { label: '高画质', desc: '保持原尺寸或 1080p，接近原片，适合交付、发客户。', maxHeight: 1080, crf: 22, audioKbps: 128 },
  std: { label: '标准', desc: '最高 720p，体积通常降到三分之一，日常分享够用。', maxHeight: 720, crf: 26, audioKbps: 96 },
  small: { label: '小体积', desc: '最高 480p，优先省空间，微信、邮件不超限。', maxHeight: 480, crf: 31, audioKbps: 64 },
  custom: { label: '自定义', desc: '自己定分辨率上限和画质。', maxHeight: 1080, crf: 26, audioKbps: 96 },
};

const vf = {
  files: [],
  preset: 'std',
  custom: { maxHeight: 1080, crf: 26 },
  running: false,
  jobId: '',
  cancel: false,
  seq: 0,
  caps: null,
  current: null,
};

function vfOpts() {
  return { preset: vf.preset, custom: { maxHeight: Number(vf.custom.maxHeight) || 0, crf: Number(vf.custom.crf) || 26 } };
}

function vfDur(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function vfBase(path) {
  return String(path || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
}

function vfFind(id) {
  return vf.files.find((f) => f.id === id) || null;
}

function vfStateText(f) {
  if (f.state === 'running') return `${Math.round(f.progress || 0)}%`;
  if (f.state === 'done') {
    const flat = f.size > 0 && f.out.bytes > f.size * 0.95 ? ' · 体积持平' : '';
    return `${bytes(f.size)} → ${bytes(f.out.bytes)}${flat}`;
  }
  if (f.state === 'error') return f.err || '失败';
  if (f.state === 'canceled') return '已取消';
  return '等待';
}

function vfRender() {
  const box = $('#vfList');
  if (!box) return;
  if (!vf.files.length) {
    box.innerHTML = '<p class="vf-empty">把视频拖进上面的框里，会在这里排好队；一个也能压。</p>';
  } else {
    box.innerHTML = vf.files
      .map((f, i) => {
        const meta = [
          f.state === 'done' ? '' : `<span>${bytes(f.size)}</span>`,
          f.info && f.info.durationMs ? `<span>${vfDur(f.info.durationMs)}</span>` : '',
          f.info && f.info.width ? `<span>${f.info.width}×${f.info.height}</span>` : '',
          f.state === 'idle' && f.plan ? `<span>预计 ${bytes(f.plan.estimateBytes)}</span>` : '',
        ].filter(Boolean).join('');
        let side = `<span class="vf-state ${f.state === 'done' ? 'ok' : f.state === 'error' ? 'err' : ''}">${esc(vfStateText(f))}</span>`;
        if (f.state === 'done') {
          side = `<button class="btn small" data-vf-act="open" data-id="${f.id}">打开</button>
                  <button class="btn ghost small" data-vf-act="reveal" data-id="${f.id}">文件夹</button>
                  <span class="vf-state ok">${esc(vfStateText(f))}</span>`;
        } else if (f.state === 'running') {
          side = `<span class="vf-state">${Math.round(f.progress || 0)}%${f.speed ? ` · ${f.speed.toFixed(1)}×` : ''}</span>`;
        } else if (f.state !== 'done') {
          side = `<span class="vf-state ${f.state === 'error' ? 'err' : ''}">${esc(vfStateText(f))}</span>
                  <button class="btn ghost small" data-vf-act="remove" data-id="${f.id}">移除</button>`;
        }
        return `<div class="vf-item" data-id="${f.id}">
          <div class="vf-name"><i>${String(i + 1).padStart(2, '0')}</i><span title="${esc(f.path)}">${esc(f.name)}</span></div>
          <div class="vf-side">${side}</div>
          <div class="vf-meta">${meta}</div>
          ${f.state === 'running' ? `<div class="vf-bar"><i style="width:${Math.max(2, Math.min(100, f.progress || 0))}%"></i></div>` : ''}
        </div>`;
      })
      .join('');
  }

  const totalIn = vf.files.reduce((n, f) => n + (f.size || 0), 0);
  const totalOut = vf.files.reduce((n, f) => n + (f.state === 'done' ? f.out.bytes : f.plan ? f.plan.estimateBytes : f.size || 0), 0);
  $('#vfSumHint').textContent = vf.files.length
    ? `${vf.files.length} 个文件 · 合计 ${bytes(totalIn)} → 约 ${bytes(totalOut)}`
    : '还没选文件';
  const actionable = vf.files.some((f) => f.state === 'idle' || f.state === 'error' || f.state === 'canceled');
  const run = $('#vfRunBtn');
  run.disabled = vf.running || !actionable || !(vf.caps && vf.caps.available);
  run.textContent = vf.running ? '压缩中…' : '开始压缩';
  run.classList.toggle('primary', !vf.running);
  $('#vfClearBtn').classList.toggle('hide', vf.running || !vf.files.length);
  const cancelBtn = $('#vfCancelBtn');
  if (cancelBtn) {
    cancelBtn.classList.toggle('hide', !vf.running);
    cancelBtn.textContent = vf.cancel ? '正在停止…' : '取消';
    cancelBtn.disabled = vf.cancel;
  }
  $('#vfCustom').classList.toggle('hide', vf.preset !== 'custom');
  $('#vfPresetHint').textContent = VF_PRESETS[vf.preset].desc;
  $$('#vfPresetSeg .seg-item').forEach((b) => b.classList.toggle('active', b.dataset.preset === vf.preset));
  $$('#vfHeightSeg .seg-item').forEach((b) => b.classList.toggle('active', Number(b.dataset.height) === Number(vf.custom.maxHeight)));
  $('#vfCrfVal').textContent = String(vf.custom.crf);
  $('#vfCrf').value = String(vf.custom.crf);
  if (vf.caps) {
    $('#vfEngineHint').textContent = vf.caps.available
      ? `压缩组件已就绪 · ffmpeg ${vf.caps.version || ''} · 输出到原视频旁边`
      : '未找到 ffmpeg 压缩组件，重装 DeskFlow 可修复';
  }
}

async function vfPlanAll() {
  const pending = vf.files.filter((f) => f.state === 'idle' && !f.plan);
  for (const f of pending) {
    try {
      const r = await API.vfPlan(Object.assign({ file: f.path }, vfOpts()));
      if (r && r.ok) {
        f.plan = r;
        f.size = (r.source && r.source.bytes) || f.size;
        f.info = r.source || f.info;
      } else {
        f.state = 'error';
        f.err = (r && (r.error || r.message)) || '读不到这个视频';
      }
    } catch (e) {
      f.state = 'error';
      f.err = String((e && e.message) || e);
    }
  }
  vfRender();
}

function vfAdd(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  const existed = new Set(vf.files.map((f) => f.path.toLowerCase()));
  let added = 0;
  list.forEach((p) => {
    if (existed.has(String(p).toLowerCase())) return;
    added += 1;
    vf.files.push({
      id: 'V' + ++vf.seq,
      path: p,
      name: String(p).replace(/^.*[\\/]/, ''),
      size: 0,
      info: null,
      plan: null,
      state: 'idle',
      progress: 0,
      speed: 0,
      out: null,
      err: '',
    });
  });
  vfRender();
  if (added) vfPlanAll();
  else toast('这些视频已经在列表里了', 'info');
}

async function loadVideoCompress() {
  vfRender();
  if (!vf.caps) {
    try {
      const r = await API.vfCaps();
      if (r && r.ok) vf.caps = r.data || r;
    } catch (_) {}
    vfRender();
  }
}

function vfRepaintRow(id) {
  const f = vfFind(id);
  const row = document.querySelector(`.vf-item[data-id="${id}"]`);
  if (!f || !row) return;
  const state = row.querySelector('.vf-state');
  if (state && f.state === 'running') state.textContent = `${Math.round(f.progress || 0)}%${f.speed ? ` · ${f.speed.toFixed(1)}×` : ''}`;
  const bar = row.querySelector('.vf-bar i');
  if (bar) bar.style.width = `${Math.max(2, Math.min(100, f.progress || 0))}%`;
}

function vfNext() {
  return vf.files.find((f) => f.state === 'idle' || f.state === 'error' || f.state === 'canceled') || null;
}

function vfStartOne(f) {
  return new Promise(async (resolve) => {
    vf.current = { id: f.id, resolve };
    f.state = 'running';
    f.progress = 0;
    vfRender();
    let r = null;
    try {
      r = await API.vfStart(Object.assign({ file: f.path }, vfOpts()));
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    if (!r || !r.ok) {
      const msg = (r && (r.error || (r.message || ''))) || '无法开始压缩';
      f.state = 'error';
      f.err = /no-ffmpeg/.test(JSON.stringify(r || {})) ? '缺少 ffmpeg 组件' : msg;
      vf.current = null;
      vfRender();
      resolve(false);
      return;
    }
    vf.jobId = (r.data && r.data.jobId) || r.jobId || '';
  });
}

async function vfRunAll() {
  if (vf.running) return;
  vf.running = true;
  vf.cancel = false;
  vfRender();
  const attempted = new Set();
  const next = () => vf.files.find((f) => (f.state === 'idle' || f.state === 'error' || f.state === 'canceled') && !attempted.has(f.id)) || null;
  let first = next();
  let done = 0;
  let failed = 0;
  while (first && !vf.cancel) {
    attempted.add(first.id);
    const ok = await vfStartOne(first);
    if (ok && first.state === 'done') done += 1;
    else if (!vf.cancel) failed += 1;
    if (vf.cancel) break;
    first = next();
  }
  vf.running = false;
  vf.jobId = '';
  vf.current = null;
  vfRender();
  if (done) toast(`压缩完成 ${done} 个，输出在各自原视频旁边`, 'ok');
  if (failed) toast(`${failed} 个没成功，换「标准」档或换一段视频再试`, 'warn');
}

function bindVideoCompress() {
  const drop = $('#vfDrop');
  const pick = () => API.vfPick().then((r) => {
    if (r && r.ok && r.data && r.data.files) vfAdd(r.data.files);
  });

  if (drop) {
    drop.addEventListener('click', pick);
    drop.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
    });
    ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => {
      e.preventDefault();
      drop.classList.add('dragging');
    }));
    ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => {
      e.preventDefault();
      drop.classList.remove('dragging');
    }));
    drop.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      const paths = files.map((f) => API.pathForFile(f)).filter(Boolean);
      if (!paths.length) {
        toast('没读到文件路径，用「选择视频」按钮试试', 'warn');
        return;
      }
      vfAdd(paths);
    });
  }
  if ($('#vfPickBtn')) $('#vfPickBtn').addEventListener('click', pick);

  $$('#vfPresetSeg .seg-item').forEach((b) => b.addEventListener('click', () => {
    vf.preset = b.dataset.preset;
    vf.files.forEach((f) => { if (f.state === 'idle') f.plan = null; });
    vfRender();
    vfPlanAll();
  }));
  $$('#vfHeightSeg .seg-item').forEach((b) => b.addEventListener('click', () => {
    vf.custom.maxHeight = Number(b.dataset.height);
    vf.files.forEach((f) => { if (f.state === 'idle') f.plan = null; });
    vfRender();
    vfPlanAll();
  }));
  if ($('#vfCrf')) $('#vfCrf').addEventListener('input', (e) => {
    vf.custom.crf = Number(e.target.value);
    $('#vfCrfVal').textContent = e.target.value;
    vf.files.forEach((f) => { if (f.state === 'idle') f.plan = null; });
    clearTimeout(bindVideoCompress._t);
    bindVideoCompress._t = setTimeout(() => { vfRender(); vfPlanAll(); }, 260);
  });

  if ($('#vfRunBtn')) $('#vfRunBtn').addEventListener('click', () => {
    if (vf.running) return;
    vfRunAll();
  });
  if ($('#vfCancelBtn')) $('#vfCancelBtn').addEventListener('click', () => {
    if (!vf.running || vf.cancel) return;
    vf.cancel = true;
    vf.files.forEach((f) => { if (f.state === 'error' || f.state === 'canceled') f.state = 'idle'; });
    vfRender();
    API.vfCancel({ jobId: vf.jobId });
  });
  if ($('#vfClearBtn')) $('#vfClearBtn').addEventListener('click', () => {
    vf.files = [];
    vfRender();
  });

  if ($('#vfList')) $('#vfList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-vf-act]');
    if (!btn) return;
    const f = vfFind(btn.dataset.id);
    if (!f) return;
    if (btn.dataset.vfAct === 'remove') {
      vf.files = vf.files.filter((x) => x.id !== f.id);
      vfRender();
    } else if (btn.dataset.vfAct === 'open' && f.out) {
      API.vfOpen({ file: f.out.file });
    } else if (btn.dataset.vfAct === 'reveal' && f.out) {
      API.vfReveal({ file: f.out.file });
    }
  });

  API.on('vf:compress', (ev) => {
    if (!ev || !vf.current) return;
    const f = vfFind(vf.current.id);
    if (!f) return;
    if (ev.type === 'progress') {
      f.progress = Math.max(0, Math.min(100, Number(ev.percent) || 0));
      f.speed = Number(ev.speed) || 0;
      vfRepaintRow(f.id);
      return;
    }
    if (ev.type === 'done') {
      f.state = 'done';
      f.progress = 100;
      f.out = { file: ev.file, bytes: ev.bytes };
      f.size = (ev.source && ev.source.bytes) || f.size;
    } else if (ev.type === 'error') {
      f.state = 'error';
      f.err = ev.message || '压缩失败';
    } else if (ev.type === 'cancel') {
      f.state = 'canceled';
    }
    const resolve = vf.current.resolve;
    vf.current = null;
    vfRender();
    if (resolve) resolve(true);
  });
}

bindVideoCompress();
