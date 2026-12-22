use std::{
    fs, io,
    path::PathBuf,
    ptr::null_mut,
    sync::{Arc, Mutex, atomic::AtomicU8},
};

use tauri::{
    App, Emitter, Manager, WebviewWindow, WindowEvent,
    menu::{Menu, MenuItem},
};
use winapi::{
    shared::{windef::HWND, winerror::ERROR_ALREADY_EXISTS},
    um::{
        errhandlingapi::{GetLastError, SetLastError},
        handleapi::CloseHandle,
        synchapi::CreateMutexW,
        winnt::HANDLE,
        winuser::{
            FindWindowExW, FindWindowW, GetShellWindow, GetWindowThreadProcessId, IsWindowVisible,
            PostMessageW, SW_HIDE, SW_SHOWNA, ShowWindowAsync,
        },
    },
};

use crate::diagnostics;

mod fullscreen;
mod layer;

pub use fullscreen::FullscreenMonitor;

const HUD_WINDOW_TITLE: &str = "J.A.R.V.I.S. Desktop";
const ICONS_MARKER_NAME: &str = "desktop-icons-hidden.marker";

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DisplayInfo {
    monitor_width: u32,
    monitor_height: u32,
    work_width: u32,
    work_height: u32,
    scale_factor: f64,
}

fn current_display_info(window: &WebviewWindow) -> tauri::Result<Option<DisplayInfo>> {
    let Some(monitor) = window.primary_monitor()? else {
        return Ok(None);
    };
    let size = monitor.size();
    let area = monitor.work_area();
    Ok(Some(DisplayInfo {
        monitor_width: size.width,
        monitor_height: size.height,
        work_width: area.size.width,
        work_height: area.size.height,
        scale_factor: monitor.scale_factor(),
    }))
}

#[tauri::command]
pub(crate) fn get_display_info(window: WebviewWindow) -> Result<DisplayInfo, String> {
    current_display_info(&window)
        .map_err(|error| format!("无法读取显示器信息（{error}）"))?
        .ok_or_else(|| "无法读取主显示器信息".into())
}

pub fn setup(app: &App, window: &WebviewWindow, visibility: Arc<AtomicU8>) -> tauri::Result<()> {
    window.set_minimizable(false)?;
    fit_workspace(window, true)?;

    let hud = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::ScaleFactorChanged { .. })
            && let Err(error) = fit_workspace(&hud, false)
        {
            diagnostics::log_warn("desktop", format!("无法调整 HUD 尺寸：{error}"));
        }
    });

    let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let refit = MenuItem::with_id(app, "refit", "重新适配屏幕", true, None::<&str>)?;
    let restore_icons =
        MenuItem::with_id(app, "restore-icons", "恢复桌面图标", true, None::<&str>)?;
    let open_logs = MenuItem::with_id(app, "open-logs", "打开日志目录", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&settings, &refit, &restore_icons, &open_logs, &exit])?;
    let mut tray = tauri::tray::TrayIconBuilder::new()
        .menu(&menu)
        .tooltip(HUD_WINDOW_TITLE)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "settings" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = restore_hud(&window);
                    let _ = window.set_focus();
                    let _ = window.emit("open-settings", ());
                }
            }
            "refit" => {
                if let Some(window) = app.get_webview_window("main")
                    && let Err(error) = restore_hud(&window)
                {
                    diagnostics::log_warn("desktop", format!("无法重新适配 HUD 屏幕：{error}"));
                }
            }
            "restore-icons" => {
                app.state::<DesktopIconsState>().restore_now();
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
    let hud_display = window.clone();
    let hud_wake = window.clone();
    let session_handle = app.handle().clone();
    layer::install(
        window.hwnd()?.0.cast(),
        visibility,
        layer::LayerCallbacks {
            on_display_change: Box::new(move || {
                if let Err(error) = fit_workspace(&hud_display, false) {
                    diagnostics::log_warn("desktop", format!("无法响应显示变化：{error}"));
                }
            }),
            on_session_end: Box::new(move || {
                diagnostics::log_info("desktop", "收到系统结束会话或关闭通知，立即恢复桌面图标");
                session_handle.state::<DesktopIconsState>().restore_now();
            }),
            on_wake: Box::new(move || {
                diagnostics::log_info("desktop", "收到二次启动唤醒信号，重新适配 HUD 窗口");
                if let Err(error) = restore_hud(&hud_wake) {
                    diagnostics::log_warn("desktop", format!("唤醒重新适配失败：{error}"));
                }
            }),
        },
    )?;
    Ok(())
}

