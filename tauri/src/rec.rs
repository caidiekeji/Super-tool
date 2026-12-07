//! 录屏：Windows Graphics Capture 抓帧 → Media Foundation 硬件编 H.264 → 直接写 mp4。
//! 全屏（主屏）这一版已通；区域录制要按矩形裁纹理，留到下一版。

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

    struct Flags {
        w: u32,
        h: u32,
        audio: bool,
        path: String,
        stop: Arc<AtomicBool>,
        frames: Arc<AtomicU64>,
        done: Arc<AtomicBool>,
    }

    struct Probe {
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
                VideoSettingsBuilder::new(f.w, f.h),
                AudioSettingsBuilder::default().disabled(!f.audio),
                ContainerSettingsBuilder::default(),
                f.path.as_str(),
            )?;
            Ok(Self {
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
            self.frames.fetch_add(1, Ordering::Relaxed);
            if let Some(enc) = self.enc.as_mut() {
                enc.send_frame(frame)?;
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
        pub started_at: i64,
        pub stop: Arc<AtomicBool>,
        pub frames: Arc<AtomicU64>,
        pub done: Arc<AtomicBool>,
    }

    static SESSION: Mutex<Option<Session>> = Mutex::new(None);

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

    /// 开始录制主屏。返回 null 表示已有会话在跑。
    pub fn start_with(app: &tauri::AppHandle, audio: bool) -> Result<Value, String> {
        {
            let guard = SESSION.lock().map_err(|e| e.to_string())?;
            if guard.is_some() {
                return Err("已经在录制中".into());
            }
        }
        let (w, h) = crate::capture::screens_info(app)
            .first()
            .map(|s| (s.width, s.height))
            .ok_or_else(|| "枚举不到屏幕".to_string())?;
        let monitor = Monitor::primary().map_err(|e| format!("拿不到主屏：{e}"))?;
        let path = crate::paths::records_dir()
            .join(format!("DeskFlow-{}.mp4", crate::store::shot_id()));
        let path_str = path.to_string_lossy().to_string();

        let stop = Arc::new(AtomicBool::new(false));
        let frames = Arc::new(AtomicU64::new(0));
        let done = Arc::new(AtomicBool::new(false));
        let cfg = Flags {
            w,
            h,
            audio,
            path: path_str.clone(),
            stop: Arc::clone(&stop),
            frames: Arc::clone(&frames),
            done: Arc::clone(&done),
        };
        crate::log::info(&format!("rec_start {w}x{h} audio={audio} -> {path_str}"));
        std::thread::spawn(move || encode_thread(cfg, monitor));

        let mut guard = SESSION.lock().map_err(|e| e.to_string())?;
        let started_at = crate::paths::now_ms();
        *guard = Some(Session {
            path: path_str.clone(),
            started: Instant::now(),
            started_at,
            stop,
            frames,
            done,
        });
        Ok(json!({ "ok": true, "path": path_str, "width": w, "height": h, "startedAt": started_at }))
    }

    pub fn start(app: &tauri::AppHandle) -> Result<Value, String> {
        start_with(app, false)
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
    pub fn start(_app: &tauri::AppHandle) -> Result<Value, String> {
        Err("录屏只支持 Windows".into())
    }
    pub fn start(app: &tauri::AppHandle) -> Result<Value, String> {
        start_with(app, false)
    }

    /// 探针：录制固定秒数后自动停止，复用正式链路
    pub fn probe(app: &tauri::AppHandle, secs: u64) -> Result<Value, String> {
        start_with(app, false)?;
        std::thread::sleep(std::time::Duration::from_secs(secs));
        stop()
    }

    pub fn status() -> Value {
        serde_json::json!({ "ok": true, "running": false })
    }
    pub fn is_paused() -> bool {
        PAUSED.load(Ordering::Relaxed)
    }

    pub fn pause_toggle() -> Value {
        serde_json::json!({ "ok": false, "error": "录屏只支持 Windows" })
    }
    pub fn is_paused() -> bool {
        false
    }
    pub fn probe(_app: &tauri::AppHandle, _secs: u64) -> Result<Value, String> {
        Err("录屏只支持 Windows".into())
    }
    pub fn start_with(_app: &tauri::AppHandle, _audio: bool) -> Result<Value, String> {
        Err("录屏只支持 Windows".into())
    }
    pub fn stop() -> Result<Value, String> {
        PAUSED.store(false, Ordering::Relaxed);
        Err("当前没有在录制".into())
    }
}

#[allow(unused_imports)]
pub use imp::{is_paused, pause_toggle, probe, start, start_with, status, stop};
