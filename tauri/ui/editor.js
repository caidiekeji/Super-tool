'use strict';
/* 截图编辑器：图层模型与 PRD §3.3 对齐，马赛克/模糊是独立图层，原图永不烘焙 */

const API = window.api;
const params = new URLSearchParams(location.search);
const shotId = params.get('shot');

const $ = (s) => document.querySelector(s);
const canvas = $('#cv');
const ctx = canvas.getContext('2d');
const wrap = $('#canvasWrap');

const PALETTE = ['#ff4d4f', '#ff9f0a', '#ffd60a', '#34c759', '#2ee6a8', '#5b93ff', '#bf5af2', '#ffffff'];

const state = {
  shot: null,
  img: null,
  imgW: 0,
  imgH: 0,
  layers: [],
  selected: -1,
  tool: 'select',
  color: '#ff4d4f',
  thickness: 3,
  fontSize: 26,
  blockSize: 16,
  blurRadius: 12,
  zoom: 1,
  fitZoom: 1,
  dirty: false,
  drag: null,
  draft: null,
  history: [],
  hIndex: -1,
  editingText: null,
  ocr: null,
};

/* ------------------------------ 基础 ------------------------------ */
function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.innerHTML = `<div class="bar"></div><div><span>${String(msg).replace(/[<>&]/g, '')}</span></div>`;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, 3000);
}

function toFileUrl(p) {
  // 富文本里的本地图：WebView2 拦 file:///，统一走 asset 协议。
  // 拼不出来就返回空串，由调用处给出「图片无法显示」提示，而不是制造一条必然失败的请求。
  if (!p) return '';
  return window.__assetUrl ? (window.__assetUrl(p) || '') : '';
}

function setZoom(z) {
  state.zoom = Math.max(0.1, Math.min(4, z));
  canvas.style.width = Math.round(state.imgW * state.zoom) + 'px';
  canvas.style.height = Math.round(state.imgH * state.zoom) + 'px';
  $('#zoomVal').textContent = Math.round(state.zoom * 100) + '%';
  draw();
}

function fitZoom() {
  const w = wrap.clientWidth - 48;
  const h = wrap.clientHeight - 48;
  const z = Math.min(w / state.imgW, h / state.imgH, 1);
  setZoom(z);
  state.fitZoom = z;
}

