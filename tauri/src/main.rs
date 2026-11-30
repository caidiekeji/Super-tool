#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::RgbaImage;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// 最近一次抓屏的原始像素（物理像素）。裁切都基于它，绝不重新抓屏，避免"二次截图"糊掉。
struct Capture {
    img: RgbaImage,
    logical_w: f64,
    logical_h: f64,
}

struct AppState(Mutex<Option<Capture>>);

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[derive(serde::Serialize)]
struct GrabResult {
    data_url: String,
    width: u32,
    height: u32,
    logical_width: f64,
    logical_height: f64,
}

#[tauri::command]
async fn grab_screen(state: tauri::State<'_, AppState>) -> Result<GrabResult, String> {
    let (img, logical_w, logical_h) = tauri::async_runtime::spawn_blocking(|| {
        let screens = screenshots::Screen::all().map_err(|e| format!("枚举屏幕失败: {e}"))?;
        let screen = screens.into_iter().next().ok_or("没有找到可捕获的屏幕")?;
        let lw = screen.display_info.width as f64 / screen.display_info.scale_factor as f64;
        let lh = screen.display_info.height as f64 / screen.display_info.scale_factor as f64;
        let img = screen.capture().map_err(|e| format!("抓屏失败: {e}"))?;
        Ok::<_, String>((img, lw, lh))
    })
    .await
    .map_err(|e| e.to_string())??;

    let mut buf: Vec<u8> = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    let data_url = format!("data:image/png;base64,{}", STANDARD.encode(&buf));
    let (w, h) = (img.width(), img.height());

    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    *guard = Some(Capture { img, logical_w, logical_h });

    Ok(GrabResult { data_url, width: w, height: h, logical_width: logical_w, logical_height: logical_h })
}

#[derive(serde::Serialize)]
struct SaveResult {
    path: String,
    width: u32,
    height: u32,
}

#[tauri::command]
async fn crop_save(
    state: tauri::State<'_, AppState>,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    save: bool,
) -> Result<SaveResult, String> {
    let (cropped, _) = {
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        let cap = guard.as_ref().ok_or("没有可用的抓屏数据")?;
        let sx = (cap.img.width() as f64 / cap.logical_w).max(0.0001);
        let sy = (cap.img.height() as f64 / cap.logical_h).max(0.0001);
        let px = ((x * sx).round() as u32).min(cap.img.width().saturating_sub(1));
        let py = ((y * sy).round() as u32).min(cap.img.height().saturating_sub(1));
        let pw = ((w * sx).round() as u32).max(1).min(cap.img.width() - px);
        let ph = ((h * sy).round() as u32).max(1).min(cap.img.height() - py);
        let sub = image::imageops::crop_imm(&cap.img, px, py, pw, ph).to_image();
        (sub, ())
    };

    // 写剪贴板
    if let Ok(mut cb) = arboard::Clipboard::new() {
        let _ = cb.set_image(arboard::ImageData {
            width: cropped.width() as usize,
            height: cropped.height() as usize,
            bytes: std::borrow::Cow::Borrowed(cropped.as_raw()),
        });
    }

    let mut path = String::new();
    if save {
        let dir = dirs_pictures().join("DeskFlow");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let file = dir.join(format!("Shot-{stamp}.png"));
        cropped.save(&file).map_err(|e| e.to_string())?;
        path = file.to_string_lossy().to_string();
    }

    Ok(SaveResult { path, width: cropped.width(), height: cropped.height() })
}

fn dirs_pictures() -> std::path::PathBuf {
    std::env::var("USERPROFILE")
        .map(|p| std::path::PathBuf::from(p).join("Pictures"))
        .unwrap_or_else(|_| std::env::temp_dir())
}

fn open_overlay(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("overlay") {
        let _ = w.close();
    }
    let (w, h) = {
        let screens = screenshots::Screen::all().map_err(|e| format!("枚举屏幕失败: {e}"))?;
        let s = screens.into_iter().next().ok_or("没有可捕获的屏幕")?;
        (
            s.display_info.width as f64 / s.display_info.scale_factor as f64,
            s.display_info.height as f64 / s.display_info.scale_factor as f64,
        )
    };
    WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("DeskFlow 截图")
        .inner_size(w, h)
        .position(0.0, 0.0)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn close_overlay(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("overlay") {
        let _ = w.close();
    }
}

fn main() {
    tauri::Builder::default()
        .manage(AppState(Mutex::new(None)))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let _ = open_overlay(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![grab_screen, crop_save, close_overlay])
        .setup(|app| {
            let open_item = MenuItem::with_id(app, "open", "打开 DeskFlow", true, None::<&str>)?;
            let shot_item = MenuItem::with_id(app, "shot", "区域截图（Ctrl+Shift+A）", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &shot_item, &quit_item])?;

            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("DeskFlow 桌面效率工作台")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "shot" => {
                        let _ = open_overlay(app);
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyA);
            app.global_shortcut().register(shortcut)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running DeskFlow");
}
