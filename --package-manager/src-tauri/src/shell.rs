use std::{net::IpAddr, path::Path};

#[cfg(target_os = "windows")]
use std::{ffi::OsStr, os::windows::ffi::OsStrExt};

#[cfg(target_os = "windows")]
use windows::{
    Win32::{
        System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize},
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    },
    core::{PCWSTR, w},
};

const MAX_EXTERNAL_URL_LEN: usize = 2048;

pub(crate) fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("外部链接为空".into());
    }
    if trimmed.len() > MAX_EXTERNAL_URL_LEN {
        return Err("外部链接长度超出限制".into());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '"' | '\''))
    {
        return Err("外部链接包含非法字符".into());
    }
    let url = tauri::Url::parse(trimmed).map_err(|_| "外部链接格式无效".to_string())?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err("仅允许打开 http 或 https 外部链接".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("禁止打开包含内嵌账号密码的外部链接".into());
    }
    let host = url
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "外部链接缺少有效主机名".to_string())?;
    let lower_host = host.trim_end_matches('.').to_ascii_lowercase();
    if lower_host.is_empty() || lower_host == "localhost" || lower_host.ends_with(".localhost") {
        return Err("禁止打开本地回环地址链接".into());
    }
    let ip_candidate = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ip) = ip_candidate.parse::<IpAddr>() {
        let forbidden = match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_unspecified(),
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.is_unspecified()
                    || v6
                        .to_ipv4_mapped()
                        .is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
            }
        };
        if forbidden {
            return Err("禁止打开本地回环地址链接".into());
        }
    }
    Ok(url.as_str().to_owned())
}

#[cfg(target_os = "windows")]
pub(crate) fn atomic_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(
            existing_file_name: *const u16,
            new_file_name: *const u16,
            flags: u32,
        ) -> i32;
    }
    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain([0]).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain([0]).collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn atomic_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::rename(src, dst)
}

#[cfg(target_os = "windows")]
pub(crate) fn with_sta<T>(
    action: impl FnOnce() -> windows::core::Result<T>,
) -> windows::core::Result<T> {
    // Shell APIs run on a worker with its own COM apartment.
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
    let result = action();
    unsafe { CoUninitialize() };
    result
}

#[cfg(target_os = "windows")]
pub(crate) fn open(target: &OsStr, directory: Option<&Path>) -> windows::core::Result<usize> {
    open_with_parameters(target, None, directory)
}

#[cfg(target_os = "windows")]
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

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn open_external_url(
    window: tauri::WebviewWindow,
    url: String,
) -> Result<(), String> {
    crate::desktop::ensure_chat_window(&window)?;
    let safe_url = validate_external_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let status = open(OsStr::new(&safe_url), None)
            .map_err(|_| "无法调用系统默认浏览器打开链接".to_string())?;
        if status <= 32 {
            return Err("系统未能打开外部链接".into());
        }
        Ok(())
    })
    .await
    .map_err(|_| "打开外部链接任务意外中断".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_external_url_allows_safe_http_and_https_including_lan() {
        assert_eq!(
            validate_external_url("https://example.com/path?a=1#h").unwrap(),
            "https://example.com/path?a=1#h"
        );
        assert_eq!(
            validate_external_url("  http://docs.example.org:8080/a  ").unwrap(),
            "http://docs.example.org:8080/a"
        );
        assert_eq!(
            validate_external_url("http://192.168.1.88:5000/login").unwrap(),
            "http://192.168.1.88:5000/login"
        );
    }

    #[test]
    fn validate_external_url_blocks_dangerous_schemes_loopback_and_malformed_inputs() {
        for bad in [
            "",
            "   ",
            "file:///C:/Windows/System32/cmd.exe",
            "javascript:alert(1)",
            "vbscript:msgbox(1)",
            "data:text/html,<script>alert(1)</script>",
            "cmd:/c calc",
            "ms-msdt:/id",
            "mailto:test@example.com",
            "tel:123456",
            r"\\127.0.0.1\c$",
            "https://user:pass@example.com/login",
            "https://user@example.com/login",
            "https://example.com/a\" --flag",
            "https://example.com/a'b",
            r"https://example.com\foo",
            "https://example.com/a b",
            "https://example.com/a\r\nb",
            "https://example.com/a\0b",
            "http://127.0.0.1:8080/oauth/callback",
            "http://127.2.3.4/test",
            "http://0.0.0.0:1420/",
            "http://localhost:1420/",
            "http://localhost.:1420/",
            "http://localhost..:1420/",
            "https://sub.localhost/test",
            "https://sub.localhost./test",
            "http://[::1]:1420/",
            "http://[::ffff:127.0.0.1]:8080/",
            "http://2130706433/",
        ] {
            assert!(
                validate_external_url(bad).is_err(),
                "expected URL to be rejected: {bad:?}"
            );
        }

        let too_long = format!("https://example.com/{}", "a".repeat(2050));
        assert!(validate_external_url(&too_long).is_err());
    }
}