/* ------------------------------ 绘制 ------------------------------ */
function drawLayer(l, selected) {
  const c = ctx;
  c.save();
  c.lineCap = 'round';
  c.lineJoin = 'round';
  switch (l.type) {
    case 'Rect':
      c.strokeStyle = l.color;
      c.lineWidth = l.thickness;
      c.strokeRect(l.x, l.y, l.w, l.h);
      break;
    case 'Arrow': {
      c.strokeStyle = l.color;
      c.fillStyle = l.color;
      c.lineWidth = l.thickness;
      c.beginPath();
      c.moveTo(l.from.x, l.from.y);
      c.lineTo(l.to.x, l.to.y);
      c.stroke();
      const ang = Math.atan2(l.to.y - l.from.y, l.to.x - l.from.x);
      const head = Math.max(10, l.thickness * 4);
      c.beginPath();
      c.moveTo(l.to.x, l.to.y);
      c.lineTo(l.to.x - head * Math.cos(ang - 0.42), l.to.y - head * Math.sin(ang - 0.42));
      c.lineTo(l.to.x - head * Math.cos(ang + 0.42), l.to.y - head * Math.sin(ang + 0.42));
      c.closePath();
      c.fill();
      break;
    }
    case 'Text': {
      c.fillStyle = l.color;
      c.font = `600 ${l.fontSize}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      c.textBaseline = 'top';
      String(l.content)
        .split('\n')
        .forEach((line, i) => c.fillText(line, l.x, l.y + i * l.fontSize * 1.28));
      break;
    }
    case 'Sequence': {
      const r = Math.max(11, l.fontSize * 0.62);
      c.fillStyle = l.color;
      c.beginPath();
      c.arc(l.x, l.y, r, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#fff';
      c.font = `600 ${Math.round(r * 1.15)}px "Segoe UI", sans-serif`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(String(l.number), l.x, l.y + 1);
      break;
    }
    case 'Pen': {
      if (l.points.length < 2) break;
      c.strokeStyle = l.color;
      c.lineWidth = l.thickness;
      c.beginPath();
      c.moveTo(l.points[0].x, l.points[0].y);
      for (let i = 1; i < l.points.length; i += 1) c.lineTo(l.points[i].x, l.points[i].y);
      c.stroke();
      break;
    }
    case 'Highlight': {
      if (l.points.length < 2) break;
      c.globalAlpha = 0.32;
      c.strokeStyle = l.color;
      c.lineWidth = Math.max(10, l.thickness * 4);
      c.beginPath();
      c.moveTo(l.points[0].x, l.points[0].y);
      for (let i = 1; i < l.points.length; i += 1) c.lineTo(l.points[i].x, l.points[i].y);
      c.stroke();
      c.globalAlpha = 1;
      break;
    }
    case 'Mosaic': {
      const w = Math.max(1, Math.round(l.w));
      const h = Math.max(1, Math.round(l.h));
      const bw = Math.max(1, Math.round(w / l.blockSize));
      const bh = Math.max(1, Math.round(h / l.blockSize));
      const off = document.createElement('canvas');
      off.width = bw;
      off.height = bh;
      const octx = off.getContext('2d');
      octx.drawImage(state.img, l.x, l.y, w, h, 0, 0, bw, bh);
      c.imageSmoothingEnabled = false;
      c.drawImage(off, 0, 0, bw, bh, l.x, l.y, w, h);
      c.imageSmoothingEnabled = true;
      break;
    }
    case 'Blur': {
      c.beginPath();
      c.rect(l.x, l.y, l.w, l.h);
      c.clip();
      c.filter = `blur(${l.radius}px)`;
      c.drawImage(state.img, 0, 0);
      c.filter = 'none';
      break;
    }
    default:
      break;
  }
  c.restore();
  if (selected) drawSelection(l);
}

function bboxOf(l) {
  switch (l.type) {
    case 'Rect':
    case 'Mosaic':
    case 'Blur':
      return { x: l.x, y: l.y, w: l.w, h: l.h };
    case 'Text': {
      ctx.font = `600 ${l.fontSize}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      const maxW = Math.max(...String(l.content).split('\n').map((s) => ctx.measureText(s).width), 20);
      return { x: l.x, y: l.y, w: maxW, h: l.fontSize * 1.28 * String(l.content).split('\n').length };
    }
    case 'Sequence': {
      const r = Math.max(11, l.fontSize * 0.62);
      return { x: l.x - r, y: l.y - r, w: r * 2, h: r * 2 };
    }
    case 'Arrow':
      return { x: Math.min(l.from.x, l.to.x), y: Math.min(l.from.y, l.to.y), w: Math.abs(l.to.x - l.from.x), h: Math.abs(l.to.y - l.from.y) };
    case 'Pen':
    case 'Highlight': {
      const xs = l.points.map((p) => p.x);
      const ys = l.points.map((p) => p.y);
      return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    }
    default:
      return null;
  }
}

function drawSelection(l) {
  const b = bboxOf(l);
  if (!b) return;
  const c = ctx;
  c.save();
  c.strokeStyle = '#5b93ff';
  c.lineWidth = 1 / state.zoom;
  c.setLineDash([4 / state.zoom, 3 / state.zoom]);
  c.strokeRect(b.x - 1 / state.zoom, b.y - 1 / state.zoom, b.w + 2 / state.zoom, b.h + 2 / state.zoom);
  c.setLineDash([]);
  if (['Rect', 'Mosaic', 'Blur'].includes(l.type)) {
    const s = 7 / state.zoom;
    const pts = [
      [b.x, b.y], [b.x + b.w / 2, b.y], [b.x + b.w, b.y],
      [b.x + b.w, b.y + b.h / 2], [b.x + b.w, b.y + b.h],
      [b.x + b.w / 2, b.y + b.h], [b.x, b.y + b.h], [b.x, b.y + b.h / 2],
    ];
    c.fillStyle = '#fff';
    pts.forEach(([x, y]) => {
      c.beginPath();
      c.rect(x - s / 2, y - s / 2, s, s);
      c.fill();
      c.stroke();
    });
  }
  c.restore();
}

