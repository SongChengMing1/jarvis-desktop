use std::{
    io,
    mem::size_of,
    ptr::null_mut,
    sync::{Arc, Condvar, Mutex},
    thread::{self, JoinHandle},
    time::Duration,
};

use winapi::{
    shared::{
        minwindef::{DWORD, LPARAM, LRESULT, UINT, WPARAM},
        windef::{HWND, POINT, RECT},
    },
    um::{
        commctrl::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        dwmapi::DwmSetWindowAttribute,
        errhandlingapi::GetLastError,
        winuser::{
            AppendMenuW, AttachThreadInput, BringWindowToTop, CreatePopupMenu, DestroyMenu,
            GWL_EXSTYLE, GetCursorPos, GetForegroundWindow, GetWindowLongW, GetWindowRect,
            GetWindowThreadProcessId, HWND_NOTOPMOST, HWND_TOPMOST, IsIconic, IsWindow,
            IsWindowVisible, KillTimer, MF_SEPARATOR, MF_STRING, MOD_ALT, MOD_NOREPEAT,
            PostMessageW, RegisterHotKey, SPI_SETWORKAREA, SW_HIDE, SW_RESTORE, SW_SHOW,
            SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_NOZORDER, SWP_SHOWWINDOW, SetActiveWindow, SetForegroundWindow, SetTimer,
            SetWindowLongW, SetWindowPos, ShowWindow, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_RIGHTALIGN,
            TPM_RIGHTBUTTON, TPM_TOPALIGN, TrackPopupMenuEx, UnregisterHotKey, VK_SPACE, WM_APP,
            WM_DISPLAYCHANGE, WM_ENDSESSION, WM_HOTKEY, WM_NCDESTROY, WM_NULL, WM_SETTINGCHANGE,
            WM_TIMER, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        },
    },
};
use windows::Win32::System::Threading::GetCurrentThreadId;

use crate::capsule::is_fullscreen_notification_state;

const SUBCLASS_ID: usize = 1;
const DISPLAY_REFIT_TIMER: usize = 0x5452;
const DISPLAY_REFIT_DEBOUNCE_MS: u32 = 120;
const DWMWA_WINDOW_CORNER_PREFERENCE: DWORD = 33;
const DWMWA_BORDER_COLOR: DWORD = 34;
const DWMWCP_DONOTROUND: u32 = 1;
const DWMWCP_ROUND: u32 = 2;
const DWMWA_COLOR_NONE: u32 = 0xFFFFFFFE;
const ERROR_HOTKEY_ALREADY_REGISTERED: u32 = 1409;
const FULLSCREEN_POLL_INTERVAL: Duration = Duration::from_millis(1000);
const NOTIFY_FOR_THIS_SESSION: DWORD = 0;
const WM_WTSSESSION_CHANGE: UINT = 0x02B1;
const WM_POWERBROADCAST: UINT = 0x0218;
const PBT_APMSUSPEND: WPARAM = 0x0004;
const WTS_CONSOLE_DISCONNECT: WPARAM = 0x2;
const WTS_REMOTE_DISCONNECT: WPARAM = 0x4;
const WTS_SESSION_LOGOFF: WPARAM = 0x6;
const WTS_SESSION_LOCK: WPARAM = 0x7;

pub(super) const HOTKEY_QUICK_CHAT_ID: i32 = 0x5443;
pub(super) const WM_TROVE_WAKE: UINT = WM_APP + 0x54;

#[link(name = "shell32")]
unsafe extern "system" {
    fn SHQueryUserNotificationState(pquns: *mut i32) -> i32;
}

#[link(name = "wtsapi32")]
unsafe extern "system" {
    fn WTSRegisterSessionNotification(hwnd: HWND, dw_flags: DWORD) -> i32;
    fn WTSUnRegisterSessionNotification(hwnd: HWND) -> i32;
}

