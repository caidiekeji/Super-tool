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
        None => {
            // 没有 ffmpeg 不等于压不了：Windows 自带 Media Foundation 编码器，
            // 只是画质档位固定（1080p/720p/480p），不能像 x264 那样给任意 CRF。
            #[cfg(windows)]
            {
                json!({
                    "ok": true,
                    "available": true,
                    "backend": crate::mfx::BACKEND,
                    "path": "",
                    "version": "",
                    "encoder": "h264",
                    "quality": "fixed",
                    "hint": "用系统自带的 Media Foundation 转码：不需要装任何东西，档位固定为 1080p / 720p / 480p。装了 ffmpeg 会自动优先用 ffmpeg（可精细控制画质）。",
                })
            }
            #[cfg(not(windows))]
            {
                json!({
                    "ok": true,
                    "available": false,
                    "path": "",
                    "version": "",
                    "code": "no-ffmpeg",
                    "hint": "这个平台没有内置转码器，需要装 ffmpeg。",
                })
            }
        }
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
        return plan_without_ffmpeg(rec_file, preset, custom);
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
    // 帧率上限：原版 custom.fpsCap（0 表示不限）。之前这里完全没读，
    // 估算按死 30fps，出片也不会降帧
    let fps_cap: u32 = if preset == "custom" {
        custom
            .get("fpsCap")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            .min(120) as u32
    } else {
        0
    };
    let fps_eff: u32 = if fps_cap > 0 { fps_cap.min(30) } else { 30 };
    let (tw, th) = if h > max_h {
        let nh = max_h - (max_h % 2);
        let nw = ((w as f64 * nh as f64 / h as f64) / 2.0).round() as u32 * 2;
        (nw, nh)
    } else {
        (w - (w % 2), h - (h % 2))
    };
    // 经验估算：H.264 在 crf26 下约 0.05 bit/像素/帧
    let est_bps = (tw as f64 * th as f64 * fps_eff as f64 * 0.05) as u64;
    let estimate = ((est_bps / 8) as f64 * secs.max(1.0)) as u64 + (bytes / 40);
    let estimate = estimate.min(bytes.saturating_sub(1)).max(bytes / 20);
    json!({
        "ok": true,
        "source": { "width": w, "height": h, "bytes": bytes, "seconds": secs },
        "target": { "width": tw, "height": th, "crf": crf, "fpsCap": fps_cap },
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


/* --------------------------------------------------- 无 ffmpeg 时的兜底路径 */

/// 产出文件落在【源文件同目录】：`{name}-compressed.mp4`，重名加序号。
/// 之前直接留在 tmp 目录里，用户压完在源文件旁边根本找不到东西。
fn output_path_for(src: &str) -> PathBuf {
    let p = Path::new(src);
    let dir = p.parent().unwrap_or_else(|| Path::new("."));
    let base = p
        .file_stem()
        .map(|v| v.to_string_lossy().to_string())
        .unwrap_or_else(|| "video".to_string());
    let mut name = format!("{base}-compressed.mp4");
    let mut n = 2;
    while dir.join(&name).exists() {
        name = format!("{base}-compressed-{n}.mp4");
        n += 1;
    }
    dir.join(name)
}

fn move_file(from: &Path, to: &Path) -> Result<(), String> {
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    // 跨盘 rename 会失败，退回复制再删
    std::fs::copy(from, to).map_err(|e| format!("移动产出文件失败：{e}"))?;
    let _ = std::fs::remove_file(from);
    Ok(())
}

/// 没有 ffmpeg 时的预估：源尺寸读不出来（不引解码器），按档位的经验压缩比给。
fn plan_without_ffmpeg(src: &str, preset: &str, custom: &Value) -> Value {
    if !Path::new(src).is_file() {
        return json!({ "ok": false, "code": "bad-input", "error": "文件不在了" });
    }
    let bytes = std::fs::metadata(src).map(|m| m.len()).unwrap_or(0);
    let (ratio, crf_like) = match preset {
        "small" => (0.16, 31),
        "std" => (0.30, 26),
        "high" => (0.50, 22),
        _ => (0.30, custom.get("crf").and_then(|v| v.as_u64()).unwrap_or(26) as u32),
    };
    let estimate = ((bytes as f64 * ratio) as u64).max(bytes / 25).min(bytes.saturating_sub(1));
    #[cfg(windows)]
    {
        let max_h = custom.get("maxHeight").and_then(|v| v.as_u64()).unwrap_or(720) as u32;
        let q = crate::mfx::quality_for(preset, if preset == "custom" { max_h } else { 0 });
        let (tw, th) = crate::mfx::target_size(q);
        json!({
            "ok": true,
            "backend": crate::mfx::BACKEND,
            "source": { "width": 0, "height": 0, "bytes": bytes, "seconds": 0 },
            "target": { "width": tw, "height": th, "crf": crf_like, "quality": crate::mfx::quality_label(q) },
            "estimateBytes": estimate,
            "estimateRatio": if bytes > 0 { 1.0 - (estimate as f64 / bytes as f64) } else { 0.0 },
            "hint": "用的是系统自带转码器，分辨率按档位固定，画质不能像 ffmpeg 那样给任意 CRF。",
        })
    }
    #[cfg(not(windows))]
    {
        json!({ "ok": false, "code": "no-backend", "error": "这个平台没有内置转码器，需要装 ffmpeg" })
    }
}

#[allow(clippy::too_many_arguments)]
pub fn start_mf(
    app: tauri::AppHandle,
    rec_file: &str,
    rec_id: &str,
    preset: &str,
    custom: &Value,
    delete_original: bool,
    mode: &str,
) -> Value {
    use tauri::Emitter;
    if !Path::new(rec_file).is_file() {
        return json!({ "ok": false, "code": "bad-input", "error": "文件不在了" });
    }
    let plan_v = plan_without_ffmpeg(rec_file, preset, custom);
    if plan_v.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return plan_v;
    }
    let job_id = format!("J{}", paths::now_ms());
    let tmp = task_dir().join(format!("{job_id}.mp4"));
    let src = rec_file.to_string();
    let src_bytes = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
    let est = plan_v["estimateBytes"].as_u64().unwrap_or(src_bytes / 2).max(1);
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut slot) = CANCEL.lock() {
        *slot = Some((job_id.clone(), Arc::clone(&cancel)));
    }
    let jid = job_id.clone();
    let mode_s = mode.to_string();
    let rec_id_s = rec_id.to_string();
    let handle = app.clone();
    let emit_app = app.clone();
    let tmp_s = tmp.to_string_lossy().to_string();
    let max_h = custom.get("maxHeight").and_then(|v| v.as_u64()).unwrap_or(720) as u32;
    let target = plan_v["target"].clone();
    let preset_s = preset.to_string();

    std::thread::spawn(move || {
        let r: Result<u64, String>;
        #[cfg(windows)]
        {
            let q = crate::mfx::quality_for(&preset_s, if preset_s == "custom" { max_h } else { 0 });
            r = crate::mfx::transcode(&src, &tmp_s, q, &cancel, est, |pct| {
                if mode_s == "vf" {
                    let _ = emit_app.emit(
                        "vf:compress",
                        json!({ "type": "progress", "percent": pct, "speed": 0 }),
                    );
                } else {
                    let _ = emit_app.emit(
                        "rec:compress",
                        json!({ "jobId": jid, "state": "running", "pct": pct }),
                    );
                }
            });
        }
        #[cfg(not(windows))]
        {
            let _ = (&cancel, &tmp_s);
            r = Err("这个平台没有内置转码器".to_string());
        }
        match r {
            Ok(bytes) => {
                let final_path = output_path_for(&src);
                if let Err(e) = move_file(Path::new(&tmp_s), &final_path) {
                    if mode_s == "vf" {
                        let _ = handle.emit("vf:compress", json!({ "type": "error", "message": e }));
                    } else {
                        let _ = handle.emit(
                            "rec:compress",
                            json!({ "jobId": jid, "state": "error", "error": e }),
                        );
                    }
                    return;
                }
                let out_s = final_path.to_string_lossy().to_string();
                if delete_original {
                    let _ = std::fs::remove_file(&src);
                }
                if mode_s == "vf" {
                    let _ = handle.emit(
                        "vf:compress",
                        json!({ "type": "done", "file": out_s, "bytes": bytes, "source": { "bytes": src_bytes } }),
                    );
                    return;
                }
                let _ = handle.emit(
                    "rec:compress",
                    json!({
                        "jobId": jid,
                        "state": "done",
                        "pct": 100,
                        "ratio": if src_bytes > 0 { 1.0 - (bytes as f64 / src_bytes as f64) } else { 0.0 },
                        "recording": {
                            "id": out_s,
                            "file": out_s,
                            "path": out_s,
                            "bytes": bytes,
                            "exists": true,
                            "broken": false,
                            "mime": "video/mp4",
                            "mode": "fullscreen",
                            "created_at": paths::now_ms(),
                            "derivedFrom": rec_id_s,
                        }
                    }),
                );
            }
            Err(e) if e == "__cancelled__" => {
                let _ = std::fs::remove_file(&tmp_s);
                if mode_s == "vf" {
                    let _ = handle.emit("vf:compress", json!({ "type": "cancel" }));
                } else {
                    let _ = handle.emit("rec:compress", json!({ "jobId": jid, "state": "cancelled" }));
                }
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp_s);
                if mode_s == "vf" {
                    let _ = handle.emit("vf:compress", json!({ "type": "error", "message": e }));
                } else {
                    let _ = handle.emit("rec:compress", json!({ "jobId": jid, "state": "error", "error": e }));
                }
            }
        }
    });

    json!({ "ok": true, "jobId": job_id, "backend": "mediacomponent", "target": target })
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
        // 没有 ffmpeg 就走系统自带转码器，不再直接判死
        return start_mf(app, rec_file, rec_id, preset, custom, delete_original, mode);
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
    let fps_cap = plan_v["target"]["fpsCap"].as_u64().unwrap_or(0);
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
            .args(["-vf", &format!("scale={tw}:{th}")]);
        // 帧率上限只在用户显式选「自定义」并给了值时生效（0 = 不限）
        if fps_cap > 0 {
            cmd.args(["-r", &fps_cap.to_string()]);
        }
        cmd.args(["-c:v", "libx264", "-preset", "medium", "-crf", &crf.to_string()])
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
            let bytes = md.len();
            // 产物必须挪到源文件同目录：留在 task_dir 里用户根本找不到，tmp 迟早被清
            let final_path = output_path_for(&src);
            let out_final = match move_file(Path::new(&out_s), &final_path) {
                Ok(_) => final_path.to_string_lossy().to_string(),
                Err(e) => {
                    if mode_s == "vf" {
                        let _ = handle.emit("vf:compress", json!({ "type": "error", "message": e }));
                    } else {
                        let _ = handle.emit("rec:compress", json!({ "jobId": jid, "state": "error", "error": e }));
                    }
                    return;
                }
            };
            if delete_original {
                let _ = std::fs::remove_file(&src);
            }
            if mode_s == "vf" {
                let _ = handle.emit(
                    "vf:compress",
                    json!({
                        "type": "done",
                        "file": out_final,
                        "bytes": bytes,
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
                    "ratio": if src_bytes > 0 { 1.0 - (bytes as f64 / src_bytes as f64) } else { 0.0 },
                    "recording": {
                        "id": out_final,
                        "file": out_final,
                        "path": out_final,
                        "bytes": bytes,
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
        let matched = slot
            .as_ref()
            .map(|(id, _)| job_id.is_empty() || id == job_id)
            .unwrap_or(false);
        if matched {
            if let Some((_, flag)) = slot.as_ref() {
                flag.store(true, Ordering::Relaxed);
            }
            // 只清掉被取消的那一单；不匹配就保留，否则会把正在跑的另一单记录抹掉
            *slot = None;
        }
    }
    json!({ "ok": true })
}
