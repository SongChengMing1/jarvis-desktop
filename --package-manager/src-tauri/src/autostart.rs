#[cfg(target_os = "windows")]
pub(crate) const AUTOSTART_VALUE_NAME: &str = "Trove";
#[cfg(target_os = "windows")]
const LEGACY_AUTOSTART_VALUE_NAME: &str = "JARVIS Desktop";
pub(crate) const AUTOSTART_ARG: &str = "--autostart";

#[cfg(target_os = "windows")]
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const STARTUP_APPROVED_SUBKEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutostartStatus {
    pub(crate) enabled: bool,
    pub(crate) supported: bool,
    pub(crate) disabled_by_system: bool,
    pub(crate) path_matches_current: bool,
    pub(crate) is_dev_build: bool,
    pub(crate) registered_command: Option<String>,
}

pub(crate) fn is_autostart_launch<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .skip(1)
        .any(|arg| arg.as_ref() == AUTOSTART_ARG)
}

pub(crate) fn clean_windows_exe_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn format_autostart_command(exe_path: &str) -> Result<String, String> {
    let cleaned = clean_windows_exe_path(exe_path);
    if cleaned.is_empty() {
        return Err("无法确定当前可执行文件路径".into());
    }
    if cleaned.contains(['"', '\r', '\n', '\0']) {
        return Err("当前可执行文件路径包含非法字符".into());
    }
    Ok(format!("\"{cleaned}\" {AUTOSTART_ARG}"))
}

pub(crate) fn extract_command_exe(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let raw = if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        &rest[..end]
    } else if let Some(index) = trimmed.find(" --") {
        trimmed[..index].trim_end()
    } else if trimmed.to_ascii_lowercase().ends_with(".exe") {
        trimmed
    } else {
        trimmed.split_whitespace().next()?
    };
    let cleaned = clean_windows_exe_path(raw);
    (!cleaned.is_empty()).then_some(cleaned)
}

