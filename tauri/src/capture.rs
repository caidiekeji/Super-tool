//! 抓屏：每块屏各抓一张，物理像素。
//!
//! 用 xcap 0.9 取代 screenshots 0.8：
//! 旧库自报 `display_info.scale_factor` 恒为 1（实测 1.75 的屏也报 1），
//! 只能拿物理矩形去 tao 的 monitor 列表里反查缩放，属于绕路。
//! xcap 的 `Monitor::scale_factor()` 与 `capture_image()` 同源，尺子自带且自洽。
//!
//! tao 那侧仍保留一份缩放作为交叉校验：两边不一致时写日志并在自检页标红，
//! 因为这正是过去「底图被压扁 / 只铺左上角」的根因所在。

use serde::Serialize;
use tauri::AppHandle;

use crate::log;
use crate::paths;

#[derive(Serialize, Clone)]
pub struct DisplayShot {
    pub index: usize,
    pub path: String,
    pub width: u32,
    pub height: u32,
    /// 该屏在虚拟桌面里的物理原点（多屏可为负）
    pub px: i32,
    pub py: i32,
    pub scale: f64,
    pub logical_width: f64,
    pub logical_height: f64,
}

/// 用物理矩形去 tao 的显示器列表里认领缩放比（交叉校验用）
pub fn tao_scale(app: &AppHandle, x: i32, y: i32, w: u32, h: u32) -> f64 {
    if let Ok(monitors) = app.available_monitors() {
        for m in monitors.iter() {
            let p = m.position();
            let s = m.size();
            if p.x == x && p.y == y && s.width == w && s.height == h {
                let sf = m.scale_factor();
                if sf > 0.5 {
                    return sf;
                }
            }
        }
    }
    1.0
}

pub fn capture_all(app: &AppHandle) -> Result<Vec<DisplayShot>, String> {
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举屏幕失败：{e}"))?;
    if monitors.is_empty() {
        return Err("没有找到可捕获的屏幕".into());
    }
    let mut out = Vec::new();
    for (i, m) in monitors.iter().enumerate() {
        let x = m.x().map_err(|e| format!("读屏幕坐标失败：{e}"))?;
        let y = m.y().map_err(|e| format!("读屏幕坐标失败：{e}"))?;
        let w = m.width().map_err(|e| format!("读屏幕尺寸失败：{e}"))?;
        let h = m.height().map_err(|e| format!("读屏幕尺寸失败：{e}"))?;
        let raw_scale = m.scale_factor().map_err(|e| format!("读缩放失败：{e}"))? as f64;
        let scale = if raw_scale > 0.1 { raw_scale } else { 1.0 };
        let tao_sf = tao_scale(app, x, y, w, h);
        if (scale - tao_sf).abs() > 0.01 {
            log::info(&format!(
                "缩放来源不一致：xcap={scale:.3} tao={tao_sf:.3} 屏 {w}×{h} @ ({x},{y})，以 xcap 为准"
            ));
        }
        let raw = m.capture_image().map_err(|e| format!("抓屏失败：{e}"))?;
        // xcap 自带一份 image 依赖（与工程里的 image 不是同一个 crate 实例），
        // 所以先按裸像素转成本工程的 RgbaImage，再做裁剪与保存。
        let (rw, rh) = (raw.width(), raw.height());
        let img0 = image::RgbaImage::from_raw(rw, rh, raw.into_raw())
            .ok_or_else(|| format!("抓图缓冲格式异常：{rw}×{rh}"))?;
        // 抓到的 buffer 不一定是这块屏的尺寸（旧库实测出现过 2880×2850 而屏幕是 2880×1800），
        // 以显示器上报的物理尺寸为准裁掉多余部分，否则底图会被压扁或显示错位。
        let tw = w.min(rw);
        let th = h.min(rh);
        let img = if rw != tw || rh != th {
            log::info(&format!(
                "抓屏尺寸与显示器不一致：抓 {rw}×{rh} / 屏 {w}×{h}，按屏幕裁剪"
            ));
            image::imageops::crop_imm(&img0, 0, 0, tw, th).to_image()
        } else {
            img0
        };
        let path = paths::tmp_dir().join(format!("overlay-{i}.png"));
        img.save(&path).map_err(|e| format!("写入抓屏失败：{e}"))?;
        out.push(DisplayShot {
            index: i,
            path: path.to_string_lossy().to_string(),
            width: img.width(),
            height: img.height(),
            px: x,
            py: y,
            scale,
            logical_width: img.width() as f64 / scale,
            logical_height: img.height() as f64 / scale,
        });
    }
    Ok(out)
}

/// 只枚举不抓屏：自检页用，核对「物理像素 / 逻辑像素 / 缩放」三者是否自洽。
/// `scaleMatch` 是 xcap 与 tao 两侧缩放是否一致——过去底图错位的根因就在这里。
#[derive(Serialize, Clone)]
pub struct ScreenInfo {
    pub index: usize,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub logical_width: f64,
    pub logical_height: f64,
    pub scale: f64,
    pub tao_scale: f64,
    pub scale_match: bool,
    pub primary: bool,
}

pub fn screens_info(app: &AppHandle) -> Vec<ScreenInfo> {
    let mut out = Vec::new();
    let Ok(monitors) = xcap::Monitor::all() else {
        return out;
    };
    for (i, m) in monitors.iter().enumerate() {
        let x = m.x().unwrap_or(0);
        let y = m.y().unwrap_or(0);
        let width = m.width().unwrap_or(0);
        let height = m.height().unwrap_or(0);
        let primary = m.is_primary().unwrap_or(false);
        let raw = m.scale_factor().map(|v| v as f64).unwrap_or(1.0);
        let scale = if raw > 0.1 { raw } else { 1.0 };
        let tao_sf = tao_scale(app, x, y, width, height);
        out.push(ScreenInfo {
            index: i,
            x,
            y,
            width,
            height,
            logical_width: width as f64 / scale,
            logical_height: height as f64 / scale,
            scale,
            tao_scale: tao_sf,
            scale_match: (scale - tao_sf).abs() <= 0.01,
            primary,
        });
    }
    out
}
