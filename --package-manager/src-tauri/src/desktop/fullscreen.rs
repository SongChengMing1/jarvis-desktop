use std::{
    io,
    mem::size_of,
    sync::{
        atomic::Ordering,
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use tauri::{AppHandle, Emitter, Manager};
use winapi::{
    shared::windef::{HWND, POINT, RECT},
    um::{
        dwmapi::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
        winuser::{
            GetClassNameW, GetForegroundWindow, GetMonitorInfoW, GetShellWindow, GetWindowRect,
            GetWindowThreadProcessId, IsIconic, IsWindowVisible, MONITOR_DEFAULTTOPRIMARY,
            MONITORINFO, MonitorFromPoint,
        },
    },
};

use crate::FullscreenCoverage;

const CHECK_INTERVAL: Duration = Duration::from_millis(250);

pub struct FullscreenMonitor {
    stop: Sender<()>,
    worker: Option<JoinHandle<()>>,
}

impl FullscreenMonitor {
    pub fn start(app: AppHandle) -> io::Result<Self> {
        let (stop, stopped) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("hud-fullscreen".into())
            .spawn(move || {
                let mut previous = false;
                loop {
                    let covered = foreground_covers_primary_monitor();
                    if covered != previous {
                        publish_coverage(&app, covered);
                        previous = covered;
                    }
                    if stopped.recv_timeout(CHECK_INTERVAL) != Err(RecvTimeoutError::Timeout) {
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

fn publish_coverage(app: &AppHandle, covered: bool) {
    let handle = app.clone();
    // WebView event delivery runs on the UI thread. The worker can stop independently.
    if let Err(error) = app.run_on_main_thread(move || {
        handle
            .state::<FullscreenCoverage>()
            .0
            .store(covered, Ordering::Relaxed);
        println!(
            "[hud] {}",
            if covered {
                "主屏被全屏应用覆盖，暂停动画"
            } else {
                "主屏全屏覆盖结束，恢复动画"
            },
        );
        if let Err(error) = handle.emit("fullscreen-coverage-changed", covered) {
            eprintln!("[hud] 无法通知全屏状态：{error}");
        }
    }) {
        eprintln!("[hud] 无法提交全屏状态：{error}");
    }
}

fn foreground_covers_primary_monitor() -> bool {
    unsafe {
        let window = GetForegroundWindow();
        if window.is_null()
            || window == GetShellWindow()
            || IsWindowVisible(window) == 0
            || IsIconic(window) != 0
        {
            return false;
        }

        let mut process = 0;
        if GetWindowThreadProcessId(window, &mut process) == 0 || process == std::process::id() {
            return false;
        }

        let primary = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut monitor: MONITORINFO = std::mem::zeroed();
        monitor.cbSize = size_of::<MONITORINFO>() as u32;
        if primary.is_null() || GetMonitorInfoW(primary, &mut monitor) == 0 {
            return false;
        }

        visible_bounds(window).is_some_and(|bounds| covers(bounds, monitor.rcMonitor))
            && !is_desktop_surface(window)
    }
}

fn visible_bounds(window: HWND) -> Option<RECT> {
    unsafe {
        let mut bounds: RECT = std::mem::zeroed();
        // DWM provides physical bounds without the invisible resize border.
        let result = DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut bounds as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        );
        (result >= 0 || GetWindowRect(window, &mut bounds) != 0).then_some(bounds)
    }
}

fn covers(window: RECT, monitor: RECT) -> bool {
    window.left <= monitor.left
        && window.top <= monitor.top
        && window.right >= monitor.right
        && window.bottom >= monitor.bottom
}

fn is_desktop_surface(window: HWND) -> bool {
    let mut class = [0u16; 32];
    let length = unsafe { GetClassNameW(window, class.as_mut_ptr(), class.len() as i32) };
    let name = &class[..length as usize];
    // Show Desktop may give focus to a WorkerW instead of Progman.
    ["Progman", "WorkerW", "SHELLDLL_DefView"]
        .iter()
        .any(|class| name.iter().copied().eq(class.encode_utf16()))
}
