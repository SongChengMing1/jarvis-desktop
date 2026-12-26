use std::{
    fs, io,
    path::PathBuf,
    ptr::null_mut,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{
    App, AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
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
            IsWindowVisible, PostMessageW, SW_SHOWNA, ShowWindowAsync,
        },
    },
};

use crate::{
    capsule::{
        CAPSULE_LOGICAL_HEIGHT, CAPSULE_LOGICAL_WIDTH, CapsuleConfig, EdgeSide, WorkAreaRect,
        capsule_from_cursor, resolve_capsule_rect,
    },
    diagnostics, hud_config,
};

mod win32;

pub(crate) const MAIN_LABEL: &str = "main";
const QUICK_CHAT_LABEL: &str = "quick-chat";
const CAPSULE_LABEL: &str = "edge-capsule";
const MAIN_WINDOW_TITLE: &str = "Trove · 案匣";

pub(crate) fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == MAIN_LABEL {
        Ok(())
    } else {
        diagnostics::log_warn(
            "security",
            format!("已拦截来自非主窗口（{}）的敏感命令调用", window.label()),
        );
        Err("当前窗口无权执行此操作".into())
    }
}

pub(crate) fn ensure_chat_window(window: &WebviewWindow) -> Result<(), String> {
    let label = window.label();
    if label == MAIN_LABEL || label == QUICK_CHAT_LABEL {
        Ok(())
    } else {
        diagnostics::log_warn(
            "security",
            format!("已拦截来自未授权窗口（{label}）的对话或外链命令调用"),
        );
        Err("当前窗口无权执行此操作".into())
    }
}

pub(crate) fn is_allowed_app_navigation(url: &Url, is_dev: bool) -> bool {
    if url.scheme() == "about" && url.path() == "blank" {
        return true;
    }
    if url.scheme() == "tauri" && url.host_str() == Some("localhost") {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost") {
        return true;
    }
    if is_dev
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
        && url.port() == Some(1420)
    {
        return true;
    }
    false
}
const LEGACY_ICONS_MARKER_NAME: &str = "desktop-icons-hidden.marker";

const QUICK_CHAT_LOGICAL_WIDTH: f64 = 696.0;
const QUICK_CHAT_DEFAULT_LOGICAL_HEIGHT: f64 = 84.0;
const QUICK_CHAT_MIN_LOGICAL_HEIGHT: f64 = 76.0;
const QUICK_CHAT_MAX_LOGICAL_HEIGHT: f64 = 480.0;

const MENU_QUICK_CHAT: u32 = 1001;
const MENU_TAB_CHAT: u32 = 1002;
const MENU_TAB_NEWS: u32 = 1003;
const MENU_TAB_TRENDING: u32 = 1004;
const MENU_TAB_CLOUD: u32 = 1005;
const MENU_TAB_SETTINGS: u32 = 1006;
const MENU_FLIP_SIDE: u32 = 1007;
const MENU_HIDE_CAPSULE: u32 = 1008;

