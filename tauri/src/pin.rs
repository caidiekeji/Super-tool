//! 贴图窗口：透明、无边框、置顶、可穿透，pin.html 原样复用（旋转/翻转/文字贴图都在里面）。

use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Window};

use crate::AppState;

pub fn create_pin_window(app: &AppHandle, src: &str, w: f64, h: f64) -> Result<String, String> {
    let st = app.state::<AppState>();
    let n = st.pin_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let label = format!("pin-{n}");
    // 调用方传进来的是截图的物理像素；窗口尺寸是逻辑单位，
    // 不折算会在 1.75 缩放的屏上贴出一张 1.75 倍大的图（直接超出屏幕）
    let sf = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0)
        .max(0.5);
    let (sw, sh) = if w > 0.0 && h > 0.0 {
        ((w / sf).round(), (h / sf).round())
    } else {
        (420.0, 300.0)
    };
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

/// 把一段文字钉在屏幕上（原版 pin:text），复用 pin.html 的 kind=text 分支
#[tauri::command]
pub fn pin_text(app: AppHandle, payload: Value) -> Value {
    let raw = payload
        .get("args")
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let t = raw.trim().to_string();
    if t.is_empty() {
        return json!({ "ok": false, "error": "没有可贴的文字" });
    }
    if t.chars().count() > 20000 {
        return json!({ "ok": false, "error": "文字太长（上限 2 万字）" });
    }
    let st = app.state::<AppState>();
    let n = st.pin_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let label = format!("pin-{n}");
    let query = format!("kind=text&text={}&w=320&h=120", urlencode(&t));
    match WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(format!("pin.html?{query}").into()))
        .title("文字贴图")
        .inner_size(320.0, 120.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false)
        .build()
    {
        Ok(w) => {
            let _ = w.set_always_on_top(true);
            json!({ "ok": true, "id": label })
        }
        Err(e) => json!({ "ok": false, "error": format!("创建文字贴图失败：{e}") }),
    }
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
pub fn pin_zoom(window: Window, payload: Value) -> Value {
    let a = payload.get("args").and_then(|x| x.get(0)).cloned().unwrap_or(json!({}));
    let zoom = a.get("zoom").and_then(|v| v.as_f64()).unwrap_or(1.0);
    let base_w = a.get("baseW").and_then(|v| v.as_f64()).unwrap_or(320.0);
    let base_h = a.get("baseH").and_then(|v| v.as_f64()).unwrap_or(240.0);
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
pub fn pin_copy(payload: Value) -> Value {
    let src = payload
        .get("args")
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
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
pub fn pin_copy_text(payload: Value) -> Value {
    let text = payload
        .get("args")
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    match arboard::Clipboard::new().and_then(|mut c| c.set_text(text)) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
pub fn pin_toggle_through(window: Window, payload: Value) -> Value {
    let flag = payload
        .get("args")
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let r = window.set_ignore_cursor_events(flag);
    // 主窗要提示「已开启/恢复穿透」，pin 窗自己发不了这个 toast
    let _ = window.app_handle().emit_to("main", "pin:through", flag);
    match r {
        Ok(_) => json!({ "ok": true, "through": flag }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
pub fn pin_set_always_on_top(window: Window, payload: Value) -> Value {
    let on = payload
        .get("args")
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let _ = window.set_always_on_top(on);
    json!({ "ok": true })
}