#[derive(Default)]
pub(super) struct MainWindowCallbacks {
    pub(super) on_hotkey: Option<Box<dyn Fn()>>,
    pub(super) on_display_change: Option<Box<dyn Fn()>>,
    pub(super) on_session_end: Option<Box<dyn Fn()>>,
    pub(super) on_security_lock: Option<Box<dyn Fn(&'static str)>>,
    pub(super) on_wake: Option<Box<dyn Fn()>>,
}

struct SubclassState {
    callbacks: MainWindowCallbacks,
}

/// Applies Windows 11 native DWM rounded corners (gracefully ignored on Windows 10).
pub(super) fn apply_rounded_corners(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    let preference = DWMWCP_ROUND;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&preference as *const u32).cast(),
            size_of::<u32>() as DWORD,
        );
    }
}

/// Configures the lightweight side floating capsule as an always-on-top, non-activating
/// tool window with Windows 11 DWM corner rounding and frame border explicitly disabled
/// so it is 100% immune to Win+D, never steals focus, and casts no OS/DWM shadow halo.
pub(super) fn configure_capsule_window_style(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    unsafe {
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let next_style =
            (ex_style | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) & !WS_EX_APPWINDOW;
        if next_style != ex_style {
            SetWindowLongW(hwnd, GWL_EXSTYLE, next_style as i32);
        }
        // Opt out of Windows 11 DWM rounded-corner clipping/shadow and 1px frame border
        // on the transparent toolwindow (gracefully ignored on Windows 10).
        let corner = DWMWCP_DONOTROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&corner as *const u32).cast(),
            size_of::<u32>() as DWORD,
        );
        let border_color = DWMWA_COLOR_NONE;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            (&border_color as *const u32).cast(),
            size_of::<u32>() as DWORD,
        );
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}

/// Configures the quick-chat popover as a topmost tool window outside Alt+Tab / Taskbar.
pub(super) fn configure_quick_chat_window_style(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    unsafe {
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let next_style = (ex_style | WS_EX_TOOLWINDOW) & !WS_EX_APPWINDOW;
        if next_style != ex_style {
            SetWindowLongW(hwnd, GWL_EXSTYLE, next_style as i32);
        }
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}

/// Queries live Win32 state to determine whether a window is genuinely visible and unminimized.
pub(super) fn is_window_effectively_shown(hwnd: HWND) -> bool {
    if hwnd.is_null() {
        return false;
    }
    unsafe { IsWindow(hwnd) != 0 && IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 }
}

/// Returns true if the current foreground window belongs to this process (e.g. `main`,
/// `edge-capsule`, or a child WebView2 host) rather than a third-party app like a browser.
pub(super) fn is_foreground_owned_by_current_process() -> bool {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return false;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(fg, &mut pid);
        pid != 0 && pid == std::process::id()
    }
}

/// Returns true if the window's current top-left corner lies inside the given physical work area.
pub(super) fn is_window_inside_work_area(
    hwnd: HWND,
    area_x: i32,
    area_y: i32,
    area_w: i32,
    area_h: i32,
) -> bool {
    use winapi::shared::windef::RECT;
    use winapi::um::winuser::GetWindowRect;
    if hwnd.is_null() {
        return false;
    }
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
        return false;
    }
    rect.left >= area_x - 40
        && rect.top >= area_y - 20
        && rect.left < area_x + area_w - 80
        && rect.top < area_y + area_h - 60
}

/// Reliably restores and focuses a normal window (such as `main`) even after Win+D
/// or switching between multiple third-party apps.
pub(super) fn restore_and_focus_window(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    unsafe {
        if IsWindow(hwnd) == 0 {
            return;
        }
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        } else {
            ShowWindow(hwnd, SW_SHOW);
        }
        // Briefly lift above any Win+D Show-Desktop WorkerW layer, then return to normal Z-order.
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        SetWindowPos(
            hwnd,
            HWND_NOTOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        focus_window_reliably(hwnd);
    }
}

