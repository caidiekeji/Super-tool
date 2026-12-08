//! 路径约定：全部落在 %APPDATA%\DeskFlow-Next 下。
//! 刻意不与 Electron 版共用 %APPDATA%\DeskFlow：两边 store 语义不同，同名文件会互相覆盖。

use std::path::PathBuf;

fn ensure(p: PathBuf) -> PathBuf {
    let _ = std::fs::create_dir_all(&p);
    p
}

pub fn data_dir() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    ensure(base.join("DeskFlow-Next"))
}

pub fn shots_dir() -> PathBuf {
    ensure(data_dir().join("shots"))
}

pub fn clips_dir() -> PathBuf {
    ensure(data_dir().join("clips"))
}

pub fn records_dir() -> PathBuf {
    ensure(data_dir().join("records"))
}

pub fn tmp_dir() -> PathBuf {
    ensure(data_dir().join("tmp"))
}

pub fn pictures_dir() -> PathBuf {
    let base = std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    ensure(base.join("Pictures").join("DeskFlow"))
}

/// 毫秒时间戳（本地展示用得到，存库统一 UTC ms）
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `path` 是否真的落在 `root` 之内。
/// 用 canonicalize 比，这样 `..`、符号链接、大小写差异都骗不过去。
/// 删除类命令必须过这一关：前端传错一个路径就可能是删用户的文件。
pub fn inside(root: &std::path::Path, path: &std::path::Path) -> bool {
    let r = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    match path.canonicalize() {
        Ok(p) => p.starts_with(&r),
        Err(_) => false,
    }
}
