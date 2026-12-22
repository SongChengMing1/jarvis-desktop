use std::{
    cell::Cell,
    io,
    sync::{
        Arc,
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
            HWND_TOP, IsIconic, IsWindowVisible, KillTimer, SPI_SETWORKAREA, SW_SHOWNOACTIVATE,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SetTimer,
            SetWindowPos, ShowWindow, WINDOWPOS, WM_APP, WM_CLOSE, WM_DISPLAYCHANGE, WM_ENDSESSION,
            WM_NCDESTROY, WM_SETTINGCHANGE, WM_TIMER, WM_WINDOWPOSCHANGING, WS_EX_TOPMOST,
        },
    },
};

const SUBCLASS_ID: usize = 1;
const LAYER_TIMER: usize = 0x4a56;
const LAYER_INTERVAL_MS: u32 = 400;
const PAUSED_LAYER_SKIP_TICKS: u8 = 3;
const DISPLAY_REFIT_TIMER: usize = 0x4a57;
const DISPLAY_REFIT_DEBOUNCE_MS: u32 = 120;
const MINIMIZED_POSITION: i32 = -32000;
pub(super) const WM_JARVIS_WAKE: UINT = WM_APP + 0x4a;

pub(super) struct LayerCallbacks {
    pub(super) on_display_change: Box<dyn Fn()>,
    pub(super) on_session_end: Box<dyn Fn()>,
    pub(super) on_wake: Box<dyn Fn()>,
}

struct SubclassState {
    visibility: Arc<AtomicU8>,
    paused_ticks: Cell<u8>,
    callbacks: LayerCallbacks,
}

pub(super) fn install(
    hwnd: HWND,
    visibility: Arc<AtomicU8>,
    callbacks: LayerCallbacks,
) -> io::Result<()> {
    // Tauri setup runs on the thread that owns this window.
    let state = Box::into_raw(Box::new(SubclassState {
        visibility,
        paused_ticks: Cell::new(0),
        callbacks,
    }));
    unsafe {
        if SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, state as usize) == 0 {
            drop(Box::from_raw(state));
            return Err(io::Error::other("无法安装 HUD 窗口消息处理"));
        }
        if SetTimer(hwnd, LAYER_TIMER, LAYER_INTERVAL_MS, None) == 0 {
            let error = io::Error::last_os_error();
            RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID);
            drop(Box::from_raw(state));
            return Err(error);
        }
    }
    Ok(())
}

pub(super) fn refresh(hwnd: HWND) -> io::Result<()> {
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }

        let desktop = GetShellWindow();
        let hidden = IsWindowVisible(hwnd) == 0;
        let moved = !desktop.is_null() && GetWindow(desktop, GW_HWNDPREV) != hwnd;
        let visibility_flag = if hidden { SWP_SHOWWINDOW } else { 0 };
        if (hidden || moved)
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
            WM_WINDOWPOSCHANGING => {
                let position = &mut *(lparam as *mut WINDOWPOS);
                if position.x == MINIMIZED_POSITION && position.y == MINIMIZED_POSITION {
                    position.flags |= SWP_NOMOVE | SWP_NOSIZE;
                }
                if position.flags & SWP_NOZORDER == 0 {
                    position.hwndInsertAfter = desktop_insert_after(hwnd, GetShellWindow());
                }
            }
            WM_DISPLAYCHANGE => {
                SetTimer(hwnd, DISPLAY_REFIT_TIMER, DISPLAY_REFIT_DEBOUNCE_MS, None);
            }
            WM_SETTINGCHANGE if wparam == SPI_SETWORKAREA as WPARAM || wparam == 0 => {
                SetTimer(hwnd, DISPLAY_REFIT_TIMER, DISPLAY_REFIT_DEBOUNCE_MS, None);
            }
            WM_TIMER if wparam == DISPLAY_REFIT_TIMER => {
                KillTimer(hwnd, DISPLAY_REFIT_TIMER);
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    (state.callbacks.on_display_change)();
                }
                return 0;
            }
            msg if msg == WM_JARVIS_WAKE => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    (state.callbacks.on_wake)();
                }
                return 0;
            }
            WM_ENDSESSION if wparam != 0 => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    (state.callbacks.on_session_end)();
                }
            }
            WM_CLOSE => {
                if data != 0 {
                    let state = &*(data as *const SubclassState);
                    (state.callbacks.on_session_end)();
                }
            }
            WM_TIMER if wparam == LAYER_TIMER => {
                // Explorer can reorder its desktop without sending the HUD a message.
                // Back off to every 3rd tick (1200ms) while paused; WM_WINDOWPOSCHANGING still
                // handles immediate Z-order changes without delay.
                if data != 0 {
                    let state = &*(data as *const SubclassState);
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
                let _ = refresh(hwnd);
                return 0;
            }
            WM_NCDESTROY => {
                KillTimer(hwnd, LAYER_TIMER);
                KillTimer(hwnd, DISPLAY_REFIT_TIMER);
                RemoveWindowSubclass(hwnd, Some(window_proc), subclass_id);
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

    // Insert immediately above the desktop, preserving the normal top-level window band.
    unsafe {
        let mut previous = GetWindow(desktop, GW_HWNDPREV);
        if previous == hwnd {
            previous = GetWindow(hwnd, GW_HWNDPREV);
        }
        if previous.is_null() || (GetWindowLongW(previous, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST) != 0
        {
            HWND_TOP
        } else {
            previous
        }
    }
}