static QUICK_CHAT_SHOWN_AT_MS: AtomicU64 = AtomicU64::new(0);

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

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbenchStateSnapshot {
    main_visible: bool,
    main_maximized: bool,
    quick_chat_visible: bool,
    capsule: CapsuleConfig,
    hotkey_enabled: bool,
    hotkey_registered: bool,
    hotkey_error: Option<String>,
    fullscreen_hidden: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NavigatePayload {
    tab: String,
    section: Option<String>,
    chat_id: Option<String>,
}

struct WorkbenchInner {
    capsule: CapsuleConfig,
    hotkey_enabled: bool,
    hotkey_registered: bool,
    hotkey_error: Option<String>,
    quick_chat_height: f64,
    fullscreen_hidden: bool,
    last_emitted_snapshot: Option<WorkbenchStateSnapshot>,
}

impl WorkbenchInner {
    fn matches_last_emitted(
        &self,
        main_visible: bool,
        main_maximized: bool,
        quick_chat_visible: bool,
    ) -> bool {
        let Some(last) = self.last_emitted_snapshot.as_ref() else {
            return false;
        };
        last.main_visible == main_visible
            && last.main_maximized == main_maximized
            && last.quick_chat_visible == quick_chat_visible
            && last.capsule == self.capsule
            && last.hotkey_enabled == self.hotkey_enabled
            && last.hotkey_registered == self.hotkey_registered
            && last.hotkey_error == self.hotkey_error
            && last.fullscreen_hidden == self.fullscreen_hidden
    }

    fn build_snapshot(
        &self,
        main_visible: bool,
        main_maximized: bool,
        quick_chat_visible: bool,
    ) -> WorkbenchStateSnapshot {
        WorkbenchStateSnapshot {
            main_visible,
            main_maximized,
            quick_chat_visible,
            capsule: self.capsule,
            hotkey_enabled: self.hotkey_enabled,
            hotkey_registered: self.hotkey_registered,
            hotkey_error: self.hotkey_error.clone(),
            fullscreen_hidden: self.fullscreen_hidden,
        }
    }
}

pub(crate) struct WorkbenchState {
    inner: Mutex<WorkbenchInner>,
    fullscreen_watch: win32::FullscreenWatchControl,
}

impl Default for WorkbenchState {
    fn default() -> Self {
        let capsule = CapsuleConfig::default();
        Self {
            fullscreen_watch: win32::FullscreenWatchControl::new(capsule.enabled),
            inner: Mutex::new(WorkbenchInner {
                capsule,
                hotkey_enabled: true,
                hotkey_registered: false,
                hotkey_error: None,
                quick_chat_height: QUICK_CHAT_DEFAULT_LOGICAL_HEIGHT,
                fullscreen_hidden: false,
                last_emitted_snapshot: None,
            }),
        }
    }
}

impl WorkbenchState {
    pub(crate) fn apply_initial_config(&self, capsule: CapsuleConfig, hotkey_enabled: bool) {
        let clean = capsule.sanitized();
        if let Ok(mut guard) = self.inner.lock() {
            guard.capsule = clean;
            guard.hotkey_enabled = hotkey_enabled;
        }
        self.fullscreen_watch.set_enabled(clean.enabled);
    }

    pub(crate) fn capsule(&self) -> CapsuleConfig {
        self.inner.lock().map(|g| g.capsule).unwrap_or_default()
    }

    pub(crate) fn set_capsule(&self, capsule: CapsuleConfig) -> CapsuleConfig {
        let clean = capsule.sanitized();
        let prev_enabled = if let Ok(mut guard) = self.inner.lock() {
            let prev = guard.capsule.enabled;
            guard.capsule = clean;
            prev
        } else {
            !clean.enabled
        };
        if prev_enabled != clean.enabled {
            self.fullscreen_watch.set_enabled(clean.enabled);
        }
        clean
    }

    fn fullscreen_watch_control(&self) -> win32::FullscreenWatchControl {
        self.fullscreen_watch.clone()
    }

    pub(crate) fn hotkey_enabled(&self) -> bool {
        self.inner.lock().map(|g| g.hotkey_enabled).unwrap_or(true)
    }

    pub(crate) fn set_hotkey_status(&self, enabled: bool, registered: bool, error: Option<String>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.hotkey_enabled = enabled;
            guard.hotkey_registered = registered;
            guard.hotkey_error = error;
        }
    }

    pub(crate) fn set_quick_chat_height(&self, height: f64) -> f64 {
        let clamped = height.clamp(QUICK_CHAT_MIN_LOGICAL_HEIGHT, QUICK_CHAT_MAX_LOGICAL_HEIGHT);
        if let Ok(mut guard) = self.inner.lock() {
            guard.quick_chat_height = clamped;
        }
        clamped
    }

    pub(crate) fn quick_chat_height(&self) -> f64 {
        self.inner
            .lock()
            .map(|g| g.quick_chat_height)
            .unwrap_or(QUICK_CHAT_DEFAULT_LOGICAL_HEIGHT)
    }

    pub(crate) fn set_fullscreen_hidden(&self, hidden: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.fullscreen_hidden = hidden;
        }
    }

    pub(crate) fn fullscreen_hidden(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.fullscreen_hidden)
            .unwrap_or(false)
    }

    fn window_visibility_flags(app: &AppHandle) -> (bool, bool, bool) {
        let main_win = app.get_webview_window(MAIN_LABEL);
        let main_visible = main_win
            .as_ref()
            .and_then(|w| w.hwnd().ok())
            .is_some_and(|h| win32::is_window_effectively_shown(h.0.cast()));
        let main_maximized = main_win
            .as_ref()
            .and_then(|w| w.is_maximized().ok())
            .unwrap_or(false);
        let quick_chat_visible = app
            .get_webview_window(QUICK_CHAT_LABEL)
            .and_then(|w| w.hwnd().ok())
            .is_some_and(|h| win32::is_window_effectively_shown(h.0.cast()));
        (main_visible, main_maximized, quick_chat_visible)
    }

    pub(crate) fn snapshot(&self, app: &AppHandle) -> WorkbenchStateSnapshot {
        let (main_visible, main_maximized, quick_chat_visible) = Self::window_visibility_flags(app);
        self.snapshot_with_flags(main_visible, main_maximized, quick_chat_visible)
    }

    fn snapshot_with_flags(
        &self,
        main_visible: bool,
        main_maximized: bool,
        quick_chat_visible: bool,
    ) -> WorkbenchStateSnapshot {
        let Ok(guard) = self.inner.lock() else {
            return WorkbenchStateSnapshot {
                main_visible,
                main_maximized,
                quick_chat_visible,
                capsule: CapsuleConfig::default(),
                hotkey_enabled: true,
                hotkey_registered: false,
                hotkey_error: None,
                fullscreen_hidden: false,
            };
        };
        guard.build_snapshot(main_visible, main_maximized, quick_chat_visible)
    }

    fn snapshot_and_mark_emitted(&self, app: &AppHandle) -> (WorkbenchStateSnapshot, bool) {
        let (main_visible, main_maximized, quick_chat_visible) = Self::window_visibility_flags(app);
        self.snapshot_and_mark_emitted_with_flags(main_visible, main_maximized, quick_chat_visible)
    }

    fn snapshot_and_mark_emitted_with_flags(
        &self,
        main_visible: bool,
        main_maximized: bool,
        quick_chat_visible: bool,
    ) -> (WorkbenchStateSnapshot, bool) {
        let Ok(mut guard) = self.inner.lock() else {
            return (
                WorkbenchStateSnapshot {
                    main_visible,
                    main_maximized,
                    quick_chat_visible,
                    capsule: CapsuleConfig::default(),
                    hotkey_enabled: true,
                    hotkey_registered: false,
                    hotkey_error: None,
                    fullscreen_hidden: false,
                },
                true,
            );
        };
        let changed = !guard.matches_last_emitted(main_visible, main_maximized, quick_chat_visible);
        let snapshot = guard.build_snapshot(main_visible, main_maximized, quick_chat_visible);
        if changed {
            guard.last_emitted_snapshot = Some(snapshot.clone());
        }
        (snapshot, changed)
    }

    fn take_changed_snapshot(&self, app: &AppHandle) -> Option<WorkbenchStateSnapshot> {
        let (main_visible, main_maximized, quick_chat_visible) = Self::window_visibility_flags(app);
        self.take_changed_snapshot_with_flags(main_visible, main_maximized, quick_chat_visible)
    }

    fn take_changed_snapshot_with_flags(
        &self,
        main_visible: bool,
        main_maximized: bool,
        quick_chat_visible: bool,
    ) -> Option<WorkbenchStateSnapshot> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        if guard.matches_last_emitted(main_visible, main_maximized, quick_chat_visible) {
            return None;
        }
        let snapshot = guard.build_snapshot(main_visible, main_maximized, quick_chat_visible);
        guard.last_emitted_snapshot = Some(snapshot.clone());
        Some(snapshot)
    }
}

fn emit_workbench_state(app: &AppHandle) -> WorkbenchStateSnapshot {
    let (snapshot, changed) = app.state::<WorkbenchState>().snapshot_and_mark_emitted(app);
    if changed {
        let _ = app.emit("trove:workbench-state", &snapshot);
    }
    snapshot
}