function draw() {
  if (!state.img) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, state.imgW, state.imgH);
  ctx.drawImage(state.img, 0, 0);
  state.layers.forEach((l, i) => drawLayer(l, i === state.selected));
  if (state.draft) drawLayer(state.draft, false);
}

/**
 * 导出用快照：先临时清掉选中框和未提交的草稿，出图后再还原。
 * 直接 canvas.toDataURL() 会把选中图层的虚线框和 8 个白色手柄一起烘进
 * 保存的 flat、导出的 PNG 和钉图，所以所有对外产物都必须走这里。
 */
function exportDataUrl(type, quality) {
  const prevSelected = state.selected;
  const prevDraft = state.draft;
  state.selected = -1;
  state.draft = null;
  draw();
  const url = canvas.toDataURL(type, quality);
  state.selected = prevSelected;
  state.draft = prevDraft;
  draw();
  return url;
}

/* ------------------------------ 历史 ------------------------------ */
function snapshot() {
  return JSON.stringify(state.layers);
}
function pushHistory() {
  state.history = state.history.slice(0, state.hIndex + 1);
  state.history.push(snapshot());
  if (state.history.length > 60) state.history.shift();
  state.hIndex = state.history.length - 1;
  state.dirty = true;
  updateTitle();
}
function undo() {
  if (state.hIndex <= 0) return;
  state.hIndex -= 1;
  state.layers = JSON.parse(state.history[state.hIndex]);
  state.selected = -1;
  renderLayerList();
  draw();
  updateTitle();
}
function redo() {
  if (state.hIndex >= state.history.length - 1) return;
  state.hIndex += 1;
  state.layers = JSON.parse(state.history[state.hIndex]);
  state.selected = -1;
  renderLayerList();
  draw();
  updateTitle();
}

/* ------------------------------ 坐标与命中 ------------------------------ */
function toImage(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - r.left) / r.width) * state.imgW,
    y: ((e.clientY - r.top) / r.height) * state.imgH,
  };
}

function hitTest(p) {
  for (let i = state.layers.length - 1; i >= 0; i -= 1) {
    const l = state.layers[i];
    const b = bboxOf(l);
    if (!b) continue;
    const pad = (l.thickness || 4) + 4;
    if (p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad) return i;
  }
  return -1;
}

function handleAt(p) {
  if (state.selected < 0) return -1;
  const l = state.layers[state.selected];
  if (!l || !['Rect', 'Mosaic', 'Blur'].includes(l.type)) return -1;
  const s = 9 / state.zoom;
  const b = bboxOf(l);
  const pts = [
    [b.x, b.y], [b.x + b.w / 2, b.y], [b.x + b.w, b.y],
    [b.x + b.w, b.y + b.h / 2], [b.x + b.w, b.y + b.h],
    [b.x + b.w / 2, b.y + b.h], [b.x, b.y + b.h], [b.x, b.y + b.h / 2],
  ];
  for (let i = 0; i < pts.length; i += 1) {
    if (Math.abs(p.x - pts[i][0]) <= s && Math.abs(p.y - pts[i][1]) <= s) return i;
  }
  return -1;
}

