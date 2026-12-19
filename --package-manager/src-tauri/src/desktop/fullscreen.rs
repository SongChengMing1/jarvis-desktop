use std::{
    io,
    mem::size_of,
    ptr::null_mut,
    sync::{
        atomic::Ordering,
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use tauri::{AppHandle, Emitter, Manager};
use winapi::{
    shared::{
        minwindef::{BYTE, DWORD},
        windef::{HWND, POINT, RECT},
    },
    um::{
        dwmapi::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
        winuser::{
            GW_HWNDPREV, GWL_EXSTYLE, GetClassNameW, GetForegroundWindow,
            GetLayeredWindowAttributes, GetMonitorInfoW, GetShellWindow, GetWindow, GetWindowLongW,
            GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible, LWA_ALPHA,
            MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MonitorFromPoint, WS_EX_LAYERED,
            WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
        },
    },
};

use crate::{
    HudVisibilityState,
    occlusion::{Bounds, HudVisibility, evaluate_visibility},
};

const CHECK_INTERVAL: Duration = Duration::from_millis(300);
const PAUSED_CHECK_INTERVAL: Duration = Duration::from_millis(500);
const DWMWA_CLOAKED: DWORD = 14;
const MAX_ZORDER_WALK: usize = 512;
const OPAQUE_ALPHA_THRESHOLD: BYTE = 220;

pub struct FullscreenMonitor {
    stop: Sender<()>,
    worker: Option<JoinHandle<()>>,
}

impl FullscreenMonitor {
    pub fn start(app: AppHandle, hud_hwnd: usize) -> io::Result<Self> {
        let (stop, stopped) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("hud-occlusion".into())
            .spawn(move || {
                let mut previous = HudVisibility::Active;
                let mut occluders = Vec::with_capacity(32);
                loop {
                    let visibility = evaluate_current_visibility(hud_hwnd, &mut occluders);
                    if visibility != previous {
                        publish_visibility(&app, visibility);
                        previous = visibility;
                    }
                    let interval = if previous.is_paused() {
                        PAUSED_CHECK_INTERVAL
                    } else {
                        CHECK_INTERVAL
                    };
                    if stopped.recv_timeout(interval) != Err(RecvTimeoutError::Timeout) {
                        break;
                    }
                }
            })?;
        Ok(Self {
            stop,
            worker: Some(worker),
        })
    }
}

impl Drop for FullscreenMonitor {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn publish_visibility(app: &AppHandle, visibility: HudVisibility) {
    let handle = app.clone();
    // WebView event delivery runs on the UI thread. The worker can stop independently.
    if let Err(error) = app.run_on_main_thread(move || {
        handle
            .state::<HudVisibilityState>()
            .0
            .store(visibility.as_u8(), Ordering::Relaxed);
        let label = match visibility {
            HudVisibility::Paused => "主屏已被应用覆盖，暂停动画与指标采样",
            HudVisibility::Throttled => "桌面被其他应用部分遮挡，进入低功耗降频模式",
            HudVisibility::Active => "桌面恢复可见，恢复正常渲染",
        };
        println!("[hud] {label}");
        if let Err(error) = handle.emit("hud-visibility-changed", visibility) {
            eprintln!("[hud] 无法通知可见状态：{error}");
        }
        if let Err(error) = handle.emit("fullscreen-coverage-changed", visibility.is_paused()) {
            eprintln!("[hud] 无法通知全屏状态：{error}");
        }
    }) {
        eprintln!("[hud] 无法提交可见状态：{error}");
    }
}

fn evaluate_current_visibility(hud_hwnd: usize, occluders: &mut Vec<Bounds>) -> HudVisibility {
    unsafe {
        let primary = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut monitor: MONITORINFO = std::mem::zeroed();
        monitor.cbSize = size_of::<MONITORINFO>() as u32;
        if primary.is_null() || GetMonitorInfoW(primary, &mut monitor) == 0 {
            return HudVisibility::Active;
        }

        let monitor_bounds = to_bounds(monitor.rcMonitor);
        let work_bounds = to_bounds(monitor.rcWork);
        let hud = hud_hwnd as HWND;
        let hud_bounds = if !hud.is_null() {
            visible_bounds(hud)
                .filter(|rect| !rect.is_empty())
                .unwrap_or(work_bounds)
        } else {
            work_bounds
        };

        let own_pid = std::process::id();
        let foreground = GetForegroundWindow();
        let hud_or_desktop_focused = foreground.is_null()
            || foreground == GetShellWindow()
            || window_pid(foreground) == Some(own_pid)
            || is_desktop_surface(foreground);

        if !hud_or_desktop_focused
            && is_occluding_candidate(foreground, own_pid)
            && visible_bounds(foreground).is_some_and(|bounds| {
                bounds.covers_with_tolerance(hud_bounds, 4)
                    || bounds.covers_with_tolerance(monitor_bounds, 4)
            })
        {
            return HudVisibility::Paused;
        }

        occluders.clear();
        if !hud.is_null() {
            let mut current = GetWindow(hud, GW_HWNDPREV);
            let mut steps = 0;
            while !current.is_null() && steps < MAX_ZORDER_WALK {
                steps += 1;
                if is_occluding_candidate(current, own_pid)
                    && let Some(bounds) = visible_bounds(current)
                    && bounds.intersects(hud_bounds)
                {
                    occluders.push(bounds);
                }
                current = GetWindow(current, GW_HWNDPREV);
            }
        } else if !hud_or_desktop_focused
            && is_occluding_candidate(foreground, own_pid)
            && let Some(bounds) = visible_bounds(foreground)
            && bounds.intersects(hud_bounds)
        {
            occluders.push(bounds);
        }

        evaluate_visibility(hud_bounds, hud_or_desktop_focused, occluders)
    }
}

fn to_bounds(rect: RECT) -> Bounds {
    Bounds {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    }
}

fn window_pid(window: HWND) -> Option<u32> {
    let mut process = 0;
    let thread = unsafe { GetWindowThreadProcessId(window, &mut process) };
    (thread != 0 && process != 0).then_some(process)
}

fn is_occluding_candidate(window: HWND, own_pid: u32) -> bool {
    unsafe {
        if window.is_null()
            || window == GetShellWindow()
            || IsWindowVisible(window) == 0
            || IsIconic(window) != 0
        {
            return false;
        }
        if window_pid(window).is_none_or(|pid| pid == own_pid) {
            return false;
        }
        if is_cloaked(window) || is_translucent_or_overlay(window) || is_ignored_shell(window) {
            return false;
        }
        true
    }
}

fn is_cloaked(window: HWND) -> bool {
    unsafe {
        let mut cloaked: DWORD = 0;
        let result = DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut DWORD).cast(),
            size_of::<DWORD>() as u32,
        );
        result >= 0 && cloaked != 0
    }
}

fn is_translucent_or_overlay(window: HWND) -> bool {
    unsafe {
        let ex_style = GetWindowLongW(window, GWL_EXSTYLE) as u32;
        if ex_style & (WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT) != 0 {
            return true;
        }
        if ex_style & WS_EX_LAYERED != 0 {
            let mut alpha: BYTE = 255;
            let mut flags: DWORD = 0;
            if GetLayeredWindowAttributes(window, null_mut(), &mut alpha, &mut flags) == 0 {
                // Per-pixel layered windows (UpdateLayeredWindow) are typically overlays/shadows.
                return true;
            }
            if (flags & LWA_ALPHA) != 0 && alpha < OPAQUE_ALPHA_THRESHOLD {
                return true;
            }
        }
        false
    }
}

fn visible_bounds(window: HWND) -> Option<Bounds> {
    unsafe {
        let mut bounds: RECT = std::mem::zeroed();
        // DWM provides physical bounds without the invisible resize border.
        let result = DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut bounds as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        );
        (result >= 0 || GetWindowRect(window, &mut bounds) != 0).then_some(to_bounds(bounds))
    }
}

fn class_name_matches(window: HWND, targets: &[&str]) -> bool {
    let mut class = [0u16; 64];
    let length = unsafe { GetClassNameW(window, class.as_mut_ptr(), class.len() as i32) };
    if length <= 0 {
        return false;
    }
    let name = &class[..length as usize];
    targets
        .iter()
        .any(|target| name.iter().copied().eq(target.encode_utf16()))
}

fn is_desktop_surface(window: HWND) -> bool {
    // Show Desktop may give focus to a WorkerW instead of Progman.
    class_name_matches(window, &["Progman", "WorkerW", "SHELLDLL_DefView"])
}

fn is_ignored_shell(window: HWND) -> bool {
    class_name_matches(
        window,
        &[
            "Progman",
            "WorkerW",
            "SHELLDLL_DefView",
            "Shell_TrayWnd",
            "Shell_SecondaryTrayWnd",
            "TaskListThumbnailWnd",
            "NotifyIconOverflowWindow",
        ],
    )
}
