//! 录屏：Windows Graphics Capture 抓帧 → Media Foundation 硬件编 H.264 → 直接写 mp4。
//! 区域录制：抓整屏后用 `Frame::buffer_crop` 在 GPU 上裁出选区，再以原始 buffer 送编码器
//! （编码器初始化成选区尺寸）。裁剪路径要自己转 BGRA 并翻转行序——MF 的 buffer 通道吃的是
//! bottom-up BGRA，而 FrameBuffer 给的是 top-down。

#[cfg(target_os = "windows")]
mod imp {
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// 录制暂停：暂停期间不送帧，等于这段画面不进视频（达不到"续录同一时间轴"，但确实停录）
pub static PAUSED: AtomicBool = AtomicBool::new(false);
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
    use windows_capture::encoder::{
        AudioSettingsBuilder, ContainerSettingsBuilder, VideoEncoder, VideoSettingsBuilder,
    };
    use windows_capture::frame::Frame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };

    /// 录像元信息 sidecar：紧挨着 .mp4 的 {stem}.json。
    /// 列表页要显示时长和分辨率，但扫目录只能拿到文件大小，
    /// 不记下来就永远是 0×0 / 0.0s（列表里全是假数据）。
    fn meta_path_for(mp4: &str) -> std::path::PathBuf {
        std::path::Path::new(mp4).with_extension("json")
    }

    /// 局部合并写入，start 写尺寸、stop 补时长字节数，互不覆盖
    fn write_meta(mp4: &str, extra: Value) {
        let p = meta_path_for(mp4);
        let mut base = match std::fs::read_to_string(&p) {
            Ok(s) => serde_json::from_str::<Value>(&s).unwrap_or_else(|_| json!({})),
            Err(_) => json!({}),
        };
        if let (Some(dst), Some(src)) = (base.as_object_mut(), extra.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        let _ = std::fs::write(&p, base.to_string());
    }

    struct Flags {
        /// 输出尺寸（区域录制时是选区尺寸）
        w: u32,
        h: u32,
        /// 选区在整屏里的物理矩形 (x, y, w, h)；None = 整屏
        crop: Option<(u32, u32, u32, u32)>,
        fps: u32,
        audio: bool,
        path: String,
        stop: Arc<AtomicBool>,
        frames: Arc<AtomicU64>,
        done: Arc<AtomicBool>,
    }

    struct Probe {
        crop: Option<(u32, u32, u32, u32)>,
        enc: Option<VideoEncoder>,
        stop: Arc<AtomicBool>,
        frames: Arc<AtomicU64>,
        done: Arc<AtomicBool>,
    }

    impl GraphicsCaptureApiHandler for Probe {
        type Flags = Flags;
        type Error = Box<dyn std::error::Error + Send + Sync>;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            let f = ctx.flags;
            let enc = VideoEncoder::new(
                VideoSettingsBuilder::new(f.w, f.h).frame_rate(if f.fps == 0 { 30 } else { f.fps }),
                AudioSettingsBuilder::default().disabled(!f.audio),
                ContainerSettingsBuilder::default(),
                f.path.as_str(),
            )?;
            Ok(Self {
                crop: f.crop,
                enc: Some(enc),
                stop: f.stop,
                frames: f.frames,
                done: f.done,
            })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame,
            control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            if PAUSED.load(Ordering::Relaxed) {
                return Ok(());
            }
            let cropped = self.crop;
            if let Some(enc) = self.enc.as_mut() {
                match cropped {
                    None => {
                        self.frames.fetch_add(1, Ordering::Relaxed);
                        enc.send_frame(frame)?;
                    }
                    Some((cx, cy, cw, ch)) => {
                        let ts = frame.timestamp()?.Duration;
                        // 裁剪 → 转 BGRA + 翻转行序（MF buffer 通道要求 bottom-up）
                        let mut scratch = Vec::new();
                        let fb = frame.buffer_crop(cx, cy, cx + cw, cy + ch)?;
                        let src = fb.as_nopadding_buffer(&mut scratch);
                        let need = (cw as usize) * 4 * (ch as usize);
                        // 贴边、缩放或驱动少给像素时缓冲会比申请的小。
                        // 直接分行切片会越界 panic，整场录制当场断掉，所以丢掉这一帧。
                        if src.len() < need {
                            crate::log::error(&format!(
                                "帧尺寸不足：要 {need} 字节、实得 {}，已跳过该帧",
                                src.len()
                            ));
                        } else {
                            let out = flip_rgba_to_bgra(src, cw, ch);
                            self.frames.fetch_add(1, Ordering::Relaxed);
                            enc.send_frame_buffer(&out, ts)?;
                        }
                    }
                }
            }
            if self.stop.load(Ordering::Relaxed) {
                if let Some(enc) = self.enc.take() {
                    enc.finish()?;
                }
                self.done.store(true, Ordering::SeqCst);
                control.stop();
            }
            Ok(())
        }
    }

    pub struct Session {
        pub path: String,
        pub started: Instant,
        pub stop: Arc<AtomicBool>,
        pub frames: Arc<AtomicU64>,
        pub done: Arc<AtomicBool>,
    }

    static SESSION: Mutex<Option<Session>> = Mutex::new(None);

    /// 正在录制的目标文件。录制中的 MP4 还没写 moov atom，浏览器无法解码——
    /// 列表里必须把它标成「不可播放」，否则一打开主界面就是一条资源加载失败。
    pub fn active_path() -> Option<String> {
        let guard = SESSION.lock().ok()?;
        let s = guard.as_ref()?;
        if s.done.load(Ordering::SeqCst) {
            return None;
        }
        Some(s.path.clone())
    }

    /// RGBA(top-down) → BGRA(bottom-up)。区域录制每帧都要做，行内一次交换、行间倒序拷贝。
    fn flip_rgba_to_bgra(src: &[u8], w: u32, h: u32) -> Vec<u8> {
        let stride = (w * 4) as usize;
        let mut dst = vec![0u8; stride * h as usize];
        for y in 0..h as usize {
            let srow = &src[y * stride..(y + 1) * stride];
            let drow = &mut dst[(h as usize - 1 - y) * stride..(h as usize - y) * stride];
            let mut i = 0;
            while i + 3 < stride {
                drow[i] = srow[i + 2];
                drow[i + 1] = srow[i + 1];
                drow[i + 2] = srow[i];
                drow[i + 3] = srow[i + 3];
                i += 4;
            }
        }
        dst
    }

    fn encode_thread(cfg: Flags, monitor: Monitor) {
        let settings = Settings::new(
            monitor,
            CursorCaptureSettings::Default,
            DrawBorderSettings::Default,
            SecondaryWindowSettings::Default,
            MinimumUpdateIntervalSettings::Default,
            DirtyRegionSettings::Default,
            ColorFormat::Rgba8,
            cfg,
        );
        if let Err(e) = Probe::start(settings) {
            crate::log::error(&format!("录屏线程退出：{e:?}"));
        }
    }

    /// 开始录制主屏或选区。rect 是归一化的 (nx, ny, nw, nh)，None = 整屏。
    pub fn start_with_rect(
        _app: &tauri::AppHandle,
        audio: bool,
        rect: Option<(f64, f64, f64, f64)>,
        fps: u32,
    ) -> Result<Value, String> {
        {
            let guard = SESSION.lock().map_err(|e| e.to_string())?;
            if guard.is_some() {
                return Err("已经在录制中".into());
            }
        }
        let monitor = Monitor::primary().map_err(|e| format!("拿不到主屏：{e}"))?;
        // 宽高必须和 monitor 同源：之前取自 screens_info().first()，
        // 多屏且枚举顺序第一个不是主屏时，选区会按错的屏幕尺寸换算，录到别的位置。
        let sw = monitor.width().map_err(|e| format!("读不到主屏宽度：{e}"))?;
        let sh = monitor.height().map_err(|e| format!("读不到主屏高度：{e}"))?;
        // 选区换算成物理像素并对齐偶数（H.264 要求 4:2:0 的宽高都是偶数）
        let crop = rect.map(|(nx, ny, nw, nh)| {
            let mut x = (nx.clamp(0.0, 1.0) * sw as f64).round() as u32;
            let mut y = (ny.clamp(0.0, 1.0) * sh as f64).round() as u32;
            let mut cw = (nw.clamp(0.02, 1.0) * sw as f64).round() as u32;
            let mut ch = (nh.clamp(0.02, 1.0) * sh as f64).round() as u32;
            x &= !1;
            y &= !1;
            cw = (cw.max(16)) & !1;
            ch = (ch.max(16)) & !1;
            if x + cw > sw {
                cw = ((sw - x).max(16)) & !1;
            }
            if y + ch > sh {
                ch = ((sh - y).max(16)) & !1;
            }
            (x, y, cw, ch)
        });
        let (w, h) = match crop {
            Some((_, _, cw, ch)) => (cw, ch),
            None => (sw, sh),
        };
        let path = crate::paths::records_dir()
            .join(format!("DeskFlow-{}.mp4", crate::store::shot_id()));
        let path_str = path.to_string_lossy().to_string();

        let stop = Arc::new(AtomicBool::new(false));
        let frames = Arc::new(AtomicU64::new(0));
        let done = Arc::new(AtomicBool::new(false));
        let cfg = Flags {
            w,
            h,
            crop,
            fps,
            audio,
            path: path_str.clone(),
            stop: Arc::clone(&stop),
            frames: Arc::clone(&frames),
            done: Arc::clone(&done),
        };
        crate::log::info(&format!(
            "rec_start 输出 {w}x{h} crop={crop:?} audio={audio} fps={fps} -> {path_str}"
        ));
        std::thread::spawn(move || encode_thread(cfg, monitor));

        let mut guard = SESSION.lock().map_err(|e| e.to_string())?;
        let started_at = crate::paths::now_ms();
        *guard = Some(Session {
            path: path_str.clone(),
            started: Instant::now(),
            stop,
            frames,
            done,
        });
        // 先放开 SESSION 锁再落 sidecar：写盘是 I/O，不该持锁做
        drop(guard);
        write_meta(
            &path_str,
            json!({
                "width": w,
                "height": h,
                "mode": if crop.is_some() { "region" } else { "fullscreen" },
                "fps": fps,
                "created_at": started_at,
            }),
        );
        Ok(json!({ "ok": true, "path": path_str, "width": w, "height": h, "startedAt": started_at }))
    }

    pub fn start_with(app: &tauri::AppHandle, audio: bool) -> Result<Value, String> {
        start_with_rect(app, audio, None, 30)
    }

    /// 探针：录制固定秒数后自动停止，复用正式链路
    pub fn probe(app: &tauri::AppHandle, secs: u64) -> Result<Value, String> {
        start_with(app, false)?;
        std::thread::sleep(std::time::Duration::from_secs(secs));
        stop()
    }

    pub fn is_paused() -> bool {
        PAUSED.load(Ordering::Relaxed)
    }

    pub fn pause_toggle() -> Value {
        let next = !PAUSED.load(Ordering::Relaxed);
        PAUSED.store(next, Ordering::Relaxed);
        crate::log::info(&format!("rec_pause {next}"));
        json!({ "ok": true, "paused": next })
    }

    pub fn status() -> Value {
        let guard = match SESSION.lock() {
            Ok(g) => g,
            Err(_) => return json!({ "ok": false }),
        };
        match guard.as_ref() {
            Some(s) => json!({
                "ok": true,
                "running": !s.done.load(Ordering::Relaxed),
                "path": s.path,
                "seconds": (s.started.elapsed().as_millis() as f64 / 1000.0 * 10.0).round() / 10.0,
                "frames": s.frames.load(Ordering::Relaxed),
            }),
            None => json!({ "ok": true, "running": false }),
        }
    }

    /// 停止并等待封装收尾，最多等 20 秒
    pub fn stop() -> Result<Value, String> {
        PAUSED.store(false, Ordering::Relaxed);
        let (path, seconds, frames, done) = {
            let guard = SESSION.lock().map_err(|e| e.to_string())?;
            match guard.as_ref() {
                Some(s) => (
                    s.path.clone(),
                    s.started.elapsed().as_secs_f64(),
                    Arc::clone(&s.frames),
                    Arc::clone(&s.done),
                ),
                None => return Err("当前没有在录制".into()),
            }
        };
        {
            let guard = SESSION.lock().map_err(|e| e.to_string())?;
            if let Some(s) = guard.as_ref() {
                s.stop.store(true, Ordering::SeqCst);
            }
        }
        let t0 = Instant::now();
        while !done.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(80));
        }
        {
            let mut guard = SESSION.lock().map_err(|e| e.to_string())?;
            *guard = None;
        }
        let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let n = frames.load(Ordering::Relaxed);
        let secs = (seconds * 10.0).round() / 10.0;
        let fps = if secs > 0.0 { (n as f64 / secs * 10.0).round() / 10.0 } else { 0.0 };
        // 补上时长/字节/实际帧率，列表页要靠它显示真实数值（锁已释放，这里是纯 I/O）
        write_meta(
            &path,
            json!({
                "bytes": bytes,
                "ms": (secs * 1000.0) as i64,
                "fps": fps,
                "frames": n,
            }),
        );
        crate::log::info(&format!("rec_stop {path} {n}帧 {secs}s {bytes}B"));
        Ok(json!({
            "ok": bytes > 0,
            "path": path,
            "bytes": bytes,
            "seconds": secs,
            "frames": n,
            "fps": fps,
        }))
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use serde_json::Value;
    pub fn start_with_rect(
        _app: &tauri::AppHandle,
        _audio: bool,
        _rect: Option<(f64, f64, f64, f64)>,
        _fps: u32,
    ) -> Result<Value, String> {
        Err("录屏只支持 Windows".into())
    }
    pub fn start_with(_app: &tauri::AppHandle, _audio: bool) -> Result<Value, String> {
        Err("录屏只支持 Windows".into())
    }
    pub fn probe(_app: &tauri::AppHandle, _secs: u64) -> Result<Value, String> {
        Err("录屏只支持 Windows".into())
    }
    pub fn status() -> Value {
        serde_json::json!({ "ok": true, "running": false })
    }
    pub fn is_paused() -> bool {
        false
    }
    pub fn pause_toggle() -> Value {
        serde_json::json!({ "ok": false, "error": "录屏只支持 Windows" })
    }
    pub fn stop() -> Result<Value, String> {
        Err("当前没有在录制".into())
    }
    pub fn active_path() -> Option<String> {
        None
    }
}

#[allow(unused_imports)]
pub use imp::{
    active_path, is_paused, pause_toggle, probe, start_with, start_with_rect, status, stop,
};