/// Reliably shows and focuses a topmost popover window (such as `quick-chat`).
pub(super) fn show_topmost_and_focus(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    unsafe {
        if IsWindow(hwnd) == 0 {
            return;
        }
        ShowWindow(hwnd, SW_SHOW);
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        focus_window_reliably(hwnd);
    }
}

unsafe fn focus_window_reliably(hwnd: HWND) {
    unsafe {
        let foreground = GetForegroundWindow();
        let fg_tid = if !foreground.is_null() {
            GetWindowThreadProcessId(foreground, null_mut())
        } else {
            0
        };
        let cur_tid = GetCurrentThreadId();
        let attached =
            fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(fg_tid, cur_tid, 1) != 0;
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        SetActiveWindow(hwnd);
        if attached {
            AttachThreadInput(fg_tid, cur_tid, 0);
        }
    }
}

/// Shows the side capsule without stealing foreground focus or altering Z-order away from topmost.
pub(super) fn show_capsule_noactivate(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    unsafe {
        if IsWindow(hwnd) == 0 {
            return;
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}

pub(super) fn hide_window(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    unsafe {
        if IsWindow(hwnd) != 0 {
            ShowWindow(hwnd, SW_HIDE);
        }
    }
}

pub(super) fn move_resize_window(
    hwnd: HWND,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    keep_size: bool,
) -> bool {
    if hwnd.is_null() {
        return false;
    }
    let flags = if keep_size {
        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
    } else {
        SWP_NOZORDER | SWP_NOACTIVATE
    };
    unsafe { SetWindowPos(hwnd, null_mut(), x, y, width, height, flags) != 0 }
}

pub(super) fn resize_window_keep_pos(hwnd: HWND, width: i32, height: i32) -> bool {
    if hwnd.is_null() {
        return false;
    }
    unsafe {
        SetWindowPos(
            hwnd,
            null_mut(),
            0,
            0,
            width,
            height,
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        ) != 0
    }
}

/// Registers or unregisters the global `Alt+Space` hotkey bound to `main_hwnd`.
pub(super) fn set_quick_chat_hotkey(hwnd: HWND, enabled: bool) -> Result<bool, String> {
    if hwnd.is_null() {
        return Err("主窗口尚未初始化，无法设置全局快捷键".into());
    }
    unsafe {
        let _ = UnregisterHotKey(hwnd, HOTKEY_QUICK_CHAT_ID);
        if !enabled {
            return Ok(false);
        }
        let modifiers = (MOD_ALT | MOD_NOREPEAT) as UINT;
        let ok = RegisterHotKey(hwnd, HOTKEY_QUICK_CHAT_ID, modifiers, VK_SPACE as UINT);
        if ok != 0 {
            Ok(true)
        } else {
            let code = GetLastError();
            if code == ERROR_HOTKEY_ALREADY_REGISTERED {
                Err("快捷键 Alt+Space 已被其他程序占用，可在其他应用中释放或在此关闭热键".into())
            } else {
                Err(format!("无法注册全局快捷键 Alt+Space（错误码 {code}）"))
            }
        }
    }
}

/// Installs a clean message subclass on `main` for global hotkeys, single-instance wake,
/// display/work-area changes, and session shutdown. Never touches Z-order or Progman/WorkerW.
pub(super) fn install_main_subclass(hwnd: HWND, callbacks: MainWindowCallbacks) -> io::Result<()> {
    let state = Box::into_raw(Box::new(SubclassState { callbacks }));
    unsafe {
        if SetWindowSubclass(hwnd, Some(main_window_proc), SUBCLASS_ID, state as usize) == 0 {
            drop(Box::from_raw(state));
            return Err(io::Error::other("无法安装主窗口系统消息处理"));
        }
        let _ = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION);
    }
    Ok(())
}

unsafe extern "system" fn main_window_proc(
    hwnd: HWND,
    message: UINT,
    wparam: WPARAM,
    lparam: LPARAM,
    subclass_id: usize,
    data: usize,
) -> LRESULT {
    unsafe {
        match message {
            WM_HOTKEY if wparam as i32 == HOTKEY_QUICK_CHAT_ID => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_hotkey.as_ref() {
                        cb();
                    }
                }
                return 0;
            }
            msg if msg == WM_TROVE_WAKE => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_wake.as_ref() {
                        cb();
                    }
                }
                return 0;
            }
            WM_DISPLAYCHANGE => {
                if data != 0
                    && (*(data as *const SubclassState))
                        .callbacks
                        .on_display_change
                        .is_some()
                {
                    SetTimer(hwnd, DISPLAY_REFIT_TIMER, DISPLAY_REFIT_DEBOUNCE_MS, None);
                }
            }
            WM_SETTINGCHANGE if wparam == SPI_SETWORKAREA as WPARAM || wparam == 0 => {
                if data != 0
                    && (*(data as *const SubclassState))
                        .callbacks
                        .on_display_change
                        .is_some()
                {
                    SetTimer(hwnd, DISPLAY_REFIT_TIMER, DISPLAY_REFIT_DEBOUNCE_MS, None);
                }
            }
            WM_TIMER if wparam == DISPLAY_REFIT_TIMER => {
                KillTimer(hwnd, DISPLAY_REFIT_TIMER);
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_display_change.as_ref() {
                        cb();
                    }
                }
                return 0;
            }
            WM_WTSSESSION_CHANGE
                if matches!(
                    wparam,
                    WTS_SESSION_LOCK
                        | WTS_CONSOLE_DISCONNECT
                        | WTS_REMOTE_DISCONNECT
                        | WTS_SESSION_LOGOFF
                ) =>
            {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_security_lock.as_ref() {
                        cb("session_lock");
                    }
                }
            }
            WM_POWERBROADCAST if wparam == PBT_APMSUSPEND => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_security_lock.as_ref() {
                        cb("power_suspend");
                    }
                }
            }
            WM_ENDSESSION if wparam != 0 => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_session_end.as_ref() {
                        cb();
                    }
                }
            }
            WM_NCDESTROY => {
                let _ = WTSUnRegisterSessionNotification(hwnd);
                let _ = UnregisterHotKey(hwnd, HOTKEY_QUICK_CHAT_ID);
                KillTimer(hwnd, DISPLAY_REFIT_TIMER);
                RemoveWindowSubclass(hwnd, Some(main_window_proc), subclass_id);
                if data != 0 {
                    drop(Box::from_raw(data as *mut SubclassState));
                }
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }
}

