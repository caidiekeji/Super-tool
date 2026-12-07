//! 系统自带 Media Foundation 转码：没有 ffmpeg 时压视频的兜底路径。
//!
//! 为什么走 WinRT `MediaTranscoder` 而不是手搓 MF SinkWriter：
//! 解码、缩放、编码、混流、封装全由系统组件负责，我们只给「质量档 + 目标文件」。
//! 手搓要自己协商媒体类型、拼 AAC 的 AudioSpecificConfig、对齐时间戳，
//! 出错面大一个量级，而这条链路在开发机上（Linux）无法实跑，只能靠 Windows 实机验证。
//!
//! 已知边界：系统只提供固定几档画质（1080p/720p/480p），给不了任意 CRF；
//! 输入格式取决于系统已装的解码器，WebM/VP9 默认不行（要装「Web 媒体扩展」）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows::core::{Interface, HSTRING};
use windows::Media::MediaProperties::{MediaEncodingProfile, VideoEncodingQuality};
use windows::Media::Transcoding::MediaTranscoder;
use windows::Storage::StorageFile;
use windows_future::IAsyncInfo;

pub const BACKEND: &str = "mediacomponent";

/// 档位 → 系统编码质量。`custom` 按用户给的高度就近落档。
pub fn quality_for(preset: &str, max_height: u32) -> VideoEncodingQuality {
    match preset {
        "high" => VideoEncodingQuality::HD1080p,
        "std" => VideoEncodingQuality::HD720p,
        "small" => VideoEncodingQuality::Wvga,
        _ => {
            if max_height == 0 || max_height >= 1080 {
                VideoEncodingQuality::HD1080p
            } else if max_height >= 720 {
                VideoEncodingQuality::HD720p
            } else {
                VideoEncodingQuality::Wvga
            }
        }
    }
}

/// 该档位对应的目标分辨率（系统档位固定，不能任意指定）
pub fn target_size(q: VideoEncodingQuality) -> (u32, u32) {
    match q.0 {
        1 => (1920, 1080),
        2 => (1280, 720),
        3 => (800, 480),
        6 => (640, 480),
        7 => (320, 240),
        8 => (3840, 2160),
        _ => (1920, 1080),
    }
}

pub fn quality_label(q: VideoEncodingQuality) -> &'static str {
    match q.0 {
        1 => "1080p",
        2 => "720p",
        3 => "480p",
        6 => "480p",
        7 => "240p",
        8 => "2160p",
        _ => "自动",
    }
}

/// 等一个 WinRT 异步对象结束。取消统一返回 `__cancelled__`，让上层与真实错误分开。
fn wait(info: &IAsyncInfo) -> Result<(), String> {
    loop {
        match info.Status() {
            Ok(s) if s.0 == 1 => return Ok(()),
            Ok(s) if s.0 == 2 => return Err("__cancelled__".to_string()),
            Ok(s) if s.0 == 3 => {
                let code = info.ErrorCode().map(|h| h.0).unwrap_or(0);
                return Err(format!("系统转码器报错（HRESULT 0x{code:08X}）"));
            }
            Ok(_) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(format!("查询转码状态失败：{e}")),
        }
    }
}

