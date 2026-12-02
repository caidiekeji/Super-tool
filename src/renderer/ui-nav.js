/* 侧栏选中块的滑动定位：只负责把 .rail-glide 移到当前 .nav-item 上。
   不接管点击与路由，switchView 仍然由 app.js 负责，这里只观察 class 变化。 */
(() => {
  const rail = document.querySelector('.rail');
  if (!rail) return;
  const glide = rail.querySelector('.rail-glide');
  if (!glide) return;

  const items = () => Array.from(rail.querySelectorAll('.nav-item'));

  function offsetOf(item) {
    const r = item.getBoundingClientRect();
    const base = rail.getBoundingClientRect();
    return { y: r.top - base.top, h: r.height };
  }

  // animate=false：直接落位并关掉过渡（首帧、窗口缩放、侧栏滚动时用）
  function place(target, animate) {
    const item = target || rail.querySelector('.nav-item.active');
    if (!item) return;
    const { y, h } = offsetOf(item);
    if (!animate) {
      glide.classList.remove('ready');
      glide.style.transition = 'none';
    }
    glide.style.height = `${h}px`;
    glide.style.transform = `translateY(${y}px)`;
    if (!animate) {
      void glide.offsetHeight;
      glide.style.transition = '';
      requestAnimationFrame(() => glide.classList.add('ready'));
    }
  }

  place(null, false);

  // 1. 路由切换时 .active 换人 → 滑过去
  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      const el = rec.target;
      if (el.classList && el.classList.contains('nav-item') && el.classList.contains('active')) {
        place(el, true);
        return;
      }
    }
  });
  items().forEach((el) => mo.observe(el, { attributes: true, attributeFilter: ['class'] }));

  // 2. 点击当场就给反馈（不必等 app.js 改 class）
  rail.addEventListener('click', (e) => {
    const item = e.target.closest('.nav-item');
    if (item) place(item, true);
  });

  // 3. 尺寸或滚动变化：不带动画地重新落位
  let raf = 0;
  const settle = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => place(null, false));
  };
  window.addEventListener('resize', settle);
  rail.addEventListener('scroll', settle, { passive: true });
})();
