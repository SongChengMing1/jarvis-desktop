use std::{
    collections::HashMap,
    fs, io,
    path::PathBuf,
    ptr::null_mut,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, AtomicU64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{
    App, AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem},
};
use winapi::{
    shared::{
        windef::{HWND, POINT},
        winerror::ERROR_ALREADY_EXISTS,
    },
    um::{
        errhandlingapi::{GetLastError, SetLastError},
        handleapi::CloseHandle,
        synchapi::CreateMutexW,
        winnt::HANDLE,
        winuser::{
            FindWindowExW, FindWindowW, GetCursorPos, GetShellWindow, GetWindowThreadProcessId,
            IsWindowVisible, PostMessageW, SW_SHOWNA, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
            SetWindowPos, ShowWindowAsync,
        },
    },
};

use crate::{
    diagnostics,
    edge_pills::{
        EdgeModule, EdgePillsLayout, EdgeSide, WorkAreaRect, placement_from_cursor,
        resolve_edge_pills_layout,
    },
    hud_config,
};

mod fullscreen;
mod layer;

pub use fullscreen::FullscreenMonitor;

pub(crate) const DOCK_LABEL: &str = "dock";
const DOCK_MODELS_LABEL: &str = "dock-models";
const DOCK_REPLY_LABEL: &str = "dock-reply";
const DOCK_WINDOW_TITLE: &str = "JARVIS Desktop Dock";
const LEGACY_ICONS_MARKER_NAME: &str = "desktop-icons-hidden.marker";
const DOCK_LOGICAL_WIDTH: f64 = 748.0;
const DOCK_DEFAULT_LOGICAL_HEIGHT: f64 = 84.0;
const DOCK_MIN_LOGICAL_HEIGHT: f64 = 84.0;
const DOCK_MAX_LOGICAL_HEIGHT: f64 = 520.0;
const DOCK_BOTTOM_MARGIN_LOGICAL: f64 = 10.0;
const DOCK_MODELS_LOGICAL_WIDTH: f64 = 276.0;
const DOCK_MODELS_LOGICAL_HEIGHT: f64 = 256.0;
const DOCK_REPLY_LOGICAL_WIDTH: f64 = 748.0;
const DOCK_REPLY_LOGICAL_HEIGHT: f64 = 344.0;
static DOCK_MODELS_BLUR_HIDE_MS: AtomicU64 = AtomicU64::new(0);
static DOCK_MODELS_SHOWN_AT_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DisplayInfo {
    monitor_width: u32,
    monitor_height: u32,
    work_width: u32,
    work_height: u32,
    scale_factor: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PillStateSnapshot {
    module: EdgeModule,
    side: EdgeSide,
    y_ratio: f64,
    open: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverlayStateSnapshot {
    pills: HashMap<String, PillStateSnapshot>,
    windows: HashMap<String, bool>,
}

struct OverlayInner {
    layout: EdgePillsLayout,
    dock_logical_height: f64,
    open_windows: HashMap<String, bool>,
}

pub(crate) struct OverlayState(Mutex<OverlayInner>);

impl Default for OverlayState {
    fn default() -> Self {
        Self::new(EdgePillsLayout::default())
    }
}

impl OverlayState {
    pub(crate) fn new(layout: EdgePillsLayout) -> Self {
        let mut open_windows = HashMap::new();
        for key in ["news", "trending", "cloud", "chat", "settings"] {
            open_windows.insert(key.to_string(), false);
        }
        Self(Mutex::new(OverlayInner {
            layout: layout.sanitized(),
            dock_logical_height: DOCK_DEFAULT_LOGICAL_HEIGHT,
            open_windows,
        }))
    }

    pub(crate) fn set_layout(&self, layout: EdgePillsLayout) {
        if let Ok(mut guard) = self.0.lock() {
            guard.layout = layout.sanitized();
        }
    }

    pub(crate) fn layout(&self) -> EdgePillsLayout {
        self.0.lock().map(|g| g.layout.clone()).unwrap_or_default()
    }

    pub(crate) fn set_window_open(&self, module: &str, open: bool) {
        if let Ok(mut guard) = self.0.lock() {
            guard.open_windows.insert(module.to_string(), open);
        }
    }

    pub(crate) fn is_window_open(&self, module: &str) -> bool {
        self.0
            .lock()
            .ok()
            .and_then(|g| g.open_windows.get(module).copied())
            .unwrap_or(false)
    }

    pub(crate) fn set_dock_height(&self, height: f64) -> f64 {
        let clamped = height.clamp(DOCK_MIN_LOGICAL_HEIGHT, DOCK_MAX_LOGICAL_HEIGHT);
        if let Ok(mut guard) = self.0.lock() {
            guard.dock_logical_height = clamped;
        }
        clamped
    }

    pub(crate) fn dock_height(&self) -> f64 {
        self.0
            .lock()
            .map(|g| g.dock_logical_height)
            .unwrap_or(DOCK_DEFAULT_LOGICAL_HEIGHT)
    }

    pub(crate) fn snapshot(&self) -> OverlayStateSnapshot {
        let Ok(guard) = self.0.lock() else {
            return OverlayStateSnapshot {
                pills: HashMap::new(),
                windows: HashMap::new(),
            };
        };
        let mut pills = HashMap::new();
        for module in EdgeModule::ALL {
            let p = guard.layout.get(module);
            let open = guard
                .open_windows
                .get(module.key())
                .copied()
                .unwrap_or(false);
            pills.insert(
                module.key().to_string(),
                PillStateSnapshot {
                    module,
                    side: p.side,
                    y_ratio: p.y_ratio,
                    open,
                },
            );
        }
        OverlayStateSnapshot {
            pills,
            windows: guard.open_windows.clone(),
        }
    }
}

fn primary_work_area(window: &WebviewWindow) -> tauri::Result<Option<(WorkAreaRect, DisplayInfo)>> {
    let Some(monitor) = window.primary_monitor()? else {
        return Ok(None);
    };
    let size = monitor.size();
    let area = monitor.work_area();
    let rect = WorkAreaRect {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width,
        height: area.size.height,
    };
    let info = DisplayInfo {
        monitor_width: size.width,
        monitor_height: size.height,
        work_width: area.size.width,
        work_height: area.size.height,
        scale_factor: monitor.scale_factor(),
    };
    Ok(Some((rect, info)))
}

#[tauri::command]
pub(crate) fn get_display_info(app: AppHandle) -> Result<DisplayInfo, String> {
    let window = app
        .get_webview_window(DOCK_LABEL)
        .ok_or_else(|| "找不到主停靠窗口".to_string())?;
    primary_work_area(&window)
        .map_err(|error| format!("无法读取显示器信息（{error}）"))?
        .map(|(_, info)| info)
        .ok_or_else(|| "无法读取主显示器信息".into())
}

#[tauri::command]
pub(crate) fn get_overlay_state(state: tauri::State<'_, OverlayState>) -> OverlayStateSnapshot {
    state.snapshot()
}

#[tauri::command]
pub(crate) async fn set_dock_height(app: AppHandle, height: f64) -> Result<(), String> {
    let clamped = app.state::<OverlayState>().set_dock_height(height);
    let Some(dock) = app.get_webview_window(DOCK_LABEL) else {
        return Err("找不到底部对话框窗口".into());
    };
    position_dock_window(&dock, clamped).map_err(|e| format!("无法调整底部对话框尺寸（{e}）"))
}

#[tauri::command]
pub(crate) async fn toggle_dock_models(app: AppHandle) -> Result<bool, String> {
    if let Some(existing) = app.get_webview_window(DOCK_MODELS_LABEL) {
        if existing.is_visible().unwrap_or(false) {
            let _ = existing.hide();
            return Ok(false);
        }
        // If clicking the dock pill itself caused blur-hide moments ago, treat as close.
        let elapsed = now_ms().saturating_sub(DOCK_MODELS_BLUR_HIDE_MS.load(Ordering::Relaxed));
        if elapsed < 220 {
            DOCK_MODELS_BLUR_HIDE_MS.store(0, Ordering::Relaxed);
            return Ok(false);
        }
        position_dock_models_window(&app, &existing)?;
        DOCK_MODELS_SHOWN_AT_MS.store(now_ms(), Ordering::Relaxed);
        let _ = existing.show();
        let _ = existing.set_focus();
        let _ = existing.emit("jarvis:dock-models-shown", ());
        return Ok(true);
    }

    let created = WebviewWindowBuilder::new(
        &app,
        DOCK_MODELS_LABEL,
        WebviewUrl::App("index.html?view=dock-models".into()),
    )
    .title("切换模型")
    .inner_size(DOCK_MODELS_LOGICAL_WIDTH, DOCK_MODELS_LOGICAL_HEIGHT)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .build()
    .map_err(|e| format!("无法创建模型选择浮窗（{e}）"))?;

    position_dock_models_window(&app, &created)?;

    let win_clone = created.clone();
    created.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            let shown_age =
                now_ms().saturating_sub(DOCK_MODELS_SHOWN_AT_MS.load(Ordering::Relaxed));
            if shown_age < 280 {
                return;
            }
            DOCK_MODELS_BLUR_HIDE_MS.store(now_ms(), Ordering::Relaxed);
            let _ = win_clone.hide();
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = win_clone.hide();
        }
        _ => {}
    });

    DOCK_MODELS_SHOWN_AT_MS.store(now_ms(), Ordering::Relaxed);
    let _ = created.show();
    let _ = created.set_focus();
    let _ = created.emit("jarvis:dock-models-shown", ());
    Ok(true)
}

