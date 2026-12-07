//! 截图覆盖层：先抓屏（每屏一张），再按屏建一个全屏窗口，把图推给 overlay.html。
//! overlay.html 是 Electron 版原样搬过来的，交互（框选/标注/选区历史/元素吸附）全部复用，
//! 这里只负责它需要的 10 个后端能力。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, Window};

use crate::capture::{self, DisplayShot};
use crate::log;
use crate::paths;
use crate::pin;
use crate::store::{self, Shot};
use crate::AppState;

pub fn close_overlays(app: &AppHandle) {
    for (label, w) in app.webview_windows() {
        if label.starts_with("overlay-") {
            let _ = w.close();
        }
    }
}

#[tauri::command]
pub async fn overlay_start(app: AppHandle, mode: Option<String>) -> Result<Value, String> {
    let m = mode.unwrap_or_else(|| "capture".into());
    let app_for_cap = app.clone();
    let shots = tauri::async_runtime::spawn_blocking(move || capture::capture_all(&app_for_cap))
        .await
        .map_err(|e| e.to_string())??;
    close_overlays(&app);
    log::info(&format!("overlay_start mode={m} shots={}", shots.len()));
    {
        let st = app.state::<AppState>();
        let mut guard = st.shots.lock().map_err(|e| e.to_string())?;
        *guard = shots.clone();
    }
    for s in &shots {
        let label = format!("overlay-{}", s.index);
        let url = format!(
            "overlay.html?mode={}&sw={}&sh={}&src=native",
            if m == "select" { "select" } else { "capture" },
            s.width,
            s.height
        );
        let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title("DeskFlow 截图")
            .decorations(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(true)
            .build()
            .map_err(|e| format!("创建截图窗口失败：{e}"))?;
        // 物理像素直接钉：任何 DPI 下都不会偏，也不会被逻辑尺寸换算压小
        let pos_ok = win.set_position(tauri::PhysicalPosition::new(s.px, s.py)).is_ok();
        let size_ok = win.set_size(tauri::PhysicalSize::new(s.width, s.height)).is_ok();
        let _ = win.set_focus();
        log::info(&format!(
            "overlay win {} phys={}x{} at ({}, {}) scale={} logical={:.1}x{:.1} pos_ok={} size_ok={}",
            label, s.width, s.height, s.px, s.py, s.scale, s.logical_width, s.logical_height, pos_ok, size_ok
        ));
    }
    // 主窗先藏起来，别挡住框选
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    Ok(json!({ "ok": true, "count": shots.len() }))
}

fn shot_of(window: &Window, shots: &[DisplayShot]) -> Option<DisplayShot> {
    let label = window.label().to_string();
    let idx: usize = label.strip_prefix("overlay-")?.parse().ok()?;
    shots.get(idx).cloned()
}

#[tauri::command]
pub fn overlay_pull(window: Window, state: State<'_, AppState>) -> Value {
    let shots = state.shots.lock().map(|g| g.clone()).unwrap_or_default();
    let found = shot_of(&window, &shots);
    match &found {
        Some(s) => log::info(&format!(
            "overlay_pull {} -> {} exists={} {}x{}",
            window.label(),
            s.path,
            std::path::Path::new(&s.path).exists(),
            s.width,
            s.height
        )),
        None => log::error(&format!("overlay_pull {} 没有对应抓屏（shots={}）", window.label(), shots.len())),
    }
    match found {
        Some(s) => json!({
            "ok": true,
            "path": s.path,
            "sw": s.logical_width,
            "sh": s.logical_height,
            "width": s.width,
            "height": s.height,
        }),
        None => json!({ "ok": false, "error": "这块屏幕没有抓屏数据" }),
    }
}

#[tauri::command]
pub fn overlay_image_data(window: Window, state: State<'_, AppState>) -> Value {
    let shots = state.shots.lock().map(|g| g.clone()).unwrap_or_default();
    let Some(s) = shot_of(&window, &shots) else {
        return json!({ "ok": false });
    };
    match std::fs::read(&s.path) {
        Ok(buf) => json!({ "ok": true, "dataUrl": format!("data:image/png;base64,{}", STANDARD.encode(buf)) }),
        Err(_) => json!({ "ok": false }),
    }
}

fn decode_data_url(s: &str) -> Option<Vec<u8>> {
    let idx = s.find("base64,")?;
    STANDARD.decode(&s[idx + 7..]).ok()
}

/// overlay.html 里所有"完成/保存/钉图/取消"都收敛到这一个入口
#[tauri::command]
pub fn overlay_action(app: AppHandle, payload: Value) -> Result<Value, String> {
    let action = payload.get("action").and_then(|v| v.as_str()).unwrap_or("done").to_string();
    if action == "cancel" {
        close_overlays(&app);
        if let Some(m) = app.get_webview_window("main") {
            let _ = m.show();
        }
        return Ok(json!({ "ok": true }));
    }
    let data_url = payload.get("dataUrl").and_then(|v| v.as_str()).unwrap_or("");
    log::info(&format!(
        "overlay_action action={action} dataUrl_len={} rect={:?}",
        data_url.len(),
        payload.get("rect")
    ));
    let bytes = match decode_data_url(data_url) {
        Some(b) => b,
        None => {
            log::error("overlay_action 收到空的 dataUrl，放弃落盘");
            return Err("截图数据为空".into());
        }
    };
    let width = payload.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let height = payload.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;

    let id = store::shot_id();
    let file = paths::shots_dir().join(format!("{id}.png"));
    std::fs::write(&file, &bytes).map_err(|e| format!("保存截图失败：{e}"))?;

    // 统一先复制到系统剪贴板：截图完就能 Ctrl+V
    let mut copied = false;
    if let Ok(img) = image::load_from_memory(&bytes) {
        let rgba = img.to_rgba8();
        let (w, h) = (rgba.width() as usize, rgba.height() as usize);
        if let Ok(mut cb) = arboard::Clipboard::new() {
            copied = cb
                .set_image(arboard::ImageData {
                    width: w,
                    height: h,
                    bytes: std::borrow::Cow::Owned(rgba.into_raw()),
                })
                .is_ok();
        }
    }

    {
        let st = app.state::<AppState>();
        let added = st.store.lock().map(|mut s| {
            s.add_shot(Shot {
                id: id.clone(),
                path: file.to_string_lossy().to_string(),
                name: format!("{id}.png"),
                width,
                height,
                at: paths::now_ms(),
            })
        });
        let _ = added;
    }

    let mut saved_to = String::new();
    if action == "save" {
        let target = paths::pictures_dir().join(format!("DeskFlow-{}.png", paths::now_ms()));
        if std::fs::copy(&file, &target).is_ok() {
            saved_to = target.to_string_lossy().to_string();
        }
    }
    if action == "pin" {
        let _ = pin::create_pin_window(&app, &file.to_string_lossy(), width as f64, height as f64);
    }

    close_overlays(&app);
    if let Some(m) = app.get_webview_window("main") {
        let _ = m.show();
    }
    let _ = app.emit("shots:changed", ());
    Ok(json!({
        "ok": true,
        "shotId": id,
        "path": file.to_string_lossy(),
        "savedTo": saved_to,
        "copied": copied,
        "width": width,
        "height": height,
    }))
}

#[tauri::command]
pub fn overlay_cancel(app: AppHandle) -> Value {
    log::info("overlay_cancel");
    close_overlays(&app);
    if let Some(m) = app.get_webview_window("main") {
        let _ = m.show();
    }
    json!({ "ok": true })
}

/// 窗口吸附：Electron 版用 UIAutomation 枚举，这里先留空壳，后续接 PowerShell 同一个脚本
#[tauri::command]
pub fn overlay_windows() -> Value {
    json!({ "ok": true, "windows": [] })
}

#[tauri::command]
pub fn overlay_elements(_at: Option<Value>) -> Value {
    json!({ "ok": true, "rects": [] })
}

#[tauri::command]
pub fn overlay_ready() -> Value {
    json!({ "ok": true })
}

#[tauri::command]
pub fn archive_targets() -> Value {
    json!({ "ok": true, "categories": [], "boards": [] })
}

#[tauri::command]
pub fn scroll_start(_opts: Option<Value>) -> Value {
    json!({ "ok": false, "error": "滚动截图还没迁到这个内核" })
}

/* ---------------- 覆盖层几何自测 ----------------
 * 目的：不靠肉眼判断「窗口有没有正好盖住这块屏」，而是让探针窗口自报 outerW/H 与屏幕坐标，
 * 再和 capture 推出的逻辑尺寸逐块对比。差 1px 属于取整，差几十 px 就是坐标/DPI 算错了。
 */

#[tauri::command]
pub fn overlay_probe_report(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    if let Ok(mut v) = state.probe.lock() {
        v.push(payload.clone());
    }
    let _ = app.emit("diag:overlay", payload);
    json!({ "ok": true })
}

#[tauri::command]
pub async fn overlay_selftest(app: AppHandle) -> Result<Value, String> {
    let app_for_cap = app.clone();
    let shots = tauri::async_runtime::spawn_blocking(move || capture::capture_all(&app_for_cap))
        .await
        .map_err(|e| e.to_string())??;
    {
        let st = app.state::<AppState>();
        if let Ok(mut v) = st.probe.lock() {
            v.clear();
        };
    }
    for s in &shots {
        let label = format!("probe-{}", s.index);
        let _ = app.get_webview_window(&label).map(|w| w.close());
        let url = format!("overlay-probe.html?i={}&sw={}&sh={}", s.index, s.width, s.height);
        let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title("overlay probe")
            .decorations(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .visible(true)
            .build();
        if let Ok(w) = built {
            let _ = w.set_position(tauri::PhysicalPosition::new(s.px, s.py));
            let _ = w.set_size(tauri::PhysicalSize::new(s.width, s.height));
            let _ = w.set_focus();
        }
    }
    tauri::async_runtime::spawn_blocking(|| std::thread::sleep(std::time::Duration::from_millis(1500)))
        .await
        .ok();

    let reports = {
        let st = app.state::<AppState>();
        st.probe.lock().map(|v| v.clone()).unwrap_or_default()
    };
    for s in &shots {
        if let Some(w) = app.get_webview_window(&format!("probe-{}", s.index)) {
            let _ = w.close();
        }
    }
    let expected: Vec<Value> = shots
        .iter()
        .map(|s| {
            json!({
                "index": s.index,
                "px": s.px, "py": s.py,
                "x": s.logical_width, "y": s.logical_height,
                "logicalWidth": s.logical_width, "logicalHeight": s.logical_height,
                "width": s.width, "height": s.height,
                "scale": s.scale,
            })
        })
        .collect();
    Ok(json!({ "ok": true, "expected": expected, "actual": reports }))
}

/// 截图链路自检：抓屏 → 裁中心 60% → 存盘 → 写剪贴板 → 入库，全程不碰覆盖层页面。
/// 目的：把「抓屏/存盘/剪贴板」和「覆盖层页面」两段故障彻底分开。
#[tauri::command]
pub async fn shot_selftest(app: AppHandle) -> Result<Value, String> {
    let a = app.clone();
    let shots = tauri::async_runtime::spawn_blocking(move || capture::capture_all(&a))
        .await
        .map_err(|e| e.to_string())??;
    let first = shots.first().cloned().ok_or("枚举不到屏幕")?;
    log::info(&format!("shot_selftest 抓屏 {}x{} -> {}", first.width, first.height, first.path));

    let img = image::open(&first.path).map_err(|e| format!("读抓屏失败：{e}"))?;
    let (w, h) = (img.width(), img.height());
    let cw = ((w as f64) * 0.6) as u32;
    let ch = ((h as f64) * 0.6) as u32;
    let x = (w - cw) / 2;
    let y = (h - ch) / 2;
    let cropped = image::imageops::crop_imm(&img, x, y, cw, ch).to_image();

    let id = store::shot_id();
    let out = paths::shots_dir().join(format!("{id}.png"));
    cropped.save(&out).map_err(|e| format!("保存失败：{e}"))?;

    // crop_imm 出来的本来就已经是 Rgba<u8> 缓冲，不需要再 to_rgba8
    let raw_pixels = cropped.clone().into_raw();
    let copied = match arboard::Clipboard::new() {
        Ok(mut cb) => cb
            .set_image(arboard::ImageData {
                width: cw as usize,
                height: ch as usize,
                bytes: std::borrow::Cow::Owned(raw_pixels),
            })
            .is_ok(),
        Err(_) => false,
    };

    {
        let st = app.state::<AppState>();
        let added = st.store.lock().map(|mut s| {
            s.add_shot(Shot {
                id: id.clone(),
                path: out.to_string_lossy().to_string(),
                name: format!("{id}.png"),
                width: cw,
                height: ch,
                at: paths::now_ms(),
            })
        });
        let _ = added;
    }
    let bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    log::info(&format!("shot_selftest 完成 {} {}x{} {}B clipboard={copied}", out.to_string_lossy(), cw, ch, bytes));
    let _ = app.emit("shots:changed", ());
    Ok(json!({
        "ok": bytes > 0,
        "path": out.to_string_lossy(),
        "width": cw,
        "height": ch,
        "bytes": bytes,
        "clipboard": copied,
        "screenWidth": first.width,
        "screenHeight": first.height,
    }))
}
