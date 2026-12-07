/* 主界面：截图 / 剪贴板 / 设置 三视图，全部走 window.api（由 api-shim.js 提供） */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const api = window.api || {};
  const asset = window.__assetUrl || ((p) => p);

  let toastTimer = null;
  function toast(msg, isErr) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 2200);
  }

  function fmtBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }
  function fmtTime(ms) {
    const d = new Date(Number(ms) || 0);
    const p = (x) => String(x).padStart(2, '0');
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    return sameDay ? `今天 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  /* ------------------------------ 视图切换 ------------------------------ */
  function go(view) {
    document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === 'view-' + view));
    if (view === 'shots') loadShots();
    if (view === 'clips') loadClips();
    if (view === 'settings') loadConfig();
  }
  document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));

  /* ------------------------------ 截图 ------------------------------ */
  let shotQuery = '';
  async function loadShots() {
    const r = await api.shotList(shotQuery);
    const grid = $('#shotGrid');
    const items = (r && r.ok && r.items) || [];
    grid.innerHTML = '';
    $('#shotEmpty').hidden = items.length > 0;
    if (r && !r.ok) toast(r.error || '读取截图失败', true);
    for (const s of items) {
      const card = document.createElement('div');
      card.className = 'shot';
      card.innerHTML = `
        <img loading="lazy" alt="${s.name}" src="${asset(s.path)}" />
        <div class="act">
          <button class="copy" title="复制到剪贴板">⧉</button>
          <button class="reveal" title="在文件夹里显示">⌖</button>
          <button class="del" title="删除">✕</button>
        </div>
        <div class="meta"><span>${s.width}×${s.height}</span><span>${fmtTime(s.at)}</span></div>`;
      card.addEventListener('click', async () => {
        const c = await api.shotCopy(s.id);
        toast(c && c.ok ? '已复制到剪贴板' : (c && c.error) || '复制失败', !(c && c.ok));
      });
      card.querySelector('.reveal').addEventListener('click', (e) => {
        e.stopPropagation();
        api.shotReveal(s.path);
      });
      card.querySelector('.del').addEventListener('click', async (e) => {
        e.stopPropagation();
        await api.shotRemove([s.id]);
        toast('已删除');
        loadShots();
      });
      grid.appendChild(card);
    }
  }
  $('#shotSearch').addEventListener('input', (e) => {
    shotQuery = e.target.value.trim();
    loadShots();
  });
  $('#shotRefresh').addEventListener('click', loadShots);
  $('#btnShot').addEventListener('click', () => api.shotStart());

  /* ------------------------------ 剪贴板 ------------------------------ */
  let clipQuery = '';
  async function loadClips() {
    const r = await api.clipList(clipQuery);
    const list = $('#clipList');
    const items = (r && r.ok && r.items) || [];
    list.innerHTML = '';
    $('#clipEmpty').hidden = items.length > 0;
    if (r && !r.ok) toast(r.error || '读取剪贴板失败', true);
    for (const c of items) {
      const row = document.createElement('div');
      row.className = 'clip';
      const isImg = c.kind === 'image';
      row.innerHTML = isImg
        ? `<div class="body"><img alt="图片" src="${asset(c.file)}" /><p class="sub">${c.width}×${c.height} · ${fmtBytes(c.bytes)} · ${fmtTime(c.at)}</p></div>
           <div class="ops"><button class="copy" title="复制">⧉</button><button class="del" title="删除">✕</button></div>`
        : `<div class="body"><p class="txt"></p><p class="sub">${c.text.length} 字 · ${fmtTime(c.at)}</p></div>
           <div class="ops"><button class="copy" title="复制">⧉</button><button class="del" title="删除">✕</button></div>`;
      if (!isImg) row.querySelector('.txt').textContent = c.text;
      row.addEventListener('click', async () => {
        const ok = await api.clipCopy(c.id);
        toast(ok && ok.ok ? '已复制' : (ok && ok.error) || '复制失败', !(ok && ok.ok));
      });
      row.querySelector('.del').addEventListener('click', async (e) => {
        e.stopPropagation();
        await api.clipRemove([c.id]);
        loadClips();
      });
      list.appendChild(row);
    }
  }
  $('#clipSearch').addEventListener('input', (e) => {
    clipQuery = e.target.value.trim();
    loadClips();
  });
  $('#clipClear').addEventListener('click', async () => {
    const r = await api.clipClear();
    toast(r && r.ok ? `已清空（${r.removed || 0} 条）` : '清空失败', !(r && r.ok));
    loadClips();
  });

  /* ------------------------------ 设置 ------------------------------ */
  async function loadConfig() {
    const r = await api.configGet();
    if (!r || !r.ok) return;
    const c = r.config || {};
    $('#cfgWatch').checked = !!c.clip_watch;
    $('#cfgRetention').value = String(c.retention_days || 7);
  }
  async function pushConfig() {
    const r = await api.configGet();
    if (!r || !r.ok) return;
    const c = r.config || {};
    c.clip_watch = $('#cfgWatch').checked;
    c.retention_days = Number($('#cfgRetention').value) || 7;
    const w = await api.configSet(c);
    toast(w && w.ok ? '已保存' : '保存失败', !(w && w.ok));
  }
  $('#cfgWatch').addEventListener('change', pushConfig);
  $('#cfgRetention').addEventListener('change', pushConfig);

  /* ------------------------------ 启动 ------------------------------ */
  (async () => {
    const info = await api.appInfo();
    const v = (info && info.version) || '0.3.0';
    $('#ver').textContent = 'v' + v;
    $('#ver2').textContent = 'v' + v;
    if (info && info.dataDir) $('#dataDir').textContent = info.dataDir;
    if (api.on) {
      api.on('nav:go', (view) => go(view || 'shots'));
      api.on('clip:changed', () => {
        if ($('#view-clips').classList.contains('on')) loadClips();
      });
      api.on('shots:changed', () => {
        if ($('#view-shots').classList.contains('on')) loadShots();
      });
    }
    loadShots();
  })();
})();
