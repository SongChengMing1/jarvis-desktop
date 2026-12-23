use std::{
    cell::Cell,
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, Ordering},
    },
};

use crate::occlusion::HudVisibility;

use winapi::{
    shared::{
        minwindef::{LPARAM, LRESULT, UINT, WPARAM},
        windef::HWND,
    },
    um::{
        commctrl::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        winuser::{
            GW_HWNDPREV, GWL_EXSTYLE, GetShellWindow, GetWindow, GetWindowLongW, HWND_BOTTOM,
            HWND_TOP, IsIconic, IsWindow, IsWindowVisible, KillTimer, SC_MINIMIZE, SPI_SETWORKAREA,
            SW_SHOWNOACTIVATE, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_NOZORDER, SWP_SHOWWINDOW, SetTimer, SetWindowLongW, SetWindowPos, ShowWindow,
            WINDOWPOS, WM_APP, WM_CLOSE, WM_DISPLAYCHANGE, WM_ENDSESSION, WM_NCDESTROY,
            WM_SETTINGCHANGE, WM_SYSCOMMAND, WM_TIMER, WM_WINDOWPOSCHANGING, WS_EX_APPWINDOW,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        },
    },
};

const SUBCLASS_ID: usize = 1;
const LAYER_TIMER: usize = 0x4a56;
const LAYER_INTERVAL_MS: u32 = 250;
const PAUSED_LAYER_SKIP_TICKS: u8 = 4;
const DISPLAY_REFIT_TIMER: usize = 0x4a57;
const DISPLAY_REFIT_DEBOUNCE_MS: u32 = 120;
const MINIMIZED_POSITION: i32 = -32000;
pub(super) const WM_JARVIS_WAKE: UINT = WM_APP + 0x4a;

/// Registry of all desktop-layer widget HWNDs (bottom dock + 3 edge pills) so they
/// sit together calmly above the shell desktop without fighting each other for Z-order.
static WIDGET_HWNDS: Mutex<Vec<usize>> = Mutex::new(Vec::new());

fn register_widget_hwnd(hwnd: HWND) {
    let raw = hwnd as usize;
    if raw == 0 {
        return;
    }
    if let Ok(mut list) = WIDGET_HWNDS.lock()
        && !list.contains(&raw)
    {
        list.push(raw);
    }
}

fn unregister_widget_hwnd(hwnd: HWND) {
    let raw = hwnd as usize;
    if let Ok(mut list) = WIDGET_HWNDS.lock() {
        list.retain(|&id| id != raw);
    }
}

fn is_widget_hwnd(hwnd: HWND) -> bool {
    let raw = hwnd as usize;
    WIDGET_HWNDS.lock().is_ok_and(|list| list.contains(&raw))
}

fn snapshot_widget_hwnds() -> Vec<HWND> {
    WIDGET_HWNDS
        .lock()
        .map(|list| list.iter().map(|&id| id as HWND).collect())
        .unwrap_or_default()
}

#[derive(Default)]
pub(super) struct LayerCallbacks {
    pub(super) on_display_change: Option<Box<dyn Fn()>>,
    pub(super) on_session_end: Option<Box<dyn Fn()>>,
    pub(super) on_wake: Option<Box<dyn Fn()>>,
}

struct SubclassState {
    visibility: Arc<AtomicU8>,
    paused_ticks: Cell<u8>,
    is_primary_timer: bool,
    callbacks: LayerCallbacks,
}

/// Installs the bottom-layer desktop subclass onto a desktop overlay widget window.
/// Only the primary window (dock) runs the periodic Z-order health timer for the whole group.
pub(super) fn install(
    hwnd: HWND,
    visibility: Arc<AtomicU8>,
    is_primary_timer: bool,
    callbacks: LayerCallbacks,
) -> io::Result<()> {
    register_widget_hwnd(hwnd);
    let state = Box::into_raw(Box::new(SubclassState {
        visibility,
        paused_ticks: Cell::new(0),
        is_primary_timer,
        callbacks,
    }));
    unsafe {
        // Apply WS_EX_TOOLWINDOW (and remove WS_EX_APPWINDOW) so Win+D "Show Desktop"
        // never minimizes or flashes desktop-layer widgets and they stay out of Alt+Tab.
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let next_style = (ex_style | WS_EX_TOOLWINDOW) & !WS_EX_APPWINDOW;
        if next_style != ex_style {
            SetWindowLongW(hwnd, GWL_EXSTYLE, next_style as i32);
        }

        if SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, state as usize) == 0 {
            unregister_widget_hwnd(hwnd);
            drop(Box::from_raw(state));
            return Err(io::Error::other("无法安装桌面挂件窗口消息处理"));
        }
        if is_primary_timer && SetTimer(hwnd, LAYER_TIMER, LAYER_INTERVAL_MS, None) == 0 {
            let error = io::Error::last_os_error();
            RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID);
            unregister_widget_hwnd(hwnd);
            drop(Box::from_raw(state));
            return Err(error);
        }
    }
    let _ = refresh(hwnd);
    Ok(())
}