fn fit_workspace(window: &WebviewWindow, force: bool) -> tauri::Result<()> {
    if let Some(monitor) = window.primary_monitor()? {
        let size = monitor.size();
        let area = monitor.work_area();
        let pos_changed = window.outer_position().ok() != Some(area.position);
        let size_changed = window.outer_size().ok() != Some(area.size);
        let changed = force || pos_changed || size_changed;
        if changed {
            window.set_position(area.position)?;
            window.set_size(area.size)?;
            diagnostics::log_info(
                "desktop",
                format!(
                    "主屏工作区 {}×{}（物理 {}×{}），缩放 {:.0}%",
                    area.size.width,
                    area.size.height,
                    size.width,
                    size.height,
                    monitor.scale_factor() * 100.0,
                ),
            );
        }
        let info = DisplayInfo {
            monitor_width: size.width,
            monitor_height: size.height,
            work_width: area.size.width,
            work_height: area.size.height,
            scale_factor: monitor.scale_factor(),
        };
        if let Err(error) = window.emit("hud-display-changed", info) {
            diagnostics::log_warn("desktop", format!("无法通知显示变化：{error}"));
        }
    }
    Ok(())
}

pub(crate) fn restore_hud_window(window: &WebviewWindow) -> tauri::Result<()> {
    restore_hud(window)
}

fn restore_hud(window: &WebviewWindow) -> tauri::Result<()> {
    layer::refresh(window.hwnd()?.0.cast())?;
    fit_workspace(window, true)
}

pub(crate) fn notify_existing_instance() -> bool {
    let title = wide(HUD_WINDOW_TITLE);
    unsafe {
        let hwnd = FindWindowW(null_mut(), title.as_ptr());
        if hwnd.is_null() {
            return false;
        }
        PostMessageW(hwnd, layer::WM_JARVIS_WAKE, 0, 0) != 0
    }
}

fn icons_marker_path() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|base| base.join("com.scm.jarvis-desktop").join(ICONS_MARKER_NAME))
}

fn write_icons_marker() {
    if let Some(path) = icons_marker_path() {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(&path, b"hidden");
    }
}

fn clear_icons_marker() {
    if let Some(path) = icons_marker_path() {
        let _ = fs::remove_file(path);
    }
}

/// Checks if a previous session left the hidden-icons marker without cleanly exiting.
pub(crate) fn consume_unclean_icons_marker() -> bool {
    let Some(path) = icons_marker_path() else {
        return false;
    };
    if !path.exists() {
        return false;
    }
    let _ = fs::remove_file(path);
    true
}

/// Emergency desktop icon restore used by panic hook, unclean-exit recovery, and explicit user action.
pub(crate) fn force_restore_desktop_icons() -> bool {
    clear_icons_marker();
    let Some(icons) = desktop_icons() else {
        return false;
    };
    if unsafe { IsWindowVisible(icons) } != 0 {
        return true;
    }
    unsafe { ShowWindowAsync(icons, SW_SHOWNA) != 0 }
}

#[tauri::command]
pub(crate) fn restore_desktop_icons_now(icons: tauri::State<'_, DesktopIconsState>) -> bool {
    icons.restore_now()
}

pub struct SingleInstance(HANDLE);

