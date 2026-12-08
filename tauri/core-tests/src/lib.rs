//! 纯逻辑模块的可测试外壳。
//!
//! 这些模块（store / organize / paths / memo / boards）不依赖 tauri，
//! 通过 `#[path]` 直接把生产源码引用进来，测试跑的就是真实代码，不存在副本漂移。
//! 需要 tauri 运行时才能验证的部分（抓屏、窗口、asset 协议）不在这里，靠 ui-tests 与实机。

#[path = "../../src/paths.rs"]
pub mod paths;

#[path = "../../src/store.rs"]
pub mod store;

#[path = "../../src/organize.rs"]
pub mod organize;

#[path = "../../src/memo.rs"]
pub mod memo;

#[path = "../../src/scroll_stitch.rs"]
pub mod scroll_stitch;

#[path = "../../src/boards.rs"]
pub mod boards;

use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);

/// 每个测试独占一个临时目录，Store 直接按路径构造，不碰真实的 %APPDATA%。
pub fn tmp_store(tag: &str) -> store::Store {
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("deskflow-test-{tag}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("建临时目录");
    store::Store {
        path: dir.join("db.json"),
        db: store::Db::default(),
    }
}

pub fn tmp_dir(tag: &str) -> std::path::PathBuf {
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("deskflow-dir-{tag}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("建临时目录");
    dir
}
