//! 滚动长截图：用户自己滚，程序定时抓同一块区域，逐帧对齐后把新露出的行接到长图末尾。
//! 对齐不做"比例缩放"，直接把「长图末尾若干行的行签名」和「当前帧顶部的行签名」逐行比，
//! 取平均差最小的位移当作重叠行数——这样不会因为每帧取整误差累积出重复条带。

use image::{ImageEncoder, RgbaImage};
use serde_json::{json, Value};
use std::io::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::log;
use crate::paths;
use crate::store::{self, Shot};
use crate::AppState;

const MIN_OFF: u32 = 16;
const MAX_OFF: u32 = 1400;
const SIG_COLS: u32 = 32;
const INTERVAL_MS: u64 = 360;
const MAX_HEIGHT: u32 = 20000;
/// 行签名平均绝对差（0–255）低于它才算"这两段是同一片内容"
const MATCH: f32 = 9.0;

pub struct Job {
    rect: (i32, i32, u32, u32),
    canvas: Mutex<Vec<u8>>,
    used: Mutex<u32>,
    frames: AtomicU32,
    stopped: AtomicBool,
    done: AtomicBool,
    max_h: u32,
}

static SESS: Mutex<Option<Arc<Job>>> = Mutex::new(None);

fn sig_of_row(buf: &[u8], w: u32, row: u32, cols: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(cols as usize);
    let base = (row * w * 4) as usize;
    let step = (w / cols).max(1);
    let mut c = 0u32;
    while c < cols {
        let idx = base + ((c * step) as usize).min((w - 1) as usize) * 4;
        if idx + 2 < buf.len() {
            let g = (0.114 * buf[idx] as f32 + 0.587 * buf[idx + 1] as f32 + 0.299 * buf[idx + 2] as f32) as u8;
            out.push(g);
        } else {
            out.push(0);
        }
        c += 1;
    }
    out
}

fn row_sigs(buf: &[u8], w: u32, from: u32, rows: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity((rows * SIG_COLS) as usize);
    for r in 0..rows {
        out.extend_from_slice(&sig_of_row(buf, w, from + r, SIG_COLS));
    }
    out
}

/// 返回重叠行数：长图末尾的 off 行 == 新帧开头 off 行
fn find_overlap(canvas: &[u8], w: u32, used: u32, frame: &[u8], h: u32) -> Option<u32> {
    let max_off = MAX_OFF.min(h / 2 + h / 4).min(used).min(h - 8);
    if max_off <= MIN_OFF {
        return None;
    }
    let tail_from = used - max_off;
    let tail = row_sigs(canvas, w, tail_from, max_off);
    let top = row_sigs(frame, w, 0, max_off);
    let cols = SIG_COLS as usize;

    let mut best = (u32::MAX, f32::MAX);
    let mut off = MIN_OFF;
    while off <= max_off {
        let mut sum: u64 = 0;
        // tail 的最后 off 行 vs 帧的前 off 行
        for r in 0..off {
            let a = ((max_off - off + r) as usize) * cols;
            let b = (r as usize) * cols;
            for c in 0..cols {
                let x = tail.get(a + c).copied().unwrap_or(0) as i32;
                let y = top.get(b + c).copied().unwrap_or(0) as i32;
                sum += (x - y).unsigned_abs() as u64;
            }
        }
        let mean = sum as f32 / (off as f32 * cols as f32);
        if mean < best.1 {
            best = (off, mean);
        }
        off += 2;
    }
    if best.0 == u32::MAX || best.1 > MATCH {
        return None;
    }
    // 邻域细化到单行
    let lo = best.0.saturating_sub(4).max(MIN_OFF);
    let hi = (best.0 + 4).min(max_off);
    let mut fine = (best.0, best.1);
    for off in lo..=hi {
        let mut sum: u64 = 0;
        for r in 0..off {
            let a = ((max_off - off + r) as usize) * cols;
            let b = (r as usize) * cols;
            for c in 0..cols {
                let x = tail.get(a + c).copied().unwrap_or(0) as i32;
                let y = top.get(b + c).copied().unwrap_or(0) as i32;
                sum += (x - y).unsigned_abs() as u64;
            }
        }
        let mean = sum as f32 / (off as f32 * cols as f32);
        if mean < fine.1 {
            fine = (off, mean);
        }
    }
    if fine.1 > MATCH {
        None
    } else {
        Some(fine.0)
    }
}