impl SingleInstance {
    pub fn acquire() -> io::Result<Option<Self>> {
        let name = wide("Local\\Scm.JarvisDesktop");
        // A named mutex exists until the last handle closes, including after a process crash.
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

pub struct HiddenIcons(HWND);

// HWND is an opaque OS handle used only with thread-safe ShowWindowAsync/IsWindowVisible.
unsafe impl Send for HiddenIcons {}

enum HideAttempt {
    Hidden(HiddenIcons),
    AlreadyHidden,
    ExplorerNotReady,
}

#[derive(Default)]
struct DesktopIconsInner {
    desired_hidden: bool,
    hidden: Option<HiddenIcons>,
}

#[derive(Default)]
pub struct DesktopIconsState(Mutex<DesktopIconsInner>);

impl DesktopIconsState {
    /// Returns `true` when hiding was requested but Explorer has not created its icon list yet.
    pub fn set_hidden(&self, hidden: bool) -> bool {
        let Ok(mut guard) = self.0.lock() else {
            return false;
        };
        guard.desired_hidden = hidden;
        if hidden {
            if guard.hidden.is_some() {
                return false;
            }
            match HiddenIcons::try_hide() {
                HideAttempt::Hidden(icons) => {
                    write_icons_marker();
                    guard.hidden = Some(icons);
                    false
                }
                HideAttempt::AlreadyHidden => false,
                HideAttempt::ExplorerNotReady => true,
            }
        } else {
            drop(guard.hidden.take());
            clear_icons_marker();
            false
        }
    }

    /// Retries hiding desktop icons if still desired. Returns `true` while Explorer is still not ready.
    pub fn retry_hide_if_desired(&self) -> bool {
        let Ok(mut guard) = self.0.lock() else {
            return false;
        };
        if !guard.desired_hidden || guard.hidden.is_some() {
            return false;
        }
        match HiddenIcons::try_hide() {
            HideAttempt::Hidden(icons) => {
                write_icons_marker();
                guard.hidden = Some(icons);
                false
            }
            HideAttempt::AlreadyHidden => false,
            HideAttempt::ExplorerNotReady => true,
        }
    }

    pub fn restore_now(&self) -> bool {
        if let Ok(mut guard) = self.0.lock() {
            guard.desired_hidden = false;
            drop(guard.hidden.take());
        }
        let restored = force_restore_desktop_icons();
        if restored {
            diagnostics::log_info("desktop", "已确认恢复桌面图标显示");
        } else {
            diagnostics::log_warn("desktop", "请求恢复桌面图标时未找到 Explorer 列表窗口");
        }
        restored
    }

    pub fn restore_on_exit(&self) {
        let _ = self.set_hidden(false);
    }
}

impl HiddenIcons {
    fn try_hide() -> HideAttempt {
        let Some(icons) = desktop_icons() else {
            diagnostics::log_warn("desktop", "找不到 Explorer 桌面图标列表");
            return HideAttempt::ExplorerNotReady;
        };
        if unsafe { IsWindowVisible(icons) } == 0 {
            diagnostics::log_info("desktop", "桌面图标原本已隐藏");
            return HideAttempt::AlreadyHidden;
        }
        if unsafe { ShowWindowAsync(icons, SW_HIDE) } == 0 {
            diagnostics::log_warn("desktop", "无法隐藏桌面图标");
            return HideAttempt::AlreadyHidden;
        }
        diagnostics::log_info("desktop", "已请求隐藏桌面图标");
        HideAttempt::Hidden(Self(icons))
    }
}

impl Drop for HiddenIcons {
    fn drop(&mut self) {
        clear_icons_marker();
        // Explorer can restart during a session. Restore only the view we hid.
        if desktop_icons() == Some(self.0) && unsafe { ShowWindowAsync(self.0, SW_SHOWNA) } == 0 {
            diagnostics::log_warn("desktop", "无法恢复桌面图标");
        }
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