#[tauri::command]
pub(crate) async fn hide_dock_models(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(DOCK_MODELS_LABEL) {
        let _ = win.hide();
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn show_dock_reply(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(DOCK_REPLY_LABEL) {
        position_dock_reply_window(&app, &existing)?;
        let _ = existing.show();
        return Ok(());
    }

    let created = WebviewWindowBuilder::new(
        &app,
        DOCK_REPLY_LABEL,
        WebviewUrl::App("index.html?view=dock-reply".into()),
    )
    .title("AI 回复")
    .inner_size(DOCK_REPLY_LOGICAL_WIDTH, DOCK_REPLY_LOGICAL_HEIGHT)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .minimizable(false)
    .skip_taskbar(true)
    .visible(false)
    .build()
    .map_err(|e| format!("无法创建回复浮窗（{e}）"))?;

    position_dock_reply_window(&app, &created)?;

    let win_clone = created.clone();
    created.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = win_clone.hide();
        }
    });

    let _ = created.show();
    Ok(())
}

#[tauri::command]
pub(crate) async fn hide_dock_reply(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(DOCK_REPLY_LABEL) {
        let _ = win.hide();
    }
    Ok(())
}

fn position_dock_models_window(app: &AppHandle, win: &WebviewWindow) -> Result<(), String> {
    let Some(dock) = app.get_webview_window(DOCK_LABEL) else {
        return Ok(());
    };
    let Some((area, info)) = primary_work_area(&dock).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    let scale = info.scale_factor.max(0.5);
    let dock_w = (DOCK_LOGICAL_WIDTH * scale)
        .min((area.width as f64 - 120.0 * scale).max(360.0 * scale))
        .round() as i32;
    let dock_h = (DOCK_DEFAULT_LOGICAL_HEIGHT * scale).round() as i32;
    let bottom_margin = (DOCK_BOTTOM_MARGIN_LOGICAL * scale).round() as i32;
    let dock_x = area.x + ((area.width as i32 - dock_w) / 2).max(0);
    let dock_y = (area.y + area.height as i32 - dock_h - bottom_margin).max(area.y);

    let pop_w = (DOCK_MODELS_LOGICAL_WIDTH * scale).round() as i32;
    let pop_h = (DOCK_MODELS_LOGICAL_HEIGHT * scale).round() as i32;
    // Align cleanly right above the model selector pill on the right side of the dock bar.
    let right_offset = (128.0 * scale).round() as i32;
    let x = (dock_x + dock_w - pop_w - right_offset).clamp(
        area.x + 8,
        (area.x + area.width as i32 - pop_w - 8).max(area.x),
    );
    let y = (dock_y - pop_h + (8.0 * scale).round() as i32).max(area.y + 8);
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            SetWindowPos(
                hwnd.0.cast(),
                null_mut(),
                x,
                y,
                pop_w,
                pop_h,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    } else {
        let _ = win.set_size(PhysicalSize::new(pop_w as u32, pop_h as u32));
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    Ok(())
}

fn position_dock_reply_window(app: &AppHandle, win: &WebviewWindow) -> Result<(), String> {
    let Some(dock) = app.get_webview_window(DOCK_LABEL) else {
        return Ok(());
    };
    let Some((area, info)) = primary_work_area(&dock).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    let scale = info.scale_factor.max(0.5);
    let max_width = (area.width as f64 - 120.0 * scale).max(360.0 * scale);
    let reply_w = (DOCK_REPLY_LOGICAL_WIDTH * scale).min(max_width).round() as i32;
    let reply_h = (DOCK_REPLY_LOGICAL_HEIGHT * scale)
        .min((area.height as f64 - 140.0 * scale).max(200.0 * scale))
        .round() as i32;
    let dock_h = (DOCK_DEFAULT_LOGICAL_HEIGHT * scale).round() as i32;
    let bottom_margin = (DOCK_BOTTOM_MARGIN_LOGICAL * scale).round() as i32;
    let dock_y = (area.y + area.height as i32 - dock_h - bottom_margin).max(area.y);
    let x = area.x + ((area.width as i32 - reply_w) / 2).max(0);
    let y = (dock_y - reply_h + (6.0 * scale).round() as i32).max(area.y + 12);
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            SetWindowPos(
                hwnd.0.cast(),
                null_mut(),
                x,
                y,
                reply_w,
                reply_h,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    } else {
        let _ = win.set_size(PhysicalSize::new(reply_w as u32, reply_h as u32));
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn drag_edge_pill(
    app: AppHandle,
    module: String,
) -> Result<OverlayStateSnapshot, String> {
    let Some(edge_mod) = EdgeModule::from_key(&module) else {
        return Err("未知的边缘模块".into());
    };
    let Some(dock) = app.get_webview_window(DOCK_LABEL) else {
        return Err("找不到主窗口".into());
    };
    let Some((area, info)) = primary_work_area(&dock).map_err(|e| e.to_string())? else {
        return Err("无法获取主屏工作区".into());
    };
    let mut pt = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } == 0 {
        return Err("无法读取光标坐标".into());
    }

    let placement = placement_from_cursor(area, info.scale_factor, edge_mod, pt.x, pt.y);
    let state = app.state::<OverlayState>();
    let mut layout = state.layout();
    layout.set(edge_mod, placement);
    state.set_layout(layout);

    apply_edge_pills_positions(&app, Some(edge_mod), false).map_err(|e| e.to_string())?;
    let snapshot = state.snapshot();
    let _ = app.emit("jarvis:overlay-state", &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn commit_edge_pill(
    app: AppHandle,
    module: String,
) -> Result<OverlayStateSnapshot, String> {
    let priority = EdgeModule::from_key(&module);
    apply_edge_pills_positions(&app, priority, false).map_err(|e| e.to_string())?;
    let layout = app.state::<OverlayState>().layout();
    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_edge_pills(&app_for_save, layout)
    })
    .await
    .map_err(|e| format!("保存边缘位置失败（{e}）"))??;
    let snapshot = app.state::<OverlayState>().snapshot();
    let _ = app.emit("jarvis:overlay-state", &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn dock_edge_pill_side(
    app: AppHandle,
    module: String,
    side: EdgeSide,
) -> Result<OverlayStateSnapshot, String> {
    let Some(edge_mod) = EdgeModule::from_key(&module) else {
        return Err("未知的边缘模块".into());
    };
    let state = app.state::<OverlayState>();
    let mut layout = state.layout();
    let mut placement = layout.get(edge_mod);
    placement.side = side;
    layout.set(edge_mod, placement);
    state.set_layout(layout);

    apply_edge_pills_positions(&app, Some(edge_mod), false).map_err(|e| e.to_string())?;
    let layout_to_save = state.layout();
    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_edge_pills(&app_for_save, layout_to_save)
    })
    .await
    .map_err(|e| format!("保存边缘位置失败（{e}）"))??;
    let snapshot = state.snapshot();
    let _ = app.emit("jarvis:overlay-state", &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn reset_edge_pills(app: AppHandle) -> Result<OverlayStateSnapshot, String> {
    let state = app.state::<OverlayState>();
    state.set_layout(EdgePillsLayout::default());
    apply_edge_pills_positions(&app, None, true).map_err(|e| e.to_string())?;
    let layout_to_save = state.layout();
    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_edge_pills(&app_for_save, layout_to_save)
    })
    .await
    .map_err(|e| format!("保存边缘位置失败（{e}）"))??;
    let snapshot = state.snapshot();
    let _ = app.emit("jarvis:overlay-state", &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn open_module_window(
    app: AppHandle,
    module: String,
    section: Option<String>,
) -> Result<OverlayStateSnapshot, String> {
    show_foreground_window(&app, &module, section.as_deref())?;
    Ok(app.state::<OverlayState>().snapshot())
}

#[tauri::command]
pub(crate) async fn close_module_window(
    app: AppHandle,
    module: String,
) -> Result<OverlayStateSnapshot, String> {
    hide_foreground_window(&app, &module)?;
    Ok(app.state::<OverlayState>().snapshot())
}

#[tauri::command]
pub(crate) async fn toggle_module_window(
    app: AppHandle,
    module: String,
    section: Option<String>,
) -> Result<OverlayStateSnapshot, String> {
    let is_open = app.state::<OverlayState>().is_window_open(&module);
    if is_open && section.is_none() {
        hide_foreground_window(&app, &module)?;
    } else {
        show_foreground_window(&app, &module, section.as_deref())?;
    }
    Ok(app.state::<OverlayState>().snapshot())
}

#[tauri::command]
pub(crate) fn broadcast_event(
    app: AppHandle,
    event: String,
    payload: serde_json::Value,
) -> Result<(), String> {
    if !event.starts_with("jarvis:") || event.len() > 64 {
        return Err("不支持的内部同步事件".into());
    }
    app.emit(&event, payload)
        .map_err(|e| format!("无法广播事件（{e}）"))
}

struct ModuleWindowSpec {
    label: &'static str,
    title: &'static str,
    url: &'static str,
    width: f64,
    height: f64,
    min_width: f64,
    min_height: f64,
    offset_x: f64,
    offset_y: f64,
}

fn foreground_spec(module: &str) -> Option<ModuleWindowSpec> {
    match module {
        "news" => Some(ModuleWindowSpec {
            label: "win-news",
            title: "每日新闻 · JARVIS",
            url: "index.html?view=news",
            width: 720.0,
            height: 600.0,
            min_width: 480.0,
            min_height: 420.0,
            offset_x: 70.0,
            offset_y: -30.0,
        }),
        "trending" => Some(ModuleWindowSpec {
            label: "win-trending",
            title: "GitHub 热榜 · JARVIS",
            url: "index.html?view=trending",
            width: 780.0,
            height: 620.0,
            min_width: 520.0,
            min_height: 440.0,
            offset_x: -60.0,
            offset_y: -10.0,
        }),
        "cloud" => Some(ModuleWindowSpec {
            label: "win-cloud",
            title: "云匣 · JARVIS",
            url: "index.html?view=cloud",
            width: 980.0,
            height: 680.0,
            min_width: 680.0,
            min_height: 500.0,
            offset_x: 0.0,
            offset_y: -20.0,
        }),
        "chat" => Some(ModuleWindowSpec {
            label: "win-chat",
            title: "对话历史 · JARVIS",
            url: "index.html?view=chat",
            width: 840.0,
            height: 620.0,
            min_width: 560.0,
            min_height: 440.0,
            offset_x: 0.0,
            offset_y: 20.0,
        }),
        "settings" => Some(ModuleWindowSpec {
            label: "win-settings",
            title: "设置 · JARVIS",
            url: "index.html?view=settings",
            width: 780.0,
            height: 580.0,
            min_width: 580.0,
            min_height: 460.0,
            offset_x: 24.0,
            offset_y: 0.0,
        }),
        _ => None,
    }
}

fn show_foreground_window(
    app: &AppHandle,
    module: &str,
    section: Option<&str>,
) -> Result<(), String> {
    let Some(spec) = foreground_spec(module) else {
        return Err("未知的模块窗口".into());
    };

    let window = if let Some(existing) = app.get_webview_window(spec.label) {
        existing
    } else {
        let builder = WebviewWindowBuilder::new(app, spec.label, WebviewUrl::App(spec.url.into()))
            .title(spec.title)
            .inner_size(spec.width, spec.height)
            .min_inner_size(spec.min_width, spec.min_height)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(true)
            .skip_taskbar(false)
            .visible(false);
        let created = builder
            .build()
            .map_err(|e| format!("无法创建模块窗口（{e}）"))?;

        // Position centered in primary work area with gentle per-module cascade offset.
        if let Some(dock) = app.get_webview_window(DOCK_LABEL)
            && let Ok(Some((area, info))) = primary_work_area(&dock)
        {
            let scale = info.scale_factor.max(0.5);
            let win_w = (spec.width * scale).round() as i32;
            let win_h = (spec.height * scale).round() as i32;
            let ox = (spec.offset_x * scale).round() as i32;
            let oy = (spec.offset_y * scale).round() as i32;
            let x = (area.x + (area.width as i32 - win_w) / 2 + ox).clamp(
                area.x + 12,
                (area.x + area.width as i32 - win_w - 12).max(area.x),
            );
            let y = (area.y + (area.height as i32 - win_h) / 2 + oy).clamp(
                area.y + 12,
                (area.y + area.height as i32 - win_h - 12).max(area.y),
            );
            let _ = created.set_position(PhysicalPosition::new(x, y));
        }

        // Intercept OS close (Alt+F4 / taskbar close) so modules fold cleanly instead of losing drafts.
        let handle = app.clone();
        let mod_name = module.to_string();
        let win_clone = created.clone();
        created.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = win_clone.hide();
                handle
                    .state::<OverlayState>()
                    .set_window_open(&mod_name, false);
                let snapshot = handle.state::<OverlayState>().snapshot();
                let _ = handle.emit("jarvis:overlay-state", &snapshot);
            }
        });
        created
    };

    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    app.state::<OverlayState>().set_window_open(module, true);
    let snapshot = app.state::<OverlayState>().snapshot();
    let _ = app.emit("jarvis:overlay-state", &snapshot);
    let _ = window.emit("jarvis:window-shown", section.unwrap_or(""));
    if let Some(sec) = section
        && !sec.is_empty()
    {
        let _ = window.emit("jarvis:navigate-section", sec);
    }
    Ok(())
}

fn hide_foreground_window(app: &AppHandle, module: &str) -> Result<(), String> {
    let Some(spec) = foreground_spec(module) else {
        return Err("未知的模块窗口".into());
    };
    if let Some(window) = app.get_webview_window(spec.label) {
        let _ = window.hide();
    }
    app.state::<OverlayState>().set_window_open(module, false);
    let snapshot = app.state::<OverlayState>().snapshot();
    let _ = app.emit("jarvis:overlay-state", &snapshot);
    Ok(())
}

pub fn setup(app: &App, dock: &WebviewWindow, visibility: Arc<AtomicU8>) -> tauri::Result<()> {
    dock.set_minimizable(false)?;
    position_dock_window(dock, app.state::<OverlayState>().dock_height())?;

    let dock_scale = dock.clone();
    let app_scale = app.handle().clone();
    dock.on_window_event(move |event| {
        if matches!(event, WindowEvent::ScaleFactorChanged { .. })
            && let Err(error) = refit_all_desktop_widgets(&app_scale, &dock_scale)
        {
            diagnostics::log_warn("desktop", format!("DPI 变化后无法重适配桌面挂件：{error}"));
        }
    });

    create_edge_pill_windows(app, Arc::clone(&visibility))?;
    apply_edge_pills_positions(app.handle(), None, true)?;

    let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let refit = MenuItem::with_id(app, "refit", "重新适配桌面挂件", true, None::<&str>)?;
    let reset_pills =
        MenuItem::with_id(app, "reset-pills", "重置边缘模块位置", true, None::<&str>)?;
    let open_logs = MenuItem::with_id(app, "open-logs", "打开日志目录", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&settings, &refit, &reset_pills, &open_logs, &exit])?;

    let mut tray = tauri::tray::TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("JARVIS Desktop")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "settings" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = show_foreground_window(&handle, "settings", Some("models"))
                    {
                        diagnostics::log_warn("desktop", format!("托盘打开设置失败：{error}"));
                    }
                });
            }
            "refit" => {
                if let Some(dock) = app.get_webview_window(DOCK_LABEL)
                    && let Err(error) = restore_all_desktop_widgets(app, &dock)
                {
                    diagnostics::log_warn("desktop", format!("托盘重适配失败：{error}"));
                }
            }
            "reset-pills" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = reset_edge_pills(handle).await {
                        diagnostics::log_warn("desktop", format!("托盘重置边缘位置失败：{error}"));
                    }
                });
            }
            "open-logs" => {
                tauri::async_runtime::spawn(async {
                    if let Err(error) = diagnostics::open_logs_dir().await {
                        diagnostics::log_warn("desktop", format!("托盘打开日志目录失败：{error}"));
                    }
                });
            }
            "exit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;

    let app_display = app.handle().clone();
    let dock_display = dock.clone();
    let app_wake = app.handle().clone();
    let dock_wake = dock.clone();
    layer::install(
        dock.hwnd()?.0.cast(),
        visibility,
        true,
        layer::LayerCallbacks {
            on_display_change: Some(Box::new(move || {
                if let Err(error) = refit_all_desktop_widgets(&app_display, &dock_display) {
                    diagnostics::log_warn("desktop", format!("显示变化后重适配失败：{error}"));
                }
            })),
            on_session_end: Some(Box::new(|| {
                diagnostics::log_info("desktop", "收到系统结束会话或关闭通知");
            })),
            on_wake: Some(Box::new(move || {
                diagnostics::log_info("desktop", "收到二次启动唤醒信号，重新适配桌面挂件");
                if let Err(error) = restore_all_desktop_widgets(&app_wake, &dock_wake) {
                    diagnostics::log_warn("desktop", format!("唤醒重新适配失败：{error}"));
                }
            })),
        },
    )?;

    Ok(())
}