/* ------------------------------ 交互 ------------------------------ */
canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || state.editingText) return;
  const p = toImage(e);
  canvas.setPointerCapture(e.pointerId);

  if (state.tool === 'select') {
    const h = handleAt(p);
    if (h >= 0) {
      state.drag = { mode: 'resize', handle: h, start: p, orig: JSON.parse(JSON.stringify(state.layers[state.selected])) };
      return;
    }
    const idx = hitTest(p);
    state.selected = idx;
    if (idx >= 0) {
      state.drag = { mode: 'move', start: p, orig: JSON.parse(JSON.stringify(state.layers[idx])) };
    }
    renderLayerList();
    draw();
    return;
  }

  if (state.tool === 'text') {
    openTextInput(p, null);
    return;
  }

  if (state.tool === 'sequence') {
    const count = state.layers.filter((l) => l.type === 'Sequence').length + 1;
    state.layers.push({ type: 'Sequence', x: p.x, y: p.y, number: count, color: state.color, fontSize: state.fontSize });
    state.selected = state.layers.length - 1;
    pushHistory();
    renderLayerList();
    draw();
    return;
  }

  if (state.tool === 'rect' || state.tool === 'mosaic' || state.tool === 'blur') {
    state.draft = {
      type: state.tool === 'rect' ? 'Rect' : state.tool === 'mosaic' ? 'Mosaic' : 'Blur',
      x: p.x, y: p.y, w: 0, h: 0, x0: p.x, y0: p.y,
      color: state.color, thickness: state.thickness, blockSize: state.blockSize, radius: state.blurRadius,
    };
  } else if (state.tool === 'arrow') {
    state.draft = { type: 'Arrow', from: p, to: p, color: state.color, thickness: state.thickness };
  } else if (state.tool === 'pen' || state.tool === 'highlight') {
    state.draft = { type: state.tool === 'pen' ? 'Pen' : 'Highlight', points: [p], color: state.color, thickness: state.thickness };
  }
  draw();
});

canvas.addEventListener('pointermove', (e) => {
  const p = toImage(e);
  if (state.drag) {
    const l = state.layers[state.selected];
    if (!l) return;
    const dx = p.x - state.drag.start.x;
    const dy = p.y - state.drag.start.y;
    if (state.drag.mode === 'move') {
      moveLayer(l, state.drag.orig, dx, dy);
    } else {
      resizeLayer(l, state.drag.orig, state.drag.handle, dx, dy);
    }
    draw();
    return;
  }
  if (state.draft) {
    const d = state.draft;
    if (d.type === 'Rect' || d.type === 'Mosaic' || d.type === 'Blur') {
      d.x = Math.min(d.x0, p.x);
      d.y = Math.min(d.y0, p.y);
      d.w = Math.abs(p.x - d.x0);
      d.h = Math.abs(p.y - d.y0);
    } else if (d.type === 'Arrow') {
      d.to = p;
    } else {
      d.points.push(p);
    }
    draw();
  }
});

canvas.addEventListener('pointerup', () => {
  if (state.drag) {
    const l = state.layers[state.selected];
    if (l) pushHistory();
    state.drag = null;
    renderLayerList();
    draw();
    return;
  }
  if (state.draft) {
    const d = state.draft;
    const tooSmall =
      (d.type === 'Rect' || d.type === 'Mosaic' || d.type === 'Blur') && (d.w < 4 || d.h < 4);
    if (!tooSmall) {
      state.layers.push(d);
      state.selected = state.layers.length - 1;
      pushHistory();
    }
    state.draft = null;
    renderLayerList();
    draw();
  }
});

canvas.addEventListener('dblclick', (e) => {
  const p = toImage(e);
  const idx = hitTest(p);
  if (idx >= 0 && state.layers[idx].type === 'Text') {
    state.selected = idx;
    openTextInput({ x: state.layers[idx].x, y: state.layers[idx].y }, state.layers[idx]);
  }
});

wrap.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 0.9));
}, { passive: false });

function moveLayer(l, orig, dx, dy) {
  switch (l.type) {
    case 'Text':
    case 'Sequence':
      l.x = orig.x + dx;
      l.y = orig.y + dy;
      break;
    case 'Arrow':
      l.from = { x: orig.from.x + dx, y: orig.from.y + dy };
      l.to = { x: orig.to.x + dx, y: orig.to.y + dy };
      break;
    case 'Pen':
    case 'Highlight':
      l.points = orig.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
      break;
    default:
      l.x = orig.x + dx;
      l.y = orig.y + dy;
  }
}

