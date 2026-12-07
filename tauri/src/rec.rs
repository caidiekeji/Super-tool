//! 录屏探针：Windows Graphics Capture 抓帧 → Media Foundation 编 H.264 → 直接落 mp4。
//! 这一版只验证「能不能出片、出多少帧」，竖切一条最小链路；正式录制还要接区域裁剪、暂停、音频。

use serde_json::Value;

#[cfg(target_os = "windows")]
mod imp {
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    static FRAMES: AtomicU64 = AtomicU64::new(0);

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

    struct Probe {
        enc: Option<VideoEncoder>,
        start: Instant,
        limit: Duration,
        frames: u64,
    }

    impl GraphicsCaptureApiHandler for Probe {
        type Flags = (u32, u32, String, u64);
        type Error = Box<dyn std::error::Error + Send + Sync>;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            let (w, h, path, secs) = ctx.flags;
            let enc = VideoEncoder::new(
                VideoSettingsBuilder::new(w, h),
                AudioSettingsBuilder::default().disabled(true),
                ContainerSettingsBuilder::default(),
                path.as_str(),
            )?;
            Ok(Self {
                enc: Some(enc),
                start: Instant::now(),
                limit: Duration::from_secs(secs),
                frames: 0,
            })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame,
            control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            self.frames += 1;
            FRAMES.fetch_add(1, Ordering::Relaxed);
            if let Some(enc) = self.enc.as_mut() {
                enc.send_frame(frame)?;
            }
            if self.start.elapsed() >= self.limit {
                if let Some(enc) = self.enc.take() {
                    enc.finish()?;
                }
                control.stop();
            }
            Ok(())
        }
    }

    pub fn probe(app: &tauri::AppHandle, secs: u64) -> Result<Value, String> {
        let monitor = Monitor::primary().map_err(|e| format!("拿不到主屏：{e}"))?;
        let (w, h) = crate::capture::screens_info(app)
            .first()
            .map(|s| (s.width, s.height))
            .ok_or_else(|| "枚举不到屏幕".to_string())?;
        let path = crate::paths::tmp_dir().join(format!("rec-probe-{}.mp4", crate::paths::now_ms()));
        let path_str = path.to_string_lossy().to_string();

        let settings = Settings::new(
            monitor,
            CursorCaptureSettings::Default,
            DrawBorderSettings::Default,
            SecondaryWindowSettings::Default,
            MinimumUpdateIntervalSettings::Default,
            DirtyRegionSettings::Default,
            ColorFormat::Rgba8,
            (w, h, path_str.clone(), secs),
        );

        FRAMES.store(0, Ordering::Relaxed);
        let t0 = Instant::now();
        Probe::start(settings).map_err(|e| format!("采集启动失败：{e:?}"))?;
        let elapsed = t0.elapsed().as_secs_f64().max(0.001);

        let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let frames = FRAMES.load(Ordering::Relaxed);
        let fps = (frames as f64 / elapsed * 10.0).round() / 10.0;
        Ok(json!({
            "ok": bytes > 0,
            "path": path_str,
            "bytes": bytes,
            "seconds": (elapsed * 10.0).round() / 10.0,
            "width": w,
            "height": h,
            "fps": fps,
            "frames": frames,
            "error": if bytes > 0 { Value::Null } else { json!("文件为空，编码器没写出帧") },
        }))
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use serde_json::Value;
    pub fn probe(_app: &tauri::AppHandle, _secs: u64) -> Result<Value, String> {
        Err("录屏探针只支持 Windows".into())
    }
}

pub use imp::probe;
