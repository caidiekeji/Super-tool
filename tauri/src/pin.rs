//! 贴图窗口：透明、无边框、置顶、可穿透，pin.html 原样复用（旋转/翻转/文字贴图都在里面）。

use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, Window};

use crate::AppState;

pub fn create_pin_window(app: &AppHandle, src: &str, w: f64, h: f64) -> Result<String, String> {
    let st = app.state::<AppState>();
    let n = st.pin_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let label = format!("pin-{n}");
    let (sw, sh) = if w > 0.0 && h > 0.0 { (w, h) } else { (420.0, 300.0) };
    let query = format!("src={}&w={}&h={}", urlencode(src), sw, sh);
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(format!("pin.html?{query}").into()))
        .title("钉图")
        .inner_size(sw, sh)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false)
        .build()
        .map_err(|e| format!("创建贴图窗口失败：{e}"))?;
    let _ = win.set_always_on_top(true);
    Ok(label)
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => out.push(b as char),
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[tauri::command]
pub fn pin_zoom(window: Window, zoom: f64, base_w: f64, base_h: f64) -> Value {
    let z = zoom.clamp(0.25, 4.0);
    let w = (base_w * z).max(80.0);
    let h = (base_h * z).max(56.0);
    let _ = window.set_size(tauri::LogicalSize::new(w, h));
    json!({ "ok": true, "width": w, "height": h })
}

#[tauri::command]
pub fn pin_close(window: Window) -> Value {
    let _ = window.close();
    json!({ "ok": true })
}

#[tauri::command]
pub fn pin_copy(src: String) -> Value {
    match image::open(&src) {
        Ok(img) => {
            let rgba = img.to_rgba8();
            let (w, h) = (rgba.width() as usize, rgba.height() as usize);
            if let Ok(mut cb) = arboard::Clipboard::new() {
                if cb
                    .set_image(arboard::ImageData {
                        width: w,
                        height: h,
                        bytes: std::borrow::Cow::Owned(rgba.into_raw()),
                    })
                    .is_ok()
                {
                    return json!({ "ok": true });
                }
            }
            json!({ "ok": false, "error": "写剪贴板失败" })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
pub fn pin_copy_text(text: String) -> Value {
    match arboard::Clipboard::new().and_then(|mut c| c.set_text(text)) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
pub fn pin_toggle_through(window: Window, flag: bool) -> Value {
    let _ = window.set_ignore_cursor_events(flag);
    json!({ "ok": true })
}

#[tauri::command]
pub fn pin_set_always_on_top(window: Window, on: bool) -> Value {
    let _ = window.set_always_on_top(on);
    json!({ "ok": true })
}
