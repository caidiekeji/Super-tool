//! 截图后续能力：读图 / 保存编辑结果 / OCR / 打开编辑器 / 钉图 / 窗口截图 / 桌面图标层。
//! PowerShell 脚本随二进制内嵌，首次运行落到数据目录，之后直接复用。

use base64::Engine;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::paths;
use crate::pin;
use crate::store::Shot;
use crate::AppState;

const SCRIPTS: &[(&str, &str)] = &[
    ("ocr.ps1", include_str!("../scripts/ocr.ps1")),
    ("windows.ps1", include_str!("../scripts/windows.ps1")),
    ("capture.ps1", include_str!("../scripts/capture.ps1")),
    ("desktop-icons.ps1", include_str!("../scripts/desktop-icons.ps1")),
    ("mouse.ps1", include_str!("../scripts/mouse.ps1")),
    ("uielements.ps1", include_str!("../scripts/uielements.ps1")),
    ("desk-layer-zorder.ps1", include_str!("../scripts/desk-layer-zorder.ps1")),
];

fn script_path(name: &str) -> Result<PathBuf, String> {
    let dir = paths::data_dir().join("scripts");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建脚本目录失败：{e}"))?;
    let p = dir.join(name);
    if !p.exists() {
        if let Some((_, body)) = SCRIPTS.iter().find(|(n, _)| *n == name) {
            std::fs::write(&p, body).map_err(|e| format!("写入脚本失败：{e}"))?;
        } else {
            return Err(format!("未知脚本：{name}"));
        }
    }
    Ok(p)
}

/// 每个脚本的硬超时（秒）。PowerShell + UI Automation 偶发卡死，
/// 不设上限的话一次卡住就把截图/OCR/窗口枚举整条链路拖死，而且没有任何提示。
fn timeout_secs(name: &str) -> u64 {
    match name {
        "ocr.ps1" => 30,
        "uielements.ps1" | "windows.ps1" => 8,
        _ => 15,
    }
}

pub fn run(name: &str, args: &[&str]) -> Result<String, String> {
    let file = script_path(name)?;
    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ])
    .arg(file)
    .args(args)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不要闪黑框
    }
    let mut child = cmd.spawn().map_err(|e| format!("调用 PowerShell 失败：{e}"))?;
    let limit = timeout_secs(name);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(limit);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait(); // 回收，别留僵尸
                    return Err(format!("{name} 执行超时（{limit}s），已强制结束"));
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(e) => return Err(format!("等待 {name} 失败：{e}")),
        }
    }
    // try_wait 已收割，wait_with_output 拿的是缓存状态，不会重复等待
    let out = child
        .wait_with_output()
        .map_err(|e| format!("读取 {name} 输出失败：{e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).trim_start_matches('\u{feff}').trim().to_string();
    if text.is_empty() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { "脚本没有输出".into() } else { err });
    }
    Ok(text)
}

fn run_json(name: &str, args: &[&str]) -> Result<Value, String> {
    let text = run(name, args)?;
    serde_json::from_str(&text).map_err(|e| format!("解析脚本输出失败：{e} · {text:.200}"))
}

/* ------------------------------ 结构转换 ------------------------------ */

fn shot_json(s: &Shot) -> Value {
    json!({
        "id": s.id,
        "created_at": s.at,
        "thumb": s.path,
        "original": s.path,
        "path": s.path,
        "source": "screen",
        "ocr_status": s.ocr_status,
        "ocr_ms": 0,
        "width": s.width,
        "height": s.height,
        "name": s.name,
        "indexed": s.indexed,
    })
}

fn ocr_json(s: &Shot) -> Value {
    json!({
        "ok": !s.ocr_text.is_empty(),
        "text": s.ocr_text,
        "status": s.ocr_status,
        "ms": 0,
        "detail": if s.ocr_status == "failed" { "识别失败（可能是系统没装中文识别语言包）" } else { "" },
    })
}

