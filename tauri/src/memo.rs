//! 备忘提醒：单次/到点提醒，落 db.reminders，后台线程每 20 秒扫一次。
//!
//! 契约与 Electron 版 `src/main/reminders.js` 保持一致（前端按这个契约写的）：
//!   条目 { id, text, dueAt, createdAt, done, doneAt, firedAt }
//!   list → { ok, items, pending }
//!   add  → { ok, item }
//! 旧的 `at` / `fired` 字段仍可读，避免升级后历史提醒丢时间。

use serde_json::{json, Value};

/// 到期时间；新数据写 dueAt，旧数据只有 at。
fn due_at(r: &Value) -> i64 {
    r.get("dueAt")
        .or_else(|| r.get("at"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
}

/// 是否已弹过窗（新数据写 firedAt 时间戳，旧数据是 fired 布尔）。
fn already_fired(r: &Value) -> bool {
    r.get("firedAt").and_then(|v| v.as_i64()).unwrap_or(0) > 0
        || r.get("fired").and_then(|v| v.as_bool()).unwrap_or(false)
}

pub fn list(store: &crate::store::Store) -> Value {
    let mut items: Vec<Value> = store.db.reminders.clone();
    // 未完成在前，其次按到期时间升序（与 reminders.js 的排序一致）
    items.sort_by(|a, b| {
        let da = a.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
        let db = b.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
        if da != db {
            return da.cmp(&db);
        }
        due_at(a).cmp(&due_at(b))
    });
    let pending = items
        .iter()
        .filter(|r| r.get("done").and_then(|v| v.as_bool()) != Some(true))
        .count();
    json!({ "ok": true, "items": items, "pending": pending })
}

pub fn add(store: &mut crate::store::Store, p: &Value) -> Value {
    let text = p.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if text.is_empty() {
        return json!({ "ok": false, "error": "先写点什么，再定时间" });
    }
    let at = due_at(p);
    if at <= 0 {
        return json!({ "ok": false, "error": "时间没选对" });
    }
    let id = crate::store::seq_next(store, "reminder");
    let row = json!({
        "id": id,
        "text": text.chars().take(500).collect::<String>(),
        "dueAt": at,
        "createdAt": crate::paths::now_ms(),
        "done": false,
        "doneAt": 0,
        "firedAt": 0,
    });
    store.db.reminders.push(row.clone());
    store.save();
    json!({ "ok": true, "item": row })
}

pub fn update(store: &mut crate::store::Store, p: &Value) -> Value {
    let id = p.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
    let mut out = None;
    for r in store.db.reminders.iter_mut() {
        if r.get("id").and_then(|v| v.as_u64()) != Some(id) {
            continue;
        }
        if let (Some(dst), Some(src)) = (r.as_object_mut(), p.as_object()) {
            for (k, v) in src {
                if k == "id" {
                    continue;
                }
                dst.insert(k.clone(), v.clone());
            }
        }
        out = Some(r.clone());
    }
    match out {
        Some(r) => {
            store.save();
            json!({ "ok": true, "item": r })
        }
        None => json!({ "ok": false, "error": "这条提醒不在了" }),
    }
}

pub fn remove(store: &mut crate::store::Store, id: u64) -> Value {
    let before = store.db.reminders.len();
    store.db.reminders.retain(|r| r.get("id").and_then(|v| v.as_u64()) != Some(id));
    let removed = before - store.db.reminders.len();
    store.save();
    json!({ "ok": removed > 0, "removed": removed })
}

pub fn done(store: &mut crate::store::Store, id: u64) -> Value {
    update(store, &json!({ "id": id, "done": true, "doneAt": crate::paths::now_ms() }))
}

pub fn snooze(store: &mut crate::store::Store, id: u64, minutes: i64) -> Value {
    let at = crate::paths::now_ms() + minutes.max(1) * 60_000;
    update(store, &json!({ "id": id, "dueAt": at, "firedAt": 0, "done": false }))
}

pub fn clear_done(store: &mut crate::store::Store) -> Value {
    let before = store.db.reminders.len();
    store.db.reminders.retain(|r| r.get("done").and_then(|v| v.as_bool()) != Some(true));
    let removed = before - store.db.reminders.len();
    store.save();
    json!({ "ok": true, "removed": removed })
}

/// 到期检查：返回刚触发、尚未标记 fired 的条目（由调用方展示后标 fired）
pub fn take_due(store: &mut crate::store::Store) -> Vec<Value> {
    let now = crate::paths::now_ms();
    let mut out = Vec::new();
    for r in store.db.reminders.iter_mut() {
        let at = due_at(r);
        let done = r.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
        if !already_fired(r) && !done && at > 0 && at <= now {
            r["firedAt"] = json!(now);
            out.push(r.clone());
        }
    }
    if !out.is_empty() {
        store.save();
    }
    out
}
