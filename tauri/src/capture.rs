//! 抓屏：每块屏幕各抓一张，物理像素；窗口按逻辑像素摆放，两边分别记账。

use screenshots::Screen;
use serde::Serialize;

use crate::paths;

#[derive(Serialize, Clone)]
pub struct DisplayShot {
    pub index: usize,
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub logical_width: f64,
    pub logical_height: f64,
    pub x: f64,
    pub y: f64,
}

pub fn capture_all() -> Result<Vec<DisplayShot>, String> {
    let screens = Screen::all().map_err(|e| format!("枚举屏幕失败：{e}"))?;
    if screens.is_empty() {
        return Err("没有找到可捕获的屏幕".into());
    }
    let mut out = Vec::new();
    for (i, screen) in screens.iter().enumerate() {
        let info = &screen.display_info;
        let raw = info.scale_factor as f64;
        let scale = if raw > 0.5 { raw } else { 1.0 };
        let img = screen.capture().map_err(|e| format!("抓屏失败：{e}"))?;
        let path = paths::tmp_dir().join(format!("overlay-{i}.png"));
        img.save(&path).map_err(|e| format!("写入抓屏失败：{e}"))?;
        out.push(DisplayShot {
            index: i,
            path: path.to_string_lossy().to_string(),
            width: img.width(),
            height: img.height(),
            logical_width: info.width as f64 / scale,
            logical_height: info.height as f64 / scale,
            x: info.x as f64 / scale,
            y: info.y as f64 / scale,
        });
    }
    Ok(out)
}

/// 主屏的逻辑尺寸，用于给主窗口定位（避免窗口跑到屏幕外）
pub fn primary_logical_size() -> (f64, f64) {
    if let Ok(screens) = Screen::all() {
        if let Some(s) = screens.first() {
            let raw = s.display_info.scale_factor as f64;
            let scale = if raw > 0.5 { raw } else { 1.0 };
            return (s.display_info.width as f64 / scale, s.display_info.height as f64 / scale);
        }
    }
    (1280.0, 800.0)
}

/// 只枚举不抓屏：给自检页核对「系统报的物理像素 / 逻辑像素 / 缩放」是否自洽。
#[derive(Serialize, Clone)]
pub struct ScreenInfo {
    pub index: usize,
    pub x: f64,
    pub y: f64,
    pub width: u32,
    pub height: u32,
    pub logical_width: f64,
    pub logical_height: f64,
    pub scale: f64,
    pub primary: bool,
}

pub fn screens_info() -> Vec<ScreenInfo> {
    let mut out = Vec::new();
    if let Ok(screens) = Screen::all() {
        for (i, s) in screens.iter().enumerate() {
            let info = &s.display_info;
            let raw = info.scale_factor as f64;
            let scale = if raw > 0.5 { raw } else { 1.0 };
            out.push(ScreenInfo {
                index: i,
                x: info.x as f64,
                y: info.y as f64,
                width: info.width,
                height: info.height,
                logical_width: info.width as f64 / scale,
                logical_height: info.height as f64 / scale,
                scale,
                primary: info.x == 0 && info.y == 0,
            });
        }
    }
    out
}