function resizeLayer(l, orig, handle, dx, dy) {
  let x1 = orig.x;
  let y1 = orig.y;
  let x2 = orig.x + orig.w;
  let y2 = orig.y + orig.h;
  const left = [0, 6, 7].includes(handle);
  const right = [2, 3, 4].includes(handle);
  const top = [0, 1, 2].includes(handle);
  const bottom = [4, 5, 6].includes(handle);
  if (left) x1 = Math.min(orig.x + dx, x2 - 8);
  if (right) x2 = Math.max(orig.x + orig.w + dx, x1 + 8);
  if (top) y1 = Math.min(orig.y + dy, y2 - 8);
  if (bottom) y2 = Math.max(orig.y + orig.h + dy, y1 + 8);
  l.x = x1;
  l.y = y1;
  l.w = x2 - x1;
  l.h = y2 - y1;
}

/* ------------------------------ 文字输入 ------------------------------ */
function openTextInput(p, existing) {
  const box = $('#textEdit');
  const area = $('#textArea');
  const r = canvas.getBoundingClientRect();
  const wr = wrap.getBoundingClientRect();
  box.style.left = r.left - wr.left + wrap.scrollLeft + p.x * state.zoom + 'px';
  box.style.top = r.top - wr.top + wrap.scrollTop + p.y * state.zoom + 'px';
  box.classList.remove('hidden');
  area.value = existing ? existing.content : '';
  area.focus();
  state.editingText = { p, existing };
}

function commitText() {
  const box = $('#textEdit');
  const value = $('#textArea').value;
  const ed = state.editingText;
  box.classList.add('hidden');
  state.editingText = null;
  if (!ed || !value.trim()) return;
  if (ed.existing) {
    ed.existing.content = value;
  } else {
    state.layers.push({ type: 'Text', x: ed.p.x, y: ed.p.y, content: value, fontSize: state.fontSize, color: state.color });
    state.selected = state.layers.length - 1;
  }
  pushHistory();
  renderLayerList();
  draw();
}

$('#textOk').addEventListener('click', commitText);
$('#textCancel').addEventListener('click', () => {
  $('#textEdit').classList.add('hidden');
  state.editingText = null;
});
$('#textArea').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    commitText();
  }
  if (e.key === 'Escape') {
    $('#textEdit').classList.add('hidden');
    state.editingText = null;
  }
});

/* ------------------------------ 图层列表 ------------------------------ */
const KIND = { Rect: '矩形', Arrow: '箭头', Text: '文字', Sequence: '序号', Pen: '画笔', Highlight: '高亮', Mosaic: '马赛克', Blur: '模糊' };

function renderLayerList() {
  const box = $('#layerList');
  $('#layerCount').textContent = state.layers.length ? `· ${state.layers.length}` : '';
  if (!state.layers.length) {
    box.innerHTML = '<p class="hint">还没有标注图层</p>';
    return;
  }
  box.innerHTML = state.layers
    .map(
      (l, i) => `<div class="layer-row ${i === state.selected ? 'active' : ''}" data-i="${i}">
        <span class="idx">${i + 1}</span>
        <span class="kind">${KIND[l.type] || l.type}${l.type === 'Text' ? ' · ' + String(l.content).slice(0, 8) : ''}</span>
        <button class="layer-del" data-del="${i}" title="删除图层">×</button>
      </div>`
    )
    .join('');
}

$('#layerList').addEventListener('click', (e) => {
  const del = e.target.closest('[data-del]');
  if (del) {
    const i = Number(del.dataset.del);
    state.layers.splice(i, 1);
    state.selected = -1;
    pushHistory();
    renderLayerList();
    draw();
    return;
  }
  const row = e.target.closest('.layer-row');
  if (!row) return;
  state.selected = Number(row.dataset.i);
  renderLayerList();
  draw();
});

/* ------------------------------ 工具栏 ------------------------------ */
const TOOL_KEYS = { v: 'select', r: 'rect', a: 'arrow', t: 'text', n: 'sequence', p: 'pen', h: 'highlight', m: 'mosaic', b: 'blur' };

function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll('.tool[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  canvas.className = tool === 'select' ? 'tool-select' : '';
  if (tool !== 'select') state.selected = -1;
  draw();
}

