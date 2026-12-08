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

use crate::scroll_stitch;

const MIN_OFF: u32 = 16;
const MAX_OFF: u32 = 1400;
const INTERVAL_MS: u64 = 360;
const MAX_HEIGHT: u32 = 20000;

pub struct Job {
    rect: (i32, i32, u32, u32),
    canvas: Mutex<Vec<u8>>,
    used: Mutex<u32>,
    frames: AtomicU32,
    stopped: AtomicBool,
    done: AtomicBool,
    max_h: u32,
    /// 首帧先压着：等第二帧比对出吸顶栏/固定底栏再入图。
    /// 否则这两条会被永久烙在长图开头，后面每帧的「长图末尾 ↔ 新帧」对应关系都会被顶偏
    pending: Mutex<Option<Vec<u8>>>,
    /// (top, bottom) 判定出的固定栏行数
    fixed: Mutex<(u32, u32)>,
    seeded: AtomicBool,
    /// 因重复纹理不可信而丢掉的帧数（自检用）
    ambiguous: AtomicU32,
}

impl Job {
    fn span(&self, h: u32) -> (u32, u32) {
        let (t, b) = *self.fixed.lock().unwrap_or_else(|e| e.into_inner());
        let t = t.min(h.saturating_sub(2));
        let b = b.min(h.saturating_sub(t + 2));
        (t, b)
    }

    /// 把 frame 的 [skip_top, h-skip_bottom) 行接到画布末尾
    fn push_rows(&self, frame: &[u8], w: u32, h: u32, skip_top: u32, skip_bottom: u32) -> bool {
        let row_bytes = w as usize * 4;
        let from = skip_top as usize * row_bytes;
        let to = h.saturating_sub(skip_bottom) as usize * row_bytes;
        if to <= from || frame.len() < to {
            return false;
        }
        let mut canvas = match self.canvas.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let mut used = match self.used.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let rows = ((to - from) / row_bytes) as u32;
        let allow = self.max_h.saturating_sub(*used).min(rows);
        if allow < 2 {
            return false;
        }
        canvas.extend_from_slice(&frame[from..from + allow as usize * row_bytes]);
        *used += allow;
        true
    }
}

fn append(job: &Job, frame: &[u8], w: u32, h: u32) -> bool {
    let row_bytes = w as usize * 4;
    if w == 0 || h < 8 || frame.len() < row_bytes * h as usize {
        return false;
    }
    // 第一帧只暂存，不入图
    if !job.seeded.load(Ordering::Relaxed) {
        let mut p = match job.pending.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        *p = Some(frame.to_vec());
        job.seeded.store(true, Ordering::Relaxed);
        return true;
    }
    // 第二帧到达：先判定固定栏，再把首帧的内容区补进画布
    {
        let mut p = match job.pending.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(first) = p.take() {
            let (t, b) = scroll_stitch::static_bands(&first, frame, w, h);
            if let Ok(mut f) = job.fixed.lock() {
                *f = (t, b);
            }
            log::info(&format!("scroll 固定栏 top={t} bottom={b}"));
            let first_h = (first.len() / row_bytes) as u32;
            if !job.push_rows(&first, w, first_h, t, b) {
                return false;
            }
        }
    }

    let (t, b) = job.span(h);
    let content_h = h.saturating_sub(t + b);
    if content_h < scroll_stitch::STRIP_MIN * 2 {
        return false;
    }
    let used_now = *job.used.lock().unwrap_or_else(|e| e.into_inner());
    if used_now == 0 {
        return job.push_rows(frame, w, h, t, b);
    }

    let tail_rows = h.min(used_now);
    let canvas = match job.canvas.lock() {
        Ok(g) => g.clone(),
        Err(e) => e.into_inner().clone(),
    };
    let from = (used_now - tail_rows) as usize * row_bytes;
    let tail = &canvas[from..];
    match scroll_stitch::find_overlap(tail, w, tail_rows, frame, h, t, b, MIN_OFF, MAX_OFF) {
        Some(r) if r.ambiguous => {
            // 表格/代码这类重复纹理：找到的不是唯一解，宁可丢帧也不错拼
            job.ambiguous.fetch_add(1, Ordering::Relaxed);
            false
        }
        Some(r) => {
            let new_rows = content_h.saturating_sub(r.rows);
            if new_rows < 2 {
                return false;
            }
            let start = (t + r.rows) as usize * row_bytes;
            let end = h.saturating_sub(b) as usize * row_bytes;
            if end <= start || frame.len() < end {
                return false;
            }
            let mut cs = match job.canvas.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let mut us = match job.used.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let allow = job.max_h.saturating_sub(*us).min(new_rows);
            if allow < 2 {
                return false;
            }
            cs.extend_from_slice(&frame[start..start + allow as usize * row_bytes]);
            *us += allow;
            true
        }
        None => false,
    }
}


static SESS: Mutex<Option<Arc<Job>>> = Mutex::new(None);

/// 当前鼠标在哪块屏（物理虚拟桌面坐标）。
/// 滚动截图的起点由覆盖层传归一化选区，而覆盖层是「每屏一个窗口」，
/// 只有鼠标位置能唯一确定用户是在哪块屏上框选的，否则副屏会按主屏几何换算导致整体偏移。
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
        pending: Mutex::new(None),
        fixed: Mutex::new((0, 0)),
        seeded: AtomicBool::new(false),
        ambiguous: AtomicU32::new(0),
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
