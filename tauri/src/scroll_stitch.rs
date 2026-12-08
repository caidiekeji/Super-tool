//! 滚动长截图的对齐算法。
//!
//! 刻意做成纯逻辑、不依赖 tauri，这样能被 core-tests 直接 `#[path]` 引用实测，
//! 而不用等 Windows 上真的滚一次屏。
//!
//! 三条约束来自原版 1.16.1 踩过的坑：
//!  1. **吸顶栏 / 固定底栏每帧都一样**。它们参与匹配会让「长图末尾 ↔ 新帧顶部」永远对不上，
//!     整段丢帧；就算对上了，也会把这条栏一行行重复贴进长图。所以既不参与匹配、也不入图。
//!  2. **重复纹理**（表格、代码行）会挑到一个「看着也像」的错偏移。必须要求最优解明显优于次优解。
//!  3. 整段逐像素比太慢（4K 一帧上百 ms，抓帧间隔只有 360ms），只比一窄条签名。

/// 一行压成多少个灰度桶。原版按宽度自适应（≥900 用 96），这里统一 96：
/// 32 桶在 2880 宽下每桶跨 90 像素，表格的细线会被抹平，实测比 96 桶更容易错位。
pub const SIG_COLS: u32 = 96;

/// 参与比对的内容条带高度占帧高的比例。
pub const STRIP_RATIO: f32 = 0.16;

/// 条带最小/最大行数。
pub const STRIP_MIN: u32 = 20;
pub const STRIP_MAX: u32 = 96;

/// 平均绝对差低于它才算「这两段是同一片内容」。
pub const MATCH: f32 = 6.0;

/// 最优与次优的分数差小于它，视为不可信（重复纹理），宁可丢这一帧也不错拼。
pub const AMBIGUOUS_GAP: f32 = 0.8;

/// 固定栏最多占帧高的比例，超过就不信这个判定了。
pub const FIXED_MAX_RATIO: f32 = 0.35;

/// 单行的灰度签名（`cols` 个桶，按宽度等距取样）。
pub fn row_sig(buf: &[u8], w: u32, row: u32, cols: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(cols as usize);
    if w == 0 || cols == 0 {
        return out;
    }
    let base = row as usize * w as usize * 4;
    let step = (w / cols).max(1);
    for c in 0..cols {
        let col = ((c * step) as usize).min(w as usize - 1);
        let idx = base + col * 4;
        if idx + 2 < buf.len() {
            let g = (0.114 * buf[idx] as f32
                + 0.587 * buf[idx + 1] as f32
                + 0.299 * buf[idx + 2] as f32) as u8;
            out.push(g);
        } else {
            out.push(0);
        }
    }
    out
}

/// 多行的签名拼成一整块，便于连续比对。
pub fn band_sig(buf: &[u8], w: u32, from: u32, rows: u32, cols: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity((rows * cols) as usize);
    for r in 0..rows {
        out.extend_from_slice(&row_sig(buf, w, from + r, cols));
    }
    out
}

/// 找出首帧与第二帧「完全一致」的顶部/底部连续行数。
///
/// 只在顶部和底部各看最多 `h * FIXED_MAX_RATIO` 行；中间内容滚动了，不会误判。
/// 要求连续一致，且单行差异阈值极严（逐桶差 ≤ 2）：吸顶栏是像素级不变的，
/// 而内容区即使纯色也会因为压缩噪声抖一点，用它把两者分开。
pub fn static_bands(first: &[u8], second: &[u8], w: u32, h: u32) -> (u32, u32) {
    if w == 0 || h < 8 || first.len() < (w as usize * h as usize * 4) {
        return (0, 0);
    }
    if second.len() < (w as usize * h as usize * 4) {
        return (0, 0);
    }
    let cap = ((h as f32) * FIXED_MAX_RATIO) as u32;
    let same_row = |row: u32| -> bool {
        let a = row_sig(first, w, row, SIG_COLS);
        let b = row_sig(second, w, row, SIG_COLS);
        a.iter()
            .zip(b.iter())
            .all(|(x, y)| (*x as i32 - *y as i32).abs() <= 2)
    };
    let mut top = 0u32;
    while top < cap && same_row(top) {
        top += 1;
    }
    let mut bottom = 0u32;
    while bottom < cap && same_row(h - 1 - bottom) {
        bottom += 1;
    }
    // 顶和底不能重叠（否则整帧都被当成固定栏）
    if top + bottom >= h {
        return (0, 0);
    }
    (top, bottom)
}

