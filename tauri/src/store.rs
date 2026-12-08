//! 本地数据层：配置 / 剪贴板历史 / 截图索引，单 JSON 文件持久化。
//! 与 Electron 版 store.js 的关键契约保持一致：剪贴板按内容哈希去重、截图按 id 唯一。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::paths;

pub fn default_config() -> serde_json::Value {
    serde_json::json!({
        "rootDir": "",
        "rules": [],
        "mode": "move",
        "theme": "dark",
        // 与托盘菜单文案保持一致（早先这里是 Alt+A，菜单却写 Ctrl+Alt+A，用户按了没反应）
        "hotkey": "Ctrl+Alt+A",
        "hotkeys": { "capture": "Ctrl+Alt+A", "pin": "Ctrl+Alt+W", "stopRec": "Ctrl+Alt+R" },
        "clipWatch": true,
        "clipRetentionDays": 7,
        "checkUpdates": false,
        "onboarded": false,
        "shotAfterAction": "done",
        "closeToTray": true,
        "recFps": 30,
        "recMic": false,
        "recSysAudio": false,
        "recFollow": false,
        "recCursorHi": true,
        "recCursorStyle": "ring",
        "boards": [],
        "lastCategoryId": null,
    })
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Clip {
    pub id: u64,
    pub kind: String, // text | image
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub bytes: u64,
    pub at: i64,
    pub hash: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Shot {
    pub id: String,
    pub path: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub at: i64,
    /// 编辑器图层（JSON 字符串，原样回传给前端）
    #[serde(default)]
    pub layers: String,
    #[serde(default)]
    pub ocr_text: String,
    #[serde(default = "default_ocr_status")]
    pub ocr_status: String,
    /// 是否进搜索索引
    #[serde(default)]
    pub indexed: bool,
}

fn default_ocr_status() -> String {
    "none".into()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Db {
    /// 原版 config 是自由对象（rules / rootDir / 各种开关都塞在里面），
    /// 用 JSON 存才能承接前端 setConfig(patch) 的增量语义。
    #[serde(default)]
    pub config: serde_json::Value,
    #[serde(default)]
    pub clips: Vec<Clip>,
    #[serde(default)]
    pub shots: Vec<Shot>,
    #[serde(default)]
    pub next_clip: u64,
    #[serde(default)]
    pub files: Vec<serde_json::Value>,
    #[serde(default)]
    pub categories: Vec<serde_json::Value>,
    #[serde(default)]
    pub members: Vec<serde_json::Value>,
    #[serde(default)]
    pub batches: Vec<serde_json::Value>,
    #[serde(default)]
    pub operations: Vec<serde_json::Value>,
    #[serde(default)]
    pub recordings: Vec<serde_json::Value>,
    #[serde(default)]
    pub reminders: Vec<serde_json::Value>,
    #[serde(default)]
    pub boards: Vec<serde_json::Value>,
    #[serde(default)]
    pub seq: serde_json::Value,
}

impl Default for Db {
    fn default() -> Self {
        Self {
            config: default_config(),
            clips: Vec::new(),
            shots: Vec::new(),
            next_clip: 1,
            files: Vec::new(),
            categories: Vec::new(),
            members: Vec::new(),
            batches: Vec::new(),
            operations: Vec::new(),
            recordings: Vec::new(),
            reminders: Vec::new(),
            boards: Vec::new(),
            seq: serde_json::json!({ "category": 0, "board": 0, "reminder": 0, "operation": 0 }),
        }
    }
}

pub struct Store {
    pub path: PathBuf,
    pub db: Db,
}

const CLIPS_MAX: usize = 400;
const SHOTS_MAX: usize = 500;

impl Store {
    pub fn load() -> Self {
        let path = paths::data_dir().join("db.json");
        let db = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Db>(&s).ok())
            .unwrap_or_default();
        Self { path, db }
    }

    pub fn save(&self) {
        if let Ok(s) = serde_json::to_string(&self.db) {
            let tmp = self.path.with_extension("json.tmp");
            if std::fs::write(&tmp, s).is_ok() {
                let _ = std::fs::rename(&tmp, &self.path);
            }
        }
    }

    pub fn config(&self) -> serde_json::Value {
        self.db.config.clone()
    }

    /// 增量合并：前端只传变化的键（setConfig({ rootDir }) / setConfig({ rules })）
    pub fn patch_config(&mut self, patch: &serde_json::Value) {
        let obj = self.db.config.as_object_mut();
        if let (Some(dst), Some(src)) = (obj, patch.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        self.save();
    }

    /// 返回 true 表示是新的内容（需要广播刷新）
    pub fn push_clip(&mut self, mut clip: Clip) -> bool {
        if self.db.clips.iter().any(|c| c.hash == clip.hash) {
            return false;
        }
        clip.id = self.db.next_clip;
        self.db.next_clip += 1;
        self.db.clips.insert(0, clip);
        if self.db.clips.len() > CLIPS_MAX {
            let dropped: Vec<Clip> = self.db.clips.split_off(CLIPS_MAX);
            for d in dropped {
                if d.kind == "image" && !d.file.is_empty() {
                    let _ = std::fs::remove_file(&d.file);
                }
            }
        }
        self.prune_clips();
        self.save();
        true
    }

    fn prune_clips(&mut self) {
        let days = cfg_u32(&self.db.config, "clipRetentionDays", 7) as i64;
        if days <= 0 {
            return;
        }
        let cutoff = paths::now_ms() - days * 24 * 3600 * 1000;
        let dead: Vec<Clip> = self.db.clips.iter().filter(|c| c.at < cutoff).cloned().collect();
        if dead.is_empty() {
            return;
        }
        self.db.clips.retain(|c| c.at >= cutoff);
        for d in dead {
            if d.kind == "image" && !d.file.is_empty() {
                let _ = std::fs::remove_file(&d.file);
            }
        }
    }

    pub fn clips(&self, query: &str, limit: usize) -> Vec<Clip> {
        let q = query.trim().to_lowercase();
        let mut out: Vec<Clip> = self
            .db
            .clips
            .iter()
            .filter(|c| {
                if q.is_empty() {
                    return true;
                }
                if c.kind == "text" {
                    return c.text.to_lowercase().contains(&q);
                }
                c.file.to_lowercase().contains(&q)
            })
            .cloned()
            .collect();
        out.truncate(limit.max(1));
        out
    }

    pub fn clip_by_id(&self, id: u64) -> Option<Clip> {
        self.db.clips.iter().find(|c| c.id == id).cloned()
    }

    pub fn remove_clips(&mut self, ids: &[u64]) {
        let (dead, keep): (Vec<Clip>, Vec<Clip>) = self.db.clips.iter().cloned().partition(|c| ids.contains(&c.id));
        self.db.clips = keep;
        for d in dead {
            if d.kind == "image" && !d.file.is_empty() {
                let _ = std::fs::remove_file(&d.file);
            }
        }
        self.save();
    }

    pub fn clear_clips(&mut self) -> usize {
        let n = self.db.clips.len();
        for c in self.db.clips.drain(..) {
            if c.kind == "image" && !c.file.is_empty() {
                let _ = std::fs::remove_file(&c.file);
            }
        }
        self.save();
        n
    }

    pub fn add_shot(&mut self, shot: Shot) {
        self.db.shots.insert(0, shot);
        if self.db.shots.len() > SHOTS_MAX {
            let dropped: Vec<Shot> = self.db.shots.split_off(SHOTS_MAX);
            for d in dropped {
                let _ = std::fs::remove_file(&d.path);
            }
        }
        self.save();
    }

    pub fn shots(&self, query: &str, limit: usize) -> Vec<Shot> {
        let q = query.trim().to_lowercase();
        let mut out: Vec<Shot> = self
            .db
            .shots
            .iter()
            .filter(|s| q.is_empty() || s.name.to_lowercase().contains(&q) || s.path.to_lowercase().contains(&q))
            .cloned()
            .collect();
        out.truncate(limit.max(1));
        out
    }

    pub fn remove_shots(&mut self, ids: &[String]) -> usize {
        let (dead, keep): (Vec<Shot>, Vec<Shot>) = self.db.shots.iter().cloned().partition(|s| ids.contains(&s.id));
        let n = dead.len();
        self.db.shots = keep;
        for d in dead {
            let _ = std::fs::remove_file(&d.path);
        }
        self.save();
        n
    }
}

pub fn shot_id() -> String {
    let t = paths::now_ms();
    format!("S{:X}{:03}", t, (t % 997) as u32)
}

pub fn exists(p: &str) -> bool {
    !p.is_empty() && Path::new(p).exists()
}

/* ---------------- 自由配置读取助手 ---------------- */

pub fn cfg_bool(c: &serde_json::Value, key: &str, d: bool) -> bool {
    c.get(key).and_then(|v| v.as_bool()).unwrap_or(d)
}

pub fn cfg_str(c: &serde_json::Value, key: &str, d: &str) -> String {
    c.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| d.to_string())
}

pub fn cfg_u32(c: &serde_json::Value, key: &str, d: u32) -> u32 {
    c.get(key)
        .and_then(|v| v.as_u64())
        .map(|n| n as u32)
        .unwrap_or(d)
}

/// 自增序号（分类 / 看板 / 提醒 / 操作行共用）
pub fn seq_next(store: &mut Store, key: &str) -> u64 {
    let cur = store.db.seq.get(key).and_then(|v| v.as_u64()).unwrap_or(0) + 1;
    if let Some(o) = store.db.seq.as_object_mut() {
        o.insert(key.to_string(), serde_json::json!(cur));
    }
    cur
}
