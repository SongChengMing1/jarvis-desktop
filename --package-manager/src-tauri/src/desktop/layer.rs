use std::io;

use winapi::{
    shared::{
        minwindef::{LPARAM, LRESULT, UINT, WPARAM},
        windef::HWND,
    },
    um::{
        commctrl::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        winuser::{
            GW_HWNDPREV, GWL_EXSTYLE, GetShellWindow, GetWindow, GetWindowLongW, HWND_BOTTOM,
            HWND_TOP, IsIconic, IsWindowVisible, KillTimer, SW_SHOWNOACTIVATE, SWP_NOACTIVATE,
            SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SetTimer, SetWindowPos,
            ShowWindow, WINDOWPOS, WM_NCDESTROY, WM_TIMER, WM_WINDOWPOSCHANGING, WS_EX_TOPMOST,
        },
    },
};

const SUBCLASS_ID: usize = 1;
const LAYER_TIMER: usize = 0x4a56;
const LAYER_INTERVAL_MS: u32 = 400;
const MINIMIZED_POSITION: i32 = -32000;

pub(super) fn install(hwnd: HWND) -> io::Result<()> {
    // Tauri setup runs on the thread that owns this window.
    unsafe {
        if SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, 0) == 0 {
            return Err(io::Error::other("无法安装 HUD 窗口消息处理"));
        }
        if SetTimer(hwnd, LAYER_TIMER, LAYER_INTERVAL_MS, None) == 0 {
            let error = io::Error::last_os_error();
            RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID);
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
    _data: usize,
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
            WM_TIMER if wparam == LAYER_TIMER => {
                // Explorer can reorder its desktop without sending the HUD a message.
                let _ = refresh(hwnd);
                return 0;
            }
            WM_NCDESTROY => {
                KillTimer(hwnd, LAYER_TIMER);
                RemoveWindowSubclass(hwnd, Some(window_proc), subclass_id);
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