/// 转码一个文件。成功返回产出字节数。
pub fn transcode(
    src: &str,
    dst: &str,
    q: VideoEncodingQuality,
    cancel: &AtomicBool,
    est_bytes: u64,
    mut on_progress: impl FnMut(f64),
) -> Result<u64, String> {
    unsafe {
        // WinRT 异步要求线程已初始化；RPC_E_CHANGED_MODE 表示已被别的单元模式初始化过，可直接用
        let _ = windows::Win32::System::WinRT::RoInitialize(
            windows::Win32::System::WinRT::RO_INIT_MULTITHREADED,
        );
    }

    // GetFileFromPathAsync 只接受已存在的路径，目标文件必须先建出来
    std::fs::File::create(dst).map_err(|e| format!("无法创建目标文件：{e}"))?;

    let src_op = StorageFile::GetFileFromPathAsync(&HSTRING::from(src))
        .map_err(|e| format!("打开源文件失败：{e}"))?;
    let src_info: IAsyncInfo = src_op.cast().map_err(|e| format!("源文件句柄异常：{e}"))?;
    wait(&src_info)?;
    let s = src_op
        .GetResults()
        .map_err(|e| format!("读取源文件失败：{e}"))?;

    let dst_op = StorageFile::GetFileFromPathAsync(&HSTRING::from(dst))
        .map_err(|e| format!("打开目标文件失败：{e}"))?;
    let dst_info: IAsyncInfo = dst_op.cast().map_err(|e| format!("目标文件句柄异常：{e}"))?;
    wait(&dst_info)?;
    let d = dst_op
        .GetResults()
        .map_err(|e| format!("读取目标文件失败：{e}"))?;

    let profile = MediaEncodingProfile::CreateMp4(q).map_err(|e| format!("准备编码参数失败：{e}"))?;
    let transcoder = MediaTranscoder::new().map_err(|e| format!("系统转码器不可用：{e}"))?;

    let prep_op = transcoder
        .PrepareFileTranscodeAsync(&s, &d, &profile)
        .map_err(|e| format!("准备转码失败：{e}"))?;
    let prep_info: IAsyncInfo = prep_op.cast().map_err(|e| format!("转码准备句柄异常：{e}"))?;
    wait(&prep_info)?;
    let prep = prep_op
        .GetResults()
        .map_err(|e| format!("准备转码失败：{e}"))?;

    if !prep.CanTranscode().unwrap_or(false) {
        let why = prep
            .FailureReason()
            .map(|r| format!("{:?}", r.0))
            .unwrap_or_else(|_| "未知原因".to_string());
        return Err(format!(
            "系统解码器处理不了这个文件（原因码 {why}）。WebM/VP9 需要系统装对应解码器（可装「Web 媒体扩展」），或者换成 MP4 源。"
        ));
    }

    let op = prep.TranscodeAsync().map_err(|e| format!("启动转码失败：{e}"))?;
    let info: IAsyncInfo = op.cast().map_err(|e| format!("转码句柄异常：{e}"))?;
    let t0 = Instant::now();
    let mut last_pct = -1.0_f64;
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = info.Cancel();
            return Err("__cancelled__".to_string());
        }
        match info.Status() {
            Ok(s) if s.0 == 1 => break,
            Ok(s) if s.0 == 2 => return Err("__cancelled__".to_string()),
            Ok(s) if s.0 == 3 => {
                let code = info.ErrorCode().map(|h| h.0).unwrap_or(0);
                return Err(format!("转码失败：系统编码器报错（HRESULT 0x{code:08X}）"));
            }
            Ok(_) => {}
            Err(e) => return Err(format!("查询转码状态失败：{e}")),
        }
        let sz = std::fs::metadata(dst).map(|m| m.len()).unwrap_or(0);
        // 系统不给逐帧回调，只能按「已写入字节 / 预估产出」推，封顶 95% 把 5% 留给收尾
        let pct = if est_bytes > 0 {
            (sz as f64 / est_bytes as f64 * 100.0).min(95.0)
        } else {
            0.0
        };
        if (pct - last_pct).abs() >= 0.5 {
            last_pct = pct;
            on_progress(pct);
        }
        // 防止卡死：一小时还没完就中止，用户也能手动取消
        if t0.elapsed().as_secs() > 3600 {
            let _ = info.Cancel();
            return Err("转码超过 1 小时仍未完成，已中止".to_string());
        }
        std::thread::sleep(Duration::from_millis(250));
    }

    op.GetResults().map_err(|e| format!("转码收尾失败：{e}"))?;
    let out = std::fs::metadata(dst).map(|m| m.len()).unwrap_or(0);
    if out == 0 {
        return Err("转码结束但没有产出文件".to_string());
    }
    Ok(out)
}