fn create_edge_pill_windows(app: &App, visibility: Arc<AtomicU8>) -> tauri::Result<()> {
    for module in EdgeModule::ALL {
        let (lw, lh) = module.logical_size();
        let url = format!("index.html?view=pill&module={}", module.key());
        let pill = WebviewWindowBuilder::new(app, module.pill_label(), WebviewUrl::App(url.into()))
            .title(module.display_title())
            .inner_size(lw as f64, lh as f64)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .minimizable(false)
            .skip_taskbar(true)
            .visible(false)
            .build()?;

        layer::install(
            pill.hwnd()?.0.cast(),
            Arc::clone(&visibility),
            false,
            layer::LayerCallbacks::default(),
        )?;
        pill.show()?;
    }
    Ok(())
}

fn position_dock_window(dock: &WebviewWindow, logical_height: f64) -> tauri::Result<()> {
    let Some((area, info)) = primary_work_area(dock)? else {
        return Ok(());
    };
    let scale = info.scale_factor.max(0.5);
    let max_width = (area.width as f64 - 120.0 * scale).max(360.0 * scale);
    let width = (DOCK_LOGICAL_WIDTH * scale).min(max_width).round() as u32;
    let height = (logical_height * scale)
        .min((area.height as f64 - 32.0 * scale).max(72.0 * scale))
        .round() as u32;
    let bottom_margin = (DOCK_BOTTOM_MARGIN_LOGICAL * scale).round() as i32;
    let x = area.x + ((area.width as i32 - width as i32) / 2).max(0);
    let y = (area.y + area.height as i32 - height as i32 - bottom_margin).max(area.y);

    // Atomically move and resize via Win32 SetWindowPos so the bottom bar stays anchored
    // without flicker and WebView2 resizes immediately to reveal popovers and reply cards.
    if let Ok(hwnd) = dock.hwnd() {
        let ok = unsafe {
            SetWindowPos(
                hwnd.0.cast(),
                null_mut(),
                x,
                y,
                width as i32,
                height as i32,
                SWP_NOZORDER | SWP_NOACTIVATE,
            )
        };
        if ok != 0 {
            return Ok(());
        }
    }
    dock.set_size(PhysicalSize::new(width, height))?;
    dock.set_position(PhysicalPosition::new(x, y))?;
    Ok(())
}

