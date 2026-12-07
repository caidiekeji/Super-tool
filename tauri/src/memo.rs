//! 备忘提醒：单次/到点提醒，落 db.reminders，后台线程每 20 秒扫一次。

use serde_json::{json, Value};

pub fn list(store: &crate::store::Store) -> Value {
    let mut items: Vec<Value> = store.db.reminders.clone();
    let now = crate::paths::now_ms();
    items.sort_by_key(|r| r.get("at").and_then(|v| v.as_i64()).unwrap_or(i64::MAX));
    let due: Vec<Value> = items
        .iter()
        .filter(|r| {
            r.get("done").and_then(|v| v.as_bool()) != Some(true)
                && r.get("at").and_then(|v| v.as_i64()).unwrap_or(i64::MAX) <= now
        })
        .cloned()
        .collect();
    json!({ "ok": true, "reminders": items, "due": due })
}

pub fn add(store: &mut crate::store::Store, p: &Value) -> Value {
    let text = p.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if text.is_empty() {
        return json!({ "ok": false, "error": "提醒内容不能为空" });
    }
    let at = p.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
    if at <= 0 {
        return json!({ "ok": false, "error": "需要提醒时间" });
    }
    let id = crate::store::seq_next(store, "reminder");
    let row = json!({
        "id": id,
        "text": text,
        "at": at,
        "done": false,
        "fired": false,
        "created_at": crate::paths::now_ms(),
    });
    store.db.reminders.push(row.clone());
    store.save();
    json!({ "ok": true, "reminder": row })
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
            json!({ "ok": true, "reminder": r })
        }
        None => json!({ "ok": false, "error": "提醒不存在" }),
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
    update(store, &json!({ "id": id, "done": true }))
}

pub fn snooze(store: &mut crate::store::Store, id: u64, minutes: i64) -> Value {
    let at = crate::paths::now_ms() + minutes.max(1) * 60_000;
    update(store, &json!({ "id": id, "at": at, "fired": false }))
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
        let at = r.get("at").and_then(|v| v.as_i64()).unwrap_or(i64::MAX);
        let fired = r.get("fired").and_then(|v| v.as_bool()).unwrap_or(false);
        let done = r.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
        if !fired && !done && at <= now {
            r["fired"] = json!(true);
            out.push(r.clone());
        }
    }
    if !out.is_empty() {
        store.save();
    }
    out
}
