//! 本地数据层：配置 / 剪贴板历史 / 截图索引，单 JSON 文件持久化。
//! 与 Electron 版 store.js 的关键契约保持一致：剪贴板按内容哈希去重、截图按 id 唯一。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::paths;

#[derive(Serialize, Deserialize, Clone)]
pub struct Config {
    pub clip_watch: bool,
    pub retention_days: u32,
    #[serde(default = "default_shot_hotkey")]
    pub hotkey_shot: String,
    #[serde(default = "default_clip_hotkey")]
    pub hotkey_clip: String,
    #[serde(default)]
    pub rec_sys_audio: bool,
}

fn default_shot_hotkey() -> String {
    "Ctrl+Alt+A".into()
}
fn default_clip_hotkey() -> String {
    "Ctrl+Alt+V".into()
}

impl Default for Config {
    fn default() -> Self {
        Self {
            clip_watch: true,
            retention_days: 7,
            hotkey_shot: default_shot_hotkey(),
            hotkey_clip: default_clip_hotkey(),
            rec_sys_audio: false,
        }
    }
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
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Db {
    #[serde(default)]
    pub config: Config,
    #[serde(default)]
    pub clips: Vec<Clip>,
    #[serde(default)]
    pub shots: Vec<Shot>,
    #[serde(default)]
    pub next_clip: u64,
}

impl Default for Db {
    fn default() -> Self {
        Self {
            config: Config::default(),
            clips: Vec::new(),
            shots: Vec::new(),
            next_clip: 1,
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

    pub fn config(&self) -> Config {
        self.db.config.clone()
    }

    pub fn set_config(&mut self, cfg: Config) {
        self.db.config = cfg;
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
        let days = self.db.config.retention_days as i64;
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

    pub fn remove_shots(&mut self, ids: &[String]) {
        let (dead, keep): (Vec<Shot>, Vec<Shot>) = self.db.shots.iter().cloned().partition(|s| ids.contains(&s.id));
        self.db.shots = keep;
        for d in dead {
            let _ = std::fs::remove_file(&d.path);
        }
        self.save();
    }
}

pub fn shot_id() -> String {
    let t = paths::now_ms();
    format!("S{:X}{:03}", t, (t % 997) as u32)
}

pub fn exists(p: &str) -> bool {
    !p.is_empty() && Path::new(p).exists()
}
