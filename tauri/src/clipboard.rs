//! 剪贴板监听：文字与图片都记，按内容哈希去重。
//! 轮询而不是钩子：钩子需要常驻消息循环 + 单独线程窗口，收益不明显，轮询 700ms 足够。

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter};

use crate::store::{Clip, Store};
use crate::{paths, store};

fn hash_text(s: &str) -> String {
    let mut h = DefaultHasher::new();
    s.hash(&mut h);
    format!("t{:x}", h.finish())
}

fn hash_bytes(b: &[u8]) -> String {
    let mut h = DefaultHasher::new();
    b.hash(&mut h);
    format!("i{:x}", h.finish())
}

pub fn start(app: AppHandle, state: Arc<Mutex<Store>>) {
    std::thread::spawn(move || {
        let mut cb = arboard::Clipboard::new().ok();
        let mut last = String::new();
        let mut tick: u64 = 0;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(700));
            tick += 1;
            let watching = state
                .lock()
                .map(|s| crate::store::cfg_bool(&s.db.config, "clipWatch", true))
                .unwrap_or(false);
            if !watching {
                continue;
            }
            if cb.is_none() {
                cb = arboard::Clipboard::new().ok();
                if cb.is_none() {
                    continue;
                }
            }
            let Some(clip) = cb.as_mut() else { continue };

            if let Ok(text) = clip.get_text() {
                if !text.trim().is_empty() {
                    let h = hash_text(&text);
                    if h != last {
                        last = h.clone();
                        let item = Clip {
                            id: 0,
                            kind: "text".into(),
                            text: text.chars().take(20000).collect(),
                            file: String::new(),
                            width: 0,
                            height: 0,
                            bytes: text.len() as u64,
                            at: paths::now_ms(),
                            hash: h,
                        };
                        if let Ok(mut st) = state.lock() {
                            if st.push_clip(item) {
                                let _ = app.emit("clip:changed", ());
                            }
                        }
                    }
                    continue;
                }
            }

            // 文字为空时才去解码图片：get_image 会整幅拷贝，别每轮都做
            if tick % 2 != 0 {
                continue;
            }
            let Ok(img) = clip.get_image() else { continue };
            let bytes = img.bytes.to_vec();
            if bytes.is_empty() {
                continue;
            }
            let h = hash_bytes(&bytes);
            if h == last {
                continue;
            }
            last = h.clone();
            let file = paths::clips_dir().join(format!("{h}.png"));
            let w = img.width as u32;
            let hgt = img.height as u32;
            let saved = image::RgbaImage::from_raw(w, hgt, bytes.clone())
                .map(|img| img.save(&file).is_ok())
                .unwrap_or(false);
            let item = Clip {
                id: 0,
                kind: "image".into(),
                text: String::new(),
                file: if saved { file.to_string_lossy().to_string() } else { String::new() },
                width: w,
                height: hgt,
                bytes: bytes.len() as u64,
                at: paths::now_ms(),
                hash: h,
            };
            if let Ok(mut st) = state.lock() {
                if st.push_clip(item) {
                    let _ = app.emit("clip:changed", ());
                }
            }
        }
    });
}

/// 把一条记录写回系统剪贴板
pub fn restore(clip: &Clip) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    if clip.kind == "image" {
        if !store::exists(&clip.file) {
            return Err("图片文件不在了".into());
        }
        let img = image::open(&clip.file).map_err(|e| e.to_string())?.to_rgba8();
        let (w, h) = (img.width() as usize, img.height() as usize);
        cb.set_image(arboard::ImageData {
            width: w,
            height: h,
            bytes: std::borrow::Cow::Owned(img.into_raw()),
        })
        .map_err(|e| e.to_string())
    } else {
        cb.set_text(clip.text.clone()).map_err(|e| e.to_string())
    }
}

/// 把图片文件写进系统剪贴板（截图后「截完就能粘」）
pub fn copy_image(path: &str) -> Result<(), String> {
    let img = image::open(path).map_err(|e| format!("读取图片失败：{e}"))?;
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("打开剪贴板失败：{e}"))?;
    cb.set_image(arboard::ImageData {
        width: w as usize,
        height: h as usize,
        bytes: std::borrow::Cow::Owned(rgba.into_raw()),
    })
    .map_err(|e| format!("写入剪贴板失败：{e}"))
}
