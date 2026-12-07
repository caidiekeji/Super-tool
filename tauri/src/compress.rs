//! 视频压缩：调用本机 ffmpeg 转 H.264/MP4，进度实时回推。
//! 找不到 ffmpeg 就如实报 no-ffmpeg（设置页可指定路径），不假装成功。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::paths;

pub static CANCEL: Mutex<Option<(String, Arc<AtomicBool>)>> = Mutex::new(None);

fn resolve(cfg: &Value) -> Option<PathBuf> {
    let explicit = cfg.get("ffmpegPath").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if !explicit.is_empty() && Path::new(&explicit).is_file() {
        return Some(PathBuf::from(explicit));
    }
    let bundled = paths::data_dir().join("bin").join("ffmpeg.exe");
    if bundled.is_file() {
        return Some(bundled);
    }
    // PATH 里找
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(';') {
            let p = Path::new(dir).join("ffmpeg.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn version_of(exe: &Path) -> (bool, String, bool) {
    let out = Command::new(exe)
        .arg("-version")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    let ver = match out {
        Ok(o) => String::from_utf8_lossy(&o.stdout).lines().next().unwrap_or("").trim().to_string(),
        Err(_) => String::new(),
    };
    if ver.is_empty() {
        return (false, String::new(), false);
    }
    let enc = Command::new(exe)
        .args(["-hide_banner", "-encoders"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let has_x264 = enc.contains("libx264") || enc.contains("h264_mf");
    (true, ver, has_x264)
}

pub fn caps(cfg: &Value) -> Value {
    match resolve(cfg) {
        Some(exe) => {
            let (ok, ver, has_x264) = version_of(&exe);
            json!({
                "ok": true,
                "available": ok && has_x264,
                "path": exe.to_string_lossy(),
                "version": ver,
                "encoder": if has_x264 { "h264" } else { "missing" },
                "hint": if ok && !has_x264 { "这个 ffmpeg 没有 H.264 编码器" } else { "" },
            })
        }
        None => json!({
            "ok": true,
            "available": false,
            "path": "",
            "version": "",
            "code": "no-ffmpeg",
            "hint": "没有找到 ffmpeg。可以装一个并把它加到 PATH，或在设置里填 ffmpeg.exe 的完整路径；也可以放到数据目录的 bin\\ffmpeg.exe。",
        }),
    }
}

/// 用 ffmpeg -i 的输出抓分辨率与时长
fn probe_media(exe: &Path, file: &str) -> (u32, u32, f64, u64) {
    let out = Command::new(exe)
        .args(["-hide_banner", "-i", file])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stderr).to_string()).unwrap_or_default();
    let mut w = 0u32;
    let mut h = 0u32;
    for tok in text.split([',', ' ']) {
        let t = tok.trim();
        if let Some((a, b)) = t.split_once('x') {
            if let (Ok(x), Ok(y)) = (a.parse::<u32>(), b.parse::<u32>()) {
                if x >= 160 && y >= 120 && x <= 20000 && y <= 20000 {
                    w = x;
                    h = y;
                    break;
                }
            }
        }
    }
    let mut secs = 0.0f64;
    if let Some(idx) = text.find("Duration: ") {
        let s = &text[idx + 10..];
        if let Some(end) = s.find(',') {
            let hms = s[..end].trim();
            let parts: Vec<&str> = hms.split(':').collect();
            if parts.len() == 3 {
                let hh: f64 = parts[0].parse().unwrap_or(0.0);
                let mm: f64 = parts[1].parse().unwrap_or(0.0);
                let ss: f64 = parts[2].parse().unwrap_or(0.0);
                secs = hh * 3600.0 + mm * 60.0 + ss;
            }
        }
    }
    let bytes = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    (w, h, secs, bytes)
}

fn task_dir() -> PathBuf {
    let d = paths::records_dir().join(".compress");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn plan(cfg: &Value, rec_file: &str, preset: &str, custom: &Value) -> Value {
    let Some(exe) = resolve(cfg) else {
        return json!({ "ok": false, "code": "no-ffmpeg", "error": "没有找到 ffmpeg" });
    };
    if !Path::new(rec_file).is_file() {
        return json!({ "ok": false, "code": "bad-input", "error": "录制文件不在了" });
    }
    let (w, h, secs, bytes) = probe_media(&exe, rec_file);
    if w == 0 || h == 0 {
        return json!({ "ok": false, "code": "bad-input", "error": "读取不到画面尺寸，文件可能没写完" });
    }
    let max_h: u32 = match preset {
        "small" => 480,
        "std" => 720,
        "high" => 1080,
        _ => custom.get("maxHeight").and_then(|v| v.as_u64()).unwrap_or(720) as u32,
    };
    let crf: u32 = match preset {
        "small" => 30,
        "std" => 26,
        "high" => 22,
        _ => custom.get("crf").and_then(|v| v.as_u64()).unwrap_or(26) as u32,
    };
    let (tw, th) = if h > max_h {
        let nh = max_h - (max_h % 2);
        let nw = ((w as f64 * nh as f64 / h as f64) / 2.0).round() as u32 * 2;
        (nw, nh)
    } else {
        (w - (w % 2), h - (h % 2))
    };
    // 经验估算：H.264 在 crf26 下约 0.06 bit/像素/帧 × 30fps
    let est_bps = (tw as f64 * th as f64 * 30.0 * 0.05) as u64;
    let estimate = ((est_bps / 8) as f64 * secs.max(1.0)) as u64 + (bytes / 40);
    let estimate = estimate.min(bytes.saturating_sub(1)).max(bytes / 20);
    json!({
        "ok": true,
        "source": { "width": w, "height": h, "bytes": bytes, "seconds": secs },
        "target": { "width": tw, "height": th, "crf": crf },
        "estimateBytes": estimate,
        "estimateRatio": if bytes > 0 { 1.0 - (estimate as f64 / bytes as f64) } else { 0.0 },
    })
}

pub fn start(
    app: tauri::AppHandle,
    cfg: &Value,
    rec_id: &str,
    rec_file: &str,
    preset: &str,
    custom: &Value,
    delete_original: bool,
) -> Value {
    start_as(app, cfg, rec_id, rec_file, preset, custom, delete_original, "rec")
}

#[allow(clippy::too_many_arguments)]
pub fn start_as(
    app: tauri::AppHandle,
    cfg: &Value,
    rec_id: &str,
    rec_file: &str,
    preset: &str,
    custom: &Value,
    delete_original: bool,
    mode: &str,
) -> Value {
    use tauri::Emitter;
    let Some(exe) = resolve(cfg) else {
        return json!({ "ok": false, "code": "no-ffmpeg", "error": "没有找到 ffmpeg", "hint": "在设置里填 ffmpeg 路径" });
    };
    if !Path::new(rec_file).is_file() {
        return json!({ "ok": false, "code": "bad-input", "error": "录制文件不在了" });
    }
    let plan_v = plan(cfg, rec_file, preset, custom);
    if plan_v.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return plan_v;
    }
    let tw = plan_v["target"]["width"].as_u64().unwrap_or(1280);
    let th = plan_v["target"]["height"].as_u64().unwrap_or(720);
    let crf = plan_v["target"]["crf"].as_u64().unwrap_or(26);
    let secs = plan_v["source"]["seconds"].as_f64().unwrap_or(0.0);

    let job_id = format!("J{}", paths::now_ms());
    let out = task_dir().join(format!("{job_id}.mp4"));
    let src = rec_file.to_string();

    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut slot) = CANCEL.lock() {
        *slot = Some((job_id.clone(), Arc::clone(&cancel)));
    }

    let jid = job_id.clone();
    let mode_s = mode.to_string();
    let out_s = out.to_string_lossy().to_string();
    let rec_id_s = rec_id.to_string();
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut cmd = Command::new(&exe);
        cmd.args(["-hide_banner", "-y", "-i", &src])
            .args(["-vf", &format!("scale={tw}:{th}")])
            .args(["-c:v", "libx264", "-preset", "medium", "-crf", &crf.to_string()])
            .args(["-c:a", "aac", "-b:a", "128k"])
            .args(["-movflags", "+faststart"])
            .arg(&out_s)
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = handle.emit("rec:compress", json!({ "jobId": jid, "state": "error", "error": format!("启动 ffmpeg 失败：{e}") }));
                return;
            }
        };
        let mut child = child;
        if let Some(err) = child.stderr.take() {
            use std::io::{BufRead, BufReader};
            let reader = BufReader::new(err);
            let mut last_pct = 0i64;
            for line in reader.lines().map_while(Result::ok) {
                if cancel.load(Ordering::Relaxed) {
                    let _ = child.kill();
                    let _ = handle.emit("rec:compress", json!({ "jobId": jid, "state": "cancelled" }));
                    return;
                }
                if secs > 0.0 {
                    if let Some(idx) = line.find("time=") {
                        let t = line[idx + 5..].trim();
                        let hms: Vec<&str> = t.split(':').collect();
                        if hms.len() == 3 {
                            let s = hms[0].parse::<f64>().unwrap_or(0.0) * 3600.0
                                + hms[1].parse::<f64>().unwrap_or(0.0) * 60.0
                                + hms[2].parse::<f64>().unwrap_or(0.0);
                            let pct = ((s / secs) * 100.0).clamp(0.0, 100.0) as i64;
                            if pct != last_pct {
                                last_pct = pct;
                                if mode_s == "vf" {
                                    let _ = handle.emit("vf:compress", json!({ "type": "progress", "percent": pct, "speed": 0 }));
                                } else {
                                    let _ = handle.emit("rec:compress", json!({ "jobId": jid, "state": "running", "pct": pct }));
                                }
                            }
                        }
                    }
                }
            }
        }
        let status = child.wait();
        let ok = status.map(|s| s.success()).unwrap_or(false);
        if let (true, Ok(md)) = (ok, std::fs::metadata(&out_s)) {
            let src_bytes = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
            if delete_original {
                let _ = std::fs::remove_file(&src);
            }
            if mode_s == "vf" {
                let _ = handle.emit(
                    "vf:compress",
                    json!({
                        "type": "done",
                        "file": out_s,
                        "bytes": md.len(),
                        "source": { "bytes": src_bytes },
                    }),
                );
                return;
            }
            let _ = handle.emit(
                "rec:compress",
                json!({
                    "jobId": jid,
                    "state": "done",
                    "pct": 100,
                    "ratio": 0.0,
                    "recording": {
                        "id": out_s,
                        "file": out_s,
                        "path": out_s,
                        "bytes": md.len(),
                        "exists": true,
                        "broken": false,
                        "mime": "video/mp4",
                        "mode": "fullscreen",
                        "created_at": paths::now_ms(),
                        "derivedFrom": rec_id_s,
                    }
                }),
            );
        } else {
            if mode_s == "vf" {
                let _ = handle.emit("vf:compress", json!({ "type": "error", "message": "ffmpeg 没有成功输出文件" }));
            } else {
                let _ = handle.emit("rec:compress", json!({ "jobId": jid, "state": "error", "error": "ffmpeg 没有成功输出文件" }));
            }
        }
    });

    json!({ "ok": true, "jobId": job_id, "target": plan_v["target"] })
}

pub fn cancel(job_id: &str) -> Value {
    if let Ok(mut slot) = CANCEL.lock() {
        if let Some((id, flag)) = slot.as_ref() {
            if job_id.is_empty() || id == job_id {
                flag.store(true, Ordering::Relaxed);
            }
        }
        *slot = None;
    }
    json!({ "ok": true })
}