fn apply_edge_pills_positions(
    app: &AppHandle,
    priority: Option<EdgeModule>,
    update_size: bool,
) -> tauri::Result<()> {
    let Some(dock) = app.get_webview_window(DOCK_LABEL) else {
        return Ok(());
    };
    let Some((area, info)) = primary_work_area(&dock)? else {
        return Ok(());
    };
    let state = app.state::<OverlayState>();
    let current_layout = state.layout();
    let resolved = resolve_edge_pills_layout(area, &current_layout, info.scale_factor, priority);

    let mut normalized_layout = current_layout;
    for rect in resolved {
        normalized_layout.set(
            rect.module,
            crate::edge_pills::EdgePillPlacement {
                side: rect.side,
                y_ratio: rect.y_ratio,
            },
        );
        if let Some(pill) = app.get_webview_window(rect.module.pill_label()) {
            if let Ok(hwnd) = pill.hwnd() {
                let flags = if update_size {
                    SWP_NOZORDER | SWP_NOACTIVATE
                } else {
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
                };
                unsafe {
                    SetWindowPos(
                        hwnd.0.cast(),
                        null_mut(),
                        rect.x,
                        rect.y,
                        rect.width as i32,
                        rect.height as i32,
                        flags,
                    );
                }
            } else {
                if update_size {
                    let _ = pill.set_size(PhysicalSize::new(rect.width, rect.height));
                }
                let _ = pill.set_position(PhysicalPosition::new(rect.x, rect.y));
            }
        }
    }
    state.set_layout(normalized_layout);
    Ok(())
}

