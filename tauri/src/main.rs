#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod clipboard;
mod diag;
mod overlay;
mod log;
mod paths;
mod rec;
mod recflow;
mod deskhover;
mod cursor;
mod pin;
mod store;
mod hotkeys;
mod shotx;
mod compress;
mod extras;
mod scroll_stitch;
mod scrollx;
mod organize;
mod boards;
mod memo;
#[cfg(windows)]
mod mfx;

use serde_json::{json, Value};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};

use capture::DisplayShot;
use store::Store;

pub struct AppState {
    pub store: Arc<Mutex<Store>>,
    pub shots: Mutex<Vec<DisplayShot>>,
    pub pin_seq: AtomicUsize,
    pub hotkey: Mutex<Vec<String>>,
    pub probe: Arc<Mutex<Vec<Value>>>,
    /// 生效中的热键 → 动作名
    pub hk_map: Mutex<Vec<(Shortcut, String)>>,
    pub hk_status: Mutex<Value>,
    /// 等用户框选结果的通道（截图命令靠它同步返回）
    pub cap_tx: Mutex<Option<tokio::sync::oneshot::Sender<Value>>>,
    /// 桌面层格子的屏幕矩形（desktop.html 上报）
    pub desk_rects: Mutex<Vec<Value>>,
    /// 正在弹的提醒（reminder.html 靠它取内容）
    pub rem_current: Arc<Mutex<Option<Value>>>,
    /// 启动参数 --compress 带来的文件，等前端就绪后一次性取走
    pub startup_file: Mutex<Option<String>>,
}

/* ------------------------------ 基础信息 ------------------------------ */