fn emit_workbench_state_if_changed(app: &AppHandle) {
    if let Some(snapshot) = app.state::<WorkbenchState>().take_changed_snapshot(app) {
        let _ = app.emit("trove:workbench-state", &snapshot);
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
        .get_webview_window(MAIN_LABEL)
        .ok_or_else(|| "找不到主工作台窗口".to_string())?;
    primary_work_area(&window)
        .map_err(|error| format!("无法读取显示器信息（{error}）"))?
        .map(|(_, info)| info)
        .ok_or_else(|| "无法读取主显示器信息".into())
}

#[tauri::command]
pub(crate) fn get_workbench_state(app: AppHandle) -> WorkbenchStateSnapshot {
    app.state::<WorkbenchState>().snapshot(&app)
}

fn run_on_main_sync<T, F>(app: &AppHandle, task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(task());
    })
    .map_err(|e| format!("无法调度主线程窗口操作（{e}）"))?;
    rx.recv()
        .map_err(|_| "主线程窗口操作未返回结果".to_string())?
}

#[tauri::command]
pub(crate) async fn show_main_workbench(
    app: AppHandle,
    tab: Option<String>,
    section: Option<String>,
) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        restore_main_window(&handle, tab.as_deref(), section.as_deref(), None)?;
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn toggle_main_workbench(
    app: AppHandle,
) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        toggle_main_window(&handle)?;
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn hide_main_workbench(app: AppHandle) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        hide_main_window(&handle);
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn minimize_main_workbench(
    app: AppHandle,
) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        if let Some(main) = handle.get_webview_window(MAIN_LABEL) {
            let _ = main.minimize();
        }
        crate::cloud::drive_ops::on_main_window_hidden(&handle);
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn toggle_maximize_main_workbench(
    app: AppHandle,
) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        if let Some(main) = handle.get_webview_window(MAIN_LABEL) {
            // Ensure Tauri/Tao considers the window visible before maximizing/unmaximizing.
            let _ = main.show();
            if main.is_maximized().unwrap_or(false) {
                let _ = main.unmaximize();
            } else {
                let _ = main.maximize();
            }
        }
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn open_quick_chat(app: AppHandle) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        show_quick_chat_window(&handle)?;
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn hide_quick_chat(app: AppHandle) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        hide_quick_chat_window(&handle);
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn toggle_quick_chat(app: AppHandle) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        toggle_quick_chat_window(&handle)?;
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn set_quick_chat_height(app: AppHandle, height: f64) -> Result<(), String> {
    let clamped = app.state::<WorkbenchState>().set_quick_chat_height(height);
    let Some(win) = app.get_webview_window(QUICK_CHAT_LABEL) else {
        return Ok(());
    };
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return Ok(());
    };
    let Some((area, info)) = primary_work_area(&main).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    let scale = info.scale_factor.max(0.5);
    let width = (QUICK_CHAT_LOGICAL_WIDTH * scale)
        .min((area.width as f64 - 48.0 * scale).max(360.0 * scale))
        .round() as i32;
    let height_px = (clamped * scale)
        .min((area.height as f64 - 96.0 * scale).max(76.0 * scale))
        .round() as i32;
    if let Ok(hwnd) = win.hwnd() {
        let _ = win32::resize_window_keep_pos(hwnd.0.cast(), width, height_px);
    } else {
        let _ = win.set_size(PhysicalSize::new(width as u32, height_px as u32));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn handoff_quick_chat_to_main(
    app: AppHandle,
    chat_id: Option<String>,
) -> Result<WorkbenchStateSnapshot, String> {
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        hide_quick_chat_window(&handle);
        restore_main_window(&handle, Some("chat"), None, chat_id.as_deref())?;
        Ok(emit_workbench_state(&handle))
    })
}

#[tauri::command]
pub(crate) async fn drag_edge_capsule(app: AppHandle) -> Result<WorkbenchStateSnapshot, String> {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return Err("找不到主工作台窗口".into());
    };
    let Some((area, info)) = primary_work_area(&main).map_err(|e| e.to_string())? else {
        return Err("无法获取主屏工作区".into());
    };
    let mut pt = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } == 0 {
        return Err("无法读取光标坐标".into());
    }
    let state = app.state::<WorkbenchState>();
    let current = state.capsule();
    let updated = capsule_from_cursor(area, info.scale_factor, pt.x, pt.y, current.enabled);
    state.set_capsule(updated);
    position_capsule_window_in_area(&app, area, info.scale_factor, false)
        .map_err(|e| e.to_string())?;
    // Return the live snapshot directly to the dragging capsule window without
    // broadcasting to main/quick-chat every frame; `commit_edge_capsule` broadcasts once on drop.
    Ok(state.snapshot(&app))
}

#[tauri::command]
pub(crate) async fn commit_edge_capsule(app: AppHandle) -> Result<WorkbenchStateSnapshot, String> {
    position_capsule_window(&app, false).map_err(|e| e.to_string())?;
    let capsule = app.state::<WorkbenchState>().capsule();
    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_capsule_config(&app_for_save, capsule)
    })
    .await
    .map_err(|e| format!("保存侧边胶囊位置失败（{e}）"))??;
    Ok(emit_workbench_state(&app))
}

async fn set_edge_capsule_enabled_internal(
    app: AppHandle,
    enabled: bool,
) -> Result<WorkbenchStateSnapshot, String> {
    let state = app.state::<WorkbenchState>();
    let mut cfg = state.capsule();
    cfg.enabled = enabled;
    let saved = state.set_capsule(cfg);
    let handle = app.clone();
    run_on_main_sync(&app, move || sync_capsule_visibility(&handle))?;
    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_capsule_config(&app_for_save, saved)
    })
    .await
    .map_err(|e| format!("保存侧边胶囊开关失败（{e}）"))??;
    Ok(emit_workbench_state(&app))
}

#[tauri::command]
pub(crate) async fn set_edge_capsule_enabled(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
) -> Result<WorkbenchStateSnapshot, String> {
    ensure_main_window(&window)?;
    set_edge_capsule_enabled_internal(app, enabled).await
}

