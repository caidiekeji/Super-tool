'use strict';
/**
 * 抓屏结果体检 + 快捷键校验（纯函数，方便单测）
 *
 * 为什么需要这个：Windows 上 DWM 把窗口从合成层摘掉不是同步的。主窗口刚 hide()
 * 就抓屏，偶发拿到一整帧黑色（或者只剩壁纸的残帧），用户看到的就是"偶尔黑屏"。
 * 这里给抓到的帧算亮度统计，判定"这就是一张废片"，让调用方重抓，而不是把黑图交给用户。
 */

/** nativeImage.toBitmap() 是 BGRA（非预乘）；这里按 BT.601 粗算亮度 */
function lumaStats(rgba, opts = {}) {
  const buf = rgba || [];
  const total = Math.floor(buf.length / 4);
  if (!total) return { sampled: 0, mean: 0, darkRatio: 1 };
  const stride = Math.max(1, opts.step || 4); // 大图抽样，够快也够准
  const darkLuma = opts.darkLuma == null ? 12 : opts.darkLuma;
  let sum = 0;
  let dark = 0;
  let n = 0;
  for (let i = 0; i < total; i += stride) {
    const o = i * 4;
    const y = 0.114 * buf[o] + 0.587 * buf[o + 1] + 0.299 * buf[o + 2];
    sum += y;
    if (y < darkLuma) dark += 1;
    n += 1;
  }
  return { sampled: n, mean: n ? sum / n : 0, darkRatio: n ? dark / n : 1 };
}

/** 采样点里 >=96% 都是近黑，且平均亮度 <=10，才算废片（深色壁纸不会被误判） */
function isMostlyBlack(stats, opts = {}) {
  if (!stats || !stats.sampled) return true;
  const mean = opts.mean == null ? 10 : opts.mean;
  const ratio = opts.ratio == null ? 0.96 : opts.ratio;
  return stats.darkRatio >= ratio && stats.mean <= mean;
}

/**
 * 注册成全局热键就等于"抢走全系统的这个按键"。所以下面两类必须拒绝：
 *  1) 只有 Shift / 没有硬修饰键的组合（Shift+Z、F8）：正常打字都会触发；
 *  2) 系统与通用编辑快捷键（Ctrl+C/V/X/Z/A/S/F…）：截图工具占了 Ctrl+X，
 *     用户在任何一个软件里剪切都会变成截图 —— 这是"静默破坏别人功能"，必须挡住。
 */
const RESERVED = new Set([
  'control+c', 'control+v', 'control+x', 'control+z', 'control+a', 'control+s',
  'control+f', 'control+p', 'control+n', 'control+o', 'control+w', 'control+t',
  'control+r', 'control+d', 'control+g', 'control+h', 'control+j', 'control+k',
  'control+l', 'control+u', 'control+y', 'control+b', 'control+i', 'control+m',
  'control+1', 'control+2', 'control+3', 'control+4', 'control+5',
  'control+shift+c', 'control+shift+v',
  'alt+f4', 'alt+tab', 'alt+esc', 'alt+space',
]);

/** 归一化：Control/ctrl → control，Super/Win/Command → super，修饰键排序，键名小写 */
function canonicalAccel(accel) {
  const parts = String(accel || '').split('+').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return '';
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1).map((m) => {
    if (m === 'control' || m === 'ctrl' || m === 'cmdorctrl') return 'control';
    if (m === 'super' || m === 'win' || m === 'meta' || m === 'command' || m === 'cmd') return 'super';
    return m;
  });
  mods.sort();
  return mods.concat(key).join('+');
}
function checkAccel(accel) {
  const a = String(accel || '').trim();
  if (!a) return { ok: false, error: '快捷键不能为空' };
  const parts = a.split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return { ok: false, error: '必须包含修饰键（Ctrl / Alt / Win）+ 一个按键' };
  const mods = parts.slice(0, -1).map((s) => s.toLowerCase());
  const hasHard = mods.some((m) => m === 'control' || m === 'ctrl' || m === 'alt' || m === 'super' || m === 'command' || m === 'meta' || m === 'win');
  if (!hasHard) return { ok: false, error: '只用 Shift 的组合会抢走正常打字，请加上 Ctrl / Alt / Win' };
  const canon = canonicalAccel(a);
  if (RESERVED.has(canon)) {
    return { ok: false, error: `${a} 是系统/通用编辑快捷键，注册后全系统的这个操作都会变成截图，请换成带 Shift 的组合` };
  }
  return { ok: true, accel: a };
}

function needsMigration(accel) {
  const r = checkAccel(accel);
  return !r.ok;
}

module.exports = { lumaStats, isMostlyBlack, checkAccel, needsMigration, canonicalAccel, RESERVED };
