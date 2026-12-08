//! 全局热键：按配置真实注册，失败自动降级到候选链，状态如实回报给设置页。
//! 原版语义：原键位被占用时降级到备用组合并标 fallback；整条链都失败才算 blocked。

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

/// 每个动作的候选链：先原键位，再退到带 Ctrl / Ctrl+Shift 的组合
fn candidates(accel: &str) -> Vec<String> {
    let mut out = vec![accel.to_string()];
    let lower = accel.to_lowercase();
    if !lower.contains("ctrl") && !lower.contains("control") {
        out.push(format!("Ctrl+{accel}"));
        out.push(format!("Ctrl+Shift+{accel}"));
    } else {
        // 已带 Ctrl：先退到去掉 Ctrl 的裸组合（更像人的直觉），再退到加 Shift
        let bare = accel
            .split('+')
            .filter(|p| {
                let p = p.to_lowercase();
                p != "ctrl" && p != "control" && !p.is_empty()
            })
            .collect::<Vec<_>>()
            .join("+");
        if !bare.is_empty() && !lower.contains("shift") {
            out.push(bare);
        }
        if !lower.contains("shift") {
            out.push(format!("Shift+{accel}"));
        }
    }
    out
}

fn parse(s: &str) -> Option<Shortcut> {
    s.parse::<Shortcut>().ok()
}

/// 重新注册全部热键，返回 { hotkeys, status }
pub fn apply(app: &AppHandle, want: &Value) -> Value {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut map: Vec<(Shortcut, String)> = Vec::new();
    let mut status = serde_json::Map::new();
    let mut effective = serde_json::Map::new();

    let pairs = [
        ("capture", ["Ctrl+Alt+A", "Alt+A"]),
        ("pin", ["Ctrl+Alt+W", "Alt+W"]),
        ("stopRec", ["Ctrl+Alt+R", "Alt+R"]),
    ];

    for (key, defaults) in pairs {
        let requested = want
            .get(key)
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| defaults[0].to_string());

        let mut chosen: Option<(String, Shortcut, bool)> = None;
        let mut tried: Vec<String> = Vec::new();
        for cand in candidates(&requested) {
            if let Some(sc) = parse(&cand) {
                match gs.register(sc) {
                    Ok(_) => {
                        let fallback = cand != requested;
                        chosen = Some((cand, sc, fallback));
                        break;
                    }
                    Err(_) => tried.push(cand),
                }
            } else {
                tried.push(format!("{cand}（格式无法识别）"));
            }
        }

        match chosen {
            Some((accel, sc, fallback)) => {
                effective.insert(key.to_string(), json!(accel));
                map.push((sc, key.to_string()));
                status.insert(
                    key.to_string(),
                    json!({
                        "ok": true,
                        "accel": accel,
                        "requested": requested,
                        "fallback": fallback,
                        "reason": if fallback { format!("{} 被占用，已改用 {}", requested, accel) } else { String::new() },
                    }),
                );
            }
            None => {
                effective.insert(key.to_string(), json!(requested));
                status.insert(
                    key.to_string(),
                    json!({
                        "ok": false,
                        "accel": requested,
                        "requested": requested,
                        "fallback": false,
                        "reason": format!("候选组合都被占用：{}", tried.join("、")),
                        "tried": tried,
                    }),
                );
            }
        }
    }

    // 记下生效的键位，供 handler 反查动作
    if let Some(st) = app.try_state::<crate::AppState>() {
        if let Ok(mut slot) = st.hk_map.lock() {
            *slot = map;
        }
        if let Ok(mut slot) = st.hk_status.lock() {
            *slot = Value::Object(status.clone());
        }
    }

    json!({ "ok": true, "hotkeys": Value::Object(effective), "status": Value::Object(status) })
}

pub fn status_of(app: &AppHandle) -> Value {
    app.try_state::<crate::AppState>()
        .and_then(|st| st.hk_status.lock().ok().map(|v| v.clone()))
        .unwrap_or_else(|| json!({}))
}

/// handler 用：按键位反查动作名
pub fn action_of(app: &AppHandle, sc: &Shortcut) -> Option<String> {
    let st = app.try_state::<crate::AppState>()?;
    let map = st.hk_map.lock().ok()?;
    map.iter().find(|(k, _)| k == sc).map(|(_, a)| a.clone())
}