async fn set_edge_capsule_side_internal(
    app: AppHandle,
    side: EdgeSide,
) -> Result<WorkbenchStateSnapshot, String> {
    let state = app.state::<WorkbenchState>();
    let mut cfg = state.capsule();
    cfg.side = side;
    let saved = state.set_capsule(cfg);
    position_capsule_window(&app, false).map_err(|e| e.to_string())?;
    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_capsule_config(&app_for_save, saved)
    })
    .await
    .map_err(|e| format!("保存侧边胶囊停靠位置失败（{e}）"))??;
    Ok(emit_workbench_state(&app))
}

#[tauri::command]
pub(crate) async fn set_edge_capsule_side(
    window: WebviewWindow,
    app: AppHandle,
    side: EdgeSide,
) -> Result<WorkbenchStateSnapshot, String> {
    ensure_main_window(&window)?;
    set_edge_capsule_side_internal(app, side).await
}

async fn reset_edge_capsule_internal(app: AppHandle) -> Result<WorkbenchStateSnapshot, String> {
    let state = app.state::<WorkbenchState>();
    let saved = state.set_capsule(CapsuleConfig::default());
    let handle = app.clone();
    run_on_main_sync(&app, move || {
        sync_capsule_visibility(&handle)?;
        position_capsule_window(&handle, true).map_err(|e| e.to_string())
    })?;
    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_capsule_config(&app_for_save, saved)
    })
    .await
    .map_err(|e| format!("保存侧边胶囊位置失败（{e}）"))??;
    Ok(emit_workbench_state(&app))
}

#[tauri::command]
pub(crate) async fn reset_edge_capsule(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<WorkbenchStateSnapshot, String> {
    ensure_main_window(&window)?;
    reset_edge_capsule_internal(app).await
}

#[tauri::command]
pub(crate) async fn open_capsule_menu(
    app: AppHandle,
    from_keyboard: Option<bool>,
) -> Result<(), String> {
    let keyboard = from_keyboard.unwrap_or(false);
    let app_handle = app.clone();
    app.run_on_main_thread(move || {
        let Some(capsule) = app_handle.get_webview_window(CAPSULE_LABEL) else {
            return;
        };
        let Ok(hwnd) = capsule.hwnd() else {
            return;
        };
        let current = app_handle.state::<WorkbenchState>().capsule();
        let flip_label = match current.side {
            EdgeSide::Right => "移至左侧边缘",
            EdgeSide::Left => "移至右侧边缘",
        };
        let entries = [
            (MENU_QUICK_CHAT, Some("快捷对话\tAlt+Space")),
            (0, None),
            (MENU_TAB_CHAT, Some("对话")),
            (MENU_TAB_NEWS, Some("每日新闻")),
            (MENU_TAB_TRENDING, Some("GitHub 热榜")),
            (MENU_TAB_CLOUD, Some("云匣")),
            (MENU_TAB_SETTINGS, Some("设置")),
            (0, None),
            (MENU_FLIP_SIDE, Some(flip_label)),
            (MENU_HIDE_CAPSULE, Some("隐藏侧边胶囊")),
        ];
        let owner: HWND = hwnd.0.cast();
        let anchor = if keyboard {
            win32::get_window_rect(owner).map(|(left, top, right, _bottom)| {
                win32::capsule_keyboard_menu_anchor(
                    left,
                    top,
                    right,
                    current.side == EdgeSide::Right,
                )
            })
        } else {
            None
        };
        let chosen = win32::show_native_popup_menu(owner, &entries, anchor);
        match chosen {
            MENU_QUICK_CHAT => {
                let _ = show_quick_chat_window(&app_handle);
                emit_workbench_state_if_changed(&app_handle);
            }
            MENU_TAB_CHAT => {
                let _ = restore_main_window(&app_handle, Some("chat"), None, None);
                emit_workbench_state_if_changed(&app_handle);
            }
            MENU_TAB_NEWS => {
                let _ = restore_main_window(&app_handle, Some("news"), None, None);
                emit_workbench_state_if_changed(&app_handle);
            }
            MENU_TAB_TRENDING => {
                let _ = restore_main_window(&app_handle, Some("trending"), None, None);
                emit_workbench_state_if_changed(&app_handle);
            }
            MENU_TAB_CLOUD => {
                let _ = restore_main_window(&app_handle, Some("cloud"), None, None);
                emit_workbench_state_if_changed(&app_handle);
            }
            MENU_TAB_SETTINGS => {
                let _ = restore_main_window(&app_handle, Some("settings"), None, None);
                emit_workbench_state_if_changed(&app_handle);
            }
            MENU_FLIP_SIDE => {
                let next_side = match current.side {
                    EdgeSide::Right => EdgeSide::Left,
                    EdgeSide::Left => EdgeSide::Right,
                };
                let handle = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = set_edge_capsule_side_internal(handle, next_side).await;
                });
            }
            MENU_HIDE_CAPSULE => {
                let handle = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = set_edge_capsule_enabled_internal(handle, false).await;
                });
            }
            _ => {}
        }
    })
    .map_err(|e| format!("无法打开胶囊菜单（{e}）"))
}

#[tauri::command]
pub(crate) async fn set_quick_chat_hotkey_enabled(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
) -> Result<WorkbenchStateSnapshot, String> {
    ensure_main_window(&window)?;
    let apply_handle = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let outcome = apply_hotkey_on_main(&apply_handle, enabled);
        let _ = tx.send(outcome);
    })
    .map_err(|e| format!("无法在主线程更新快捷键（{e}）"))?;
    let outcome = rx
        .recv()
        .map_err(|_| "更新快捷键时主线程未响应".to_string())?;

    let app_for_save = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        hud_config::persist_quick_chat_hotkey(&app_for_save, enabled)
    })
    .await
    .map_err(|e| format!("保存快捷键设置失败（{e}）"))??;

    let snapshot = emit_workbench_state(&app);
    if let Err(err) = outcome {
        return Err(err);
    }
    Ok(snapshot)
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatUpdatedPayload {
    #[serde(default)]
    active_id: Option<String>,
    #[serde(default)]
    sender: Option<String>,
}

