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
    if (view === 'rec' && window.__recOpen) window.__recOpen();
    if (view === 'diag' && window.__diagOpen) window.__diagOpen();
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

/* ------------------------------ 自检 ------------------------------ */
(() => {
  const $ = (s) => document.querySelector(s);
  const api = window.api || {};
  const asset = window.__assetUrl || ((p) => p);
  const state = { raw: null, asset: null, png: null, mimes: null, capture: null, overlay: null, rec: null, shot: null, log: '' };
  let started = false;

  function mimeMatrix() {
    if (typeof MediaRecorder === 'undefined') return { 支持: 'MediaRecorder 不存在' };
    const list = [
      'video/webm',
      'video/webm;codecs=vp8',
      'video/webm;codecs=vp9',
      'video/webm;codecs=h264',
      'video/mp4',
      'video/mp4;codecs=avc1',
      'video/mp4;codecs=avc1.640028,opus',
    ];
    const out = {};
    for (const m of list) out[m] = MediaRecorder.isTypeSupported(m);
    return out;
  }

  function assetProbe() {
    return new Promise(async (resolve) => {
      const r = await api.probePng();
      if (!r || !r.ok) return resolve({ ok: false, error: (r && r.error) || '写探针图失败' });
      const url = asset(r.path);
      if (!url) return resolve({ ok: false, error: 'convertFileSrc 不可用', path: r.path });
      const img = new Image();
      const timer = setTimeout(() => resolve({ ok: false, error: '加载超时', url }), 3000);
      img.onload = () => {
        clearTimeout(timer);
        resolve({ ok: true, url, w: img.naturalWidth, h: img.naturalHeight });
      };
      img.onerror = () => {
        clearTimeout(timer);
        resolve({ ok: false, error: '图片加载失败', url });
      };
      img.src = url;
    });
  }

  function row(k, v, status) {
    const el = document.createElement('div');
    el.className = 'diag-row';
    el.innerHTML = `<span class="k"></span><span class="v"></span><span class="pill"></span>`;
    el.querySelector('.k').textContent = k;
    el.querySelector('.v').textContent = v;
    const p = el.querySelector('.pill');
    if (status) {
      p.textContent = status[0];
      p.classList.add(status[1]);
    } else {
      p.remove();
    }
    return el;
  }

  function screenLines(raw) {
    const list = (raw && raw.screens) || [];
    if (!list.length) return ['（枚举不到屏幕）'];
    return list.map(
      (s) =>
        `#${s.index} ${s.width}×${s.height} @${s.scale} → 逻辑 ${s.logical_width.toFixed(1)}×${s.logical_height.toFixed(1)} 位置(${s.x}, ${s.y})${s.primary ? ' 主屏' : ''}`
    );
  }

  function report(t) {
    const raw = state.raw || {};
    const os = raw.os || {};
    const media = raw.media || {};
    const lines = [];
    lines.push(`DeskFlow 自检报告 v${raw.version || '?'}  ${new Date().toLocaleString()}`);
    lines.push(`系统: ${os.product || '?'}  构建 ${os.build || '?'}  版本${os.isN ? 'N（缺 Media Foundation）' : '非 N'}  ${os.arch || ''}`);
    lines.push(`WebView2: ${navigator.userAgent.match(/Edg\/[\d.]+/) || '未知'}`);
    lines.push(`数据目录: ${raw.dataDir || '?'}  可写=${raw.dataWritable}`);
    lines.push(`存储: 截图 ${(raw.store || {}).shots} 条 / 剪贴板 ${(raw.store || {}).clips} 条 / 保留 ${(raw.store || {}).retentionDays} 天`);
    lines.push('');
    lines.push('屏幕:');
    for (const l of screenLines(raw)) lines.push('  ' + l);
    lines.push('');
    lines.push(`H.264 编码器(mfh264enc.dll): ${media.h264Encoder ? '存在' : '缺失'}`);
    lines.push(`Media Foundation(mfplat.dll): ${media.mediaFoundation ? '存在' : '缺失'}  D3D11: ${media.d3d11 ? '存在' : '缺失'}`);
    lines.push('');
    lines.push('热键:');
    for (const h of raw.hotkeys || []) lines.push('  ' + h);
    lines.push('');
    lines.push(`asset 协议: ${state.asset && state.asset.ok ? `可用 ${state.asset.w}×${state.asset.h}` : '不可用 ' + ((state.asset && state.asset.error) || '')}`);
    lines.push('MediaRecorder:');
    const mm = state.mimes || {};
    for (const k of Object.keys(mm)) lines.push(`  ${k} = ${mm[k]}`);
    lines.push('');
    if (state.shot) {
      lines.push(
        state.shot.ok
          ? `截图链路: 成功 ${state.shot.width}×${state.shot.height} ${Math.round(state.shot.bytes / 1024)} KB 剪贴板=${state.shot.clipboard}\n  ${state.shot.path}`
          : `截图链路: 失败 ${state.shot.error || ''}`
      );
    }
    if (state.log) {
      lines.push('');
      lines.push('日志（最近 40 行）:');
      for (const l of state.log.split('\n').slice(-40)) lines.push('  ' + l);
    }
    if (state.rec) {
      lines.push(
        state.rec.ok
          ? `录屏直出: 成功 ${state.rec.width}×${state.rec.height} ${state.rec.frames} 帧 / ${state.rec.seconds}s = ${state.rec.fps} fps · ${Math.round(state.rec.bytes / 1024)} KB\n  ${state.rec.path}`
          : `录屏直出: 失败 ${state.rec.error || ''}`
      );
    }
    if (state.overlay) {
      lines.push('覆盖层几何:');
      for (const row of state.overlay) lines.push('  ' + row.text);
    }
    lines.push(`主窗口: inner ${window.innerWidth}×${window.innerHeight} dpr=${window.devicePixelRatio} screen=${window.screen.width}×${window.screen.height}`);
    const cap = state.capture;
    if (!cap) lines.push('屏幕捕获(getDisplayMedia): 未测试');
    else if (cap.ok) lines.push(`屏幕捕获(getDisplayMedia): 成功 ${cap.w}×${cap.h} 实测 ${cap.fps} fps 首帧 ${cap.firstMs}ms 用时 ${cap.totalMs}ms`);
    else lines.push(`屏幕捕获(getDisplayMedia): 失败 ${cap.error}`);
    lines.push('');
    lines.push(t ? `检测耗时: ${t} ms` : '');
    return lines.join('\n');
  }

  function paint(elapsed) {
    const raw = state.raw || {};
    const os = raw.os || {};
    const media = raw.media || {};
    const box = $('#diagList');
    box.innerHTML = '';

    box.appendChild(row('版本', `${raw.version || '?'} · 数据目录 ${raw.dataDir || '?'}`, raw.dataWritable ? ['可写', 'ok'] : ['只读', 'bad']));
    box.appendChild(
      row(
        '系统',
        `${os.product || '?'} 构建 ${os.build || '?'} · ${os.edition || ''} · ${os.arch || ''}`,
        os.isN ? ['N 版，缺 MF', 'bad'] : ['非 N', 'ok']
      )
    );
    box.appendChild(row('屏幕', screenLines(raw).join('\n'), raw.screens && raw.screens.length ? [`${raw.screens.length} 块`, 'ok'] : ['0 块', 'bad']));
    box.appendChild(
      row(
        '编码能力',
        `mfh264enc.dll ${media.h264Encoder ? '存在' : '缺失'} · mfplat ${media.mediaFoundation ? '存在' : '缺失'} · d3d11 ${media.d3d11 ? '存在' : '缺失'}`,
        media.h264Encoder && media.mediaFoundation ? ['可原生编码', 'ok'] : ['需兜底', 'warn']
      )
    );
    box.appendChild(
      row('热键', (raw.hotkeys || []).join('\n') || '（未记录）', (raw.hotkeys || []).every((h) => h.includes('成功')) ? ['已注册', 'ok'] : ['有失败', 'warn'])
    );
    box.appendChild(
      row('asset 协议', state.asset && state.asset.ok ? `${state.asset.url}\n加载成功 ${state.asset.w}×${state.asset.h}` : `失败：${(state.asset && state.asset.error) || ''}`, state.asset && state.asset.ok ? ['可用', 'ok'] : ['不可用', 'bad'])
    );
    const mm = state.mimes || {};
    const mp4 = mm['video/mp4;codecs=avc1'];
    box.appendChild(
      row(
        'MediaRecorder',
        Object.keys(mm).map((k) => `${k} = ${mm[k]}`).join('\n'),
        mp4 ? ['支持 avc1 容器', 'ok'] : ['只出 webm', 'warn']
      )
    );
    if (state.shot) {
      lines.push(
        state.shot.ok
          ? `截图链路: 成功 ${state.shot.width}×${state.shot.height} ${Math.round(state.shot.bytes / 1024)} KB 剪贴板=${state.shot.clipboard}\n  ${state.shot.path}`
          : `截图链路: 失败 ${state.shot.error || ''}`
      );
    }
    if (state.log) {
      lines.push('');
      lines.push('日志（最近 40 行）:');
      for (const l of state.log.split('\n').slice(-40)) lines.push('  ' + l);
    }
    if (state.rec) {
      lines.push(
        state.rec.ok
          ? `录屏直出: 成功 ${state.rec.width}×${state.rec.height} ${state.rec.frames} 帧 / ${state.rec.seconds}s = ${state.rec.fps} fps · ${Math.round(state.rec.bytes / 1024)} KB\n  ${state.rec.path}`
          : `录屏直出: 失败 ${state.rec.error || ''}`
      );
    }
    if (state.shot) {
      lines.push(
        state.shot.ok
          ? `截图链路: 成功 ${state.shot.width}×${state.shot.height} ${Math.round(state.shot.bytes / 1024)} KB 剪贴板=${state.shot.clipboard}\n  ${state.shot.path}`
          : `截图链路: 失败 ${state.shot.error || ''}`
      );
    }
    if (state.log) {
      lines.push('');
      lines.push('日志（最近 40 行）:');
      for (const l of state.log.split('\n').slice(-40)) lines.push('  ' + l);
    }
    if (state.shot) {
      box.appendChild(
        row(
          '截图链路',
          state.shot.ok
            ? `${state.shot.width}×${state.shot.height} · ${Math.round(state.shot.bytes / 1024)} KB · 剪贴板=${state.shot.clipboard}\n${state.shot.path}`
            : `失败：${state.shot.error || ''}`,
          state.shot.ok ? ['抓屏存盘均可', 'ok'] : ['失败', 'bad']
        )
      );
    }
    if (state.rec) {
      box.appendChild(
        row(
          '录屏直出',
          state.rec.ok
            ? `${state.rec.width}×${state.rec.height} · ${state.rec.frames} 帧 / ${state.rec.seconds}s · ${state.rec.fps} fps · ${Math.round(state.rec.bytes / 1024)} KB\n${state.rec.path}`
            : `失败：${state.rec.error || ''}`,
          state.rec.ok ? ['mp4 已生成', 'ok'] : ['失败', 'bad']
        )
      );
    }
    if (state.overlay) {
      const okCount = state.overlay.filter((o) => o.ok).length;
      box.appendChild(
        row(
          '覆盖层几何',
          state.overlay.map((o) => o.text).join('\n'),
          okCount === state.overlay.length ? ['全部对齐', 'ok'] : [`${state.overlay.length - okCount} 块偏移`, 'bad']
        )
      );
    }
    const cap = state.capture;
    box.appendChild(
      row(
        '屏幕捕获',
        cap ? (cap.ok ? `${cap.w}×${cap.h} · ${cap.fps} fps · 首帧 ${cap.firstMs}ms · 用时 ${cap.totalMs}ms` : `失败：${cap.error}`) : '未测试（点右上角按钮，会弹系统选择器）',
        cap ? (cap.ok ? ['可用', 'ok'] : ['不可用', 'bad']) : null
      )
    );
    box.appendChild(row('存储', `截图 ${(raw.store || {}).shots} 条 · 剪贴板 ${(raw.store || {}).clips} 条 · 保留 ${(raw.store || {}).retentionDays} 天`, null));

    const pre = $('#diagReport');
    pre.hidden = false;
    pre.textContent = report(elapsed);
  }

  async function run() {
    const t0 = performance.now();
    state.mimes = mimeMatrix();
    const [raw, probe, log] = await Promise.all([api.diagnose(), assetProbe(), api.logTail(60)]);
    state.log = (log && log.ok && log.text) || '';
    state.raw = raw && raw.ok ? raw : null;
    state.asset = probe;
    paint(Math.round(performance.now() - t0));
  }

  async function testCapture() {
    const btn = $('#diagCap');
    btn.disabled = true;
    btn.textContent = '捕获中…';
    const t0 = performance.now();
    state.capture = null;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        throw new Error('navigator.mediaDevices.getDisplayMedia 不存在');
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings ? track.getSettings() : {};
      const video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      let frames = 0;
      let firstMs = 0;
      const start = performance.now();
      await new Promise((resolve) => {
        const tick = () => {
          if (!firstMs) firstMs = Math.round(performance.now() - start);
          frames += 1;
          if (performance.now() - start < 3000) {
            if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(tick);
            else requestAnimationFrame(tick);
          } else resolve();
        };
        tick();
      });
      const secs = (performance.now() - start) / 1000;
      stream.getTracks().forEach((tr) => tr.stop());
      state.capture = {
        ok: true,
        w: settings.width || video.videoWidth,
        h: settings.height || video.videoHeight,
        fps: Math.round((frames / secs) * 10) / 10,
        firstMs,
        totalMs: Math.round(performance.now() - t0),
      };
    } catch (e) {
      state.capture = { ok: false, error: (e && (e.name + ': ' + e.message)) || String(e) };
    }
    btn.disabled = false;
    btn.textContent = '测试屏幕捕获（3 秒）';
    paint(null);
  }

  async function testOverlay() {
    const btn = $('#diagOverlay');
    btn.disabled = true;
    btn.textContent = '开窗中…';
    const r = await api.overlaySelftest();
    btn.disabled = false;
    btn.textContent = '覆盖层自测';
    if (!r || !r.ok) {
      state.overlay = [{ ok: false, text: '自测失败：' + ((r && r.error) || '未知') }];
      paint(null);
      return;
    }
    const byIdx = {};
    for (const a of r.actual || []) byIdx[a.index] = a;
    state.overlay = (r.expected || []).map((e) => {
      const a = byIdx[e.index] || {};
      const dpr = a.dpr || 0;
      const expLogicalW = Math.round(e.logicalWidth);
      const expLogicalH = Math.round(e.logicalHeight);
      const expX = Math.round(e.px / (e.scale || 1));
      const expY = Math.round(e.py / (e.scale || 1));
      const dW = Math.round((a.outerW || 0) - expLogicalW);
      const dH = Math.round((a.outerH || 0) - expLogicalH);
      const dX = Math.round((a.screenX || 0) - expX);
      const dY = Math.round((a.screenY || 0) - expY);
      const dS = Math.abs(dpr - (e.scale || 1));
      const ok = Math.abs(dW) <= 4 && Math.abs(dH) <= 4 && Math.abs(dX) <= 4 && Math.abs(dY) <= 4 && dS <= 0.05;
      return {
        ok,
        text: `#${e.index} 物理 ${e.width}×${e.height} 缩放 ${e.scale} → 期望 ${expLogicalW}×${expLogicalH} @(${expX},${expY}) · 实际 ${a.outerW}×${a.outerH} @(${a.screenX},${a.screenY}) dpr=${dpr} · 差 ${dW}/${dH}px 位置差 ${dX}/${dY}`,
      };
    });
    paint(null);
  }

  async function testRec() {
    const btn = $('#diagRec');
    btn.disabled = true;
    btn.textContent = '录制中…（5 秒）';
    const r = await api.recordProbe(5);
    btn.disabled = false;
    btn.textContent = '录屏直出测试（5 秒）';
    state.rec = r && typeof r === 'object' ? r : { ok: false, error: '调用失败' };
    paint(null);
  }

  async function testShot() {
    const btn = $('#diagShot');
    btn.disabled = true;
    btn.textContent = '抓屏中…';
    const r = await api.shotSelftest();
    btn.disabled = false;
    btn.textContent = '截图链路自检';
    state.shot = r && typeof r === 'object' ? r : { ok: false, error: '调用失败' };
    paint(null);
  }

  $('#diagShot').addEventListener('click', testShot);
  $('#diagRec').addEventListener('click', testRec);
  $('#diagOverlay').addEventListener('click', testOverlay);
  $('#diagRun').addEventListener('click', run);
  $('#diagCap').addEventListener('click', testCapture);
  $('#diagCopy').addEventListener('click', async () => {
    const text = $('#diagReport').textContent || report(null);
    const r = await api.copyText(text);
    const toast = $('#toast');
    toast.textContent = r && r.ok ? '自检报告已复制' : '复制失败';
    toast.classList.toggle('err', !(r && r.ok));
    toast.classList.add('on');
    setTimeout(() => toast.classList.remove('on'), 1800);
  });

  window.__diagOpen = () => {
    if (started) return;
    started = true;
    run();
  };
})();