fn layers_of(s: &Shot) -> Value {
    serde_json::from_str::<Value>(&s.layers).unwrap_or_else(|_| json!([]))
}

fn find_shot(state: &State<'_, AppState>, id: &str) -> Option<Shot> {
    state
        .store
        .lock()
        .ok()
        .and_then(|s| s.db.shots.iter().find(|x| x.id == id).cloned())
}

fn update_shot<F: FnOnce(&mut Shot)>(state: &State<'_, AppState>, id: &str, f: F) -> bool {
    let mut ok = false;
    if let Ok(mut s) = state.store.lock() {
        if let Some(pos) = s.db.shots.iter().position(|x| x.id == id) {
            f(&mut s.db.shots[pos]);
            s.save();
            ok = true;
        }
    }
    ok
}

/* ------------------------------ 命令 ------------------------------ */

#[tauri::command]
pub fn shot_get(state: State<'_, AppState>, payload: Value) -> Value {
    let id = payload.get("args").and_then(|a| a.get(0)).and_then(|v| v.as_str()).unwrap_or("");
    match find_shot(&state, id) {
        Some(s) => json!({
            "ok": true,
            "shot": shot_json(&s),
            "ocr": ocr_json(&s),
            "layers": layers_of(&s),
            "manifest": { "ocr_status": if s.indexed { "done" } else { "skipped" } },
        }),
        None => json!({ "ok": false, "error": "截图不存在" }),
    }
}

/// 编辑器保存：扁平图写回原文件，图层 JSON 一起存
#[tauri::command]
pub fn shot_save(state: State<'_, AppState>, payload: Value) -> Value {
    let a = payload.get("args").and_then(|x| x.get(0)).unwrap_or(&Value::Null);
    let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let layers = a.get("layers").cloned().unwrap_or(json!([]));
    let flat = a.get("flatDataUrl").and_then(|v| v.as_str()).unwrap_or("");

    let Some(shot) = find_shot(&state, id) else {
        return json!({ "ok": false, "error": "截图不存在" });
    };
    if !flat.is_empty() {
        let b64 = flat.split(',').nth(1).unwrap_or("");
        // 没有 base64 正文时 decode("") 会成功返回空 Vec，直接把原图写成 0 字节。
        // 这里必须先拦住，宁可报错也不能毁用户的图。
        if b64.is_empty() {
            return json!({ "ok": false, "error": "图片数据为空，已取消保存（原图未改动）" });
        }
        match base64::engine::general_purpose::STANDARD.decode(b64) {
            Ok(bytes) => {
                if bytes.is_empty() {
                    return json!({ "ok": false, "error": "图片数据为空，已取消保存（原图未改动）" });
                }
                if let Err(e) = std::fs::write(&shot.path, &bytes) {
                    return json!({ "ok": false, "error": format!("写入失败：{e}") });
                }
            }
            Err(e) => return json!({ "ok": false, "error": format!("图片数据损坏：{e}") }),
        }
    }
    let lj = serde_json::to_string(&layers).unwrap_or_else(|_| "[]".into());
    update_shot(&state, id, |s| s.layers = lj);
    json!({ "ok": true })
}

#[tauri::command]
pub fn shot_set_index(state: State<'_, AppState>, payload: Value) -> Value {
    let a = payload.get("args").and_then(|x| x.get(0)).unwrap_or(&Value::Null);
    let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let on = a.get("index").and_then(|v| v.as_bool()).unwrap_or(true);
    if !update_shot(&state, id, |s| s.indexed = on) {
        return json!({ "ok": false, "error": "截图不存在" });
    }
    json!({ "ok": true, "indexed": on })
}

