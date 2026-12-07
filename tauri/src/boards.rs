//! 桌面格子：只做入口，不移动/复制任何文件。
//! 两类格子：dir（绑定真实目录，实时读）/ pin（手动收进来的零散引用）。
//! 数据存在 config.boards 里，字段与 Electron 版 boards.js 一致。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const MAX_ENTRIES: usize = 300;
const SKIP: &[&str] = &["desktop.ini", "thumbs.db", ".ds_store"];

fn cfg_boards(store: &crate::store::Store) -> Vec<Value> {
    store
        .db
        .config
        .get("boards")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

fn save_boards(store: &mut crate::store::Store, list: Vec<Value>) {
    store.patch_config(&json!({ "boards": list }));
}

fn stat_entry(p: &Path) -> (bool, u64, i64, bool) {
    match std::fs::metadata(p) {
        Ok(md) => (
            md.is_dir(),
            if md.is_dir() { 0 } else { md.len() },
            md.modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0),
            false,
        ),
        Err(_) => (false, 0, 0, true),
    }
}

fn read_dir(dir: &str) -> Value {
    let mut entries = Vec::new();
    let rd = match std::fs::read_dir(dir) {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "ok": false,
                "error": if e.kind() == std::io::ErrorKind::NotFound { "目录不存在或已移动".to_string() } else { e.to_string() },
                "entries": [],
            })
        }
    };
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || SKIP.contains(&name.to_lowercase().as_str()) {
            continue;
        }
        let p = PathBuf::from(dir).join(&name);
        let (is_dir, size, mtime, missing) = stat_entry(&p);
        entries.push(json!({
            "path": p.to_string_lossy(),
            "name": name,
            "isDir": is_dir,
            "size": size,
            "mtime": mtime,
            "missing": missing,
        }));
        if entries.len() >= MAX_ENTRIES {
            break;
        }
    }
    entries.sort_by(|a, b| {
        let ad = a.get("isDir").and_then(|v| v.as_bool()).unwrap_or(false);
        let bd = b.get("isDir").and_then(|v| v.as_bool()).unwrap_or(false);
        bd.cmp(&ad).then_with(|| {
            a.get("name").and_then(|v| v.as_str()).unwrap_or("").cmp(b.get("name").and_then(|v| v.as_str()).unwrap_or(""))
        })
    });
    json!({ "ok": true, "entries": entries })
}

pub fn list(store: &crate::store::Store) -> Value {
    json!({ "ok": true, "boards": cfg_boards(store) })
}

pub fn entries(store: &crate::store::Store, id: &str) -> Value {
    let boards = cfg_boards(store);
    let board = match boards.iter().find(|b| b.get("id").and_then(|v| v.as_str()) == Some(id)) {
        Some(b) => b,
        None => return json!({ "ok": false, "error": "格子不存在", "entries": [] }),
    };
    if board.get("kind").and_then(|v| v.as_str()) != Some("pin") {
        let dir = board.get("path").and_then(|v| v.as_str()).unwrap_or("");
        return read_dir(dir);
    }
    let items: Vec<Value> = board.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let list: Vec<Value> = items
        .iter()
        .filter_map(|v| v.as_str())
        .map(|p| {
            let (is_dir, size, mtime, missing) = stat_entry(Path::new(p));
            json!({
                "path": p,
                "name": Path::new(p).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| p.to_string()),
                "isDir": is_dir,
                "size": size,
                "mtime": mtime,
                "missing": missing,
            })
        })
        .collect();
    json!({ "ok": true, "entries": list })
}

pub fn create(store: &mut crate::store::Store, p: &Value) -> Value {
    let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let kind = p.get("kind").and_then(|v| v.as_str()).unwrap_or("dir");
    let dir = p.get("dir").and_then(|v| v.as_str()).unwrap_or("");
    if kind != "pin" && dir.is_empty() {
        return json!({ "ok": false, "error": "目录格子需要一个目录" });
    }
    if kind != "pin" && !Path::new(dir).is_dir() {
        return json!({ "ok": false, "error": "这个目录不可用" });
    }
    let id = format!("B{:X}", crate::paths::now_ms());
    let fallback = Path::new(dir).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "新格子".into());
    let board = json!({
        "id": id,
        "name": if name.is_empty() { fallback } else { name },
        "kind": if kind == "pin" { "pin" } else { "dir" },
        "path": if kind == "pin" { "" } else { dir },
        "items": [],
    });
    let mut list = cfg_boards(store);
    list.push(board.clone());
    save_boards(store, list);
    json!({ "ok": true, "board": board })
}

pub fn update(store: &mut crate::store::Store, p: &Value) -> Value {
    let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let mut list = cfg_boards(store);
    let mut done = None;
    for b in list.iter_mut() {
        if b.get("id").and_then(|v| v.as_str()) != Some(id) {
            continue;
        }
        if let (Some(dst), Some(src)) = (b.as_object_mut(), p.as_object()) {
            for (k, v) in src {
                if k == "id" {
                    continue;
                }
                dst.insert(k.clone(), v.clone());
            }
        }
        done = Some(b.clone());
    }
    match done {
        Some(b) => {
            save_boards(store, list);
            json!({ "ok": true, "board": b })
        }
        None => json!({ "ok": false, "error": "格子不存在" }),
    }
}