/// Computes the inward-opening native popup menu anchor `(x, y, align_right)` for a
/// keyboard-invoked menu next to a docked edge capsule so it never clips off-screen.
pub(super) fn capsule_keyboard_menu_anchor(
    left: i32,
    top: i32,
    right: i32,
    docked_right: bool,
) -> (i32, i32, bool) {
    const GAP_PX: i32 = 4;
    if docked_right {
        (left.saturating_sub(GAP_PX), top, true)
    } else {
        (right.saturating_add(GAP_PX), top, false)
    }
}

/// Returns the screen bounding rectangle `(left, top, right, bottom)` of a Win32 window.
pub(super) fn get_window_rect(hwnd: HWND) -> Option<(i32, i32, i32, i32)> {
    if hwnd.is_null() {
        return None;
    }
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok = unsafe { GetWindowRect(hwnd, &mut rect) };
    if ok != 0 {
        Some((rect.left, rect.top, rect.right, rect.bottom))
    } else {
        None
    }
}

/// Shows an unclipped native Win32 context menu at either an explicit screen anchor
/// `(x, y, align_right)` or the current cursor position, returning the chosen item ID
/// (`0` if dismissed without selection).
pub(super) fn show_native_popup_menu(
    owner: HWND,
    entries: &[(u32, Option<&str>)],
    anchor: Option<(i32, i32, bool)>,
) -> u32 {
    if owner.is_null() {
        return 0;
    }
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return 0;
        }
        for &(id, label) in entries {
            match label {
                Some(text) => {
                    let wide_label: Vec<u16> = text.encode_utf16().chain([0]).collect();
                    AppendMenuW(menu, MF_STRING, id as usize, wide_label.as_ptr());
                }
                None => {
                    AppendMenuW(menu, MF_SEPARATOR, 0, null_mut());
                }
            }
        }
        let (x, y, align_flag) = match anchor {
            Some((ax, ay, align_right)) => (
                ax,
                ay,
                if align_right {
                    TPM_RIGHTALIGN
                } else {
                    TPM_LEFTALIGN
                },
            ),
            None => {
                let mut pt = POINT { x: 0, y: 0 };
                let _ = GetCursorPos(&mut pt);
                (pt.x, pt.y, TPM_LEFTALIGN)
            }
        };
        // MSDN pattern: ensure menu dismisses reliably when clicking outside.
        SetForegroundWindow(owner);
        let chosen = TrackPopupMenuEx(
            menu,
            TPM_RETURNCMD | align_flag | TPM_TOPALIGN | TPM_RIGHTBUTTON,
            x,
            y,
            owner,
            null_mut(),
        );
        PostMessageW(owner, WM_NULL, 0, 0);
        DestroyMenu(menu);
        if chosen > 0 { chosen as u32 } else { 0 }
    }
}