#[tauri::command]
pub fn shot_ocr(state: State<'_, AppState>, payload: Value) -> Value {
    let id = payload.get("args").and_then(|a| a.get(0)).and_then(|v| v.as_str()).unwrap_or("");
    let Some(shot) = find_shot(&state, id) else {
        return json!({ "ok": false, "error": "截图不存在" });
    };
    let t0 = std::time::Instant::now();
    let res = run("ocr.ps1", &["-ImagePath", &shot.path]);
    let value = match res {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(v) => v,
            Err(e) => {
                update_shot(&state, id, |s| s.ocr_status = "failed".into());
                return json!({ "ok": false, "error": format!("OCR 输出无法解析：{e}") });
            }
        },
        Err(e) => {
            update_shot(&state, id, |s| s.ocr_status = "failed".into());
            return json!({ "ok": false, "error": e });
        }
    };
    let ok = value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let text = value.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let ms = t0.elapsed().as_millis() as u64;
    update_shot(&state, id, |s| {
        s.ocr_text = text.clone();
        s.ocr_status = if ok { "done".into() } else { "failed".into() };
    });
    json!({
        "ok": true,
        "ocr": {
            "ok": ok,
            "text": text,
            "status": if ok { "done" } else { "failed" },
            "ms": ms,
            "detail": value.get("detail").and_then(|v| v.as_str()).unwrap_or(""),
            "error": value.get("error").and_then(|v| v.as_str()).unwrap_or(""),
        }
    })
}

#[tauri::command]
pub fn shot_open_editor(app: AppHandle, payload: Value) -> Value {
    let id = payload.get("args").and_then(|a| a.get(0)).and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() {
        return json!({ "ok": false, "error": "缺少截图 ID" });
    }
    let label = "editor";
    if let Some(w) = app.get_webview_window(label) {
        // 复用窗口时必须换 URL：原来只 set_focus，结果从列表点第二张图，
        // 编辑器还停在上一次那张（用户会以为保存错了图）
        if let Ok(mut u) = w.url() {
            u.set_path("/editor.html");
            u.set_query(Some(&format!("id={id}")));
            let _ = w.navigate(u);
        }
        let _ = w.set_focus();
        return json!({ "ok": true, "reused": true });
    }
    let url = format!("editor.html?id={id}");
    match WebviewWindowBuilder::new(&app, label, WebviewUrl::App(url.into()))
        .title("DeskFlow 截图编辑")
        .inner_size(1100.0, 760.0)
        .min_inner_size(720.0, 520.0)
        .decorations(true)
        .build()
    {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": format!("打开编辑器失败：{e}") }),
    }
}