fn validate_chat_updated_payload(
    event: &str,
    payload: serde_json::Value,
) -> Result<ChatUpdatedPayload, String> {
    if event != "jarvis:chat-updated" {
        return Err("不支持的内部同步事件".into());
    }
    let parsed: ChatUpdatedPayload =
        serde_json::from_value(payload).map_err(|_| "同步事件载荷格式无效".to_string())?;
    for field in [parsed.active_id.as_deref(), parsed.sender.as_deref()]
        .into_iter()
        .flatten()
    {
        if field.len() > 128 || field.chars().any(char::is_control) {
            return Err("同步事件载荷字段超出安全限制".into());
        }
    }
    Ok(parsed)
}

#[tauri::command]
pub(crate) fn broadcast_event(
    window: WebviewWindow,
    app: AppHandle,
    event: String,
    payload: serde_json::Value,
) -> Result<(), String> {
    ensure_chat_window(&window)?;
    let validated = validate_chat_updated_payload(&event, payload)?;
    app.emit(&event, validated)
        .map_err(|e| format!("无法广播事件（{e}）"))
}

fn apply_hotkey_on_main(app: &AppHandle, enabled: bool) -> Result<bool, String> {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return Err("找不到主工作台窗口".into());
    };
    let hwnd = main
        .hwnd()
        .map_err(|e| format!("无法获取主窗口句柄（{e}）"))?;
    match win32::set_quick_chat_hotkey(hwnd.0.cast(), enabled) {
        Ok(registered) => {
            app.state::<WorkbenchState>()
                .set_hotkey_status(enabled, registered, None);
            Ok(registered)
        }
        Err(error) => {
            app.state::<WorkbenchState>()
                .set_hotkey_status(enabled, false, Some(error.clone()));
            diagnostics::log_warn("desktop", &error);
            Err(error)
        }
    }
}

fn hide_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window(MAIN_LABEL) {
        let _ = main.hide();
        if let Ok(hwnd) = main.hwnd() {
            win32::hide_window(hwnd.0.cast());
        }
    }
    crate::cloud::drive_ops::on_main_window_hidden(app);
}

fn restore_main_window(
    app: &AppHandle,
    tab: Option<&str>,
    section: Option<&str>,
    chat_id: Option<&str>,
) -> Result<(), String> {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return Err("找不到主工作台窗口".into());
    };
    // Always sync Tauri/Tao internal visibility state first so hide()/maximize() work reliably.
    let _ = main.unminimize();
    let _ = main.show();
    if let Ok(hwnd) = main.hwnd() {
        win32::restore_and_focus_window(hwnd.0.cast());
    } else {
        let _ = main.set_focus();
    }
    if let Some(target_tab) = tab
        && !target_tab.is_empty()
    {
        let _ = main.emit(
            "trove:navigate",
            NavigatePayload {
                tab: target_tab.to_string(),
                section: section.map(ToString::to_string),
                chat_id: chat_id.map(ToString::to_string),
            },
        );
    }
    Ok(())
}

fn toggle_main_window(app: &AppHandle) -> Result<(), String> {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return Err("找不到主工作台窗口".into());
    };
    let is_shown = main
        .hwnd()
        .ok()
        .is_some_and(|h| win32::is_window_effectively_shown(h.0.cast()));
    let fg_is_own = win32::is_foreground_owned_by_current_process();
    if is_shown && fg_is_own {
        hide_main_window(app);
        Ok(())
    } else {
        restore_main_window(app, None, None, None)
    }
}

fn position_quick_chat_window(app: &AppHandle, win: &WebviewWindow) -> Result<(), String> {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return Ok(());
    };
    let Some((area, info)) = primary_work_area(&main).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    let scale = info.scale_factor.max(0.5);
    let logical_h = app.state::<WorkbenchState>().quick_chat_height();
    let width = (QUICK_CHAT_LOGICAL_WIDTH * scale)
        .min((area.width as f64 - 48.0 * scale).max(360.0 * scale))
        .round() as i32;
    let height = (logical_h * scale)
        .min((area.height as f64 - 96.0 * scale).max(76.0 * scale))
        .round() as i32;
    let x = area.x + ((area.width as i32 - width) / 2).max(0);
    let y = area.y + ((area.height as f64 * 0.14).round() as i32).max(24);
    let max_y = (area.y + area.height as i32 - height - 24).max(area.y + 12);
    let clamped_y = y.min(max_y);

    if let Ok(hwnd) = win.hwnd() {
        let _ = win32::move_resize_window(hwnd.0.cast(), x, clamped_y, width, height, false);
    } else {
        let _ = win.set_size(PhysicalSize::new(width as u32, height as u32));
        let _ = win.set_position(PhysicalPosition::new(x, clamped_y));
    }
    Ok(())
}

