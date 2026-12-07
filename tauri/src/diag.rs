//! 自检：一次装机把「能不能干活」的关键前提全打印出来，避免盲改。
//! 覆盖：系统版本与 N 版判定、H.264 编码器文件、屏幕清单与 DPI、热键注册结果、
//!       asset 协议、存储条数、数据目录可写性。

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use base64::{engine::general_purpose::STANDARD, Engine as _};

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
        json!({
            "product": product,
            "build": build,
            "buildNumber": build.split('.').next().unwrap_or("").parse::<u32>().unwrap_or(0),
            "edition": edition,
            "isN": is_n,
            "arch": std::env::consts::ARCH,
        })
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
    fn writable(p: &std::path::Path) -> bool {
        let _ = std::fs::create_dir_all(p);
        let probe = p.join(".write-probe");
        let ok = std::fs::write(&probe, b"1").is_ok();
        let _ = std::fs::remove_file(&probe);
        ok
    }

    let data_dir = paths::data_dir();
    let rec_dir = paths::records_dir();
    let shot_dir = paths::shots_dir();
    let clip_dir = paths::clips_dir();
    let tmp_dir = paths::tmp_dir();
    let pic_dir = paths::pictures_dir();

    let mut wmap = serde_json::Map::new();
    for (k, p) in [
        ("appData", &data_dir),
        ("recordings", &rec_dir),
        ("shots", &shot_dir),
        ("clips", &clip_dir),
        ("tmp", &tmp_dir),
        ("pictures", &pic_dir),
    ] {
        // 前端拿 d.paths.<字段> 的【路径值】去索引 d.writable，key 必须是路径本身
        let _ = k;
        wmap.insert(p.to_string_lossy().to_string(), json!(writable(p)));
    }

    // 抓一次屏：诊断页要回答的是「抓到的画面」和「屏幕物理尺寸」对不对得上。
    // xcap 的 scale_factor 与 capture_image 同源，所以这里同时给出 tao 的缩放做交叉校验。
    let capture_info = match xcap::Monitor::all() {
        Ok(list) => match list.first() {
            Some(m) => {
                let (x, y) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
                let (w, h) = (m.width().unwrap_or(0), m.height().unwrap_or(0));
                let raw_scale = m.scale_factor().map(|v| v as f64).unwrap_or(1.0);
                let scale = if raw_scale > 0.1 { raw_scale } else { 1.0 };
                let tao_sf = capture::tao_scale(&app, x, y, w, h);
                let want = json!({ "width": w, "height": h });
                let display = json!({
                    "w": w, "h": h, "scale": scale,
                    "taoScale": tao_sf,
                    "scaleMatch": (scale - tao_sf).abs() <= 0.01,
                });
                match m.capture_image() {
                    Ok(img) => {
                        let full = img.width().min(w) as i64 + 2 >= w as i64;
                        json!({
                            "fullRes": full,
                            "got": { "width": img.width(), "height": img.height() },
                            "want": want,
                            "display": display,
                        })
                    }
                    Err(e) => json!({ "error": e.to_string(), "want": want, "display": display }),
                }
            }
            None => json!({ "error": "没有检测到显示器" }),
        },
        Err(e) => json!({ "error": e.to_string() }),
    };

    let screens = capture::screens_info(&app);
    let screen_count = screens.len();
    let screens_json = json!(screens);
    let source_list: Vec<Value> = (0..screen_count)
        .map(|i| json!({ "id": format!("screen:{i}"), "name": format!("屏幕 {}", i + 1), "empty": false }))
        .collect();

    // 可截取的窗口数：用和「窗口截图」同一条通道，数字才对得上
    let win_list = crate::shotx::shot_windows(app.clone());
    let window_sources = win_list
        .get("windows")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);

    let hotkeys = state
        .hotkey
        .lock()
        .map(|v| v.iter().map(|a| json!({ "accel": a, "registered": true })).collect::<Vec<_>>())
        .unwrap_or_default();

    let (cfg, shots, clips, retention) = state
        .store
        .lock()
        .map(|s| {
            (
                s.db.config.clone(),
                s.db.shots.len(),
                s.db.clips.len(),
                crate::store::cfg_u32(&s.db.config, "clipRetentionDays", 7),
            )
        })
        .unwrap_or((json!({}), 0, 0, 7));

    let mut compress = crate::compress::caps(&cfg);
    if let Some(o) = compress.as_object_mut() {
        let p = o.get("path").cloned().unwrap_or_else(|| json!(""));
        o.insert("bin".into(), p);
    }

    json!({
        "ok": true,
        // ---- 前端诊断页读取的字段 ----
        "packaged": true,
        "appVersion": env!("CARGO_PKG_VERSION"),
        "version": env!("CARGO_PKG_VERSION"),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "paths": {
            "appData": data_dir.to_string_lossy(),
            "recordings": rec_dir.to_string_lossy(),
            "shots": shot_dir.to_string_lossy(),
            "clips": clip_dir.to_string_lossy(),
            "tmp": tmp_dir.to_string_lossy(),
            "pictures": pic_dir.to_string_lossy(),
        },
        "writable": Value::Object(wmap),
        "capture": capture_info,
        "screens": screens_json,
        "screenSources": source_list,
        "windowSources": window_sources,
        "hotkeys": hotkeys,
        // Tauri 版走 Windows 系统 OCR，不预跑就不会有真实耗时，这里如实标"未实测"
        "ocr": {
            "ok": Value::Null,
            "activeTag": "windows-media-ocr",
            "engines": [],
            "ms": 0,
            "detail": "系统 OCR，需实际截图才会计时"
        },
        "compress": compress,
        "boot": crate::boot_snapshot(),
        // 运行时版本：Tauri 版没有 Electron/Node，之前这里填的是原版占位符，
        // 诊断页会显示「Electron — · Chromium — · Node —」，属于误导性信息
        "versions": {
            "tauri": tauri::VERSION,
            "runtime": "WebView2（随系统更新，版本见 Windows 设置）"
        },
        // ---- 旧字段保留，别的调用方还在用 ----
        "dataDir": data_dir.to_string_lossy(),
        "dataWritable": writable(&data_dir),
        "os": os_info(),
        "media": h264_probe(),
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

/// asset 协议拿不到本地媒体时的兜底：直接读文件返回 data URL。
/// `<video>` 靠这个绕开协议层的 403/Content-Type/Range 问题。
#[tauri::command]
pub fn media_data_url(payload: Value) -> Value {
    // 前端统一把参数包在 { args: [...] } 里
    let a = payload.get("args").and_then(|x| x.get(0)).unwrap_or(&payload);
    let p = a
        .as_str()
        .map(|x| x.to_string())
        .or_else(|| a.get("path").and_then(|v| v.as_str()).map(|x| x.to_string()))
        .unwrap_or_default();
    if p.trim().is_empty() {
        return json!({ "ok": false, "error": "缺少文件路径" });
    }
    let path = std::path::Path::new(&p);
    // 只放行数据目录内的文件，避免这个命令变成任意文件读取
    let allowed = [
        paths::data_dir(),
        paths::records_dir(),
        paths::shots_dir(),
        paths::clips_dir(),
        paths::tmp_dir(),
        paths::pictures_dir(),
    ]
    .iter()
    .any(|root| path.starts_with(root));
    if !allowed {
        return json!({ "ok": false, "error": "不在数据目录内，拒绝读取" });
    }
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) => return json!({ "ok": false, "error": format!("读不到文件：{e}") }),
    };
    const MAX: u64 = 32 * 1024 * 1024;
    if meta.len() > MAX {
        return json!({
            "ok": false,
            "error": format!("文件 {:.1}MB 超过 32MB，兜底不走 data URL", meta.len() as f64 / 1048576.0)
        });
    }
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) => return json!({ "ok": false, "error": format!("读取失败：{e}") }),
    };
    let ext = path
        .extension()
        .and_then(|x| x.to_str())
        .map(|x| x.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        _ => "application/octet-stream",
    };
    json!({
        "ok": true,
        "bytes": meta.len(),
        "mime": mime,
        "dataUrl": format!("data:{};base64,{}", mime, STANDARD.encode(&bytes)),
    })
}
