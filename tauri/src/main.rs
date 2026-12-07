#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod clipboard;
mod diag;
mod overlay;
mod log;
mod paths;
mod rec;
mod pin;
mod store;

use serde_json::{json, Value};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use capture::DisplayShot;
use store::{Config, Store};

pub struct AppState {
    pub store: Arc<Mutex<Store>>,
    pub shots: Mutex<Vec<DisplayShot>>,
    pub pin_seq: AtomicUsize,
    pub hotkey: Mutex<Vec<String>>,
    pub probe: Arc<Mutex<Vec<Value>>>,
}

/* ------------------------------ 基础信息 ------------------------------ */

#[tauri::command]
fn app_info() -> Value {
    json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "runtime": "tauri",
        "dataDir": paths::data_dir().to_string_lossy(),
    })
}

#[tauri::command]
fn config_get(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(s) => json!({ "ok": true, "config": s.config() }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn config_set(state: State<'_, AppState>, config: Config) -> Value {
    match state.store.lock() {
        Ok(mut s) => {
            s.set_config(config);
            json!({ "ok": true })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/* ------------------------------ 剪贴板 ------------------------------ */

#[tauri::command]
fn clip_list(state: State<'_, AppState>, query: Option<String>, limit: Option<usize>) -> Value {
    let q = query.unwrap_or_default();
    let n = limit.unwrap_or(200);
    match state.store.lock() {
        Ok(s) => json!({ "ok": true, "items": s.clips(&q, n) }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn clip_copy(state: State<'_, AppState>, id: u64) -> Value {
    let clip = state.store.lock().ok().and_then(|s| s.clip_by_id(id));
    match clip {
        Some(c) => match clipboard::restore(&c) {
            Ok(_) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": e }),
        },
        None => json!({ "ok": false, "error": "记录不存在" }),
    }
}

#[tauri::command]
fn clip_remove(state: State<'_, AppState>, ids: Vec<u64>) -> Value {
    match state.store.lock() {
        Ok(mut s) => {
            s.remove_clips(&ids);
            json!({ "ok": true })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn clip_clear(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(mut s) => {
            let removed = s.clear_clips();
            json!({ "ok": true, "removed": removed })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn clip_status(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(s) => json!({
            "ok": true,
            "status": {
                "watching": s.db.config.clip_watch,
                "count": s.db.clips.len(),
                "retentionDays": s.db.config.retention_days,
            }
        }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/* ------------------------------ 截图 ------------------------------ */

#[tauri::command]
fn shot_list(state: State<'_, AppState>, query: Option<String>, limit: Option<usize>) -> Value {
    let q = query.unwrap_or_default();
    let n = limit.unwrap_or(120);
    match state.store.lock() {
        Ok(s) => json!({ "ok": true, "items": s.shots(&q, n) }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn shot_remove(state: State<'_, AppState>, ids: Vec<String>) -> Value {
    match state.store.lock() {
        Ok(mut s) => {
            s.remove_shots(&ids);
            json!({ "ok": true })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn shot_copy(state: State<'_, AppState>, id: String) -> Value {
    let shot = state
        .store
        .lock()
        .ok()
        .and_then(|s| s.db.shots.iter().find(|x| x.id == id).cloned());
    let Some(shot) = shot else {
        return json!({ "ok": false, "error": "截图不存在" });
    };
    match image::open(&shot.path) {
        Ok(img) => {
            let rgba = img.to_rgba8();
            let (w, h) = (rgba.width() as usize, rgba.height() as usize);
            match arboard::Clipboard::new().and_then(|mut cb| {
                cb.set_image(arboard::ImageData {
                    width: w,
                    height: h,
                    bytes: std::borrow::Cow::Owned(rgba.into_raw()),
                })
            }) {
                Ok(_) => json!({ "ok": true }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn shot_reveal(path: String) -> Value {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer.exe");
        cmd.arg(format!("/select,{}", path));
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let _ = cmd.spawn();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
    }
    json!({ "ok": true })
}

/* ------------------------------ 窗口/导航 ------------------------------ */

#[tauri::command]
fn open_main(app: AppHandle, view: Option<String>) -> Value {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    if let Some(v) = view {
        let _ = app.emit("nav:go", v);
    }
    json!({ "ok": true })
}

#[tauri::command]
fn rec_start(app: AppHandle, audio: Option<bool>) -> Result<Value, String> {
    let want = match audio {
        Some(v) => v,
        None => app
            .state::<AppState>()
            .store
            .lock()
            .map(|s| s.db.config.rec_sys_audio)
            .unwrap_or(false),
    };
    let r = rec::start_with(&app, want)?;
    let _ = app.emit("rec:state", json!({ "running": true, "path": r["path"] }));
    Ok(r)
}

#[tauri::command]
fn rec_stop(app: AppHandle) -> Result<Value, String> {
    let r = rec::stop()?;
    let _ = app.emit("rec:state", json!({ "running": false, "result": r }));
    Ok(r)
}

#[tauri::command]
fn rec_status() -> Value {
    rec::status()
}

#[tauri::command]
fn rec_list() -> Value {
    let dir = paths::records_dir();
    let mut items: Vec<Value> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("mp4")) != Some(true) {
                continue;
            }
            let meta = e.metadata().ok();
            let bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let at = meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            items.push(json!({
                "name": p.file_name().and_then(|x| x.to_str()).unwrap_or("").to_string(),
                "path": p.to_string_lossy(),
                "bytes": bytes,
                "at": at,
            }));
        }
    }
    items.sort_by(|a, b| b["at"].as_i64().unwrap_or(0).cmp(&a["at"].as_i64().unwrap_or(0)));
    json!({ "ok": true, "items": items })
}

#[tauri::command]
fn rec_remove(path: String) -> Value {
    let _ = std::fs::remove_file(&path);
    log::info(&format!("rec_remove {path}"));
    json!({ "ok": true })
}

#[tauri::command]
fn open_path(path: String) -> Value {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "start", "", &path]);
        cmd.creation_flags(0x0800_0000);
        let _ = cmd.spawn();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
    }
    json!({ "ok": true })
}

#[tauri::command]
async fn record_probe(app: AppHandle, seconds: Option<u64>) -> Result<Value, String> {
    let secs = seconds.unwrap_or(5).clamp(2, 30);
    tauri::async_runtime::spawn_blocking(move || rec::probe(&app, secs))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn log_tail(lines: Option<usize>) -> Value {
    let n = lines.unwrap_or(60).clamp(1, 500);
    json!({ "ok": true, "text": log::tail(n) })
}

#[tauri::command]
fn hide_main(app: AppHandle) -> Value {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    json!({ "ok": true })
}

fn toggle_record(app: AppHandle) {
    let running = rec::status()["running"].as_bool().unwrap_or(false);
    if running {
        match rec::stop() {
            Ok(r) => {
                let _ = app.emit("rec:state", json!({ "running": false, "result": r }));
            }
            Err(e) => log::error(&format!("停止录制失败：{e}")),
        }
    } else {
        let audio = app
            .state::<AppState>()
            .store
            .lock()
            .map(|s| s.db.config.rec_sys_audio)
            .unwrap_or(false);
        match rec::start_with(&app, audio) {
            Ok(_) => {
                let _ = app.emit("rec:state", json!({ "running": true }));
            }
            Err(e) => {
                log::error(&format!("开始录制失败：{e}"));
                let _ = app.emit("rec:state", json!({ "running": false, "error": e }));
            }
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if shortcut.key == Code::KeyA && shortcut.mods.contains(Modifiers::CONTROL) && shortcut.mods.contains(Modifiers::ALT) {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = overlay::overlay_start(app, None).await;
                        });
                    } else if shortcut.key == Code::KeyR && shortcut.mods.contains(Modifiers::CONTROL) && shortcut.mods.contains(Modifiers::ALT) {
                        toggle_record(app.clone());
                    } else if shortcut.key == Code::KeyV && shortcut.mods.contains(Modifiers::CONTROL) && shortcut.mods.contains(Modifiers::ALT) {
                        let _ = open_main(app.clone(), Some("clipboard".into()));
                    }
                })
                .build(),
        )
        .setup(|app| {
            let st = AppState {
                store: Arc::new(Mutex::new(Store::load())),
                shots: Mutex::new(Vec::new()),
                pin_seq: AtomicUsize::new(0),
                hotkey: Mutex::new(Vec::new()),
                probe: Arc::new(Mutex::new(Vec::new())),
            };
            let shared = Arc::clone(&st.store);
            app.manage(st);
            log::info(&format!(
                "启动 v{} data={} 屏幕={}",
                env!("CARGO_PKG_VERSION"),
                paths::data_dir().to_string_lossy(),
                capture::screens_info(app.handle()).len()
            ));
            clipboard::start(app.handle().clone(), shared);

            // 托盘
            let open_item = MenuItem::with_id(app, "open", "打开 DeskFlow", true, None::<&str>)?;
            let shot_item = MenuItem::with_id(app, "shot", "区域截图（Ctrl+Alt+A）", true, None::<&str>)?;
            let clip_item = MenuItem::with_id(app, "clipboard", "剪贴板历史", true, None::<&str>)?;
            let rec_item = MenuItem::with_id(app, "rec", "开始/停止录制（Ctrl+Alt+R）", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &shot_item, &clip_item, &rec_item, &quit_item])?;
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("DeskFlow 桌面效率工作台")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        let _ = open_main(app.clone(), None);
                    }
                    "clipboard" => {
                        let _ = open_main(app.clone(), Some("clipboard".into()));
                    }
                    "shot" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = overlay::overlay_start(app, None).await;
                        });
                    }
                    "rec" => toggle_record(app.clone()),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            // 全局热键
            let sc_shot = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyA);
            let sc_clip = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyV);
            let sc_rec = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyR);
            let mut hotkey_log = Vec::new();
            match app.global_shortcut().register(sc_shot) {
                Ok(_) => hotkey_log.push("Ctrl+Alt+A 注册成功".to_string()),
                Err(e) => hotkey_log.push(format!("Ctrl+Alt+A 注册失败：{e}")),
            }
            match app.global_shortcut().register(sc_rec) {
                Ok(_) => hotkey_log.push("Ctrl+Alt+R 注册成功".to_string()),
                Err(e) => hotkey_log.push(format!("Ctrl+Alt+R 注册失败：{e}")),
            }
            match app.global_shortcut().register(sc_clip) {
                Ok(_) => hotkey_log.push("Ctrl+Alt+V 注册成功".to_string()),
                Err(e) => hotkey_log.push(format!("Ctrl+Alt+V 注册失败：{e}")),
            }
            for line in &hotkey_log {
                log::info(line);
            }
            if let Some(st) = app.try_state::<AppState>() {
                if let Ok(mut v) = st.hotkey.lock() {
                    *v = hotkey_log;
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            config_get,
            config_set,
            clip_list,
            clip_copy,
            clip_remove,
            clip_clear,
            clip_status,
            diag::diagnose,
            diag::probe_png,
            diag::copy_text,
            shot_list,
            shot_remove,
            shot_copy,
            shot_reveal,
            open_main,
            hide_main,
            log_tail,
            rec_start,
            rec_stop,
            rec_status,
            rec_list,
            rec_remove,
            open_path,
            record_probe,
            overlay::overlay_start,
            overlay::overlay_pull,
            overlay::overlay_image_data,
            overlay::overlay_action,
            overlay::overlay_cancel,
            overlay::overlay_windows,
            overlay::overlay_elements,
            overlay::overlay_ready,
            overlay::archive_targets,
            overlay::scroll_start,
            overlay::shot_selftest,
            overlay::overlay_selftest,
            overlay::overlay_probe_report,
            pin::pin_zoom,
            pin::pin_close,
            pin::pin_copy,
            pin::pin_copy_text,
            pin::pin_toggle_through,
            pin::pin_set_always_on_top,
        ])
        .run(tauri::generate_context!())
        .expect("DeskFlow 启动失败");
}