fn show_quick_chat_window(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(QUICK_CHAT_LABEL) {
        // Keep the user's dragged position as long as it remains inside the primary work area.
        let needs_reposition = match (
            existing.hwnd().ok(),
            app.get_webview_window(MAIN_LABEL)
                .and_then(|m| primary_work_area(&m).ok().flatten()),
        ) {
            (Some(hwnd), Some((area, _))) => !win32::is_window_inside_work_area(
                hwnd.0.cast(),
                area.x,
                area.y,
                area.width as i32,
                area.height as i32,
            ),
            _ => true,
        };
        if needs_reposition {
            position_quick_chat_window(app, &existing)?;
        }
        QUICK_CHAT_SHOWN_AT_MS.store(now_ms(), Ordering::Relaxed);
        let _ = existing.show();
        if let Ok(hwnd) = existing.hwnd() {
            win32::show_topmost_and_focus(hwnd.0.cast());
        } else {
            let _ = existing.set_focus();
        }
        let _ = existing.emit("trove:quick-chat-shown", ());
        return Ok(());
    }

    let created = WebviewWindowBuilder::new(
        app,
        QUICK_CHAT_LABEL,
        WebviewUrl::App("index.html?view=quick-chat".into()),
    )
    .title("Trove 快捷对话")
    .inner_size(QUICK_CHAT_LOGICAL_WIDTH, QUICK_CHAT_DEFAULT_LOGICAL_HEIGHT)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .on_navigation(|url| {
        let ok = is_allowed_app_navigation(url, cfg!(debug_assertions));
        if !ok {
            diagnostics::log_warn(
                "security",
                format!("已拦截 quick-chat 外部导航请求（{}）", url.scheme()),
            );
        }
        ok
    })
    .on_new_window(|url, _| {
        diagnostics::log_warn(
            "security",
            format!("已拦截 quick-chat 新窗口请求（{}）", url.scheme()),
        );
        NewWindowResponse::Deny
    })
    .build()
    .map_err(|e| format!("无法创建快捷对话浮窗（{e}）"))?;

    if let Ok(hwnd) = created.hwnd() {
        win32::configure_quick_chat_window_style(hwnd.0.cast());
    }
    position_quick_chat_window(app, &created)?;

    let win_clone = created.clone();
    let app_clone = app.clone();
    created.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            let shown_age = now_ms().saturating_sub(QUICK_CHAT_SHOWN_AT_MS.load(Ordering::Relaxed));
            if shown_age < 260 {
                return;
            }
            let _ = win_clone.hide();
            if let Ok(hwnd) = win_clone.hwnd() {
                win32::hide_window(hwnd.0.cast());
            }
            emit_workbench_state_if_changed(&app_clone);
        }
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = win_clone.hide();
            if let Ok(hwnd) = win_clone.hwnd() {
                win32::hide_window(hwnd.0.cast());
            }
            emit_workbench_state_if_changed(&app_clone);
        }
        _ => {}
    });

    QUICK_CHAT_SHOWN_AT_MS.store(now_ms(), Ordering::Relaxed);
    let _ = created.show();
    if let Ok(hwnd) = created.hwnd() {
        win32::show_topmost_and_focus(hwnd.0.cast());
    } else {
        let _ = created.set_focus();
    }
    let _ = created.emit("trove:quick-chat-shown", ());
    Ok(())
}

fn hide_quick_chat_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(QUICK_CHAT_LABEL) {
        let _ = win.hide();
        if let Ok(hwnd) = win.hwnd() {
            win32::hide_window(hwnd.0.cast());
        }
    }
}

fn toggle_quick_chat_window(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(QUICK_CHAT_LABEL)
        && existing
            .hwnd()
            .ok()
            .is_some_and(|h| win32::is_window_effectively_shown(h.0.cast()))
    {
        hide_quick_chat_window(app);
        return Ok(());
    }
    show_quick_chat_window(app)
}

fn ensure_capsule_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(CAPSULE_LABEL) {
        return Ok(existing);
    }
    let capsule = WebviewWindowBuilder::new(
        app,
        CAPSULE_LABEL,
        WebviewUrl::App("index.html?view=capsule".into()),
    )
    .title("Trove 侧边入口")
    .inner_size(CAPSULE_LOGICAL_WIDTH as f64, CAPSULE_LOGICAL_HEIGHT as f64)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .on_navigation(|url| {
        let ok = is_allowed_app_navigation(url, cfg!(debug_assertions));
        if !ok {
            diagnostics::log_warn(
                "security",
                format!("已拦截 edge-capsule 外部导航请求（{}）", url.scheme()),
            );
        }
        ok
    })
    .on_new_window(|url, _| {
        diagnostics::log_warn(
            "security",
            format!("已拦截 edge-capsule 新窗口请求（{}）", url.scheme()),
        );
        NewWindowResponse::Deny
    })
    .build()
    .map_err(|e| format!("无法创建侧边悬浮胶囊窗口（{e}）"))?;

    if let Ok(hwnd) = capsule.hwnd() {
        win32::configure_capsule_window_style(hwnd.0.cast());
    }
    let cap_clone = capsule.clone();
    capsule.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = cap_clone.hide();
        }
    });
    Ok(capsule)
}

fn position_capsule_window(app: &AppHandle, update_size: bool) -> tauri::Result<()> {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return Ok(());
    };
    let Some((area, info)) = primary_work_area(&main)? else {
        return Ok(());
    };
    position_capsule_window_in_area(app, area, info.scale_factor, update_size)
}

fn position_capsule_window_in_area(
    app: &AppHandle,
    area: WorkAreaRect,
    scale_factor: f64,
    update_size: bool,
) -> tauri::Result<()> {
    let Some(capsule) = app.get_webview_window(CAPSULE_LABEL) else {
        return Ok(());
    };
    let state = app.state::<WorkbenchState>();
    let cfg = state.capsule();
    let rect = resolve_capsule_rect(area, cfg, scale_factor);
    state.set_capsule(CapsuleConfig {
        enabled: cfg.enabled,
        side: rect.side,
        y_ratio: rect.y_ratio,
    });
    if let Ok(hwnd) = capsule.hwnd() {
        let _ = win32::move_resize_window(
            hwnd.0.cast(),
            rect.x,
            rect.y,
            rect.width as i32,
            rect.height as i32,
            !update_size,
        );
    } else {
        if update_size {
            let _ = capsule.set_size(PhysicalSize::new(rect.width, rect.height));
        }
        let _ = capsule.set_position(PhysicalPosition::new(rect.x, rect.y));
    }
    Ok(())
}

fn sync_capsule_visibility(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<WorkbenchState>();
    let should_show = state.capsule().enabled && !state.fullscreen_hidden();
    if should_show {
        let capsule = ensure_capsule_window(app)?;
        let _ = position_capsule_window(app, true);
        if let Ok(hwnd) = capsule.hwnd() {
            win32::configure_capsule_window_style(hwnd.0.cast());
            win32::show_capsule_noactivate(hwnd.0.cast());
        } else {
            let _ = capsule.show();
        }
    } else if let Some(capsule) = app.get_webview_window(CAPSULE_LABEL) {
        if let Ok(hwnd) = capsule.hwnd() {
            win32::hide_window(hwnd.0.cast());
        } else {
            let _ = capsule.hide();
        }
    }
    Ok(())
}