fn append(job: &Job, frame: &[u8], w: u32, h: u32) -> bool {
    let mut canvas = match job.canvas.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    let mut used = match job.used.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if *used == 0 {
        canvas.extend_from_slice(frame);
        *used = h;
        return true;
    }
    let off = match find_overlap(&canvas, w, *used, frame, h) {
        Some(o) => o,
        None => return false,
    };
    let new_rows = h.saturating_sub(off);
    if new_rows < 2 {
        return false;
    }
    if *used + new_rows > job.max_h {
        let allow = job.max_h.saturating_sub(*used);
        if allow < 2 {
            return false;
        }
        let from = (off * w * 4) as usize;
        let to = ((off + allow) * w * 4) as usize;
        if to <= frame.len() {
            canvas.extend_from_slice(&frame[from..to]);
            *used += allow;
        }
        return true;
    }
    let from = (off * w * 4) as usize;
    canvas.extend_from_slice(&frame[from..]);
    *used += new_rows;
    true
}

/// 当前鼠标在哪块屏（物理虚拟桌面坐标）。
/// 滚动截图的起点由覆盖层传归一化选区，但覆盖层是「每屏一个窗口」，
/// 只有鼠标位置能唯一确定用户是在哪块屏上框选的，否则副屏会按主屏几何换算导致偏移全错。
#[cfg(windows)]
fn cursor_pos() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p).ok().map(|_| (p.x, p.y)) }
}

#[cfg(not(windows))]
fn cursor_pos() -> Option<(i32, i32)> {
    None
}

fn close_hud(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("scroll-hud") {
        let _ = w.close();
    }
}

fn clear_session() {
    if let Ok(mut g) = SESS.lock() {
        *g = None;
    }
}

/// `screen_bottom` 是这块屏底边的绝对逻辑 y。
/// 早先这里拿 4000.0 当屏高，HUD 会跑到屏幕外，用户看不到「完成/取消」。
fn make_hud(app: &AppHandle, x: f64, y: f64, h: f64, screen_bottom: f64) {
    close_hud(app);
    let hx = x;
    let hy = if y + h + 68.0 <= screen_bottom {
        y + h + 12.0
    } else {
        (y - 68.0).max(0.0)
    };
    let b = WebviewWindowBuilder::new(app, "scroll-hud", WebviewUrl::App("scroll-hud.html".into()))
        .title("滚动截图")
        .inner_size(340.0, 56.0)
        .position(hx, hy)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false);
    if let Err(e) = b.build() {
        log::error(&format!("scroll hud 建窗失败：{e}"));
    }
}

