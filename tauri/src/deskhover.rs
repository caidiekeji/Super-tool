//! 桌面层的"悬停即展开"：desktop.html 把每格矩形报上来，这里按 120ms 轮询光标落点，
//! 命中格子就 emit desk:hot，让前端展开对应卡片。
//!
//! 不用全局鼠标钩子（WH_MOUSE_LL）而用轮询：钩子要注入进程、常被安全软件盯上，
//! 120ms 一次 GetCursorPos 的开销可以忽略。

use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::AppState;

pub static HOVER_ON: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn cursor_pos() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT { x: 0, y: 0 };
    unsafe {
        if GetCursorPos(&mut p).is_ok() {
            return Some((p.x, p.y));
        }
    }
    None
}

#[cfg(not(windows))]
fn cursor_pos() -> Option<(i32, i32)> {
    None
}

/// desktop.html 上报的格子矩形（CSS 像素，含 __bar__ 工具条）
#[tauri::command]
pub fn desk_rects(state: State<'_, AppState>, payload: Value) -> Value {
    let list = payload
        .get("args")
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let n = list.len();
    if let Ok(mut g) = state.desk_rects.lock() {
        *g = list;
    }
    json!({ "ok": true, "count": n })
}

fn monitor_geom(app: &AppHandle) -> (f64, i32, i32) {
    match app.primary_monitor() {
        Ok(Some(m)) => (m.scale_factor(), m.position().x, m.position().y),
        _ => (1.0, 0, 0),
    }
}

pub fn start_hover(app: AppHandle) {
    if HOVER_ON.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let mut hot = String::new();
        while HOVER_ON.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(120));
            let (mx, my) = match cursor_pos() {
                Some(p) => p,
                None => continue,
            };
            let (scale, ox, oy) = monitor_geom(&app);
            let cx = (mx - ox) as f64;
            let cy = (my - oy) as f64;
            let rects = app
                .state::<AppState>()
                .desk_rects
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            let mut hit = String::new();
            for r in rects.iter() {
                let x = r.get("x").and_then(|v| v.as_f64()).unwrap_or(-1.0) * scale;
                let y = r.get("y").and_then(|v| v.as_f64()).unwrap_or(-1.0) * scale;
                let w = r.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0) * scale;
                let h = r.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0) * scale;
                if cx >= x && cx <= x + w && cy >= y && cy <= y + h {
                    let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    if id != "__bar__" {
                        hit = id.to_string();
                        break;
                    }
                }
            }
            if hit != hot {
                hot = hit.clone();
                let _ = app.emit("desk:hot", json!({ "id": hit }));
            }
        }
        crate::log::info("desk hover 轮询结束");
    });
}

pub fn stop_hover() {
    HOVER_ON.store(false, Ordering::SeqCst);
}