pub(super) fn refresh(hwnd: HWND) -> io::Result<()> {
    unsafe {
        if hwnd.is_null() || IsWindow(hwnd) == 0 {
            return Ok(());
        }
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }

        let desktop = GetShellWindow();
        let hidden = IsWindowVisible(hwnd) == 0;
        let already_in_desktop_band = !desktop.is_null() && is_in_desktop_band(hwnd, desktop);
        let visibility_flag = if hidden { SWP_SHOWWINDOW } else { 0 };
        if (hidden || !already_in_desktop_band)
            && SetWindowPos(
                hwnd,
                desktop_insert_after(hwnd, desktop),
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | visibility_flag,
            ) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub(super) fn refresh_all() {
    for hwnd in snapshot_widget_hwnds() {
        let _ = refresh(hwnd);
    }
}

/// Checks if `hwnd` is already sitting directly above `desktop` (allowing only sibling
/// desktop widgets from this app between `hwnd` and `desktop`).
unsafe fn is_in_desktop_band(hwnd: HWND, desktop: HWND) -> bool {
    let mut current = unsafe { GetWindow(desktop, GW_HWNDPREV) };
    let mut steps = 0;
    while !current.is_null() && steps < 16 {
        if current == hwnd {
            return true;
        }
        if !is_widget_hwnd(current) {
            return false;
        }
        current = unsafe { GetWindow(current, GW_HWNDPREV) };
        steps += 1;
    }
    false
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: UINT,
    wparam: WPARAM,
    lparam: LPARAM,
    subclass_id: usize,
    data: usize,
) -> LRESULT {
    unsafe {
        match message {
            WM_SYSCOMMAND if (wparam & 0xFFF0) == SC_MINIMIZE as WPARAM => {
                // Prevent Win+D or Shell minimize broadcasts from hiding desktop widgets.
                return 0;
            }
            WM_WINDOWPOSCHANGING => {
                let position = &mut *(lparam as *mut WINDOWPOS);
                if position.x == MINIMIZED_POSITION && position.y == MINIMIZED_POSITION {
                    position.flags |= SWP_NOMOVE | SWP_NOSIZE;
                }
                if position.flags & SWP_HIDEWINDOW != 0 {
                    position.flags &= !SWP_HIDEWINDOW;
                }
                if position.flags & SWP_NOZORDER == 0 {
                    position.hwndInsertAfter = desktop_insert_after(hwnd, GetShellWindow());
                }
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
            msg if msg == WM_JARVIS_WAKE => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_wake.as_ref() {
                        cb();
                    }
                }
                return 0;
            }
            WM_ENDSESSION if wparam != 0 => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_session_end.as_ref() {
                        cb();
                    }
                }
            }
            WM_CLOSE => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if let Some(cb) = state.callbacks.on_session_end.as_ref() {
                        cb();
                    }
                }
            }
            WM_TIMER if wparam == LAYER_TIMER => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    if !state.is_primary_timer {
                        return 0;
                    }
                    if HudVisibility::from_u8(state.visibility.load(Ordering::Relaxed)).is_paused()
                    {
                        let tick = state.paused_ticks.get().wrapping_add(1);
                        if tick < PAUSED_LAYER_SKIP_TICKS {
                            state.paused_ticks.set(tick);
                            return 0;
                        }
                    }
                    state.paused_ticks.set(0);
                }
                refresh_all();
                return 0;
            }
            WM_NCDESTROY => {
                KillTimer(hwnd, LAYER_TIMER);
                KillTimer(hwnd, DISPLAY_REFIT_TIMER);
                RemoveWindowSubclass(hwnd, Some(window_proc), subclass_id);
                unregister_widget_hwnd(hwnd);
                if data != 0 {
                    drop(Box::from_raw(data as *mut SubclassState));
                }
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }
}

fn desktop_insert_after(hwnd: HWND, desktop: HWND) -> HWND {
    if desktop.is_null() {
        return HWND_BOTTOM;
    }

    // Walk upward from the shell desktop, skipping all of our own desktop widgets,
    // so our 4 widgets stay calmly grouped together right above the desktop without
    // fighting each other on every click or timer tick.
    unsafe {
        let mut candidate = GetWindow(desktop, GW_HWNDPREV);
        let mut steps = 0;
        while !candidate.is_null() && steps < 32 {
            if candidate != hwnd && !is_widget_hwnd(candidate) {
                if (GetWindowLongW(candidate, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST) != 0 {
                    return HWND_TOP;
                }
                return candidate;
            }
            candidate = GetWindow(candidate, GW_HWNDPREV);
            steps += 1;
        }
        HWND_TOP
    }
}
