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
pub async fn overlay_start(app: AppHandle, payload: Option<Value>) -> Result<Value, String> {
    let m = payload
        .as_ref()
        .and_then(|p| p.get("args"))
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("capture")
        .to_string();
    // 先把主窗藏起来、等 DWM 撤掉，再抓屏：否则底图里会带着 DeskFlow 自己的窗口
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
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
    // 主窗已在抓屏前藏好（见上），这里不再重复 hide

    // 等用户框选结束：overlay_action / overlay_cancel 会把结果塞回这条通道
    let (tx, rx) = tokio::sync::oneshot::channel::<Value>();
    {
        let state = app.state::<AppState>();
        let mut guard = state.cap_tx.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(tx);
    }
    match tokio::time::timeout(std::time::Duration::from_secs(180), rx).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(_)) => Ok(json!({ "ok": false, "error": "CANCELLED" })),
        Err(_) => {
            close_overlays(&app);
            if let Some(m) = app.get_webview_window("main") {
                let _ = m.show();
            }
            Ok(json!({ "ok": false, "error": "TIMEOUT" }))
        }
    }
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
    // 前端 invoke 把参数包在 { args: [...] } 里，这里先解包再读字段，
    // 否则 action 永远读成默认值 "done"（保存/钉图/归档全部失效）
    let payload = payload.get("args").and_then(|a| a.get(0)).cloned().unwrap_or(payload);
    let action = payload.get("action").and_then(|v| v.as_str()).unwrap_or("done").to_string();
    if action == "cancel" {
        if let Ok(mut slot) = app.state::<AppState>().cap_tx.lock() {
            if let Some(tx) = slot.take() {
                let _ = tx.send(json!({ "ok": false, "error": "CANCELLED" }));
            }
        }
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
                layers: String::new(),
                ocr_text: String::new(),
                ocr_status: "none".into(),
                indexed: false,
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
    // 归档：把这张图真的挂到分类或格子里
    let mut archived = Value::Null;
    if action == "archive" {
        let kind = payload.get("archive").and_then(|a| a.get("kind")).and_then(|v| v.as_str()).unwrap_or("cat");
        let aid = payload.get("archive").and_then(|a| a.get("id")).and_then(|v| v.as_str()).unwrap_or("");
        archived = archive_into(&app, kind, aid, &file.to_string_lossy());
        if archived.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            crate::recflow::toast(&app, "warn", &format!("归档没成功：{}", archived["error"].as_str().unwrap_or("未知原因")));
        }
    }

    // 按设置决定截图后的动作
    let after = app
        .state::<AppState>()
        .store
        .lock()
        .map(|s| crate::store::cfg_str(&s.db.config, "shotAfterAction", "done"))
        .unwrap_or_else(|_| "done".to_string());
    if after == "editor" {
        let _ = crate::shotx::shot_open_editor(app.clone(), json!({ "args": [id.clone()] }));
    }

    close_overlays(&app);
    if let Some(m) = app.get_webview_window("main") {
        let _ = m.show();
    }
    let _ = app.emit("shots:changed", ());
    if let Ok(mut slot) = app.state::<AppState>().cap_tx.lock() {
        if let Some(tx) = slot.take() {
            let shot = json!({
                "id": id,
                "created_at": paths::now_ms(),
                "thumb": file.to_string_lossy(),
                "original": file.to_string_lossy(),
                "path": file.to_string_lossy(),
                "source": "screen",
                "ocr_status": "none",
                "ocr_ms": 0,
                "width": width,
                "height": height,
            });
            let _ = tx.send(json!({ "ok": true, "shot": shot, "savedTo": saved_to }));
        }
    }
    Ok(json!({
        "ok": true,
        "shotId": id,
        "path": file.to_string_lossy(),
        "savedTo": saved_to,
        "archived": archived,
        "copied": copied,
        "width": width,
        "height": height,
    }))
}

#[tauri::command]
pub fn overlay_cancel(app: AppHandle) -> Value {
    log::info("overlay_cancel");
    if let Ok(mut slot) = app.state::<AppState>().cap_tx.lock() {
        if let Some(tx) = slot.take() {
            let _ = tx.send(json!({ "ok": false, "error": "CANCELLED" }));
        }
    }
    close_overlays(&app);
    if let Some(m) = app.get_webview_window("main") {
        let _ = m.show();
    }
    json!({ "ok": true })
}