$('#toolBar').addEventListener('click', (e) => {
  const b = e.target.closest('.tool[data-tool]');
  if (b) setTool(b.dataset.tool);
});
$('#btnUndo').addEventListener('click', undo);
$('#btnRedo').addEventListener('click', redo);

/* 色板 */
$('#swatches').innerHTML = PALETTE.map(
  (c, i) => `<button class="swatch ${i === 0 ? 'active' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`
).join('');
$('#swatches').addEventListener('click', (e) => {
  const b = e.target.closest('.swatch');
  if (!b) return;
  state.color = b.dataset.color;
  document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === b));
  if (state.selected >= 0) {
    const l = state.layers[state.selected];
    if ('color' in l) {
      l.color = state.color;
      pushHistory();
      draw();
    }
  }
});

$('#thickness').addEventListener('input', (e) => {
  state.thickness = Number(e.target.value);
  $('#thickVal').textContent = state.thickness;
});
$('#fontSize').addEventListener('input', (e) => {
  state.fontSize = Number(e.target.value);
  $('#fontVal').textContent = state.fontSize;
});
$('#blockSize').addEventListener('input', (e) => {
  state.blockSize = Number(e.target.value);
  $('#blockVal').textContent = state.blockSize;
});
$('#blurRadius').addEventListener('input', (e) => {
  state.blurRadius = Number(e.target.value);
  $('#blurVal').textContent = state.blurRadius;
});

$('#zoomIn').addEventListener('click', () => setZoom(state.zoom * 1.15));
$('#zoomOut').addEventListener('click', () => setZoom(state.zoom / 1.15));
$('#zoomFit').addEventListener('click', fitZoom);
$('#zoom100').addEventListener('click', () => setZoom(1));

/* ------------------------------ 键盘 ------------------------------ */
window.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'textarea' || tag === 'input') return;
  if (e.ctrlKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    save();
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected >= 0) {
    e.preventDefault();
    state.layers.splice(state.selected, 1);
    state.selected = -1;
    pushHistory();
    renderLayerList();
    draw();
    return;
  }
  if (e.key === 'Escape') setTool('select');
  const k = e.key.toLowerCase();
  if (!e.ctrlKey && TOOL_KEYS[k]) setTool(TOOL_KEYS[k]);
});

/* ------------------------------ 载入 ------------------------------ */
async function load() {
  if (!shotId) {
    toast('缺少截图参数');
    return;
  }
  const res = await API.shotGet(shotId);
  if (!res.ok) {
    toast(res.error || '加载失败');
    return;
  }
  state.shot = res.shot;
  state.ocr = res.ocr;
  state.layers = Array.isArray(res.layers) ? res.layers : [];
  state.history = [snapshot()];
  state.hIndex = 0;
  $('#shotTitle').textContent = '截图 ' + shotId;
  $('#shotMeta').textContent = `${res.shot.width || '?'} × ${res.shot.height || '?'} · ${res.shot.source || ''}`;
  $('#idxToggle').checked = (res.manifest && res.manifest.ocr_status) !== 'skipped';
  renderOcr(res.ocr);

  const img = new Image();
  img.onload = () => {
    state.img = img;
    state.imgW = img.naturalWidth;
    state.imgH = img.naturalHeight;
    canvas.width = state.imgW;
    canvas.height = state.imgH;
    $('#dimText').textContent = `${state.imgW} × ${state.imgH} px`;
    // 默认 100% 打开：按窗口缩放会把像素压小、看起来发虚（之前默认 fit 到 55%，很容易被当成"截图不清晰"）
    setZoom(1);
    renderLayerList();
    draw();
  };
  img.onerror = () => toast('原图加载失败');
  // crossOrigin 必须在设 src 之前。asset 协议响应带
  // Access-Control-Allow-Origin: <window_origin>，带上它之后图仍然走文件流加载，
  // 但 drawImage 不再污染 canvas，保存时不会抛 Tainted canvases。
  // 直接传 base64 会多付「读文件 + base64 编码 + 几 MB IPC」的钱，大图打开明显更慢。
  img.crossOrigin = 'anonymous';
  const useAsset = () => {
    const u = toFileUrl(res.shot.original);
    if (u) img.src = u;
    else if (API.mediaDataUrl) {
      API.mediaDataUrl(res.shot.original)
        .then((d) => {
          if (d && d.ok && d.dataUrl) img.src = d.dataUrl;
          else toast('原图地址无法解析');
        })
        .catch(() => toast('原图加载失败'));
    } else toast('原图地址无法解析');
  };
  useAsset();
}