/// Checks official Windows `SHQueryUserNotificationState` to detect fullscreen games,
/// fullscreen videos, or presentation mode without Z-order scanning.
pub(super) fn is_fullscreen_app_active() -> bool {
    let mut state: i32 = 0;
    let hr = unsafe { SHQueryUserNotificationState(&mut state) };
    hr >= 0 && is_fullscreen_notification_state(state)
}

struct WatchState {
    enabled: bool,
    stopped: bool,
}

/// Shared state/condvar controller that wakes `FullscreenWatcher` immediately on
/// capsule enable/disable or shutdown, and parks it with zero wakeups while disabled.
#[derive(Clone)]
pub(super) struct FullscreenWatchControl {
    inner: Arc<(Mutex<WatchState>, Condvar)>,
}

impl FullscreenWatchControl {
    pub(super) fn new(enabled: bool) -> Self {
        Self {
            inner: Arc::new((
                Mutex::new(WatchState {
                    enabled,
                    stopped: false,
                }),
                Condvar::new(),
            )),
        }
    }

    pub(super) fn set_enabled(&self, enabled: bool) {
        let (lock, cvar) = &*self.inner;
        if let Ok(mut state) = lock.lock()
            && state.enabled != enabled
        {
            state.enabled = enabled;
            cvar.notify_all();
        }
    }

    pub(super) fn stop(&self) {
        let (lock, cvar) = &*self.inner;
        if let Ok(mut state) = lock.lock() {
            state.stopped = true;
            cvar.notify_all();
        }
    }
}

/// Lightweight low-frequency watcher that hides the side capsule automatically during
/// fullscreen games, videos, or presentations and restores it when leaving fullscreen.
/// When the capsule is disabled, the worker parks on a `Condvar` with zero periodic wakeups.
pub(super) struct FullscreenWatcher {
    control: FullscreenWatchControl,
    worker: Option<JoinHandle<()>>,
}

impl FullscreenWatcher {
    pub(super) fn start(
        control: FullscreenWatchControl,
        on_change: impl Fn(bool) + Send + 'static,
    ) -> io::Result<Self> {
        Self::start_with_probe(
            control,
            FULLSCREEN_POLL_INTERVAL,
            is_fullscreen_app_active,
            on_change,
        )
    }

