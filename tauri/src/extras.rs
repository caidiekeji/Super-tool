//! 剩余系统集成：右键菜单、独立视频压缩（vf）、格子浮窗、更新检查。

use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::compress;
use crate::paths;
use crate::AppState;

fn arg(p: &Value, i: usize) -> &Value {
    p.get("args").and_then(|a| a.get(i)).unwrap_or(&Value::Null)
}

fn cfg_now(state: &State<'_, AppState>) -> Value {
    state.store.lock().map(|s| s.config()).unwrap_or(json!({}))
}

/* ------------------------------ 独立视频压缩 ------------------------------ */

#[tauri::command]
pub fn vf_caps(state: State<'_, AppState>) -> Value {
    compress::caps(&cfg_now(&state))
}

#[cfg(windows)]
#[tauri::command]
pub fn vf_pick() -> Value {
    match rfd::FileDialog::new()
        .add_filter("视频", &["mp4", "mov", "mkv", "avi", "webm", "m4v", "wmv", "ts"])
        .pick_files()
    {
        Some(list) => json!({
            "ok": true,
            "files": list.iter().map(|p| json!({
                "path": p.to_string_lossy(),
                "name": p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
                "bytes": std::fs::metadata(p).map(|m| m.len()).unwrap_or(0),
            })).collect::<Vec<_>>(),
        }),
        None => json!({ "ok": false, "cancelled": true, "error": "已取消" }),
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub fn vf_pick() -> Value {
    json!({ "ok": false, "error": "仅支持 Windows" })
}

#[tauri::command]
pub fn vf_plan(state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let file = a.get("file").and_then(|v| v.as_str()).unwrap_or("");
    let preset = a.get("preset").and_then(|v| v.as_str()).unwrap_or("std");
    let custom = a.get("custom").cloned().unwrap_or(json!({}));
    let mut r = compress::plan(&cfg_now(&state), file, preset, &custom);
    if r.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        r["source"]["path"] = json!(file);
    }
    r
}

#[tauri::command]
pub fn vf_start(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let a = arg(&payload, 0);
    let file = a.get("file").and_then(|v| v.as_str()).unwrap_or("");
    let preset = a.get("preset").and_then(|v| v.as_str()).unwrap_or("std");
    let custom = a.get("custom").cloned().unwrap_or(json!({}));
    let del = a.get("deleteOriginal").and_then(|v| v.as_bool()).unwrap_or(false);
    if !Path::new(file).is_file() {
        return json!({ "ok": false, "code": "bad-input", "error": "文件不在了" });
    }
    compress::start_as(app, &cfg_now(&state), file, file, preset, &custom, del, "vf")
}

#[tauri::command]
pub fn vf_cancel(payload: Value) -> Value {
    let id = arg(&payload, 0).get("jobId").and_then(|v| v.as_str()).unwrap_or("");
    compress::cancel(id)
}

#[tauri::command]
pub fn vf_reveal(payload: Value) -> Value {
    let p = arg(&payload, 0).get("file").and_then(|v| v.as_str()).unwrap_or("");
    // 路径必须加引号，否则含空格时 explorer 会切开参数
    let _ = std::process::Command::new("explorer").arg(format!("/select,\"{p}\"")).spawn();
    json!({ "ok": true })
}

#[tauri::command]
pub fn vf_open(payload: Value) -> Value {
    let p = arg(&payload, 0).get("file").and_then(|v| v.as_str()).unwrap_or("");
    // start 的第二个参数是目标，整体加引号才能带空格
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", &format!("\"{p}\"")])
        .spawn();
    json!({ "ok": true })
}

/* ------------------------------ 资源管理器右键菜单 ------------------------------ */

#[cfg(windows)]
fn exe_path() -> String {
    std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default()
}

#[cfg(windows)]
fn ctx_keys() -> [(&'static str, &'static str); 2] {
    // (相对 HKCU\Software\Classes 的父键, 菜单显示名)
    [
        (r"*\shell\DeskFlowCompress", "用 DeskFlow 压缩视频"),
        (r"Directory\Background\shell\DeskFlowOpen", "打开 DeskFlow"),
    ]
}