/// 窗口吸附：走 windows.ps1 枚举可见顶层窗口（物理像素）
#[tauri::command]
pub fn overlay_windows() -> Value {
    let pid = std::process::id().to_string();
    match crate::shotx::run("windows.ps1", &["-ExcludePid", &pid]) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(a)) => json!({ "ok": true, "windows": a }),
            Ok(_) => json!({ "ok": true, "windows": [] }),
            Err(_) => json!({ "ok": true, "windows": [] }),
        },
        Err(e) => json!({ "ok": false, "error": e, "windows": [] }),
    }
}

/// 元素吸附：给定屏幕物理坐标，返回由内到外的控件矩形
#[tauri::command]
pub fn overlay_elements(payload: Option<Value>) -> Value {
    let at = payload
        .as_ref()
        .and_then(|p| p.get("args"))
        .and_then(|a| a.get(0))
        .cloned();
    let (x, y) = match &at {
        Some(v) => (
            v.get("x").and_then(|n| n.as_i64()).unwrap_or(0),
            v.get("y").and_then(|n| n.as_i64()).unwrap_or(0),
        ),
        None => (0, 0),
    };
    match crate::shotx::run("uielements.ps1", &["-X", &x.to_string(), "-Y", &y.to_string(), "-Max", "6"]) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(a)) => json!({ "ok": true, "rects": a }),
            Ok(_) => json!({ "ok": true, "rects": [] }),
            Err(_) => json!({ "ok": true, "rects": [] }),
        },
        Err(e) => json!({ "ok": false, "error": e, "rects": [] }),
    }
}

#[tauri::command]
pub fn overlay_ready() -> Value {
    json!({ "ok": true })
}

/// 「更多 → 归档」的目标列表：真实分类 + 真实格子，带各自条目数
#[tauri::command]
pub fn archive_targets(app: AppHandle) -> Value {
    let st = app.state::<AppState>();
    let guard = match st.store.lock() {
        Ok(g) => g,
        Err(e) => return json!({ "ok": false, "error": e.to_string() }),
    };
    let cats = crate::organize::categories(&guard)["categories"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|c| {
            json!({
                "id": c["id"],
                "name": c["name"],
                "path": c["path"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join("/")).unwrap_or_default(),
                "count": c["count"],
            })
        })
        .collect::<Vec<_>>();
    let boards: Vec<Value> = crate::boards::list(&guard)["boards"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|b| {
            let id = b["id"].as_str().unwrap_or("").to_string();
            let kind = b["kind"].as_str().unwrap_or("dir").to_string();
            let count = if kind == "pin" {
                b["items"].as_array().map(|a| a.len()).unwrap_or(0)
            } else {
                crate::boards::entries(&guard, &id)["entries"].as_array().map(|a| a.len()).unwrap_or(0)
            };
            json!({ "id": id, "name": b["name"], "kind": kind, "count": count })
        })
        .collect();
    json!({ "ok": true, "categories": cats, "boards": boards })
}

fn archive_into(app: &AppHandle, kind: &str, id: &str, path: &str) -> Value {
    let st = app.state::<AppState>();
    let mut guard = match st.store.lock() {
        Ok(g) => g,
        Err(e) => return json!({ "ok": false, "error": e.to_string() }),
    };
    if kind == "board" {
        return crate::boards::add_items(&mut guard, &json!({ "id": id, "paths": [path] }));
    }
    let cid: i64 = match id.parse() {
        Ok(v) => v,
        Err(_) => return json!({ "ok": false, "error": "分类 ID 不合法" }),
    };
    // 分类只打标（虚拟分类），不动文件本身
    crate::organize::assign_to_category(&mut guard, cid, path)
}

/* ---------------- 覆盖层几何自测 ----------------
 * 目的：不靠肉眼判断「窗口有没有正好盖住这块屏」，而是让探针窗口自报 outerW/H 与屏幕坐标，
 * 再和 capture 推出的逻辑尺寸逐块对比。差 1px 属于取整，差几十 px 就是坐标/DPI 算错了。
 */

#[tauri::command]
pub fn overlay_probe_report(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let payload = payload.get("args").and_then(|a| a.get(0)).cloned().unwrap_or(payload);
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
                layers: String::new(),
                ocr_text: String::new(),
                ocr_status: "none".into(),
                indexed: false,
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
