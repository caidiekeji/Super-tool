//! 抓屏：每块屏各抓一张，物理像素。
//! 缩放比不信 screenshots 自报（实测会报 1.0，实际 1.75），改从 tao 的 monitor 列表按物理矩形匹配，
//! 因为 tao 和 WebView2 是同一套 DPI 感知；窗口定位也直接用物理像素，避免任何换算累积误差。

use screenshots::Screen;
use serde::Serialize;
use tauri::{AppHandle, Manager};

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

/// 用物理矩形去 tao 的显示器列表里认领缩放比
fn tao_scale(app: &AppHandle, x: i32, y: i32, w: u32, h: u32) -> f64 {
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
    let screens = Screen::all().map_err(|e| format!("枚举屏幕失败：{e}"))?;
    if screens.is_empty() {
        return Err("没有找到可捕获的屏幕".into());
    }
    let mut out = Vec::new();
    for (i, screen) in screens.iter().enumerate() {
        let info = &screen.display_info;
        let scale = tao_scale(app, info.x, info.y, info.width, info.height);
        let img = screen.capture().map_err(|e| format!("抓屏失败：{e}"))?;
        let path = paths::tmp_dir().join(format!("overlay-{i}.png"));
        img.save(&path).map_err(|e| format!("写入抓屏失败：{e}"))?;
        out.push(DisplayShot {
            index: i,
            path: path.to_string_lossy().to_string(),
            width: img.width(),
            height: img.height(),
            px: info.x,
            py: info.y,
            scale,
            logical_width: img.width() as f64 / scale,
            logical_height: img.height() as f64 / scale,
        });
    }
    Ok(out)
}

/// 只枚举不抓屏：自检页用，核对「物理像素 / 逻辑像素 / 缩放」三者是否自洽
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
    pub primary: bool,
}

pub fn screens_info(app: &AppHandle) -> Vec<ScreenInfo> {
    let mut out = Vec::new();
    if let Ok(screens) = Screen::all() {
        for (i, s) in screens.iter().enumerate() {
            let info = &s.display_info;
            let scale = tao_scale(app, info.x, info.y, info.width, info.height);
            out.push(ScreenInfo {
                index: i,
                x: info.x,
                y: info.y,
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