#[cfg(windows)]
#[tauri::command]
pub fn ctx_install(payload: Value) -> Value {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS};
    use winreg::RegKey;
    let on = arg(&payload, 0).as_bool().unwrap_or(true);
    let exe = exe_path();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let mut installed = 0;
    for (parent, label) in ctx_keys() {
        let path = format!(r"Software\Classes\{parent}");
        if !on {
            if let Ok(classes) = hkcu.open_subkey_with_flags(r"Software\Classes", KEY_ALL_ACCESS) {
                let _ = classes.delete_subkey_all(parent);
            }
            continue;
        }
        let key = match hkcu.create_subkey(&path) {
            Ok((k, _)) => k,
            Err(e) => return json!({ "ok": false, "error": e.to_string() }),
        };
        let _ = key.set_value("", &label);
        let _ = key.set_value("Icon", &format!("{exe},0"));
        let (cmd, _) = match key.create_subkey("command") {
            Ok(v) => v,
            Err(e) => return json!({ "ok": false, "error": e.to_string() }),
        };
        let line = if parent.contains("Compress") {
            format!("\"{exe}\" --compress \"%1\"")
        } else {
            format!("\"{exe}\"")
        };
        let _ = cmd.set_value("", &line);
        installed += 1;
    }
    json!({ "ok": true, "count": installed, "enabled": on })
}

#[cfg(not(windows))]
#[tauri::command]
pub fn ctx_install(_payload: Value) -> Value {
    json!({ "ok": false, "error": "仅支持 Windows" })
}

#[cfg(windows)]
fn ctx_installed_count() -> usize {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    ctx_keys()
        .iter()
        .filter(|(p, _)| hkcu.open_subkey(format!(r"Software\Classes\{p}")).is_ok())
        .count()
}

#[cfg(windows)]
#[tauri::command]
pub fn ctx_status() -> Value {
    json!({ "ok": true, "supported": true, "installed": ctx_installed_count(), "total": ctx_keys().len() })
}

#[cfg(not(windows))]
#[tauri::command]
pub fn ctx_status() -> Value {
    json!({ "ok": true, "supported": false, "installed": false })
}