    fn start_with_probe(
        control: FullscreenWatchControl,
        poll_interval: Duration,
        mut probe: impl FnMut() -> bool + Send + 'static,
        on_change: impl Fn(bool) + Send + 'static,
    ) -> io::Result<Self> {
        let worker_control = control.clone();
        let worker = thread::Builder::new()
            .name("trove-fullscreen-watch".into())
            .spawn(move || {
                let mut was_fullscreen = false;
                let (lock, cvar) = &*worker_control.inner;
                loop {
                    let enabled = {
                        let Ok(mut state) = lock.lock() else {
                            break;
                        };
                        if !state.enabled && !state.stopped {
                            if was_fullscreen {
                                was_fullscreen = false;
                                drop(state);
                                on_change(false);
                                continue;
                            }
                            while !state.enabled && !state.stopped {
                                state = match cvar.wait(state) {
                                    Ok(guard) => guard,
                                    Err(_) => return,
                                };
                            }
                        }
                        if state.stopped {
                            break;
                        }
                        state.enabled
                    };

                    if !enabled {
                        continue;
                    }

                    let fullscreen = probe();
                    if fullscreen != was_fullscreen {
                        was_fullscreen = fullscreen;
                        on_change(fullscreen);
                    }

                    let Ok(state) = lock.lock() else {
                        break;
                    };
                    if state.stopped {
                        break;
                    }
                    if !state.enabled {
                        continue;
                    }
                    let _ = cvar.wait_timeout(state, poll_interval);
                }
            })?;
        Ok(Self {
            control,
            worker: Some(worker),
        })
    }
}

impl Drop for FullscreenWatcher {
    fn drop(&mut self) {
        self.control.stop();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;

    #[test]
    fn fullscreen_watcher_parks_with_zero_wakeups_when_disabled_and_wakes_on_enable() {
        let control = FullscreenWatchControl::new(false);
        let probes = Arc::new(AtomicUsize::new(0));
        let fullscreen_flag = Arc::new(AtomicBool::new(true));
        let (tx, rx) = mpsc::channel();

        let probes_worker = Arc::clone(&probes);
        let fs_worker = Arc::clone(&fullscreen_flag);
        let watcher = FullscreenWatcher::start_with_probe(
            control.clone(),
            Duration::from_millis(15),
            move || {
                probes_worker.fetch_add(1, Ordering::SeqCst);
                fs_worker.load(Ordering::SeqCst)
            },
            move |value| {
                let _ = tx.send(value);
            },
        )
        .expect("watcher should start");

        // While disabled, the worker must never wake to probe.
        thread::sleep(Duration::from_millis(80));
        assert_eq!(probes.load(Ordering::SeqCst), 0);

        // Enabling wakes the worker immediately and reports fullscreen=true.
        control.set_enabled(true);
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(300)),
            Ok(true),
            "should report fullscreen immediately upon enabling"
        );
        assert!(probes.load(Ordering::SeqCst) >= 1);

        // Disabling resets fullscreen=false and parks the thread again.
        control.set_enabled(false);
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(300)),
            Ok(false),
            "should reset fullscreen state when disabled"
        );
        thread::sleep(Duration::from_millis(30));
        let probes_after_disable = probes.load(Ordering::SeqCst);
        thread::sleep(Duration::from_millis(80));
        assert_eq!(
            probes.load(Ordering::SeqCst),
            probes_after_disable,
            "must not continue polling while disabled"
        );

        // Dropping while parked must join cleanly without hanging.
        drop(watcher);
    }

    #[test]
    fn capsule_keyboard_menu_anchor_opens_inward_for_both_edges() {
        // Right-docked capsule anchors to its left edge and right-aligns the popup inward.
        assert_eq!(
            capsule_keyboard_menu_anchor(1884, 420, 1920, true),
            (1880, 420, true)
        );
        // Left-docked capsule anchors to its right edge and left-aligns the popup inward.
        assert_eq!(
            capsule_keyboard_menu_anchor(0, 420, 36, false),
            (40, 420, false)
        );
        // Negative-coordinate secondary monitor on the left preserves accurate coordinates.
        assert_eq!(
            capsule_keyboard_menu_anchor(-36, 200, 0, true),
            (-40, 200, true)
        );
    }
}
