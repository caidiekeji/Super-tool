//! 录制光标高亮。
//!
//! 做法：录制时在屏幕上盖一层透明、鼠标穿透、不抢焦点的 canvas 窗口，把光圈和点击涟漪画在上面。
//! 屏幕捕获（DXGI Desktop Duplication）拿的是 DWM 合成后的整屏画面，所以这一层会真的被录进视频，
//! 与原版"把光标画进视频"的效果一致，但不用像 Electron 版那样逐帧 canvas 重编码，
//! 编码还是硬件直出。
//!
//! 唯一的代价：录制时光圈在用户屏幕上也看得见（原版同样如此，这也是录制中的视觉反馈）。

use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::log;

static LAYER_ON: AtomicBool = AtomicBool::new(false);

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

#[cfg(windows)]
fn button_down(vk: u16) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    unsafe { (GetAsyncKeyState(vk as i32) & 0x8000u16 as i16) != 0 }
}

#[cfg(not(windows))]
fn button_down(_vk: u16) -> bool {
    false
}

const VK_LBUTTON: u16 = 0x01;
const VK_RBUTTON: u16 = 0x02;

pub fn stop(app: &AppHandle) {
    LAYER_ON.store(false, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("cursor-layer") {
        let _ = w.close();
    }
}

/// rect 是归一化选区 (nx, ny, nw, nh)；None 表示整屏
pub fn start(app: &AppHandle, rect: Option<(f64, f64, f64, f64)>) {
    stop(app);
    let (rx, ry, rw, rh, scale) = match rect {
        Some((nx, ny, nw, nh)) => match app.primary_monitor() {
            Ok(Some(m)) => {
                let p = m.position();
                let s = m.size();
                let sf = m.scale_factor();
                let x = p.x as f64 + nx.clamp(0.0, 1.0) * s.width as f64;
                let y = p.y as f64 + ny.clamp(0.0, 1.0) * s.height as f64;
                let w = (nw.clamp(0.02, 1.0) * s.width as f64).round() as u32;
                let h = (nh.clamp(0.02, 1.0) * s.height as f64).round() as u32;
                (x.round() as i32, y.round() as i32, w, h, sf)
            }
            _ => (0, 0, 1920, 1080, 1.0),
        },
        None => match app.primary_monitor() {
            Ok(Some(m)) => {
                let p = m.position();
                let s = m.size();
                (p.x, p.y, s.width, s.height, m.scale_factor())
            }
            _ => (0, 0, 1920, 1080, 1.0),
        },
    };
    let lw = (rw as f64 / scale).round();
    let lh = (rh as f64 / scale).round();
    let built = WebviewWindowBuilder::new(app, "cursor-layer", WebviewUrl::App("cursor-layer.html".into()))
        .title("光标层")
        .inner_size(lw, lh)
        .position((rx as f64 / scale).round(), (ry as f64 / scale).round())
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .visible(true)
        .build();
    let win = match built {
        Ok(w) => w,
        Err(e) => {
            log::error(&format!("光标层建窗失败：{e}"));
            return;
        }
    };
    // 鼠标穿透：点击直达下层，但画面仍然参与合成、会被录进视频
    let _ = win.set_ignore_cursor_events(true);
    let _ = win.set_always_on_top(true);
    LAYER_ON.store(true, Ordering::SeqCst);

    let style = app
        .state::<crate::AppState>()
        .store
        .lock()
        .map(|s| crate::store::cfg_str(&s.config(), "recCursorStyle", "ring"))
        .unwrap_or_else(|_| "ring".to_string());
    log::info(&format!(
        "光标层启动 rect=({rx},{ry},{rw},{rh}) 逻辑={lw}x{lh} style={style}"
    ));

    let handle = app.clone();
    std::thread::spawn(move || {
        let (mut last_l, mut last_r) = (false, false);
        while LAYER_ON.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(33));
            if !LAYER_ON.load(Ordering::SeqCst) {
                break;
            }
            let (mx, my) = match cursor_pos() {
                Some(p) => p,
                None => continue,
            };
            let l = button_down(VK_LBUTTON);
            let r = button_down(VK_RBUTTON);
            let click = if l && !last_l {
                Some("left")
            } else if r && !last_r {
                Some("right")
            } else {
                None
            };
            last_l = l;
            last_r = r;
            let cx = (mx - rx) as f64 / scale;
            let cy = (my - ry) as f64 / scale;
            let _ = handle.emit(
                "cur:pos",
                json!({ "x": cx, "y": cy, "click": click, "style": style, "down": l || r }),
            );
        }
        log::info("光标层线程结束");
    });
}