pub fn remove(store: &mut crate::store::Store, id: &str) -> Value {
    let mut list = cfg_boards(store);
    let before = list.len();
    list.retain(|b| b.get("id").and_then(|v| v.as_str()) != Some(id));
    if list.len() == before {
        return json!({ "ok": false, "error": "格子不存在" });
    }
    save_boards(store, list);
    json!({ "ok": true })
}

pub fn reorder(store: &mut crate::store::Store, ids: &Value) -> Value {
    let order: Vec<String> = ids.as_array().cloned().unwrap_or_default().iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect();
    let mut list = cfg_boards(store);
    list.sort_by_key(|b| {
        let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
        order.iter().position(|x| x == id).unwrap_or(usize::MAX)
    });
    save_boards(store, list);
    json!({ "ok": true })
}

pub fn add_items(store: &mut crate::store::Store, p: &Value) -> Value {
    let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let paths: Vec<String> = p
        .get("paths")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v.as_str().map(|s| s.to_string()))
        .collect();
    let mut list = cfg_boards(store);
    let mut out = None;
    for b in list.iter_mut() {
        if b.get("id").and_then(|v| v.as_str()) != Some(id) {
            continue;
        }
        if b.get("kind").and_then(|v| v.as_str()) != Some("pin") {
            return json!({ "ok": false, "error": "目录格子会实时显示目录内容，要固定零散文件请新建收藏格子" });
        }
        let mut items: Vec<Value> = b.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let mut added = 0;
        for p in &paths {
            let exists = items.iter().any(|v| v.as_str() == Some(p.as_str()));
            if !exists && Path::new(p).exists() {
                items.push(json!(p));
                added += 1;
            }
        }
        b["items"] = Value::Array(items);
        out = Some((b.clone(), added));
    }
    match out {
        Some((b, added)) => {
            save_boards(store, list);
            json!({ "ok": true, "added": added, "board": b })
        }
        None => json!({ "ok": false, "error": "格子不存在" }),
    }
}

pub fn remove_item(store: &mut crate::store::Store, p: &Value) -> Value {
    let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let path = p.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let mut list = cfg_boards(store);
    let mut out = None;
    for b in list.iter_mut() {
        if b.get("id").and_then(|v| v.as_str()) != Some(id) {
            continue;
        }
        let items: Vec<Value> = b
            .get("items")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|v| v.as_str() != Some(path))
            .collect();
        b["items"] = Value::Array(items);
        out = Some(b.clone());
    }
    match out {
        Some(b) => {
            save_boards(store, list);
            json!({ "ok": true, "board": b })
        }
        None => json!({ "ok": false, "error": "格子不存在" }),
    }
}

pub fn desktop_dir() -> Option<PathBuf> {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok()?;
    let d = PathBuf::from(home).join("Desktop");
    if d.is_dir() { Some(d) } else { None }
}

/// 桌面格子：固定 id=desktop，绑定真实桌面目录
pub fn desktop(store: &mut crate::store::Store) -> Value {
    let dir = match desktop_dir() {
        Some(d) => d,
        None => return json!({ "ok": false, "error": "取不到桌面目录" }),
    };
    let mut list = cfg_boards(store);
    if let Some(b) = list.iter().find(|b| b.get("id").and_then(|v| v.as_str()) == Some("desktop")).cloned() {
        return json!({ "ok": true, "board": b, "existed": true });
    }
    let board = json!({
        "id": "desktop",
        "name": "桌面",
        "kind": "dir",
        "path": dir.to_string_lossy(),
        "items": [],
    });
    list.insert(0, board.clone());
    save_boards(store, list);
    json!({ "ok": true, "board": board, "existed": false })
}

/// 按扩展名把桌面零散文件自动分组到若干收藏格子（只建引用，不动文件）
pub fn auto_group(store: &mut crate::store::Store) -> Value {
    let dir = match desktop_dir() {
        Some(d) => d,
        None => return json!({ "ok": false, "error": "取不到桌面目录" }),
    };
    let scan = crate::organize::scan(&dir.to_string_lossy(), 0);
    let files = scan.get("files").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if files.is_empty() {
        return json!({ "ok": false, "error": "桌面上没有可整理的文件" });
    }
    let mut groups: std::collections::BTreeMap<String, Vec<Value>> = std::collections::BTreeMap::new();
    for f in files {
        let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let ext = crate::organize::ext_of(name);
        let bucket = match ext.as_str() {
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" => "图片",
            "doc" | "docx" | "pdf" | "txt" | "md" | "xls" | "xlsx" | "ppt" | "pptx" => "文档",
            "mp4" | "mov" | "mkv" | "avi" | "webm" => "视频",
            "zip" | "rar" | "7z" => "压缩包",
            "exe" | "msi" => "安装包",
            "lnk" | "url" => continue,
            _ => "其他",
        };
        groups.entry(bucket.to_string()).or_default().push(f.get("path").cloned().unwrap_or(Value::Null));
    }
    let mut list = cfg_boards(store);
    let mut made = Vec::new();
    for (name, paths) in groups {
        if list.iter().any(|b| b.get("name").and_then(|v| v.as_str()) == Some(name.as_str())) {
            continue;
        }
        let id = format!("B{:X}", crate::paths::now_ms() + made.len() as i64);
        let board = json!({ "id": id, "name": name, "kind": "pin", "path": "", "items": paths });
        list.push(board.clone());
        made.push(board);
    }
    save_boards(store, list);
    json!({ "ok": true, "boards": made, "total": made.len() })
}