#[tauri::command]
pub async fn scroll_start(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Result<Value, String> {
    if let Ok(g) = SESS.lock() {
        if g.is_some() {
            return Ok(json!({ "ok": false, "error": "滚动截图已在进行中" }));
        }
    }
    let payload = payload.get("args").and_then(|a| a.get(0)).cloned().unwrap_or(payload);
    let r = payload.get("rect").cloned().unwrap_or(json!({}));
    let num = |k: &str| r.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let (nx, ny, nw, nh) = (num("nx"), num("ny"), num("nw"), num("nh"));
    if nw <= 0.005 || nh <= 0.005 {
        return Ok(json!({ "ok": false, "error": "请先框选要滚动截图的区域" }));
    }

    // 用「鼠标所在那块屏」的物理几何换算选区（早先固定取 first()，副屏框选会整体偏掉）
    let shots = state.shots.lock().map(|g| g.clone()).unwrap_or_default();
    let cur = cursor_pos();
    let picked = cur.and_then(|(cx, cy)| {
        shots.iter().find(|s| {
            cx >= s.px
                && cx < s.px + s.width as i32
                && cy >= s.py
                && cy < s.py + s.height as i32
        })
    });
    let shot = match picked.or_else(|| shots.first()).cloned() {
        Some(s) => s,
        None => return Ok(json!({ "ok": false, "error": "屏幕信息未就绪" })),
    };
    let sc = if shot.scale > 1.0 { shot.scale } else { 1.0 };
    let fx = shot.px as f64 + nx * shot.width as f64;
    let fy = shot.py as f64 + ny * shot.height as f64;
    let fw = (nw * shot.width as f64).round().max(16.0) as u32;
    let fh = (nh * shot.height as f64).round().max(16.0) as u32;
    let max_h = MAX_HEIGHT.min(fh.max((40_000_000f64 / fw as f64) as u32));

    crate::overlay::close_overlays(&app);
    // 覆盖层坐标是该屏内的归一化值，换算成虚拟桌面的绝对逻辑坐标，
    // 这样副屏（含负原点）上的 HUD 也能落对位置
    let hx = shot.px as f64 / sc + shot.logical_width * nx;
    let hy = shot.py as f64 / sc + shot.logical_height * ny;
    let screen_bottom = shot.py as f64 / sc + shot.logical_height;
    make_hud(&app, hx, hy, shot.logical_height * nh, screen_bottom);
    // 等 DWM 把覆盖层摘掉，否则第一帧拍到半透明遮罩
    tokio::time::sleep(std::time::Duration::from_millis(240)).await;

    let job = Arc::new(Job {
        rect: (fx.round() as i32, fy.round() as i32, fw, fh),
        canvas: Mutex::new(Vec::new()),
        used: Mutex::new(0),
        frames: AtomicU32::new(0),
        stopped: AtomicBool::new(false),
        done: AtomicBool::new(false),
        max_h,
    });
    if let Ok(mut g) = SESS.lock() {
        *g = Some(job.clone());
    }
    log::info(&format!(
        "scroll_start rect=({},{},{},{}) scale={:.2} max_h={}",
        job.rect.0, job.rect.1, fw, fh, sc, max_h
    ));

    let app2 = app.clone();
    let job2 = job.clone();
    std::thread::spawn(move || {
        let screens = match xcap::Monitor::all() {
            Ok(s) => s,
            Err(e) => {
                log::error(&format!("scroll 枚举屏幕失败：{e}"));
                let _ = app2.emit("scroll:progress", json!({ "frames": 0, "height": 0, "hint": format!("抓屏失败：{e}"), "error": true }));
                return;
            }
        };
        let (px, py, _, _) = job2.rect;
        let screen = screens
            .iter()
            .find(|m| {
                let (mx, my) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
                let (mw, mh) = (m.width().unwrap_or(0) as i32, m.height().unwrap_or(0) as i32);
                px >= mx && px < mx + mw && py >= my && py < my + mh
            })
            .or_else(|| screens.first());
        let screen = match screen {
            Some(s) => s,
            None => {
                log::error("scroll 没有可用屏幕");
                return;
            }
        };
        let mx = screen.x().unwrap_or(0);
        let my = screen.y().unwrap_or(0);
        let msf = screen.scale_factor().map(|v| v as f64).unwrap_or(1.0);
        let sf = if sc > 1.0 { sc } else { msf.max(0.5) };
        let lx = (((px - mx) as f64 / sf).round().max(0.0)) as u32;
        let ly = (((py - my) as f64 / sf).round().max(0.0)) as u32;
        let lw = (job2.rect.2 as f64 / sf).round().max(1.0) as u32;
        let lh = (job2.rect.3 as f64 / sf).round().max(1.0) as u32;

        let mut fails = 0;
        while !job2.stopped.load(Ordering::Relaxed) && !job2.done.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_millis(INTERVAL_MS));
            if job2.stopped.load(Ordering::Relaxed) || job2.done.load(Ordering::Relaxed) {
                break;
            }
            let img = match screen.capture_region(lx, ly, lw, lh) {
                Ok(i) => i,
                Err(e) => {
                    fails += 1;
                    log::error(&format!("scroll 抓帧失败：{e}"));
                    if fails >= 3 {
                        let _ = app2.emit("scroll:progress", json!({ "frames": job2.frames.load(Ordering::Relaxed), "height": *job2.used.lock().unwrap_or_else(|x| x.into_inner()), "hint": "连续抓屏失败，已停止", "error": true }));
                        break;
                    }
                    continue;
                }
            };
            fails = 0;
            let (w, h) = (img.width(), img.height());
            let raw = img.into_raw();
            if append(&job2, &raw, w, h) {
                job2.frames.fetch_add(1, Ordering::Relaxed);
            }
            let used = *job2.used.lock().unwrap_or_else(|x| x.into_inner());
            let _ = app2.emit(
                "scroll:progress",
                json!({
                    "frames": job2.frames.load(Ordering::Relaxed),
                    "height": used,
                    "hint": if used >= job2.max_h { "已到最大高度，请点完成" } else { "" },
                }),
            );
            if used >= job2.max_h {
                break;
            }
        }
        log::info(&format!(
            "scroll 抓帧结束 frames={} height={}",
            job2.frames.load(Ordering::Relaxed),
            *job2.used.lock().unwrap_or_else(|x| x.into_inner())
        ));
    });

    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn scroll_cancel(app: AppHandle) -> Value {
    let job = SESS.lock().ok().and_then(|mut g| g.take());
    if let Some(j) = job {
        j.stopped.store(true, Ordering::Relaxed);
    }
    close_hud(&app);
    log::info("scroll_cancel");
    json!({ "ok": true })
}