#[cfg(windows)]
#[tauri::command]
pub fn ctx_export() -> Value {
    let exe = exe_path();
    let body = format!(
        "Windows Registry Editor Version 5.00\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\DeskFlowCompress]\r\n\
@=\"用 DeskFlow 压缩视频\"\r\n\
\"Icon\"=\"{exe},0\"\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\DeskFlowCompress\\command]\r\n\
@=\"\\\"{exe}\\\" --compress \\\"%1\\\"\"\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Classes\\Directory\\Background\\shell\\DeskFlowOpen]\r\n\
@=\"打开 DeskFlow\"\r\n\
\"Icon\"=\"{exe},0\"\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Classes\\Directory\\Background\\shell\\DeskFlowOpen\\command]\r\n\
@=\"\\\"{exe}\\\"\"\r\n"
    );
    let desktop = std::env::var("USERPROFILE")
        .map(|h| std::path::PathBuf::from(h).join("Desktop"))
        .unwrap_or_else(|_| paths::data_dir());
    let out = desktop.join("DeskFlow-右键菜单.reg");
    match std::fs::write(&out, body) {
        Ok(_) => json!({ "ok": true, "path": out.to_string_lossy() }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub fn ctx_export() -> Value {
    json!({ "ok": false, "error": "仅支持 Windows" })
}

/* ------------------------------ 格子浮窗 ------------------------------ */

#[tauri::command]
pub fn board_float(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let id = arg(&payload, 0).as_str().unwrap_or("").to_string();
    if id.is_empty() {
        return json!({ "ok": false, "error": "缺少格子 ID" });
    }
    let exists = state
        .store
        .lock()
        .map(|s| {
            s.db.config
                .get("boards")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().any(|b| b.get("id").and_then(|x| x.as_str()) == Some(id.as_str())))
                .unwrap_or(false)
        })
        .unwrap_or(false);
    if !exists {
        return json!({ "ok": false, "error": "格子不存在" });
    }
    let label = format!("board-{id}");
    if let Some(w) = app.get_webview_window(&label) {
        let _ = app.emit("board:switch", json!(id));
        let _ = w.show();
        let _ = w.set_focus();
        return json!({ "ok": true, "reused": true });
    }
    let url = format!("board.html?id={id}");
    match WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title("DeskFlow 格子")
        .inner_size(420.0, 340.0)
        .min_inner_size(220.0, 160.0)
        .always_on_top(true)
        .build()
    {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": format!("打开浮窗失败：{e}") }),
    }
}

#[tauri::command]
pub fn board_unfloat(app: AppHandle, payload: Value) -> Value {
    let id = arg(&payload, 0).as_str().unwrap_or("");
    if let Some(w) = app.get_webview_window(&format!("board-{id}")) {
        let _ = w.close();
    }
    json!({ "ok": true })
}

/* ------------------------------ 更新检查（GitHub Releases） ------------------------------ */

fn http_get(url: &str, token: Option<&str>) -> Result<String, String> {
    let mut cmd = std::process::Command::new("curl");
    cmd.args(["-sL", "--max-time", "20", "-H", "User-Agent: DeskFlow"]);
    if let Some(t) = token {
        cmd.args(["-H", &format!("Authorization: Bearer {t}")]);
    }
    cmd.arg(url);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().map_err(|e| format!("网络请求失败：{e}"))?;
    if !out.status.success() {
        return Err("网络请求失败".into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn version_gt(a: &str, b: &str) -> bool {
    let pa: Vec<u32> = a.split('.').filter_map(|x| x.parse().ok()).collect();
    let pb: Vec<u32> = b.split('.').filter_map(|x| x.parse().ok()).collect();
    for i in 0..pa.len().max(pb.len()) {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

#[tauri::command]
pub fn update_check() -> Value {
    let current = env!("CARGO_PKG_VERSION");
    match http_get("https://api.github.com/repos/caidiekeji/Super-tool/releases/latest", None) {
        Ok(body) => match serde_json::from_str::<Value>(&body) {
            Ok(v) => {
                let tag = v.get("tag_name").and_then(|x| x.as_str()).unwrap_or("").trim_start_matches('v').to_string();
                let has = version_gt(&tag, current);
                let asset = v
                    .get("assets")
                    .and_then(|a| a.as_array())
                    .and_then(|a| {
                        a.iter().find(|x| {
                            x.get("name")
                                .and_then(|n| n.as_str())
                                .map(|n| n.ends_with(".exe"))
                                .unwrap_or(false)
                        })
                    })
                    .and_then(|x| x.get("browser_download_url"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                json!({
                    "ok": true,
                    "checking": false,
                    "hasUpdate": has && !asset.is_empty(),
                    "info": { "latest": true, "version": tag, "notes": v.get("body").and_then(|x| x.as_str()).unwrap_or(""), "url": asset },
                    "current": current,
                })
            }
            Err(_) => json!({ "ok": true, "checking": false, "hasUpdate": false, "current": current, "note": "没有可用的发布版本" }),
        },
        Err(e) => json!({ "ok": false, "error": e, "current": current }),
    }
}

#[tauri::command]
pub fn update_download(app: AppHandle, payload: Value) -> Value {
    let url = arg(&payload, 0).get("url").and_then(|v| v.as_str()).unwrap_or("");
    if url.is_empty() {
        return json!({ "ok": false, "error": "当前没有可下载的安装包" });
    }
    let out = paths::tmp_dir().join(format!("DeskFlow-update-{}.exe", paths::now_ms()));
    let mut cmd = std::process::Command::new("curl");
    cmd.args(["-sL", "--max-time", "600", "-o"]).arg(&out).arg(url);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let _ = app.emit("update:state", json!({ "downloading": true, "progress": 0 }));
    match cmd.status() {
        Ok(s) if s.success() && out.is_file() => {
            // 校验是不是真的 PE 安装包：GitHub 限流/重定向出错时会返回 JSON 或 HTML，
            // curl -sL 照样写进文件且 exit 0，不校验就会把错误页当安装包直接执行
            let bytes = std::fs::read(&out).unwrap_or_default();
            let looks_pe = bytes.len() > 1024 * 1024 && bytes.starts_with(b"MZ");
            if !looks_pe {
                let _ = std::fs::remove_file(&out);
                let _ = app.emit("update:state", json!({ "downloading": false, "progress": 0 }));
                return json!({ "ok": false, "error": "下载到的不是安装包（可能是网络或限流返回的错误页）" });
            }
            use sha2::{Digest, Sha256};
            let hex: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
            crate::log::info(&format!("update_download 完成 {}B sha256={hex}", bytes.len()));
            let _ = app.emit("update:state", json!({ "downloading": false, "progress": 100 }));
            let _ = std::process::Command::new(&out).spawn();
            json!({ "ok": true, "path": out.to_string_lossy(), "sha256": hex })
        }
        _ => json!({ "ok": false, "error": "下载安装包失败" }),
    }
}