pub(crate) fn refit_all_desktop_widgets(
    app: &AppHandle,
    dock: &WebviewWindow,
) -> tauri::Result<()> {
    position_dock_window(dock, app.state::<OverlayState>().dock_height())?;
    apply_edge_pills_positions(app, None, true)?;
    if let Ok(Some((_, info))) = primary_work_area(dock) {
        let _ = app.emit("hud-display-changed", info);
    }
    Ok(())
}

pub(crate) fn restore_all_desktop_widgets(
    app: &AppHandle,
    dock: &WebviewWindow,
) -> tauri::Result<()> {
    layer::refresh_all();
    refit_all_desktop_widgets(app, dock)
}

pub(crate) fn notify_existing_instance() -> bool {
    let title = wide(DOCK_WINDOW_TITLE);
    unsafe {
        let hwnd = FindWindowW(null_mut(), title.as_ptr());
        if hwnd.is_null() {
            return false;
        }
        PostMessageW(hwnd, layer::WM_JARVIS_WAKE, 0, 0) != 0
    }
}

/// One-time safeguard for users upgrading from v1 (which could hide desktop icons):
/// if a legacy hidden-icons marker exists, restore Explorer desktop icons and remove the marker.
pub(crate) fn restore_legacy_hidden_icons_if_needed() {
    let Some(path) = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|base| {
            base.join("com.scm.jarvis-desktop")
                .join(LEGACY_ICONS_MARKER_NAME)
        })
    else {
        return;
    };
    if !path.exists() {
        return;
    }
    let _ = fs::remove_file(&path);
    if let Some(icons) = desktop_icons()
        && unsafe { IsWindowVisible(icons) } == 0
    {
        let _ = unsafe { ShowWindowAsync(icons, SW_SHOWNA) };
        diagnostics::log_info(
            "desktop",
            "检测到旧版桌面图标隐藏标记，已自动恢复桌面图标显示",
        );
    }
}