pub(crate) fn paths_equal_windows(a: &str, b: &str) -> bool {
    let normalize = |value: &str| {
        clean_windows_exe_path(value)
            .replace('/', r"\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    let na = normalize(a);
    let nb = normalize(b);
    !na.is_empty() && na == nb
}

pub(crate) fn is_startup_approved_disabled(bytes: Option<&[u8]>) -> bool {
    bytes
        .and_then(|data| data.first())
        .is_some_and(|first| (first & 1) == 1)
}

pub(crate) fn evaluate_status(
    registered_command: Option<String>,
    approved_bytes: Option<&[u8]>,
    current_exe: &str,
    is_dev_build: bool,
) -> AutostartStatus {
    let disabled_by_system =
        registered_command.is_some() && is_startup_approved_disabled(approved_bytes);
    let path_matches_current = registered_command
        .as_deref()
        .and_then(extract_command_exe)
        .is_some_and(|exe| paths_equal_windows(&exe, current_exe));
    let enabled = registered_command.is_some() && !disabled_by_system;
    AutostartStatus {
        enabled,
        supported: true,
        disabled_by_system,
        path_matches_current,
        is_dev_build,
        registered_command,
    }
}

#[cfg(target_os = "windows")]
mod native {
    use std::path::Path;

    use windows::{
        Win32::{
            Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, WIN32_ERROR},
            System::Registry::{
                HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
                RRF_RT_REG_BINARY, RRF_RT_REG_SZ, RegCloseKey, RegCreateKeyExW, RegDeleteValueW,
                RegGetValueW, RegOpenKeyExW, RegSetValueExW,
            },
        },
        core::PCWSTR,
    };

    use super::{
        AUTOSTART_VALUE_NAME, AutostartStatus, LEGACY_AUTOSTART_VALUE_NAME, RUN_SUBKEY,
        STARTUP_APPROVED_SUBKEY, clean_windows_exe_path, evaluate_status, extract_command_exe,
        format_autostart_command,
    };

    struct RegKey(HKEY);

    impl Drop for RegKey {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain([0]).collect()
    }

    fn format_win32_error(context: &str, error: WIN32_ERROR) -> String {
        format!("{context}（错误码 {}）", error.0)
    }

    fn read_reg_sz(subkey: &str, value_name: &str) -> Result<Option<String>, String> {
        let subkey_w = wide(subkey);
        let name_w = wide(value_name);
        let mut size: u32 = 0;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                PCWSTR(name_w.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                None,
                Some(&mut size),
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(format_win32_error("无法读取开机自启动注册表项", status));
        }
        if size == 0 {
            return Ok(None);
        }

        let mut buffer = vec![0u16; (size as usize).div_ceil(2)];
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                PCWSTR(name_w.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut size),
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(format_win32_error("无法读取开机自启动注册表值", status));
        }

        let units = (size as usize / 2).min(buffer.len());
        let slice = &buffer[..units];
        let end = slice.iter().position(|&ch| ch == 0).unwrap_or(slice.len());
        let text = String::from_utf16_lossy(&slice[..end]);
        Ok((!text.trim().is_empty()).then_some(text))
    }

    fn read_reg_binary(subkey: &str, value_name: &str) -> Option<Vec<u8>> {
        let subkey_w = wide(subkey);
        let name_w = wide(value_name);
        let mut size: u32 = 0;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                PCWSTR(name_w.as_ptr()),
                RRF_RT_REG_BINARY,
                None,
                None,
                Some(&mut size),
            )
        };
        if status != ERROR_SUCCESS || size == 0 {
            return None;
        }

        let mut buffer = vec![0u8; size as usize];
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                PCWSTR(name_w.as_ptr()),
                RRF_RT_REG_BINARY,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut size),
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        buffer.truncate((size as usize).min(buffer.len()));
        Some(buffer)
    }

    fn write_reg_sz(subkey: &str, value_name: &str, data: &str) -> Result<(), String> {
        let subkey_w = wide(subkey);
        let name_w = wide(value_name);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut hkey,
                None,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format_win32_error("无法打开开机自启动注册表项", status));
        }
        let key = RegKey(hkey);

        let value_w = wide(data);
        let bytes: Vec<u8> = value_w.iter().flat_map(|unit| unit.to_le_bytes()).collect();
        let status =
            unsafe { RegSetValueExW(key.0, PCWSTR(name_w.as_ptr()), None, REG_SZ, Some(&bytes)) };
        if status != ERROR_SUCCESS {
            return Err(format_win32_error("无法写入开机自启动注册表值", status));
        }
        Ok(())
    }

    fn delete_reg_value(subkey: &str, value_name: &str) -> Result<(), String> {
        let subkey_w = wide(subkey);
        let name_w = wide(value_name);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                None,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if status != ERROR_SUCCESS {
            return Err(format_win32_error("无法打开注册表项以清理自启动", status));
        }
        let key = RegKey(hkey);

        let status = unsafe { RegDeleteValueW(key.0, PCWSTR(name_w.as_ptr())) };
        if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
            return Err(format_win32_error("无法移除开机自启动注册表值", status));
        }
        Ok(())
    }

    fn current_exe_string() -> Result<String, String> {
        let path =
            std::env::current_exe().map_err(|error| format!("无法获取当前程序路径（{error}）"))?;
        let text = path
            .to_str()
            .ok_or_else(|| "当前程序路径包含不支持的字符".to_string())?;
        Ok(clean_windows_exe_path(text))
    }

    pub(super) fn read_status() -> Result<AutostartStatus, String> {
        let current_exe = current_exe_string()?;
        let (value_name, registered) = match read_reg_sz(RUN_SUBKEY, AUTOSTART_VALUE_NAME)? {
            Some(cmd) => (AUTOSTART_VALUE_NAME, Some(cmd)),
            None => match read_reg_sz(RUN_SUBKEY, LEGACY_AUTOSTART_VALUE_NAME)? {
                Some(cmd) => (LEGACY_AUTOSTART_VALUE_NAME, Some(cmd)),
                None => (AUTOSTART_VALUE_NAME, None),
            },
        };
        let approved = registered
            .as_ref()
            .and_then(|_| read_reg_binary(STARTUP_APPROVED_SUBKEY, value_name));
        Ok(evaluate_status(
            registered,
            approved.as_deref(),
            &current_exe,
            cfg!(debug_assertions),
        ))
    }

    pub(super) fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
        // Always clean up legacy registry value name so upgrades never leave duplicate startup entries.
        let _ = delete_reg_value(RUN_SUBKEY, LEGACY_AUTOSTART_VALUE_NAME);
        let _ = delete_reg_value(STARTUP_APPROVED_SUBKEY, LEGACY_AUTOSTART_VALUE_NAME);
        if enabled {
            let current_exe = current_exe_string()?;
            let command = format_autostart_command(&current_exe)?;
            write_reg_sz(RUN_SUBKEY, AUTOSTART_VALUE_NAME, &command)?;
            delete_reg_value(STARTUP_APPROVED_SUBKEY, AUTOSTART_VALUE_NAME)?;
        } else {
            delete_reg_value(RUN_SUBKEY, AUTOSTART_VALUE_NAME)?;
            delete_reg_value(STARTUP_APPROVED_SUBKEY, AUTOSTART_VALUE_NAME)?;
        }
        read_status()
    }

    pub(super) fn repair_stale_entry_if_needed() {
        if cfg!(debug_assertions) {
            return;
        }
        let Ok(status) = read_status() else {
            return;
        };
        if !status.enabled || status.path_matches_current {
            return;
        }
        let Some(exe) = status
            .registered_command
            .as_deref()
            .and_then(extract_command_exe)
        else {
            return;
        };
        if Path::new(&exe).exists() {
            return;
        }
        match set_enabled(true) {
            Ok(_) => println!("[autostart] 已修复失效的自启动路径（原路径不存在：{exe}）"),
            Err(error) => eprintln!("[autostart] 无法修复失效的自启动路径：{error}"),
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn repair_stale_entry_if_needed() {
    native::repair_stale_entry_if_needed();
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn get_autostart_status(
    window: tauri::WebviewWindow,
) -> Result<AutostartStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(native::read_status)
        .await
        .map_err(|error| format!("无法读取开机自启动状态（{error}）"))?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn set_autostart_enabled(
    window: tauri::WebviewWindow,
    enabled: bool,
) -> Result<AutostartStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || native::set_enabled(enabled))
        .await
        .map_err(|error| format!("无法更新开机自启动状态（{error}）"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_autostart_launch_flag_after_program_name() {
        assert!(!is_autostart_launch(["jarvis.exe"]));
        assert!(!is_autostart_launch(["--autostart"]));
        assert!(is_autostart_launch(["jarvis.exe", "--autostart"]));
        assert!(is_autostart_launch(["jarvis.exe", "--flag", "--autostart"]));
        assert!(!is_autostart_launch(["jarvis.exe", "--autostart=true"]));
    }

    #[test]
    fn cleans_and_formats_windows_exe_paths() {
        assert_eq!(
            clean_windows_exe_path(r"  \\?\C:\Program Files\JARVIS\jarvis.exe  "),
            r"C:\Program Files\JARVIS\jarvis.exe"
        );
        assert_eq!(
            clean_windows_exe_path(r"\\?\UNC\server\share\jarvis.exe"),
            r"\\server\share\jarvis.exe"
        );
        assert_eq!(
            format_autostart_command(r"\\?\C:\Program Files\我的应用\JARVIS Desktop.exe").unwrap(),
            "\"C:\\Program Files\\我的应用\\JARVIS Desktop.exe\" --autostart"
        );
        assert!(format_autostart_command("   ").is_err());
        assert!(format_autostart_command(r#"C:\bad"path\app.exe"#).is_err());
        assert!(format_autostart_command("C:\\bad\npath\\app.exe").is_err());
        assert!(format_autostart_command("C:\\bad\rpath\\app.exe").is_err());
        assert!(format_autostart_command("C:\\bad\0path\\app.exe").is_err());
    }

    #[test]
    fn extracts_exe_and_compares_windows_paths() {
        assert_eq!(
            extract_command_exe(r#""C:\Program Files\JARVIS Desktop\jarvis.exe" --autostart"#)
                .as_deref(),
            Some(r"C:\Program Files\JARVIS Desktop\jarvis.exe")
        );
        assert_eq!(
            extract_command_exe(r"C:\Program Files\JARVIS Desktop\jarvis.exe --autostart")
                .as_deref(),
            Some(r"C:\Program Files\JARVIS Desktop\jarvis.exe")
        );
        assert_eq!(
            extract_command_exe(r"C:\Apps\JARVIS Desktop\jarvis.exe").as_deref(),
            Some(r"C:\Apps\JARVIS Desktop\jarvis.exe")
        );
        assert_eq!(
            extract_command_exe(r"C:\Apps\jarvis.exe /silent").as_deref(),
            Some(r"C:\Apps\jarvis.exe")
        );
        assert_eq!(extract_command_exe("   "), None);
        assert_eq!(extract_command_exe(r#""""#), None);

        assert!(paths_equal_windows(
            r"\\?\C:\Program Files\JARVIS\jarvis.exe",
            r"c:/Program Files/JARVIS/jarvis.exe"
        ));
        assert!(!paths_equal_windows(
            r"C:\Program Files\JARVIS\jarvis.exe",
            r"D:\dev\target\debug\jarvis.exe"
        ));
    }

    #[test]
    fn parses_startup_approved_disabled_flag() {
        assert!(!is_startup_approved_disabled(None));
        assert!(!is_startup_approved_disabled(Some(&[])));
        assert!(!is_startup_approved_disabled(Some(&[0x02, 0x00, 0x00])));
        assert!(!is_startup_approved_disabled(Some(&[0x06, 0x00, 0x00])));
        assert!(is_startup_approved_disabled(Some(&[0x03, 0x00, 0x00])));
        assert!(is_startup_approved_disabled(Some(&[0x01, 0x00, 0x00])));
    }

    #[test]
    fn evaluates_all_autostart_status_combinations() {
        let exe = r"C:\Users\demo\AppData\Local\JARVIS Desktop\jarvis-desktop.exe";
        let cmd = format!("\"{exe}\" --autostart");

        let off = evaluate_status(None, None, exe, false);
        assert_eq!(
            off,
            AutostartStatus {
                enabled: false,
                supported: true,
                disabled_by_system: false,
                path_matches_current: false,
                is_dev_build: false,
                registered_command: None,
            }
        );

        let on = evaluate_status(Some(cmd.clone()), Some(&[0x02, 0x00]), exe, false);
        assert!(on.enabled);
        assert!(!on.disabled_by_system);
        assert!(on.path_matches_current);

        let sys_disabled = evaluate_status(Some(cmd.clone()), Some(&[0x03, 0x00]), exe, false);
        assert!(!sys_disabled.enabled);
        assert!(sys_disabled.disabled_by_system);
        assert!(sys_disabled.path_matches_current);

        let mismatch = evaluate_status(
            Some(r#""D:\Other\jarvis-desktop.exe" --autostart"#.into()),
            None,
            exe,
            true,
        );
        assert!(mismatch.enabled);
        assert!(!mismatch.disabled_by_system);
        assert!(!mismatch.path_matches_current);
        assert!(mismatch.is_dev_build);
    }
}
