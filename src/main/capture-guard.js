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
 * 全局快捷键必须是"组合键"：只有 Shift 或什么都没有的键位（Shift+Z、F8、字母）
 * 会被 globalShortcut 抢走全系统输入 —— 用户打字按 Shift+Z 都会触发截图。
 */
function checkAccel(accel) {
  const a = String(accel || '').trim();
  if (!a) return { ok: false, error: '快捷键不能为空' };
  const parts = a.split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return { ok: false, error: '必须包含修饰键（Ctrl / Alt / Win）+ 一个按键' };
  const mods = parts.slice(0, -1).map((s) => s.toLowerCase());
  const hasHard = mods.some((m) => m === 'control' || m === 'ctrl' || m === 'alt' || m === 'super' || m === 'command' || m === 'meta' || m === 'win');
  if (!hasHard) return { ok: false, error: '只用 Shift 的组合会抢走正常打字，请加上 Ctrl / Alt / Win' };
  return { ok: true, accel: a };
}

function needsMigration(accel) {
  const r = checkAccel(accel);
  return !r.ok;
}

module.exports = { lumaStats, isMostlyBlack, checkAccel, needsMigration };