pub struct SingleInstance(HANDLE);

impl SingleInstance {
    pub fn acquire() -> io::Result<Option<Self>> {
        let name = wide("Local\\Scm.JarvisDesktop");
        unsafe {
            SetLastError(0);
            let handle = CreateMutexW(null_mut(), 0, name.as_ptr());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let already_running = GetLastError() == ERROR_ALREADY_EXISTS;
            let instance = Self(handle);
            Ok((!already_running).then_some(instance))
        }
    }
}

impl Drop for SingleInstance {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn desktop_icons() -> Option<HWND> {
    let view_class = wide("SHELLDLL_DefView");
    let list_class = wide("SysListView32");
    let worker_class = wide("WorkerW");
    let icon_list = |parent| {
        let view = unsafe { FindWindowExW(parent, null_mut(), view_class.as_ptr(), null_mut()) };
        if view.is_null() {
            return None;
        }
        let list = unsafe { FindWindowExW(view, null_mut(), list_class.as_ptr(), null_mut()) };
        (!list.is_null()).then_some(list)
    };

    unsafe {
        let shell = GetShellWindow();
        if shell.is_null() {
            return None;
        }
        let mut shell_process = 0;
        if GetWindowThreadProcessId(shell, &mut shell_process) == 0 {
            return None;
        }
        if let Some(list) = icon_list(shell) {
            return Some(list);
        }
        let mut worker = null_mut();
        loop {
            worker = FindWindowExW(null_mut(), worker, worker_class.as_ptr(), null_mut());
            if worker.is_null() {
                return None;
            }
            let mut process = 0;
            if GetWindowThreadProcessId(worker, &mut process) != 0
                && process == shell_process
                && let Some(list) = icon_list(worker)
            {
                return Some(list);
            }
        }
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}