#[tauri::command]
pub fn scroll_done(app: AppHandle, state: State<'_, AppState>) -> Value {
    let job = match SESS.lock().ok().and_then(|mut g| g.take()) {
        Some(j) => j,
        None => return json!({ "ok": false, "error": "没有进行中的滚动截图" }),
    };
    job.done.store(true, Ordering::Relaxed);
    let used = *job.used.lock().unwrap_or_else(|x| x.into_inner());
    let canvas = match job.canvas.lock() {
        Ok(g) => g.clone(),
        Err(e) => e.into_inner().clone(),
    };
    // 行宽以缓冲实际内容为准：capture_region 返回的像素宽可能与请求值差 1px，
    // 用 job.rect.2 硬拼 from_raw 会直接报「拼接缓冲尺寸不一致」
    let w = if used > 0 && !canvas.is_empty() {
        (canvas.len() as u32) / used / 4
    } else {
        job.rect.2
    };
    close_hud(&app);
    if used < 16 {
        crate::overlay::close_overlays(&app);
        return json!({ "ok": false, "error": "一帧都没抓到，滚动截图失败" });
    }
    let img = match RgbaImage::from_raw(w, used, canvas) {
        Some(i) => i,
        None => return json!({ "ok": false, "error": "拼接缓冲尺寸不一致" }),
    };
    let id = store::shot_id();
    let file = paths::shots_dir().join(format!("{id}.png"));
    let f = match std::fs::File::create(&file) {
        Ok(f) => f,
        Err(e) => return json!({ "ok": false, "error": format!("保存长图失败：{e}") }),
    };
    let mut bw = std::io::BufWriter::new(f);
    {
        let enc = image::codecs::png::PngEncoder::new(&mut bw);
        if let Err(e) = enc.write_image(img.as_raw(), w, used, image::ColorType::Rgba8) {
            return json!({ "ok": false, "error": format!("写 PNG 失败：{e}") });
        }
    }
    // 必须显式 flush：BufWriter 在 drop 时刷盘失败会被静默吞掉，
    // 磁盘满的情况下会留下一个截断的 PNG 却照样返回成功
    if let Err(e) = bw.flush() {
        return json!({ "ok": false, "error": format!("写 PNG 失败：{e}") });
    }
    // 剪贴板
    if let Ok(mut cb) = arboard::Clipboard::new() {
        let _ = cb.set_image(arboard::ImageData {
            width: w as usize,
            height: used as usize,
            bytes: std::borrow::Cow::Owned(img.as_raw().clone()),
        });
    }
    {
        let added = state.store.lock().map(|mut s| {
            s.add_shot(Shot {
                id: id.clone(),
                path: file.to_string_lossy().to_string(),
                name: format!("{id}.png"),
                width: w,
                height: used,
                at: paths::now_ms(),
                layers: String::new(),
                ocr_text: String::new(),
                ocr_status: "none".into(),
                indexed: false,
            })
        });
        let _ = added;
    }
    crate::recflow::toast(&app, "ok", &format!("滚动长截图完成 {w}×{used}"));
    log::info(&format!("scroll_done {}×{} -> {}", w, used, file.display()));
    crate::overlay::close_overlays(&app);
    json!({ "ok": true, "id": id, "shotId": id, "width": w, "height": used, "path": file.to_string_lossy() })
}

#[allow(dead_code)]
fn _unused() {
    clear_session();
}
