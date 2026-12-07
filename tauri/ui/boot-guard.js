/* 启动看门狗：把真实故障摊在界面上，不让它只进控制台。
   两条硬经验：
   1) 资源加载失败（图片/样式/脚本）走的是同一个 error 事件，e.target 是元素、没有 message，
      以前会显示成 [object Event]，等于没说。这里分开报，并且带出 URL。
   2) 浮条不能压在自绘标题栏上，否则最大化/最小化点不到。放右下角，可收起。 */
(function () {
  const MAX = 8;
  const lines = [];
  window.__bootErrors = lines;

  const css = (el, s) => { el.style.cssText = s; };

  function panel() {
    let box = document.getElementById('bootErr');
    if (box) return box;

    box = document.createElement('div');
    box.id = 'bootErr';
    css(box,
      'position:fixed;right:12px;bottom:12px;width:min(480px,86vw);z-index:2147483646;' +
      'background:#7f1d1d;color:#fff;border:1px solid #b91c1c;border-radius:8px;' +
      'font:12px/1.55 ui-monospace,Consolas,monospace;box-shadow:0 8px 28px rgba(0,0,0,.55);overflow:hidden');

    const head = document.createElement('div');
    css(head, 'display:flex;align-items:center;gap:8px;padding:6px 10px;background:#991b1b;cursor:default');
    const t = document.createElement('span');
    t.textContent = 'DeskFlow 诊断';
    css(t, 'flex:1;font-weight:700');
    const mk = (label, fn) => {
      const b = document.createElement('span');
      b.textContent = label;
      css(b, 'cursor:pointer;padding:1px 7px;border:1px solid #fca5a5;border-radius:4px;white-space:nowrap');
      b.onclick = (ev) => { ev.stopPropagation(); fn(); };
      return b;
    };
    head.appendChild(t);
    head.appendChild(mk('复制诊断', copyDiag));
    head.appendChild(mk('收起', () => toggle(true)));
    head.appendChild(mk('✕', () => box.remove()));
    box.appendChild(head);

    const body = document.createElement('div');
    body.id = 'bootErrBody';
    css(body, 'padding:6px 10px;max-height:34vh;overflow:auto;white-space:pre-wrap;word-break:break-all');
    box.appendChild(body);

    head.onclick = () => toggle(false);
    (document.body || document.documentElement).appendChild(box);
    return box;
  }

  let collapsed = false;
  function toggle(fold) {
    const box = document.getElementById('bootErr');
    if (!box) return;
    collapsed = fold === undefined ? !collapsed : fold;
    const body = box.querySelector('#bootErrBody');
    if (body) body.style.display = collapsed ? 'none' : 'block';
  }

  function note(kind, detail) {
    const line = kind + (detail ? ' — ' + detail : '');
    if (lines.includes(line)) return;
    lines.push(line);
    if (lines.length > MAX) lines.shift();
    const box = panel();
    const body = box.querySelector('#bootErrBody');
    if (body) body.textContent = lines.join('\n');
    try { console.error('[boot]', kind, detail); } catch (_) {}
  }
  window.__bootNote = note;

  function diagText() {
    const g = window.__TAURI__ ? '有' : '无';
    const i = window.__TAURI_INTERNALS__ ? '有' : '无';
    return [
      'DeskFlow 诊断（界面版本: ' + ((document.getElementById('sbVersion') || {}).textContent || '未知') + '）',
      'URL: ' + location.href,
      'UA: ' + (navigator.userAgent || ''),
      '__TAURI_INTERNALS__: ' + i + ' / __TAURI__: ' + g,
      'window.api: ' + (window.api ? '已建立' : '未建立'),
      'DPR: ' + (window.devicePixelRatio || 1),
      '视口: ' + innerWidth + '×' + innerHeight,
      '',
      '--- 报错 ---',
      lines.length ? lines.join('\n') : '(无)',
    ].join('\n');
  }
  window.__dfDiag = diagText;

  function copyDiag() {
    const text = diagText();
    const done = () => note('诊断已复制', '直接粘贴发给开发者即可');
    if (window.api && window.api.copyText) {
      Promise.resolve(window.api.copyText(text)).then(done).catch(fallback);
      return;
    }
    fallback();
    function fallback() {
      try {
        navigator.clipboard.writeText(text).then(done).catch(() => {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          done();
        });
      } catch (e) {
        note('复制失败', String(e && e.message || e));
      }
    }
  }

  window.addEventListener('error', (e) => {
    const t = e && e.target;
    // 资源加载失败：target 是元素，没有 message
    if (t && t !== window && t.tagName) {
      const tag = String(t.tagName).toLowerCase();
      const src = t.currentSrc || t.src || t.href || (t.getAttribute && t.getAttribute('src')) || '';
      if (!src) return;
      if (src === location.href) return; // <img src=""> 会解析成当前页面，不是真失败
      if (/^(data|blob):/.test(src)) return;
      // 图片坏掉只是缺个缩略图，不劫持红条；页面自己会用 onerror 兜底
      if (tag === 'img' || tag === 'source') {
        try { console.warn('[boot] 图片加载失败', src); } catch (_) {}
        return;
      }
      note('资源加载失败 <' + tag + '>', src || '(无地址)');
      return;
    }
    if (e && e.message) {
      const where = e.filename ? ' @' + String(e.filename).split('/').pop() + ':' + e.lineno : '';
      note('JS 错误', e.message + where);
      return;
    }
    note('错误事件', 'type=' + (e && e.type) + ' phase=' + (e && e.eventPhase));
  }, true);

  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    const msg = r && r.message ? r.message : typeof r === 'string' ? r : JSON.stringify(r);
    note('Promise 失败', String(msg).slice(0, 300));
  });

  setTimeout(() => {
    if (!window.api) note('window.api 未建立', 'api-shim.js/app.js 没有执行完，按 F12 看控制台');
  }, 2500);
})();