pub(crate) fn refit_on_display_change(app: &AppHandle) -> tauri::Result<()> {
    position_capsule_window(app, true)?;
    if let Some(qc) = app.get_webview_window(QUICK_CHAT_LABEL)
        && qc
            .hwnd()
            .ok()
            .is_some_and(|h| win32::is_window_effectively_shown(h.0.cast()))
    {
        let _ = position_quick_chat_window(app, &qc);
    }
    Ok(())
}

#[allow(dead_code)]
pub(crate) struct FullscreenMonitor(win32::FullscreenWatcher);

impl FullscreenMonitor {
    pub(crate) fn start(app: AppHandle) -> io::Result<Self> {
        let watch_control = app.state::<WorkbenchState>().fullscreen_watch_control();
        let watcher = win32::FullscreenWatcher::start(watch_control, move |fullscreen| {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                handle
                    .state::<WorkbenchState>()
                    .set_fullscreen_hidden(fullscreen);
                if let Err(error) = sync_capsule_visibility(&handle) {
                    diagnostics::log_warn(
                        "desktop",
                        format!("全屏状态变化时更新侧边胶囊失败：{error}"),
                    );
                }
                emit_workbench_state_if_changed(&handle);
            });
        })?;
        Ok(Self(watcher))
    }
}

pub fn setup(app: &App, main: &WebviewWindow, autostart_launch: bool) -> tauri::Result<()> {
    if let Ok(hwnd) = main.hwnd() {
        win32::apply_rounded_corners(hwnd.0.cast());
    }

    // Intercept OS close (X / Alt+F4) so closing hides to tray while keeping drafts & unlocked vault alive.
    let main_close = main.clone();
    let app_events = app.handle().clone();
    main.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = main_close.hide();
            if let Ok(hwnd) = main_close.hwnd() {
                win32::hide_window(hwnd.0.cast());
            }
            crate::cloud::drive_ops::on_main_window_hidden(&app_events);
            emit_workbench_state_if_changed(&app_events);
        }
        WindowEvent::ScaleFactorChanged { .. } => {
            if let Err(error) = refit_on_display_change(&app_events) {
                diagnostics::log_warn("desktop", format!("DPI 变化后重适配失败：{error}"));
            }
        }
        WindowEvent::Resized(_) => {
            if main_close.is_minimized().unwrap_or(false) {
                crate::cloud::drive_ops::on_main_window_hidden(&app_events);
            }
            emit_workbench_state_if_changed(&app_events);
        }
        WindowEvent::Focused(_) => {
            emit_workbench_state_if_changed(&app_events);
        }
        _ => {}
    });

    // System Tray: left-click toggles Main Workbench, right-click opens clean menu.
    let open_main = MenuItem::with_id(app, "open-main", "打开主工作台", true, None::<&str>)?;
    let quick_chat = MenuItem::with_id(
        app,
        "quick-chat",
        "快捷对话 (Alt+Space)",
        true,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let toggle_capsule = MenuItem::with_id(
        app,
        "toggle-capsule",
        "显示/隐藏侧边胶囊",
        true,
        None::<&str>,
    )?;
    let reset_capsule =
        MenuItem::with_id(app, "reset-capsule", "重置侧边胶囊位置", true, None::<&str>)?;
    let open_logs = MenuItem::with_id(app, "open-logs", "打开日志目录", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "退出 Trove", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open_main,
            &quick_chat,
            &settings,
            &toggle_capsule,
            &reset_capsule,
            &open_logs,
            &exit,
        ],
    )?;

    let mut tray = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Trove · 案匣")
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app_handle = tray.app_handle().clone();
                let handle = app_handle.clone();
                let _ = app_handle.run_on_main_thread(move || {
                    let _ = toggle_main_window(&handle);
                    emit_workbench_state_if_changed(&handle);
                });
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open-main" => {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let _ = restore_main_window(&handle, None, None, None);
                    emit_workbench_state_if_changed(&handle);
                });
            }
            "quick-chat" => {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let _ = show_quick_chat_window(&handle);
                    emit_workbench_state_if_changed(&handle);
                });
            }
            "settings" => {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let _ = restore_main_window(&handle, Some("settings"), None, None);
                    emit_workbench_state_if_changed(&handle);
                });
            }
            "toggle-capsule" => {
                let handle = app.clone();
                let next = !app.state::<WorkbenchState>().capsule().enabled;
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = set_edge_capsule_enabled_internal(handle, next).await {
                        diagnostics::log_warn("desktop", format!("托盘切换侧边胶囊失败：{error}"));
                    }
                });
            }
            "reset-capsule" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = reset_edge_capsule_internal(handle).await {
                        diagnostics::log_warn("desktop", format!("托盘重置侧边胶囊失败：{error}"));
                    }
                });
            }
            "open-logs" => {
                tauri::async_runtime::spawn(async {
                    if let Err(error) = diagnostics::open_logs_dir_internal().await {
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

    // Install clean main-window subclass (hotkey + single-instance wake + display change).
    // All actions defer to the next event-loop tick via `run_on_main_thread` to avoid WndProc re-entrancy.
    let app_hotkey = app.handle().clone();
    let app_display = app.handle().clone();
    let app_session_end = app.handle().clone();
    let app_security_lock = app.handle().clone();
    let app_wake = app.handle().clone();
    win32::install_main_subclass(
        main.hwnd()?.0.cast(),
        win32::MainWindowCallbacks {
            on_hotkey: Some(Box::new(move || {
                let handle = app_hotkey.clone();
                let _ = app_hotkey.run_on_main_thread(move || {
                    if let Err(error) = toggle_quick_chat_window(&handle) {
                        diagnostics::log_warn(
                            "desktop",
                            format!("快捷键唤出快捷对话失败：{error}"),
                        );
                    }
                    emit_workbench_state_if_changed(&handle);
                });
            })),
            on_display_change: Some(Box::new(move || {
                let handle = app_display.clone();
                let _ = app_display.run_on_main_thread(move || {
                    if let Err(error) = refit_on_display_change(&handle) {
                        diagnostics::log_warn("desktop", format!("显示变化后重适配失败：{error}"));
                    }
                });
            })),
            on_session_end: Some(Box::new(move || {
                diagnostics::log_info("desktop", "收到系统结束会话通知，正在锁定密码本");
                crate::cloud::drive_ops::lock_vault_internal(&app_session_end, "session_lock");
            })),
            on_security_lock: Some(Box::new(move |reason| {
                diagnostics::log_info(
                    "security",
                    format!("收到系统安全事件（{reason}），正在锁定密码本"),
                );
                let handle = app_security_lock.clone();
                let _ = app_security_lock.run_on_main_thread(move || {
                    crate::cloud::drive_ops::lock_vault_internal(&handle, reason);
                });
            })),
            on_wake: Some(Box::new(move || {
                diagnostics::log_info("desktop", "收到二次启动唤醒信号，恢复主工作台窗口");
                let handle = app_wake.clone();
                let _ = app_wake.run_on_main_thread(move || {
                    let _ = restore_main_window(&handle, None, None, None);
                    emit_workbench_state_if_changed(&handle);
                });
            })),
        },
    )?;

    let hotkey_enabled = app.state::<WorkbenchState>().hotkey_enabled();
    if hotkey_enabled {
        let _ = apply_hotkey_on_main(app.handle(), true);
    }

    if let Err(error) = sync_capsule_visibility(app.handle()) {
        diagnostics::log_warn("desktop", format!("初始化侧边胶囊失败：{error}"));
    }

    if !autostart_launch {
        let _ = restore_main_window(app.handle(), None, None, None);
    }
    emit_workbench_state_if_changed(app.handle());
    Ok(())
}

pub(crate) fn notify_existing_instance() -> bool {
    let title = wide(MAIN_WINDOW_TITLE);
    unsafe {
        let hwnd = FindWindowW(null_mut(), title.as_ptr());
        if hwnd.is_null() {
            return false;
        }
        PostMessageW(hwnd, win32::WM_TROVE_WAKE, 0, 0) != 0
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
        // Keep legacy mutex name so upgrading users cannot accidentally launch duplicate instances.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_identical_workbench_state_snapshots_until_state_changes() {
        let state = WorkbenchState::default();

        // First call emits because nothing has been emitted yet.
        let first = state.take_changed_snapshot_with_flags(true, false, false);
        assert!(first.is_some());

        // Repeated resize/focus ticks with unchanged flags must not emit.
        assert!(
            state
                .take_changed_snapshot_with_flags(true, false, false)
                .is_none()
        );
        let (_, changed) = state.snapshot_and_mark_emitted_with_flags(true, false, false);
        assert!(!changed);

        // Toggling main_maximized emits once, then suppresses repeats.
        let (maxed, changed) = state.snapshot_and_mark_emitted_with_flags(true, true, false);
        assert!(changed);
        assert!(maxed.main_maximized);
        assert!(
            state
                .take_changed_snapshot_with_flags(true, true, false)
                .is_none()
        );

        // Capsule drag updates internal state without emitting, and commit emits once.
        let dragged = CapsuleConfig {
            enabled: true,
            side: EdgeSide::Left,
            y_ratio: 0.72,
        };
        state.set_capsule(dragged);
        let live_drag_snap = state.snapshot_with_flags(true, true, false);
        assert_eq!(live_drag_snap.capsule, dragged);
        let (committed, changed) = state.snapshot_and_mark_emitted_with_flags(true, true, false);
        assert!(changed);
        assert_eq!(committed.capsule, dragged);
        assert!(
            state
                .take_changed_snapshot_with_flags(true, true, false)
                .is_none()
        );
    }

    #[test]
    fn navigation_guard_allows_app_origins_and_blocks_external_escape() {
        assert!(is_allowed_app_navigation(
            &Url::parse("http://tauri.localhost/index.html?view=main").unwrap(),
            false
        ));
        assert!(is_allowed_app_navigation(
            &Url::parse("https://tauri.localhost/index.html").unwrap(),
            false
        ));
        assert!(is_allowed_app_navigation(
            &Url::parse("tauri://localhost/index.html").unwrap(),
            false
        ));
        assert!(is_allowed_app_navigation(
            &Url::parse("about:blank").unwrap(),
            false
        ));
        assert!(is_allowed_app_navigation(
            &Url::parse("http://localhost:1420/index.html?view=main").unwrap(),
            true
        ));
        // Dev server URL must be blocked in production mode.
        assert!(!is_allowed_app_navigation(
            &Url::parse("http://localhost:1420/index.html").unwrap(),
            false
        ));
        for bad in [
            "https://example.com/",
            "http://evil.localhost/",
            "file:///C:/Windows/win.ini",
            "data:image/svg+xml,<svg onload=alert(1)>",
            "javascript:alert(1)",
        ] {
            assert!(
                !is_allowed_app_navigation(&Url::parse(bad).unwrap(), true),
                "should block navigation to {bad}"
            );
        }
    }

    #[test]
    fn broadcast_event_validation_allows_only_strict_chat_updated_payload() {
        let ok = validate_chat_updated_payload(
            "jarvis:chat-updated",
            serde_json::json!({ "activeId": "chat-1", "sender": "main-1" }),
        )
        .expect("valid chat-updated payload");
        assert_eq!(ok.active_id.as_deref(), Some("chat-1"));
        assert_eq!(ok.sender.as_deref(), Some("main-1"));

        // Reject arbitrary internal event names.
        assert!(
            validate_chat_updated_payload("trove:navigate", serde_json::json!({"tab": "settings"}))
                .is_err()
        );
        assert!(
            validate_chat_updated_payload("jarvis:models-updated", serde_json::json!([])).is_err()
        );
        // Reject unknown fields or oversized/control strings.
        assert!(
            validate_chat_updated_payload(
                "jarvis:chat-updated",
                serde_json::json!({ "activeId": "1", "evil": true })
            )
            .is_err()
        );
        assert!(
            validate_chat_updated_payload(
                "jarvis:chat-updated",
                serde_json::json!({ "activeId": "a".repeat(200) })
            )
            .is_err()
        );
    }
}
