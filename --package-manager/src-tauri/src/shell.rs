use std::{ffi::OsStr, os::windows::ffi::OsStrExt, path::Path};

use windows::{
    Win32::{
        System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize},
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    },
    core::{PCWSTR, w},
};

pub(crate) fn with_sta<T>(
    action: impl FnOnce() -> windows::core::Result<T>,
) -> windows::core::Result<T> {
    // Shell APIs run on a worker with its own COM apartment.
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
    let result = action();
    unsafe { CoUninitialize() };
    result
}

pub(crate) fn open(target: &OsStr, directory: Option<&Path>) -> windows::core::Result<usize> {
    open_with_parameters(target, None, directory)
}

pub(crate) fn open_with_parameters(
    target: &OsStr,
    parameters: Option<&OsStr>,
    directory: Option<&Path>,
) -> windows::core::Result<usize> {
    let target: Vec<u16> = target.encode_wide().chain([0]).collect();
    let parameters = parameters.map(|value| value.encode_wide().chain([0]).collect::<Vec<_>>());
    let parameters = parameters
        .as_ref()
        .map_or(PCWSTR::null(), |value| PCWSTR(value.as_ptr()));
    let directory = directory.map(|path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    });
    let directory = directory
        .as_ref()
        .map_or(PCWSTR::null(), |path| PCWSTR(path.as_ptr()));
    with_sta(|| {
        Ok(unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(target.as_ptr()),
                parameters,
                directory,
                SW_SHOWNORMAL,
            )
            .0 as usize
        })
    })
}