#[tauri::command]
pub fn pin_from_shot(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let a = payload.get("args").and_then(|x| x.get(0)).unwrap_or(&Value::Null);
    let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let Some(shot) = find_shot(&state, id) else {
        return json!({ "ok": false, "error": "截图不存在" });
    };
    let w = shot.width.max(1) as f64;
    let h = shot.height.max(1) as f64;
    match pin::create_pin_window(&app, &shot.path, w, h) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

#[tauri::command]
pub fn shot_windows(_app: AppHandle) -> Value {
    let pid = std::process::id().to_string();
    match run_json("windows.ps1", &["-ExcludePid", &pid]) {
        Ok(v) => json!({ "ok": true, "windows": v }),
        Err(e) => json!({ "ok": false, "error": e, "windows": [] }),
    }
}

/// 截指定窗口：抓屏 → 裁到窗口矩形 → 入库 → 打开编辑器
#[tauri::command]
pub fn shot_capture_window(app: AppHandle, state: State<'_, AppState>, payload: Value) -> Value {
    let id = payload.get("args").and_then(|a| a.get(0)).and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() {
        return json!({ "ok": false, "error": "缺少窗口 ID" });
    }
    let wins = match run_json("windows.ps1", &["-ExcludePid", &std::process::id().to_string()]) {
        Ok(Value::Array(a)) => a,
        Ok(_) => Vec::new(),
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let Some(w) = wins.iter().find(|x| x.get("id").and_then(|v| v.as_str()) == Some(id)) else {
        return json!({ "ok": false, "error": "窗口已关闭" });
    };
    let (x, y, cw, ch) = (
        w.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        w.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        w.get("w").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        w.get("h").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
    );
    if cw <= 0 || ch <= 0 {
        return json!({ "ok": false, "error": "窗口尺寸无效（可能已最小化）" });
    }
    let sid = crate::store::shot_id();
    let out = paths::shots_dir().join(format!("{sid}.png"));
    match run(
        "capture.ps1",
        &[
            "-X",
            &x.to_string(),
            "-Y",
            &y.to_string(),
            "-W",
            &cw.to_string(),
            "-H",
            &ch.to_string(),
            "-Out",
            &out.to_string_lossy(),
        ],
    ) {
        Ok(_) => {}
        Err(e) => return json!({ "ok": false, "error": format!("抓取窗口失败：{e}") }),
    }
    let at = paths::now_ms();
    if let Ok(mut s) = state.store.lock() {
        s.add_shot(Shot {
            id: sid.clone(),
            path: out.to_string_lossy().to_string(),
            name: format!("{sid}.png"),
            width: cw as u32,
            height: ch as u32,
            at,
            layers: String::new(),
            ocr_text: String::new(),
            ocr_status: "none".into(),
            indexed: false,
        });
    }
    let _ = app.emit("shots:changed", ());
    let _ = shot_open_editor(app, json!({ "args": [sid] }));
    json!({ "ok": true, "id": sid })
}

#[tauri::command]
pub fn desk_icons(payload: Value) -> Value {
    let mode = payload.get("args").and_then(|a| a.get(0)).and_then(|v| v.as_str()).unwrap_or("query");
    let m = match mode {
        "hide" | "show" => mode,
        _ => "query",
    };
    match run_json("desktop-icons.ps1", &["-Mode", m]) {
        Ok(v) => json!({ "ok": true, "state": v }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/* ------------------------------ 桌面层窗口 ------------------------------ */

/// 开关桌面层：透明全屏窗口铺在桌面这一层，原生图标先藏起来
#[tauri::command]
pub fn desk_toggle(app: AppHandle, payload: Value) -> Value {
    let on = payload.get("args").and_then(|a| a.get(0)).and_then(|v| v.as_bool()).unwrap_or(true);
    let label = "desk-layer";
    if !on {
        crate::deskhover::stop_hover();
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.close();
        }
        let _ = run_json("desktop-icons.ps1", &["-Mode", "show"]);
        return json!({ "ok": true, "on": false });
    }

    // 先藏桌面原生图标，否则"桌面变干净"这件事根本没发生
    let _ = run_json("desktop-icons.ps1", &["-Mode", "hide"]);
    if app.get_webview_window(label).is_none() {
        let built = WebviewWindowBuilder::new(&app, label, WebviewUrl::App("desktop.html".into()))
            .title("DeskFlow 桌面层")
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(false)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .build();
        match built {
            Ok(w) => {
                crate::deskhover::start_hover(app.clone());
                if let Ok(Some(mon)) = app.primary_monitor() {
                    let p = mon.position();
                    let s = mon.size();
                    let _ = w.set_position(tauri::PhysicalPosition::new(p.x, p.y));
                    let _ = w.set_size(tauri::PhysicalSize::new(s.width, s.height));
                }
                #[cfg(windows)]
                {
                    if let Ok(h) = w.hwnd() {
                        let hwnd = h.0 as i64;
                        match run("desk-layer-zorder.ps1", &["-Hwnd", &hwnd.to_string()]) {
                            Ok(_) => {}
                            Err(e) => crate::log::error(&format!("桌面层压底失败：{e}")),
                        }
                    }
                }
            }
            Err(e) => return json!({ "ok": false, "error": format!("创建桌面层失败：{e}") }),
        }
    }
    json!({ "ok": true, "on": true })
}