#[tauri::command]
fn app_info(state: State<'_, AppState>) -> Value {
    let data = paths::data_dir();
    let (config, stats) = match state.store.lock() {
        Ok(s) => (
            s.config(),
            json!({
                "files": s.db.files.len(),
                "ocrIndexed": 0,
                "shots": s.db.shots.len(),
                "clips": s.db.clips.len(),
                "recordings": s.db.recordings.len(),
                "batches": s.db.batches.len(),
                "categories": s.db.categories.len(),
            }),
        ),
        Err(_) => (json!({}), json!({})),
    };
    json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "runtime": "tauri",
        "dataDir": data.to_string_lossy(),
        "paths": {
            "appData": data.to_string_lossy(),
            "journals": data.join("journals").to_string_lossy(),
            "pictures": paths::pictures_dir().to_string_lossy(),
            "records": paths::records_dir().to_string_lossy(),
        },
        "config": config,
        "stats": stats,
        "update": { "checking": false },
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
fn config_set(state: State<'_, AppState>, payload: Value) -> Value {
    let patch = arg(&payload, 0).clone();
    match state.store.lock() {
        Ok(mut s) => {
            s.patch_config(&patch);
            json!({ "ok": true })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

fn rec_sys_audio_now(s: &Store) -> bool {
    store::cfg_bool(&s.db.config, "recSysAudio", false) || store::cfg_bool(&s.db.config, "rec_sys_audio", false)
}

/* ------------------------------ 剪贴板 ------------------------------ */

#[tauri::command]
fn clip_list(state: State<'_, AppState>, payload: Value) -> Value {
    let q = arg(&payload, 0).as_str().unwrap_or("").to_string();
    let n = arg(&payload, 1).as_u64().unwrap_or(200) as usize;
    match state.store.lock() {
        Ok(s) => json!({ "ok": true, "items": s.clips(&q, n) }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn clip_copy(state: State<'_, AppState>, payload: Value) -> Value {
    let id = arg(&payload, 0).as_u64().unwrap_or(0);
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
fn clip_remove(state: State<'_, AppState>, payload: Value) -> Value {
    let ids: Vec<u64> = arg(&payload, 0)
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_u64()).collect())
        .unwrap_or_default();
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
                "watching": store::cfg_bool(&s.db.config, "clipWatch", true),
                "count": s.db.clips.len(),
                "retentionDays": store::cfg_u32(&s.db.config, "clipRetentionDays", 7),
            }
        }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/* ------------------------------ 截图 ------------------------------ */

#[tauri::command]
fn shot_list(state: State<'_, AppState>, payload: Value) -> Value {
    let q = arg(&payload, 0).as_str().unwrap_or("").to_string();
    let n = arg(&payload, 1).as_u64().unwrap_or(120) as usize;
    match state.store.lock() {
        Ok(s) => {
            let shots: Vec<Value> = s
                .shots(&q, n)
                .into_iter()
                .map(|x| {
                    json!({
                        "id": x.id,
                        "created_at": x.at,
                        "thumb": x.path,
                        "original": x.path,
                        "source": "screen",
                        "ocr_status": "none",
                        "ocr_ms": 0,
                        "width": x.width,
                        "height": x.height,
                        "name": x.name,
                    })
                })
                .collect();
            json!({ "ok": true, "items": shots, "shots": shots })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn shot_remove(state: State<'_, AppState>, payload: Value) -> Value {
    let ids: Vec<String> = arg(&payload, 0)
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    match state.store.lock() {
        Ok(mut s) => {
            let removed = s.remove_shots(&ids);
            json!({ "ok": true, "removed": removed })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn shot_copy(state: State<'_, AppState>, payload: Value) -> Value {
    let id = astr(&payload, 0);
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
fn shot_reveal(payload: Value) -> Value {
    let path = astr(&payload, 0);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer.exe");
        // /select 的路径必须带引号，否则含空格的路径会被 explorer 当成多个参数
        cmd.arg(format!("/select,\"{}\"", path));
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
fn open_main(app: AppHandle, payload: Option<Value>) -> Value {
    let view = payload.as_ref().map(|p| astr(p, 0)).filter(|s| !s.is_empty());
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
fn rec_start(app: AppHandle, payload: Option<Value>) -> Result<Value, String> {
    let a = payload
        .as_ref()
        .and_then(|p| p.get("args"))
        .and_then(|x| x.get(0))
        .cloned()
        .unwrap_or(json!({}));
    let cfg_audio = app
        .state::<AppState>()
        .store
        .lock()
        .map(|s| rec_sys_audio_now(&s))
        .unwrap_or(false);
    let want = a.get("audio").and_then(|v| v.as_bool()).unwrap_or(cfg_audio);
    let fps = a.get("fps").and_then(|v| v.as_u64()).unwrap_or(30) as u32;
    // rect 是相对主屏的归一化选区；mode=full 或没有 rect 就是整屏
    let rect = a
        .get("rect")
        .filter(|r| !r.is_null())
        .and_then(|r| {
            let n = |k: &str| r.get(k).and_then(|v| v.as_f64());
            Some((n("nx")?, n("ny")?, n("nw")?, n("nh")?))
        });
    let r = rec::start_with_rect(&app, want, rect, fps)?;
    // 光标高亮：盖一层透明穿透窗，屏幕捕获会连它一起录进去
    let cursor_hi = app
        .state::<AppState>()
        .store
        .lock()
        .map(|s| crate::store::cfg_bool(&s.config(), "recCursorHi", true))
        .unwrap_or(true);
    if cursor_hi {
        cursor::start(&app, rect);
    }
    let _ = app.emit("rec:state", json!({ "running": true, "path": r["path"] }));
    recflow::on_started(&app);
    Ok(r)
}

#[tauri::command]
fn rec_pause_toggle(app: AppHandle) -> Value {
    let r = rec::pause_toggle();
    let paused = r["paused"].as_bool().unwrap_or(false);
    let _ = app.emit("rec:pauseState", json!({ "paused": paused }));
    // 先乘再取整：秒是带一位小数的 f64，先 as i64 会把 8.5s 截成 8s，计时器每次跳 1 秒
    let _ = app.emit("rec:tick", json!({ "ms": (rec::status()["seconds"].as_f64().unwrap_or(0.0) * 1000.0) as i64, "paused": paused }));
    r
}

#[tauri::command]
fn rec_stop(app: AppHandle) -> Result<Value, String> {
    cursor::stop(&app);
    let r = rec::stop()?;
    recflow::on_stopped(&app, &r);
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
            let file = p.to_string_lossy().to_string();
            let name = p.file_name().and_then(|x| x.to_str()).unwrap_or("").to_string();
            // 读录制时写下的 sidecar，补齐时长/分辨率；
            // 没读到时（老录像、异常中断）才落到 0，并在 UI 上显示成未知
            let meta = std::fs::read_to_string(p.with_extension("json"))
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .unwrap_or_else(|| json!({}));
            let mnum = |k: &str| meta.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
            let ms = mnum("ms");
            let mw = mnum("width").max(0) as u32;
            let mh = mnum("height").max(0) as u32;
            let mode = meta
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("fullscreen")
                .to_string();
            // 与 rec:finished 的 rec.id 对齐（那边取的是 file_stem）
            let stem = p.file_stem().and_then(|x| x.to_str()).unwrap_or("").to_string();
            let created = {
                let c = mnum("created_at");
                if c > 0 { c } else { at }
            };
            // 小于 1KB 基本是写坏的（没写 moov）；正在录制的那个同理：
            // 还没收尾、没有 moov，浏览器解不了，列表里必须标成不可播放。
            let recording = crate::rec::active_path().as_deref() == Some(file.as_str());
            let broken = bytes < 1024 || recording;
            items.push(json!({
                "id": stem,
                "name": name,
                "file": file,
                "path": file,
                "bytes": bytes,
                "ms": ms,
                "width": mw,
                "height": mh,
                "mode": mode,
                "mime": "video/mp4",
                "created_at": created,
                "exists": true,
                "broken": broken,
                "recording": recording,
                "brokenReason": if recording { "正在录制，停止后才能播放" } else if broken { "录制文件不完整" } else { "" },
            }));
        }
    }
    // 字段名是 created_at；早先这里写成 at（恒 None）导致排序完全没生效
    let ts = |v: &Value| {
        v.get("created_at")
            .or_else(|| v.get("at"))
            .and_then(|x| x.as_i64())
            .unwrap_or(0)
    };
    items.sort_by_key(|v| std::cmp::Reverse(ts(v)));
    json!({ "ok": true, "items": items, "recordings": items })
}

#[tauri::command]
fn rec_remove(payload: Value) -> Value {
    let path = astr(&payload, 0);
    let p = std::path::Path::new(&path);
    // 只允许删录制目录里的文件：前端传错路径、或将来被注入，都不能碰到别处
    if !paths::inside(&paths::records_dir(), p) {
        log::error(&format!("rec_remove 拒绝越界路径：{path}"));
        return json!({ "ok": false, "error": "只能删除录制目录里的文件" });
    }
    let _ = std::fs::remove_file(&path);
    // 元信息 sidecar 一起清，否则会留下一堆孤儿 json
    let _ = std::fs::remove_file(p.with_extension("json"));
    log::info(&format!("rec_remove {path}"));
    json!({ "ok": true })
}

#[tauri::command]
fn open_path(payload: Value) -> Value {
    let path = astr(&payload, 0);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("cmd");
        // start 的第一个参数是窗口标题（空串占位），第二个参数才是目标；
        // 目标必须整体加引号，否则含空格的路径会被拆成多段
        cmd.args(["/C", "start", "", &format!("\"{path}\"")]);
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
async fn record_probe(app: AppHandle, payload: Option<Value>) -> Result<Value, String> {
    let secs = payload
        .as_ref()
        .and_then(|p| p.get("args"))
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_u64())
        .unwrap_or(5)
        .clamp(2, 30);
    tauri::async_runtime::spawn_blocking(move || rec::probe(&app, secs))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn log_tail(payload: Option<Value>) -> Value {
    let n = payload
        .as_ref()
        .and_then(|p| p.get("args"))
        .and_then(|a| a.get(0))
        .and_then(|v| v.as_u64())
        .unwrap_or(60)
        .clamp(1, 500) as usize;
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
        // 交给前端收尾：它会调 recEnd 拿结果、关 Banner、刷新列表；主进程自己停会让界面停在"录制中"
        let _ = app.emit("rec:stop", json!({}));
        return;
    }
    // 开始同样走前端，保证 Banner/计时/按钮状态一致；窗口在托盘里时先叫出来
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
        let _ = app.emit("rec:startRequest", json!({ "mode": "full" }));
        return;
    }
    {
        let audio = app
            .state::<AppState>()
            .store
            .lock()
            .map(|s| rec_sys_audio_now(&s))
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


/* ------------------------------ 通用取参 ------------------------------ */

fn arg(p: &Value, i: usize) -> &Value {
    p.get("args").and_then(|a| a.get(i)).unwrap_or(&Value::Null)
}

fn astr(p: &Value, i: usize) -> String {
    arg(p, i).as_str().unwrap_or("").to_string()
}

/* ------------------------------ 桌面整理 ------------------------------ */

#[tauri::command]
fn org_scan(payload: Value) -> Value {
    let root = arg(&payload, 0).get("root").and_then(|v| v.as_str()).unwrap_or("");
    let depth = arg(&payload, 0).get("depth").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    organize::scan(root, depth)
}

#[tauri::command]
fn org_plan(payload: Value) -> Value {
    let a = arg(&payload, 0);
    let root = a.get("rootDir").and_then(|v| v.as_str()).unwrap_or("");
    let files = a.get("files").cloned().unwrap_or(json!([]));
    let rules = a.get("rules").cloned().unwrap_or(json!([]));
    let mode = a.get("mode").and_then(|v| v.as_str()).unwrap_or("move");
    organize::plan(root, &files, &rules, mode)
}

#[tauri::command]
fn org_execute(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let root = a.get("rootDir").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let items = a.get("items").cloned().unwrap_or(json!([]));
    let mode = a.get("mode").and_then(|v| v.as_str()).unwrap_or("move").to_string();
    match state.store.lock() {
        Ok(mut s) => organize::execute_with(&mut s, &root, &items, &mode, &mut |cur, tot| {
            let _ = app.emit("organizer:progress", json!({ "current": cur, "total": tot }));
        }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn org_batches(state: State<'_, AppState>, payload: Value) -> Value {
    let limit = arg(&payload, 0).get("limit").and_then(|v| v.as_u64()).unwrap_or(30) as usize;
    match state.store.lock() {
        Ok(s) => organize::batches(&s, limit),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn org_detail(state: State<'_, AppState>, payload: Value) -> Value {
    let id = astr(&payload, 0);
    match state.store.lock() {
        Ok(s) => organize::batch_detail(&s, &id),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn org_rollback(state: State<'_, AppState>, payload: Value) -> Value {
    let id = astr(&payload, 0);
    match state.store.lock() {
        Ok(mut s) => organize::rollback(&mut s, &id),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn org_dupes(payload: Value) -> Value {
    let a = arg(&payload, 0);
    let root = a.get("root").and_then(|v| v.as_str()).unwrap_or("");
    let depth = a.get("depth").and_then(|v| v.as_u64()).unwrap_or(2) as usize;
    organize::dupes(root, depth)
}

#[tauri::command]
fn org_rules_defaults() -> Value {
    json!({ "ok": true, "rules": organize::default_rules() })
}

#[tauri::command]
fn org_rules_validate(payload: Value) -> Value {
    let list = arg(&payload, 0).clone();
    let (rules, errors) = organize::validate_only(&list);
    json!({ "ok": errors.is_empty(), "count": rules, "errors": errors })
}

#[tauri::command]
fn org_index(state: State<'_, AppState>, payload: Value) -> Value {
    let files = arg(&payload, 0).get("files").cloned().unwrap_or(json!([]));
    match state.store.lock() {
        Ok(mut s) => {
            let n = organize::index_files(&mut s, &files);
            s.save();
            json!({ "ok": true, "indexed": n })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/* ------------------------------ 分类 ------------------------------ */

#[tauri::command]
fn cat_list(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(s) => organize::categories(&s),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn cat_create(state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let parent = a.get("parentId").and_then(|v| v.as_i64());
    match state.store.lock() {
        Ok(mut s) => organize::category_create(&mut s, name, parent),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn cat_members(state: State<'_, AppState>, payload: Value) -> Value {
    let id = arg(&payload, 0).as_i64().unwrap_or(0);
    match state.store.lock() {
        Ok(s) => organize::category_members(&s, id),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn cat_assign(state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let files = a.get("files").cloned().unwrap_or(json!([]));
    let name = a.get("categoryName").and_then(|v| v.as_str()).unwrap_or("未分类");
    match state.store.lock() {
        Ok(mut s) => organize::assign_virtual(&mut s, &files, name),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn cat_solidify(state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let id = a.get("categoryId").and_then(|v| v.as_i64()).unwrap_or(0);
    let root = a.get("rootDir").and_then(|v| v.as_str()).unwrap_or("").to_string();
    match state.store.lock() {
        Ok(mut s) => organize::solidify(&mut s, id, &root),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn cat_remove_member(state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let id = a.get("categoryId").and_then(|v| v.as_i64()).unwrap_or(0);
    let path = a.get("path").and_then(|v| v.as_str()).unwrap_or("");
    match state.store.lock() {
        Ok(mut s) => organize::remove_member(&mut s, id, path),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn file_search(state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let q = a.get("query").and_then(|v| v.as_str()).unwrap_or("");
    let limit = a.get("limit").and_then(|v| v.as_u64()).unwrap_or(120) as usize;
    match state.store.lock() {
        Ok(s) => organize::search(&s, q, limit),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/* ------------------------------ 桌面格子 ------------------------------ */

#[tauri::command]
fn board_list(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(s) => boards::list(&s),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_entries(state: State<'_, AppState>, payload: Value) -> Value {
    let id = astr(&payload, 0);
    match state.store.lock() {
        Ok(s) => boards::entries(&s, &id),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_create(state: State<'_, AppState>, payload: Value) -> Value {
    let p = arg(&payload, 0).clone();
    match state.store.lock() {
        Ok(mut s) => boards::create(&mut s, &p),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_update(state: State<'_, AppState>, payload: Value) -> Value {
    let p = arg(&payload, 0).clone();
    match state.store.lock() {
        Ok(mut s) => boards::update(&mut s, &p),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_remove(state: State<'_, AppState>, payload: Value) -> Value {
    let id = astr(&payload, 0);
    match state.store.lock() {
        Ok(mut s) => boards::remove(&mut s, &id),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_reorder(state: State<'_, AppState>, payload: Value) -> Value {
    let ids = arg(&payload, 0).clone();
    match state.store.lock() {
        Ok(mut s) => boards::reorder(&mut s, &ids),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_add_items(state: State<'_, AppState>, payload: Value) -> Value {
    let p = arg(&payload, 0).clone();
    match state.store.lock() {
        Ok(mut s) => boards::add_items(&mut s, &p),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_remove_item(state: State<'_, AppState>, payload: Value) -> Value {
    let p = arg(&payload, 0).clone();
    match state.store.lock() {
        Ok(mut s) => boards::remove_item(&mut s, &p),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_desktop(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(mut s) => boards::desktop(&mut s),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn board_auto_group(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(mut s) => boards::auto_group(&mut s),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/* ------------------------------ 备忘 ------------------------------ */

#[tauri::command]
fn memo_list(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(s) => memo::list(&s),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn memo_add(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let p = arg(&payload, 0).clone();
    let r = match state.store.lock() {
        Ok(mut s) => memo::add(&mut s, &p),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };
    let _ = app.emit("rem:changed", ());
    r
}

#[tauri::command]
fn memo_update(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let p = arg(&payload, 0).clone();
    let r = match state.store.lock() {
        Ok(mut s) => memo::update(&mut s, &p),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };
    let _ = app.emit("rem:changed", ());
    r
}

#[tauri::command]
fn memo_remove(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let id = arg(&payload, 0).as_u64().unwrap_or(0);
    let r = match state.store.lock() {
        Ok(mut s) => memo::remove(&mut s, id),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };
    let _ = app.emit("rem:changed", ());
    r
}

#[tauri::command]
fn memo_done(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let id = arg(&payload, 0).as_u64().unwrap_or(0);
    let r = match state.store.lock() {
        Ok(mut s) => memo::done(&mut s, id),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };
    let _ = app.emit("rem:changed", ());
    r
}

#[tauri::command]
fn memo_snooze(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let id = a.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
    let minutes = a.get("minutes").and_then(|v| v.as_i64()).unwrap_or(5);
    let r = match state.store.lock() {
        Ok(mut s) => memo::snooze(&mut s, id, minutes),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };
    let _ = app.emit("rem:changed", ());
    r
}

fn show_reminder_card(app: &AppHandle, item: &Value) {
    if let Ok(mut g) = app.state::<AppState>().rem_current.lock() {
        *g = Some(item.clone());
    }
    let label = "reminder";
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.close();
    }
    let built = tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("reminder.html".into()))
        .title("提醒")
        .inner_size(380.0, 216.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .build();
    if let Ok(w) = built {
        if let Ok(Some(mon)) = app.primary_monitor() {
            let s = mon.size();
            let sf = mon.scale_factor();
            let x = s.width as i32 - (380.0 * sf) as i32 - (24.0 * sf) as i32;
            let y = s.height as i32 - (216.0 * sf) as i32 - (80.0 * sf) as i32;
            let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
    log::info(&format!("reminder 卡片弹出：{}", item.get("text").and_then(|v| v.as_str()).unwrap_or("")));
}

#[tauri::command]
fn rem_current(state: State<'_, AppState>) -> Value {
    let cur = state
        .rem_current
        .lock()
        .ok()
        .and_then(|g| g.clone());
    json!({ "ok": true, "item": cur, "current": cur })
}

#[tauri::command]
fn rem_dismiss(app: AppHandle) -> Value {
    if let Ok(mut g) = app.state::<AppState>().rem_current.lock() {
        *g = None;
    }
    if let Some(w) = app.get_webview_window("reminder") {
        let _ = w.close();
    }
    json!({ "ok": true })
}

#[tauri::command]
fn memo_clear_done(app: AppHandle, state: State<'_, AppState>) -> Value {
    let r = match state.store.lock() {
        Ok(mut s) => memo::clear_done(&mut s),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };
    let _ = app.emit("rem:changed", ());
    r
}

/* ------------------------------ 外壳 / 系统 ------------------------------ */

/// 启动耗时：后端 setup 完成时刻，供诊断页回答「窗口多长时间才起来」
static SETUP_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// 前端自报的首帧 / 载入完成耗时，诊断页直接展示
static BOOT_INFO: std::sync::Mutex<Option<Value>> = std::sync::Mutex::new(None);

pub(crate) fn boot_snapshot() -> Value {
    let setup = SETUP_MS.load(std::sync::atomic::Ordering::Relaxed);
    let front = BOOT_INFO.lock().ok().and_then(|g| g.clone());
    match front {
        Some(f) => json!({
            "firstPaint": f.get("firstPaint").cloned().unwrap_or(Value::Null),
            "didFinishLoad": f.get("didFinishLoad").cloned().unwrap_or(Value::Null),
            "window+tray": if setup > 0 { json!(setup) } else { Value::Null },
        }),
        None => Value::Null,
    }
}

/// 前端启动自报：把 IPC 通道与运行时信息落进 app.log。
/// 日志里没有这一行 = 前端根本没连上内核，不用再猜。
#[tauri::command]
fn boot_report(app: AppHandle, payload: Value) -> Value {
    let a = arg(&payload, 0);
    log::info(&format!(
        "前端已连上：通道={} internals={} global={} ua={}",
        a.get("mode").and_then(|v| v.as_str()).unwrap_or("?"),
        a.get("hasInternals").and_then(|v| v.as_bool()).unwrap_or(false),
        a.get("hasGlobal").and_then(|v| v.as_bool()).unwrap_or(false),
        a.get("ua").and_then(|v| v.as_str()).unwrap_or("").chars().take(80).collect::<String>()
    ));
    if let Ok(mut g) = BOOT_INFO.lock() {
        *g = Some(a.clone());
    }
    let _ = app.emit("boot:ack", json!({ "version": env!("CARGO_PKG_VERSION") }));
    json!({ "ok": true, "version": env!("CARGO_PKG_VERSION"), "dataDir": paths::data_dir().to_string_lossy() })
}

/// 前端放弃本次录制（开始失败/用户取消）：真的把会话停掉并删掉半成品
#[tauri::command]
fn rec_abort(app: AppHandle) -> Value {
    match rec::status()["running"].as_bool().unwrap_or(false) {
        true => {
            let path = rec::status()["path"].as_str().unwrap_or("").to_string();
            let stopped = rec::stop();
            match stopped {
                Ok(r) => {
                    let p = r["path"].as_str().unwrap_or(&path).to_string();
                    let _ = std::fs::remove_file(&p);
                    log::info(&format!("rec_abort 已取消并删除 {p}"));
                    // 主窗横幅要收起来；HUD 取消按钮走的就是这条命令
                    let _ = app.emit("rec:cancel", json!({ "removed": p }));
                    json!({ "ok": true, "removed": p })
                }
                Err(e) => json!({ "ok": false, "error": e }),
            }
        }
        false => json!({ "ok": true, "idle": true }),
    }
}

#[tauri::command]
fn seed_demo() -> Value {
    let dir = paths::data_dir().join("demo-desktop");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return json!({ "ok": false, "error": format!("建示例目录失败：{e}") });
    }
    let samples: [(&str, usize); 10] = [
        ("季度总结-2026Q3.docx", 24_000),
        ("产品需求评审.pdf", 180_000),
        ("团队合影.jpg", 320_000),
        ("会议录屏片段.mp4", 4_200_000),
        ("接口文档.md", 8_200),
        ("图标资源.zip", 960_000),
        ("安装向导.exe", 1_200_000),
        ("临时数据.csv", 15_000),
        ("设计稿终稿.png", 540_000),
        ("背景音乐.mp3", 3_300_000),
    ];
    let mut made = 0;
    for (i, (name, size)) in samples.iter().enumerate() {
        let p = dir.join(name);
        if p.exists() {
            continue;
        }
        let mut buf = vec![0u8; *size];
        for b in buf.iter_mut() {
            *b = (i as u8) + 48;
        }
        if std::fs::write(&p, &buf).is_ok() {
            made += 1;
        }
    }
    log::info(&format!("seed_demo 生成 {made} 个示例文件 -> {}", dir.display()));
    json!({ "ok": true, "path": dir.to_string_lossy(), "created": made })
}

#[tauri::command]
fn update_skip(app: AppHandle, payload: Value) -> Value {
    let v = arg(&payload, 0)
        .get("version")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if let Ok(mut s) = app.state::<AppState>().store.lock() {
        s.patch_config(&json!({ "updateSkippedVersion": v }));
    }
    json!({ "ok": true })
}

#[tauri::command]
fn shell_open(payload: Value) -> Value {
    open_path(payload)
}

#[tauri::command]
fn shell_reveal(payload: Value) -> Value {
    let p = astr(&payload, 0);
    let _ = std::process::Command::new("explorer").arg(format!("/select,\"{p}\"")).spawn();
    json!({ "ok": true })
}


/* ------------------------------ 桌面一键整理 ------------------------------ */

#[tauri::command]
fn desk_plan(state: State<'_, AppState>) -> Value {
    let dir = match boards::desktop_dir() {
        Some(d) => d.to_string_lossy().to_string(),
        None => return json!({ "ok": false, "error": "取不到桌面目录" }),
    };
    let scan = organize::scan(&dir, 0);
    if scan.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return scan;
    }
    let files = scan.get("files").cloned().unwrap_or(json!([]));
    // 统计不参与整理的文件夹
    let mut folder_count = 0;
    let mut folder_names: Vec<String> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                folder_count += 1;
                if folder_names.len() < 10 {
                    folder_names.push(e.file_name().to_string_lossy().to_string());
                }
            }
        }
    }
    let rules = match state.store.lock() {
        Ok(s) => s.db.config.get("rules").cloned().unwrap_or_else(organize::default_rules),
        Err(e) => return json!({ "ok": false, "error": e.to_string() }),
    };
    let rules = if rules.as_array().map(|a| a.is_empty()).unwrap_or(true) { organize::default_rules() } else { rules };
    let mut plan = organize::plan(&dir, &files, &rules, "move");
    plan["scanned"] = json!(files.as_array().map(|a| a.len()).unwrap_or(0));
    plan["folderCount"] = json!(folder_count);
    plan["folderNames"] = json!(folder_names);
    plan["desktop"] = json!(dir);
    plan
}

#[tauri::command]
fn desk_run(state: State<'_, AppState>, payload: Value) -> Value {
    let selected: Vec<String> = arg(&payload, 0)
        .get("selected")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v.as_str().map(|s| s.to_string()))
        .collect();
    if selected.is_empty() {
        return json!({ "ok": false, "error": "没有选中任何文件" });
    }
    let dir = match boards::desktop_dir() {
        Some(d) => d.to_string_lossy().to_string(),
        None => return json!({ "ok": false, "error": "取不到桌面目录" }),
    };
    let rules = match state.store.lock() {
        Ok(s) => {
            let r = s.db.config.get("rules").cloned().unwrap_or(json!([]));
            if r.as_array().map(|a| a.is_empty()).unwrap_or(true) { organize::default_rules() } else { r }
        }
        Err(e) => return json!({ "ok": false, "error": e.to_string() }),
    };
    let scan = organize::scan(&dir, 0);
    let files: Vec<Value> = scan
        .get("files")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|f| selected.iter().any(|s| f.get("path").and_then(|v| v.as_str()) == Some(s.as_str())))
        .collect();
    if files.is_empty() {
        return json!({ "ok": false, "error": "选中的文件已经不在桌面上了" });
    }
    let plan = organize::plan(&dir, &Value::Array(files), &rules, "move");
    let items = plan.get("items").cloned().unwrap_or(json!([]));
    match state.store.lock() {
        Ok(mut s) => {
            let mut r = organize::execute(&mut s, &dir, &items, "move");
            // 打上桌面批次标记，撤销时只挑桌面整理出来的批次
            if let Some(bid) = r.get("batchId").and_then(|v| v.as_str()).map(|x| x.to_string()) {
                if let Some(b) = s.db.batches.iter_mut().find(|b| b.get("id").and_then(|v| v.as_str()) == Some(bid.as_str())) {
                    b["rule_snapshot"] = json!(json!({ "root": dir, "desktop": true }).to_string());
                }
                s.save();
            }
            r["ok"] = json!(r.get("ok").cloned().unwrap_or(json!(true)));
            r
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn desk_undo(state: State<'_, AppState>, payload: Value) -> Value {
    let id = arg(&payload, 0).as_str().unwrap_or("").to_string();
    let target = if id.is_empty() {
        match state.store.lock() {
            Ok(s) => s
                .db
                .batches
                .iter()
                .find(|b| {
                    b.get("rule_snapshot")
                        .and_then(|v| v.as_str())
                        .map(|s| s.contains("\"desktop\":true"))
                        .unwrap_or(false)
                        && b.get("status").and_then(|v| v.as_str()) != Some("rolled_back")
                })
                .and_then(|b| b.get("id").and_then(|v| v.as_str()).map(|s| s.to_string())),
            Err(e) => return json!({ "ok": false, "error": e.to_string() }),
        }
    } else {
        Some(id)
    };
    match (target, state.store.lock()) {
        (Some(t), Ok(mut s)) => organize::rollback(&mut s, &t),
        (None, _) => json!({ "ok": false, "error": "还没有可撤销的桌面整理" }),
        (_, Err(e)) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/* ------------------------------ 目录选择 ------------------------------ */

#[cfg(windows)]
fn pick_folder_dialog() -> Option<String> {
    rfd::FileDialog::new().pick_folder().map(|p| p.to_string_lossy().to_string())
}

#[cfg(not(windows))]
fn pick_folder_dialog() -> Option<String> {
    None
}

#[tauri::command]
fn dialog_pick_folder() -> Value {
    match pick_folder_dialog() {
        Some(p) => json!({ "ok": true, "path": p }),
        None => json!({ "ok": false, "cancelled": true, "error": "已取消" }),
    }
}

#[tauri::command]
fn dialog_save_file(payload: Value) -> Value {
    let name = arg(&payload, 0).get("defaultPath").and_then(|v| v.as_str()).unwrap_or("").to_string();
    #[cfg(windows)]
    {
        let mut d = rfd::FileDialog::new();
        if !name.is_empty() {
            d = d.set_file_name(&name);
        }
        match d.save_file() {
            Some(p) => json!({ "ok": true, "path": p.to_string_lossy() }),
            None => json!({ "ok": false, "cancelled": true, "error": "已取消" }),
        }
    }
    #[cfg(not(windows))]
    json!({ "ok": false, "error": "仅支持 Windows" })
}

/* ------------------------------ 热键 / 开机自启 ------------------------------ */

#[tauri::command]
fn hotkey_get(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let refresh = arg(&payload, 0).as_bool().unwrap_or(false);
    let cfg = state
        .store
        .lock()
        .map(|s| s.db.config.get("hotkeys").cloned().unwrap_or(json!({})))
        .unwrap_or(json!({}));
    let status = hotkeys::status_of(&app);
    let empty = status.as_object().map(|o| o.is_empty()).unwrap_or(true);
    if refresh || empty {
        return hotkeys::apply(&app, &cfg);
    }
    json!({ "ok": true, "hotkeys": cfg, "status": status })
}

/// 改键：合并进配置 → 重新注册 → 如实回报每个键的结果
#[tauri::command]
fn hotkey_set(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let patch = arg(&payload, 0).clone();
    let mut merged = {
        let s = match state.store.lock() {
            Ok(s) => s,
            Err(e) => return json!({ "ok": false, "error": e.to_string() }),
        };
        s.db.config.get("hotkeys").cloned().unwrap_or(json!({}))
    };
    if let (Some(dst), Some(src)) = (merged.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    if let Ok(mut s) = state.store.lock() {
        s.patch_config(&json!({ "hotkeys": merged.clone() }));
    }
    let r = hotkeys::apply(&app, &merged);
    let blocked: Vec<String> = r
        .get("status")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter(|(_, v)| v.get("ok").and_then(|x| x.as_bool()) != Some(true))
                .map(|(k, v)| {
                    format!(
                        "{}（{}）",
                        k,
                        v.get("reason").and_then(|x| x.as_str()).unwrap_or("被占用")
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let fallback: Vec<String> = r
        .get("status")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter(|(_, v)| v.get("fallback").and_then(|x| x.as_bool()) == Some(true))
                .map(|(k, v)| {
                    format!(
                        "{} 改成 {}",
                        k,
                        v.get("accel").and_then(|x| x.as_str()).unwrap_or("")
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let warning = if !blocked.is_empty() {
        format!("这些键位没注册成功：{}", blocked.join("、"))
    } else if !fallback.is_empty() {
        fallback.join("、")
    } else {
        String::new()
    };
    json!({
        "ok": blocked.is_empty(),
        "status": r.get("status").cloned().unwrap_or(json!({})),
        "hotkeys": r.get("hotkeys").cloned().unwrap_or(json!({})),
        "warning": warning,
        "error": if blocked.is_empty() { String::new() } else { warning.clone() },
    })
}

#[cfg(windows)]
#[tauri::command]
fn autolaunch_set(payload: Value) -> Value {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let on = arg(&payload, 0).as_bool().unwrap_or(false);
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let path = r"Software\Microsoft\Windows\CurrentVersion\Run";
    let key = match hkcu.open_subkey_with_flags(path, winreg::enums::KEY_SET_VALUE) {
        Ok(k) => k,
        Err(e) => return json!({ "ok": false, "error": e.to_string() }),
    };
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let r = if on {
        key.set_value("DeskFlow", &format!("\"{exe}\""))
    } else {
        match key.delete_value("DeskFlow") {
            Ok(_) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    };
    match r {
        Ok(_) => json!({ "ok": true, "enabled": on }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[cfg(not(windows))]
#[tauri::command]
fn autolaunch_set(_payload: Value) -> Value {
    json!({ "ok": false, "error": "仅支持 Windows" })
}

/* ------------------------------ 窗口 ------------------------------ */

#[tauri::command]
fn win_bounds(app: AppHandle) -> Value {
    match app.get_webview_window("main") {
        Some(w) => {
            let p = w.outer_position().unwrap_or_default();
            let s = w.outer_size().unwrap_or_default();
            let sf = w.scale_factor().unwrap_or(1.0);
            json!({
                "ok": true,
                "x": (p.x as f64 / sf).round(),
                "y": (p.y as f64 / sf).round(),
                "width": (s.width as f64 / sf).round(),
                "height": (s.height as f64 / sf).round(),
                // 前端要的是 { bounds:{x,y,width,height}, maximized, hidden }
                "bounds": {
                    "x": (p.x as f64 / sf).round() as i64,
                    "y": (p.y as f64 / sf).round() as i64,
                    "width": (s.width as f64 / sf).round() as i64,
                    "height": (s.height as f64 / sf).round() as i64,
                },
                "maximized": w.is_maximized().unwrap_or(false),
                "hidden": !w.is_visible().unwrap_or(true),
            })
        }
        None => json!({ "ok": false, "error": "找不到主窗口" }),
    }
}

#[tauri::command]
fn win_minimize(app: AppHandle) -> Value {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.minimize();
    }
    json!({ "ok": true })
}

#[tauri::command]
fn win_hide(app: AppHandle) -> Value {
    hide_main(app)
}

#[tauri::command]
fn win_toggle_max(app: AppHandle) -> Value {
    if let Some(w) = app.get_webview_window("main") {
        let maxed = w.is_maximized().unwrap_or(false);
        let _ = if maxed { w.unmaximize() } else { w.maximize() };
        return json!({ "ok": true, "maximized": !maxed });
    }
    json!({ "ok": false })
}

#[tauri::command]
fn win_set_theme(app: AppHandle, payload: Value) -> Value {
    let t = arg(&payload, 0).as_str().unwrap_or("dark").to_string();
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_theme(Some(if t == "light" { tauri::Theme::Light } else { tauri::Theme::Dark }));
    }
    json!({ "ok": true })
}


/* ------------------------------ 整屏截图（直出，不走覆盖层） ------------------------------ */

/// 整屏截图直出（托盘/热键路径，不走覆盖层）。
/// 和覆盖层一样，抓屏前必须先把主窗藏掉，否则截出来的图里带着 DeskFlow 自己。
#[tauri::command]
async fn shot_fullscreen(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let a = app.clone();
    let shots = match tauri::async_runtime::spawn_blocking(move || capture::capture_all(&a)).await {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return Ok(json!({ "ok": false, "error": e })),
        Err(e) => return Ok(json!({ "ok": false, "error": e.to_string() })),
    };
    // 截完把主窗还回来：用户是「截一张继续干活」，窗口不该消失
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
    }
    let first = match shots.first() {
        Some(s) => s,
        None => return Ok(json!({ "ok": false, "error": "没有抓到屏幕" })),
    };
    let id = store::shot_id();
    let dst = paths::shots_dir().join(format!("{id}.png"));
    if let Err(e) = std::fs::copy(&first.path, &dst) {
        return Ok(json!({ "ok": false, "error": format!("保存失败：{e}") }));
    }
    // 抓屏用的临时图已经复制走了，删掉避免 tmp 里常驻一份全屏 PNG（4K 下 5~10MB）
    let _ = std::fs::remove_file(&first.path);
    let at = paths::now_ms();
    let dst_str = dst.to_string_lossy().to_string();
    let after = match state.store.lock() {
        Ok(mut s) => {
            s.add_shot(store::Shot {
                id: id.clone(),
                path: dst_str.clone(),
                name: format!("{id}.png"),
                width: first.width,
                height: first.height,
                at,
                layers: String::new(),
                ocr_text: String::new(),
                ocr_status: "none".into(),
                indexed: false,
            });
            s.db.config
                .get("shotAfterAction")
                .and_then(|v| v.as_str())
                .unwrap_or("done")
                .to_string()
        }
        Err(e) => return Ok(json!({ "ok": false, "error": e.to_string() })),
    };
    // 剪贴板写入是几十~几百毫秒的 I/O，必须放到锁外：
    // 早先持着 store 锁做，会把 700ms 一次的剪贴板轮询和其他所有 store 访问一起卡住
    let _ = clipboard::copy_image(&dst_str);
    if after == "editor" {
        let _ = shotx::shot_open_editor(app.clone(), json!({ "args": [id.clone()] }));
    }
    Ok(json!({
        "ok": true,
        "shot": {
            "id": id,
            "created_at": at,
            "thumb": dst_str.clone(),
            "original": dst_str,
            "source": "screen",
            "ocr_status": "none",
            "ocr_ms": 0,
            "width": first.width,
            "height": first.height,
        }
    }))
}

#[tauri::command]
fn shot_clear(state: State<'_, AppState>) -> Value {
    match state.store.lock() {
        Ok(mut s) => {
            // 一次遍历收齐，避免 for + find 的 O(n²)（截图多时清空会明显卡）
            let pairs: Vec<(String, String)> =
                s.db.shots.iter().map(|x| (x.id.clone(), x.path.clone())).collect();
            for (_, p) in &pairs {
                let _ = std::fs::remove_file(p);
            }
            let ids: Vec<String> = pairs.into_iter().map(|(id, _)| id).collect();
            let n = ids.len();
            s.remove_shots(&ids);
            json!({ "ok": true, "removed": n })
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}


/* ------------------------------ 视频压缩 ------------------------------ */

fn cfg_now(state: &State<'_, AppState>) -> Value {
    state.store.lock().map(|s| s.config()).unwrap_or(json!({}))
}

#[tauri::command]
fn rec_compress_caps(state: State<'_, AppState>) -> Value {
    compress::caps(&cfg_now(&state))
}

#[tauri::command]
fn rec_compress_plan(state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let preset = a.get("preset").and_then(|v| v.as_str()).unwrap_or("std");
    let custom = a.get("custom").cloned().unwrap_or(json!({}));
    compress::plan(&cfg_now(&state), id, preset, &custom)
}

#[tauri::command]
fn rec_compress_start(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let preset = a.get("preset").and_then(|v| v.as_str()).unwrap_or("std");
    let custom = a.get("custom").cloned().unwrap_or(json!({}));
    let del = a.get("deleteOriginal").and_then(|v| v.as_bool()).unwrap_or(false);
    if !std::path::Path::new(id).is_file() {
        return json!({ "ok": false, "code": "bad-input", "error": "录制文件不在了" });
    }
    compress::start(app, &cfg_now(&state), id, id, preset, &custom, del)
}

#[tauri::command]
fn rec_compress_cancel(payload: Value) -> Value {
    let id = arg(&payload, 0).get("jobId").and_then(|v| v.as_str()).unwrap_or("");
    compress::cancel(id)
}

fn main() {
    // 进程内起点：诊断页用它回答「窗口创建+托盘花了多久」
    let t_begin = std::time::Instant::now();
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    match hotkeys::action_of(app, shortcut).as_deref() {
                        Some("capture") => {
                            let app = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = overlay::overlay_start(app, None).await;
                            });
                        }
                        Some("stopRec") => toggle_record(app.clone()),
                        Some("pin") => {
                            recflow::toast(app, "info", "先用区域截图把图钉到屏幕上");
                        }
                        _ => {}
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let st = AppState {
                store: Arc::new(Mutex::new(Store::load())),
                shots: Mutex::new(Vec::new()),
                pin_seq: AtomicUsize::new(0),
                hotkey: Mutex::new(Vec::new()),
                probe: Arc::new(Mutex::new(Vec::new())),
                hk_map: Mutex::new(Vec::new()),
                hk_status: Mutex::new(json!({})),
                cap_tx: Mutex::new(None),
            desk_rects: Mutex::new(Vec::new()),
            rem_current: Arc::new(Mutex::new(None)),
                startup_file: Mutex::new(startup_compress_arg()),
            };
            let shared = Arc::clone(&st.store);
            app.manage(st);

            // 右键「用 DeskFlow 压缩」：--compress <文件>
            // 后端只记住这个参数（记在 startup_file 里），主窗加载完会调 take_startup_file 取走，
            // 因为 WebviewWindow 上没有 on_page_load 钩子，靠事件时机不可靠。
            if let Some(f) = startup_compress_arg() {
                log::info(&format!("启动参数 --compress {f}（等前端来取）"));
            }
            // 本地媒体全靠 asset 协议（file:/// 被 WebView2 直接拒）。
            // tauri.conf.json 里的 $APPDATA 等变量展开后指向 %APPDATA%\<identifier>，
            // 而本应用数据在自建的 %APPDATA%\DeskFlow-Next，两者对不上，会 403。
            // 这里按真实路径补授权，配置里的 scope 只作为兜底。
            {
                let scope = app.asset_protocol_scope();
                for dir in [
                    paths::data_dir(),
                    paths::shots_dir(),
                    paths::clips_dir(),
                    paths::records_dir(),
                    paths::tmp_dir(),
                    paths::pictures_dir(),
                ] {
                    if let Err(e) = scope.allow_directory(&dir, true) {
                        log::error(&format!("asset scope 授权失败 {}: {e}", dir.to_string_lossy()));
                    }
                }
            }
            log::info(&format!(
                "启动 v{} data={} 屏幕={}",
                env!("CARGO_PKG_VERSION"),
                paths::data_dir().to_string_lossy(),
                capture::screens_info(app.handle()).len()
            ));
            clipboard::start(app.handle().clone(), shared.clone());

            // 备忘到点检查：每 20 秒扫一次，命中就往主窗推 rem:show
            {
                let handle = app.handle().clone();
                let store = Arc::clone(&shared);
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(20));
                    let due = match store.lock() {
                        Ok(mut s) => memo::take_due(&mut s),
                        Err(_) => Vec::new(),
                    };
                    for r in due {
                        let _ = handle.emit("rem:show", r.clone());
                        show_reminder_card(&handle, &r);
                    }
                });
            }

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

            // 全局热键：按配置真实注册，失败走降级链
            let hk_cfg = app
                .state::<AppState>()
                .store
                .lock()
                .map(|s| s.db.config.get("hotkeys").cloned().unwrap_or(json!({})))
                .unwrap_or(json!({}));
            let hk_res = hotkeys::apply(app.handle(), &hk_cfg);
            let hk_line = hk_res
                .get("status")
                .and_then(|v| v.as_object())
                .map(|m| {
                    m.iter()
                        .map(|(k, v)| {
                            let ok = v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                            let accel = v.get("accel").and_then(|x| x.as_str()).unwrap_or("");
                            let fb = v.get("fallback").and_then(|x| x.as_bool()).unwrap_or(false);
                            format!("{k}={accel}:{}{}", if ok { "ok" } else { "failed" }, if fb { "(fallback)" } else { "" })
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            log::info(&format!("热键：{hk_line}"));
            SETUP_MS.store(t_begin.elapsed().as_millis() as u64, std::sync::atomic::Ordering::Relaxed);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // 读真实配置：closeToTray=false 时用户明确要求「关闭即退出」，
                    // 早先这里无条件 hide，导致那个设置项形同虚设
                    let to_tray = window
                        .app_handle()
                        .try_state::<AppState>()
                        .and_then(|st| st.store.lock().ok().map(|s| crate::store::cfg_bool(&s.db.config, "closeToTray", true)))
                        .unwrap_or(true);
                    if to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        // 不驻留托盘 = 关窗就真的结束进程，否则会留一个看不见的后台
                        window.app_handle().exit(0);
                    }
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
            diag::media_data_url,
            diag::probe_png,
            diag::copy_text,
            shot_list,
            shot_fullscreen,
            shot_clear,
            shot_remove,
            shot_copy,
            shot_reveal,
            open_main,
            hide_main,
            log_tail,
            rec_start,
            org_scan,
            org_plan,
            org_execute,
            org_batches,
            org_detail,
            org_rollback,
            org_dupes,
            org_rules_defaults,
            org_rules_validate,
            org_index,
            cat_list,
            cat_create,
            cat_members,
            cat_assign,
            cat_solidify,
            cat_remove_member,
            file_search,
            board_list,
            board_entries,
            board_create,
            board_update,
            board_remove,
            board_reorder,
            board_add_items,
            board_remove_item,
            board_desktop,
            board_auto_group,
            memo_list,
            memo_add,
            memo_update,
            memo_remove,
            memo_done,
            memo_snooze,
            memo_clear_done,
            rem_current,
            rem_dismiss,
            shell_open,
            shell_reveal,
            scrollx::scroll_start,
            scrollx::scroll_done,
            scrollx::scroll_cancel,
            extras::update_check,
            extras::update_download,
            update_skip,
            seed_demo,
            boot_report,
            take_startup_file,
            probe_window_caps,
            rec_abort,
            extras::ctx_install,
            extras::ctx_status,
            extras::ctx_export,
            extras::vf_caps,
            extras::vf_pick,
            extras::vf_plan,
            extras::vf_start,
            extras::vf_cancel,
            extras::vf_reveal,
            extras::vf_open,
            extras::board_float,
            extras::board_unfloat,
            desk_plan,
            desk_run,
            desk_undo,
            dialog_pick_folder,
            dialog_save_file,
            hotkey_get,
            hotkey_set,
            shotx::shot_get,
            shotx::shot_save,
            shotx::shot_set_index,
            shotx::shot_ocr,
            shotx::shot_open_editor,
            shotx::pin_from_shot,
            shotx::shot_windows,
            shotx::shot_capture_window,
            shotx::desk_icons,
            deskhover::desk_rects,
            shotx::desk_toggle,
            autolaunch_set,
            win_bounds,
            win_toggle_max,
            win_minimize,
            win_hide,
            win_set_theme,
            rec_pause_toggle,
            recflow::rec_hud_mode,
            recflow::rec_countdown,
            recflow::rec_countdown_cancel,
            rec_stop,
            rec_status,
            rec_list,
            rec_remove,
            rec_compress_caps,
            rec_compress_plan,
            rec_compress_start,
            rec_compress_cancel,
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
            overlay::shot_selftest,
            overlay::overlay_selftest,
            overlay::overlay_probe_report,
            pin::pin_zoom,
            pin::pin_close,
            pin::pin_copy,
            pin::pin_copy_text,
            pin::pin_text,
            pin::pin_toggle_through,
            pin::pin_set_always_on_top,
        ])
        .run(tauri::generate_context!())
        .expect("DeskFlow 启动失败");
}

/* ------------------------------ 启动参数 ------------------------------ */

/// 窗口能力自检：穿透（click-through）在当前系统上是否真的能设置成功。
/// Tauri 2 没有读回穿透状态的接口，所以只能确认设置调用成功与否；
/// 测完立刻恢复 false，避免主窗变成点不到的状态。
#[tauri::command]
fn probe_window_caps(app: AppHandle) -> Value {
    let Some(w) = app.get_webview_window("main") else {
        return json!({ "ok": false, "error": "找不到主窗口" });
    };
    let set = w.set_ignore_cursor_events(true);
    let through_ok = set.is_ok();
    let err = set.err().map(|e| e.to_string());
    let _ = w.set_ignore_cursor_events(false);
    json!({
        "ok": true,
        "through": { "setOk": through_ok, "readable": false, "error": err },
        "alwaysOnTop": { "note": "不测：没有读回原值的接口，测了会破坏用户当前的置顶状态" },
        "note": "Tauri 2 无读回穿透状态的接口，只能确认设置调用是否成功",
    })
}

/// 前端就绪后一次性取走启动参数带来的文件，取完即清。
#[tauri::command]
fn take_startup_file(state: State<'_, AppState>) -> Value {
    let file = state.startup_file.lock().ok().and_then(|mut s| s.take());
    match file {
        Some(f) => json!({ "ok": true, "file": f }),
        None => json!({ "ok": true, "file": Value::Null }),
    }
}

/// 解析 `--compress <path>`（Windows 右键菜单写入的就是这条命令）。
fn startup_compress_arg() -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--compress" {
            return args.get(i + 1).cloned().filter(|s| !s.trim().is_empty());
        }
        i += 1;
    }
    None
}