/* ------------------------------ 录屏 ------------------------------ */
(() => {
  const $ = (s) => document.querySelector(s);
  const api = window.api || {};
  let timer = null;
  let recording = false;

  function fmtSec(s) {
    const n = Math.max(0, Math.floor(s));
    const m = String(Math.floor(n / 60)).padStart(2, '0');
    return `${m}:${String(n % 60).padStart(2, '0')}`;
  }

  function toastQuick(msg, err) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('err', !!err);
    t.classList.add('on');
    setTimeout(() => t.classList.remove('on'), 1800);
  }

  function paintState(st) {
    const pill = $('#recState');
    const btn = $('#recToggle');
    if (st && st.running) {
      pill.textContent = `录制中 ${fmtSec(st.seconds || 0)} · ${st.frames || 0} 帧`;
      pill.className = 'pill bad';
      btn.textContent = '停止并保存';
      btn.classList.remove('primary');
      btn.classList.add('ghost');
    } else {
      pill.textContent = '空闲';
      pill.className = 'pill';
      btn.textContent = '开始录制';
      btn.classList.add('primary');
      btn.classList.remove('ghost');
    }
  }

  async function tick() {
    const st = await api.recStatus();
    if (st && st.ok) paintState(st);
  }

  async function loadList() {
    const r = await api.recList();
    const box = $('#recList');
    const items = (r && r.ok && r.items) || [];
    box.innerHTML = '';
    $('#recEmpty').hidden = items.length > 0;
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'clip';
      row.innerHTML = `<div class="body"><p class="txt"></p><p class="sub">${(it.bytes / 1024 / 1024).toFixed(1)} MB · ${new Date(it.at).toLocaleString()}</p></div>
        <div class="ops"><button class="play" title="播放">▶</button><button class="del" title="删除">✕</button></div>`;
      row.querySelector('.txt').textContent = it.name;
      row.addEventListener('click', () => api.openPath(it.path));
      row.querySelector('.play').addEventListener('click', (e) => {
        e.stopPropagation();
        api.openPath(it.path);
      });
      row.querySelector('.del').addEventListener('click', async (e) => {
        e.stopPropagation();
        await api.recRemove(it.path);
        loadList();
      });
      box.appendChild(row);
    }
  }

  async function toggle() {
    const btn = $('#recToggle');
    btn.disabled = true;
    if (!recording) {
      const r = await api.recStart(!!($('#recAudio') && $('#recAudio').checked));
      btn.disabled = false;
      if (!r || !r.ok) {
        toastQuick('开始失败：' + ((r && r.error) || '未知'), true);
        return;
      }
      recording = true;
      toastQuick('开始录制主屏');
      tick();
      clearInterval(timer);
      timer = setInterval(tick, 1000);
    } else {
      const r = await api.recStop();
      btn.disabled = false;
      recording = false;
      clearInterval(timer);
      timer = null;
      paintState(null);
      if (r && r.ok) {
        toastQuick(`已保存 ${(r.bytes / 1024 / 1024).toFixed(1)}MB · ${r.seconds}s · ${r.fps}fps`);
        loadList();
      } else {
        toastQuick('停止失败：' + ((r && r.error) || '未知'), true);
      }
    }
  }

  $('#recToggle').addEventListener('click', toggle);
  // 托盘/热键触发的录制状态也要反映到这里
  if (api.on) {
    api.on('rec:state', (p) => {
      if (!p) return;
      if (p.running) {
        recording = true;
        tick();
        clearInterval(timer);
        timer = setInterval(tick, 1000);
      } else {
        recording = false;
        clearInterval(timer);
        timer = null;
        paintState(null);
        if (p.result && p.result.ok) {
          toastQuick(`已保存 ${(p.result.bytes / 1024 / 1024).toFixed(1)}MB · ${p.result.seconds}s`);
          loadList();
        } else if (p.error) {
          toastQuick('录制失败：' + p.error, true);
        }
      }
    });
  }
  window.__recOpen = () => {
    loadList();
    tick();
  };
})();