function renderOcr(ocr) {
  const badge = $('#ocrBadge');
  if (!ocr || !ocr.text) {
    badge.textContent = '未识别';
    badge.className = 'badge';
    $('#ocrText').textContent = '还没有识别结果。点击右上角「识别文字」在本机执行 OCR。';
    $('#btnCopyOcr').disabled = true;
    $('#ocrMeta').textContent = '';
    return;
  }
  badge.textContent = '已识别';
  badge.className = 'badge ok';
  $('#ocrText').textContent = ocr.text;
  $('#btnCopyOcr').disabled = false;
  $('#ocrMeta').textContent = [ocr.language, ocr.ms ? ocr.ms + ' ms' : ''].filter(Boolean).join(' · ');
}

/* ------------------------------ 保存 / 导出 ------------------------------ */
function updateTitle() {
  document.title = (state.dirty ? '• ' : '') + '截图编辑 · DeskFlow';
}

async function save(silent = false) {
  try {
    const flat = exportDataUrl('image/webp', 0.92);
    const res = await API.shotSave({ id: shotId, layers: state.layers, flatDataUrl: flat });
    if (!res.ok) throw new Error(res.error);
    state.dirty = false;
    updateTitle();
    if (!silent) toast('已保存：图层可继续编辑，扁平副本已更新', 'ok');
    return true;
  } catch (e) {
    toast('保存失败：' + (e.message || e), 'err');
    return false;
  }
}

$('#btnSave').addEventListener('click', () => save());

$('#btnExport').addEventListener('click', async () => {
  const dataUrl = exportDataUrl('image/png');
  const res = await API.saveFileDialog({
    defaultName: `${shotId}.png`,
    filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    dataUrl,
  });
  if (res.ok) toast('已导出到 ' + res.path, 'ok');
});

$('#btnPin').addEventListener('click', async () => {
  const ok = await save(true);
  if (!ok) return;
  await API.shotPin({ id: shotId, width: state.imgW, height: state.imgH });
  toast('已钉在屏幕上，Esc 关闭，Ctrl+Alt+P 切换穿透');
});

$('#btnOcr').addEventListener('click', async () => {
  toast('正在本机识别…');
  const res = await API.shotOcr(shotId);
  if (res.ok) {
    state.ocr = res.ocr;
    renderOcr(res.ocr);
    if (res.ocr.ok) toast(`识别完成：${(res.ocr.text || '').length} 个字符`, 'ok');
    else toast(res.ocr.detail || res.ocr.error || '识别失败', 'err');
  } else toast(res.error, 'err');
});

$('#btnCopyOcr').addEventListener('click', () => {
  const text = $('#ocrText').textContent || '';
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    toast('文字已复制', 'ok');
  } catch (_) {
    toast('复制失败', 'err');
  }
  ta.remove();
});

$('#idxToggle').addEventListener('change', async (e) => {
  const on = e.target.checked;
  const res = await API.shotSetIndex({ id: shotId, index: on });
  if (!res.ok) return toast(res.error, 'err');
  toast(on ? '已加入索引，正在后台 OCR' : '已从索引中移除（文件仍保留）', 'ok');
  if (on) setTimeout(async () => {
    const r = await API.shotGet(shotId);
    if (r.ok) {
      state.ocr = r.ocr;
      renderOcr(r.ocr);
    }
  }, 2600);
});

$('#btnBack').addEventListener('click', async () => {
  if (state.dirty) await save(true);
  window.close();
});

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 'Enter') save();
});

load();
