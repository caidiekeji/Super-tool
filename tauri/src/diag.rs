//! 自检：一次装机把「能不能干活」的关键前提全打印出来，避免盲改。
//! 覆盖：系统版本与 N 版判定、H.264 编码器文件、屏幕清单与 DPI、热键注册结果、
//!       asset 协议、存储条数、数据目录可写性。

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::capture;
use crate::paths;
use crate::AppState;

fn os_info() -> Value {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ};
        use winreg::RegKey;
        let mut product = String::new();
        let mut build = String::new();
        let mut edition = String::new();
        if let Ok(key) = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey_with_flags(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", KEY_READ)
        {
            product = key.get_value::<String, _>("ProductName").unwrap_or_default();
            build = key.get_value::<String, _>("CurrentBuild").unwrap_or_default();
            let ubr = key.get_value::<u32, _>("UBR").unwrap_or(0);
            if ubr > 0 {
                build = format!("{build}.{ubr}");
            }
            edition = key.get_value::<String, _>("EditionID").unwrap_or_default();
        }
        // "Professional" 里也有字母 N，必须按结尾判定，否则全量误报成 N 版
        let ed = edition.trim().to_uppercase();
        let is_n = ed.ends_with('N');
        return json!({
            "product": product,
            "build": build,
            "buildNumber": build.split('.').next().unwrap_or("").parse::<u32>().unwrap_or(0),
            "edition": edition,
            "isN": is_n,
            "arch": std::env::consts::ARCH,
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        json!({
            "product": std::env::consts::OS,
            "build": "",
            "buildNumber": 0,
            "edition": "",
            "isN": false,
            "arch": std::env::consts::ARCH,
        })
    }
}

fn h264_probe() -> Value {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let enc = format!(r"{root}\System32\mfh264enc.dll");
    let mf = format!(r"{root}\System32\mfplat.dll");
    let wgc = format!(r"{root}\System32\d3d11.dll");
    json!({
        "h264Encoder": std::path::Path::new(&enc).exists(),
        "mediaFoundation": std::path::Path::new(&mf).exists(),
        "d3d11": std::path::Path::new(&wgc).exists(),
        "path": enc,
    })
}

#[tauri::command]
pub fn diagnose(app: AppHandle, state: State<'_, AppState>) -> Value {
    let data_dir = paths::data_dir();
    let writable = {
        let probe = data_dir.join(".write-probe");
        let ok = std::fs::write(&probe, b"1").is_ok();
        let _ = std::fs::remove_file(&probe);
        ok
    };
    let (shots, clips, retention) = state
        .store
        .lock()
        .map(|s| (s.db.shots.len(), s.db.clips.len(), crate::store::cfg_u32(&s.db.config, "clipRetentionDays", 7)))
        .unwrap_or((0, 0, 0));
    let hotkeys = state
        .hotkey
        .lock()
        .map(|v| v.clone())
        .unwrap_or_default();

    json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": data_dir.to_string_lossy(),
        "dataWritable": writable,
        "os": os_info(),
        "media": h264_probe(),
        "screens": capture::screens_info(&app),
        "hotkeys": hotkeys,
        "store": { "shots": shots, "clips": clips, "retentionDays": retention },
    })
}

/// 写一张 2x2 的 PNG 到 tmp，供前端验证 asset 协议是否能把本地文件喂进 img
#[tauri::command]
pub fn probe_png() -> Value {
    let path = paths::tmp_dir().join("diag-probe.png");
    let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([220, 64, 64, 255]));
    match img.save(&path) {
        Ok(_) => json!({ "ok": true, "path": path.to_string_lossy() }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
pub fn copy_text(payload: Value) -> Value {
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
