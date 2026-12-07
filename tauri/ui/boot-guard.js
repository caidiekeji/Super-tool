/* 启动看门狗：任何一个 JS 报错都在页面顶部亮出来，不让故障沉默。
   之前几轮「界面在、功能全死」最难查的就是错误只进控制台。
   这一层不依赖 api-shim，先于所有脚本加载。 */
(function () {
  const MAX = 6;
  const errs = [];
  window.__bootErrors = errs;

  function bar() {
    let el = document.getElementById('bootErr');
    if (!el) {
      el = document.createElement('div');
      el.id = 'bootErr';
      el.style.cssText =
        'position:fixed;left:0;right:0;top:0;z-index:2147483647;background:#7f1d1d;color:#fff;' +
        'font:12px/1.5 ui-monospace,Consolas,monospace;padding:6px 10px;max-height:38vh;overflow:auto;' +
        'white-space:pre-wrap;pointer-events:auto;box-shadow:0 2px 8px rgba(0,0,0,.5)';
      const close = document.createElement('span');
      close.textContent = ' ✕';
      close.style.cssText = 'float:right;cursor:pointer;padding:0 4px';
      close.onclick = () => el.remove();
      el.appendChild(close);
      (document.body || document.documentElement).appendChild(el);
    }
    return el;
  }

  function note(title, detail) {
    const line = title + (detail ? ' — ' + detail : '');
    if (errs.includes(line)) return;
    errs.push(line);
    if (errs.length > MAX) errs.shift();
    const el = bar();
    el.textContent = 'DeskFlow 报错（请把这行发给开发者）\n' + errs.join('\n');
    try { console.error('[boot]', title, detail); } catch (_) {}
  }
  window.__bootNote = note;

  window.addEventListener('error', (e) => {
    if (e && e.target && e.target.tagName === 'SCRIPT') {
      note('脚本加载失败', e.target.src);
      return;
    }
    note('JS 错误', (e && e.message ? e.message : String(e)) + (e && e.filename ? ' @' + e.filename.split('/').pop() + ':' + e.lineno : ''));
  }, true);

  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    note('未处理的 Promise 失败', r && r.message ? r.message : String(r));
  });

  /* 2.5 秒后自检：api 没建起来说明 app.js 根本没跑通，比「点了没反应」有用得多 */
  setTimeout(() => {
    if (!window.api) {
      note('window.api 未建立', 'app.js/api-shim.js 可能没执行，按 F12 看控制台');
    }
  }, 2500);
})();
