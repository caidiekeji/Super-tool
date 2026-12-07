//! 录制时的悬浮 HUD 与事件链路。
//! 前端 `rec-hud.html` 监听 rec:tick / rec:pauseState，点暂停调 recPauseToggle，点停止调 recHudStop。
//! 这里负责：建/关 HUD 窗、按秒发计时、把暂停态同步出去、停止后通知主窗口刷新。

use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::log;
use crate::rec;

pub fn toast(app: &AppHandle, kind: &str, msg: &str) {
    let _ = app.emit("toast", json!({ "msg": msg, "type": kind }));
}

pub fn hud_close(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("rec-hud") {
        let _ = w.close();
    }
}

fn place(app: &AppHandle, win: &tauri::WebviewWindow, w: f64, h: f64) {
    if let Ok(Some(m)) = win.primary_monitor().or_else(|_| app.primary_monitor()) {
        let s = m.size();
        let sf = m.scale_factor();
        let pw = (w * sf).round() as i32;
        let ph = (h * sf).round() as i32;
        let x = s.width as i32 - pw - (24.0 * sf) as i32;
        let y = s.height as i32 - ph - (72.0 * sf) as i32;
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
}

pub fn hud_open(app: &AppHandle, mini: bool) {
    if let Some(w) = app.get_webview_window("rec-hud") {
        let _ = w.show();
        return;
    }
    let (w, h) = if mini { (188.0, 44.0) } else { (248.0, 56.0) };
    let built = WebviewWindowBuilder::new(app, "rec-hud", WebviewUrl::App("rec-hud.html".into()))
        .title("录制中")
        .inner_size(w, h)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .build();
    match built {
        Ok(win) => {
            // HUD 自己在屏幕上，开内容保护免得被录进视频（Windows 会把它变成黑块）
            let _ = win.set_content_protected(true);
            place(app, &win, w, h);
        }
        Err(e) => log::error(&format!("rec hud 建窗失败：{e}")),
    }
}

/// 录制开始后按秒推计时，直到会话结束
pub fn start_ticker(app: AppHandle) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            let st = rec::status();
            let running = st["running"].as_bool().unwrap_or(false);
            if !running {
                let _ = app.emit("rec:pauseState", json!({ "paused": false }));
                break;
            }
            let secs = st["seconds"].as_f64().unwrap_or(0.0);
            let _ = app.emit(
                "rec:tick",
                json!({ "ms": (secs * 1000.0) as i64, "paused": rec::is_paused(), "frames": st["frames"] }),
            );
        }
        log::info("rec ticker 结束");
    });
}

pub fn on_started(app: &AppHandle) {
    let mini = app
        .state::<crate::AppState>()
        .store
        .lock()
        .map(|s| crate::store::cfg_bool(&s.config(), "recHudMini", false))
        .unwrap_or(false);
    hud_open(app, mini);
    let _ = app.emit("rec:pauseState", json!({ "paused": false }));
    start_ticker(app.clone());
    log::info("rec hud 已开");
}

pub fn on_stopped(app: &AppHandle, result: &Value) {
    hud_close(app);
    let _ = app.emit("rec:pauseState", json!({ "paused": false }));
    let bytes = result["bytes"].as_u64().unwrap_or(0);
    let path = result["path"].as_str().unwrap_or("");
    let secs = result["seconds"].as_f64().unwrap_or(0.0);
    let rec_obj = json!({
        "id": std::path::Path::new(path).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        "file": path,
        "ms": (secs * 1000.0) as i64,
        "bytes": bytes,
    });
    let _ = app.emit("rec:finished", json!({ "rec": rec_obj }));
    // 兼容：有些分支还在听 rec:state
    let _ = app.emit("rec:state", json!({ "running": false, "result": result }));
    log::info(&format!("rec 结束并通知前端 {bytes}B"));
}

/* ------------------------------ 录制前倒计时 ------------------------------ */

static CD_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[tauri::command]
pub fn rec_countdown(app: AppHandle, payload: Option<Value>) -> Value {
    let p = payload
        .unwrap_or(json!({}))
        .get("args")
        .and_then(|a| a.get(0))
        .cloned()
        .unwrap_or(json!({}));
    let mode = p.get("mode").and_then(|v| v.as_str()).unwrap_or("full").to_string();
    let rect = p.get("rect").cloned().unwrap_or(Value::Null);
    if let Some(w) = app.get_webview_window("countdown") {
        let _ = w.close();
    }
    // 主窗口先藏起来，别把桌面拍进去
    if let Some(m) = app.get_webview_window("main") {
        let _ = m.hide();
    }
    let built = WebviewWindowBuilder::new(&app, "countdown", WebviewUrl::App("countdown.html".into()))
        .title("准备录制")
        .inner_size(280.0, 190.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(true)
        .build();
    let win = match built {
        Ok(w) => w,
        Err(e) => {
            log::error(&format!("countdown 建窗失败：{e}"));
            return json!({ "ok": false, "error": format!("倒计时窗口打不开：{e}") });
        }
    };
    let _ = win.set_content_protected(true);
    let seq = CD_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(3200));
        // 期间被取消（序号已变）就不再开始
        if CD_SEQ.load(Ordering::SeqCst) != seq {
            return;
        }
        if let Some(w) = handle.get_webview_window("countdown") {
            let _ = w.close();
        }
        let _ = handle.emit("rec:startRequest", json!({ "mode": mode, "rect": rect }));
        log::info("countdown 结束，已请求开始录制");
    });
    json!({ "ok": true })
}

#[tauri::command]
pub fn rec_countdown_cancel(app: AppHandle) -> Value {
    CD_SEQ.fetch_add(1, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("countdown") {
        let _ = w.close();
    }
    if let Some(m) = app.get_webview_window("main") {
        let _ = m.show();
    }
    json!({ "ok": true })
}

#[tauri::command]
pub fn rec_hud_mode(app: AppHandle, payload: Option<Value>) -> Value {
    let mini = payload
        .as_ref()
        .and_then(|p| p.get("args"))
        .and_then(|a| a.get(0))
        .and_then(|p| p.get("mode"))
        .and_then(|m| m.as_str())
        .map(|m| m == "mini")
        .unwrap_or(false);
    let (w, h) = if mini { (188.0, 44.0) } else { (248.0, 56.0) };
    if let Some(win) = app.get_webview_window("rec-hud") {
        let _ = win.set_size(tauri::LogicalSize::new(w, h));
        place(&app, &win, w, h);
    }
    let _ = app.emit("rec:hudCollapse", mini);
    if let Ok(mut s) = app.state::<crate::AppState>().store.lock() {
        s.patch_config(&json!({ "recHudMini": mini }));
    }
    json!({ "ok": true, "mini": mini })
}
