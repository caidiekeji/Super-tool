//! 极简文件日志：只为了「出问题时不用来回问」。
//! 用相对启动时刻的时间戳（[+12.3s]），比 epoch 好读，也不引入 chrono。

use std::io::Write;
use std::sync::OnceLock;
use std::time::Instant;

static START: OnceLock<Instant> = OnceLock::new();

fn elapsed() -> f64 {
    START.get_or_init(Instant::now).elapsed().as_secs_f64()
}

fn log_path() -> std::path::PathBuf {
    crate::paths::data_dir().join("logs").join("app.log")
}

pub fn log(level: &str, msg: &str) {
    let path = log_path();
    if let Some(dir) = path.parent() {
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
    }
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 2 * 1024 * 1024 {
            let _ = std::fs::rename(&path, path.with_file_name("app.1.log"));
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[+{:07.3}s] {} {}", elapsed(), level, msg);
    }
}

pub fn info(msg: &str) {
    log("INFO", msg);
}

pub fn warn(msg: &str) {
    log("WARN", msg);
}

pub fn error(msg: &str) {
    log("ERR ", msg);
}

pub fn tail(n: usize) -> String {
    let Ok(text) = std::fs::read_to_string(log_path()) else {
        return "（还没有日志）".to_string();
    };
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join("\n")
}