/// 一次对齐的结果。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Overlap {
    /// 重叠行数（长图末尾 = 新帧内容区开头）
    pub rows: u32,
    /// 最优与次优太接近，这一帧不可信
    pub ambiguous: bool,
}

/// 在 `tail`（长图末尾若干行）里找 `frame` 内容区顶部的匹配位移。
///
/// - `top_fixed` / `bottom_fixed`：首帧比对出来的固定栏行数，两侧都不参与匹配
/// - 返回 `None` 表示「接不上」，调用方应丢这一帧而不是硬拼
#[allow(clippy::too_many_arguments)]
pub fn find_overlap(
    tail: &[u8],
    w: u32,
    tail_h: u32,
    frame: &[u8],
    h: u32,
    top_fixed: u32,
    bottom_fixed: u32,
    min_off: u32,
    max_off_cap: u32,
) -> Option<Overlap> {
    let content_h = h.saturating_sub(top_fixed + bottom_fixed);
    let strip = ((content_h as f32 * STRIP_RATIO) as u32).clamp(STRIP_MIN, STRIP_MAX);
    if content_h < strip * 2 || tail_h < strip {
        return None;
    }
    // 内容区顶部（跳过吸顶栏）的签名
    let top_sig = band_sig(frame, w, top_fixed, strip, SIG_COLS);

    let max_off = max_off_cap
        .min(content_h.saturating_sub(strip))
        .min(tail_h.saturating_sub(strip));
    if max_off <= min_off {
        return None;
    }

    // 粗搜：整段扫一遍，同时记最优和「与最优不相邻」的次优
    let cols = SIG_COLS as usize;
    let gap_min = (strip / 2).max(4);
    let mut best = (u32::MAX, f32::MAX);
    let mut second = f32::MAX;
    let mut off = min_off;
    while off <= max_off {
        // 长图末尾往上 off 行开始的一段，应当等于新帧内容区顶部
        let from = tail_h - off;
        let tail_sig = band_sig(tail, w, from, strip, SIG_COLS);
        let mut sum: u64 = 0;
        for i in 0..(strip as usize * cols) {
            let x = tail_sig.get(i).copied().unwrap_or(0) as i32;
            let y = top_sig.get(i).copied().unwrap_or(0) as i32;
            sum += (x - y).unsigned_abs() as u64;
        }
        let mean = sum as f32 / (strip as f32 * cols as f32);
        if mean < best.1 {
            // 原来的最优降级为次优
            if best.0 != u32::MAX && best.0.abs_diff(off) >= gap_min {
                second = second.min(best.1);
            }
            best = (off, mean);
        } else if best.0 != u32::MAX && best.0.abs_diff(off) >= gap_min && mean < second {
            second = mean;
        }
        off += 2;
    }

    if best.0 == u32::MAX || best.1 > MATCH {
        return None;
    }
    // 重复纹理：次优和最优几乎一样好，说明找到的不是唯一解
    let ambiguous = second.is_finite() && second < best.1 + AMBIGUOUS_GAP;
    if ambiguous {
        return Some(Overlap { rows: best.0, ambiguous: true });
    }

    // 邻域细化到单行
    let lo = best.0.saturating_sub(3).max(min_off);
    let hi = (best.0 + 3).min(max_off);
    let mut fine = best;
    for off in lo..=hi {
        let from = tail_h - off;
        let tail_sig = band_sig(tail, w, from, strip, SIG_COLS);
        let mut sum: u64 = 0;
        for i in 0..(strip as usize * cols) {
            let x = tail_sig.get(i).copied().unwrap_or(0) as i32;
            let y = top_sig.get(i).copied().unwrap_or(0) as i32;
            sum += (x - y).unsigned_abs() as u64;
        }
        let mean = sum as f32 / (strip as f32 * cols as f32);
        if mean < fine.1 {
            fine = (off, mean);
        }
    }
    if fine.1 > MATCH {
        return None;
    }
    Some(Overlap { rows: fine.0, ambiguous: false })
}
