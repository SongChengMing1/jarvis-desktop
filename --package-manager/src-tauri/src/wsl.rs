use std::path::Path;

#[cfg(target_os = "windows")]
use std::{
    ffi::{OsStr, OsString},
    fs, io,
    os::windows::{ffi::OsStringExt, process::CommandExt},
    path::PathBuf,
    process::Command,
};

#[cfg(target_os = "windows")]
use serde::Serialize;
#[cfg(target_os = "windows")]
use windows::Win32::System::{SystemInformation::GetSystemDirectoryW, Threading::CREATE_NO_WINDOW};

#[cfg(target_os = "windows")]
use crate::{diagnostics, shell};

#[cfg(target_os = "windows")]
const WSL_UNAVAILABLE: &str = "WSL 不可用，请确认 Windows 已启用或安装 WSL";
#[cfg(target_os = "windows")]
const LIST_FAILED: &str = "无法读取 WSL 发行版，请重试";

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(target_os = "windows", derive(Serialize))]
#[cfg_attr(target_os = "windows", serde(rename_all = "camelCase"))]
pub(crate) struct WslDistribution {
    name: String,
    is_default: bool,
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn list_wsl_distributions() -> Result<Vec<WslDistribution>, String> {
    tauri::async_runtime::spawn_blocking(|| read_distributions(&wsl_executable()?))
        .await
        .map_err(|error| error.to_string())?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn open_wsl_terminal(distro: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let executable = wsl_executable()?;
        if fs::symlink_metadata(&executable).is_err() {
            return Err(WSL_UNAVAILABLE.into());
        }
        let validated_distro = match distro.as_deref() {
            Some(name) => Some(validate_distro_name(name)?),
            None => None,
        };

        // Prefer Windows Terminal (wt.exe) to avoid legacy PowerShell CLR cold-start delay.
        if let Some(wt) = find_windows_terminal() {
            let wt_params = wt_parameters(&executable, validated_distro)?;
            match shell::open_with_parameters(wt.as_os_str(), Some(OsStr::new(&wt_params)), None) {
                Ok(status) if status > 32 => {
                    diagnostics::log_info(
                        "wsl",
                        format!(
                            "已通过 Windows Terminal 启动 WSL（distro={}）",
                            validated_distro.unwrap_or("default")
                        ),
                    );
                    return Ok(());
                }
                Ok(status) => {
                    diagnostics::log_warn(
                        "wsl",
                        format!("wt.exe 启动返回代码 {status}，回退直接启动 wsl.exe"),
                    );
                }
                Err(error) => {
                    diagnostics::log_warn(
                        "wsl",
                        format!("wt.exe 启动失败（{error}），回退直接启动 wsl.exe"),
                    );
                }
            }
        }

        // Fallback: launch wsl.exe directly via ShellExecuteW without PowerShell wrapper.
        let direct_params = direct_wsl_parameters(validated_distro)?;
        let status = shell::open_with_parameters(
            executable.as_os_str(),
            Some(OsStr::new(&direct_params)),
            None,
        )
        .map_err(|error| format!("无法打开 WSL 终端：{error}"))?;
        if status <= 32 {
            return Err(format!("无法打开 WSL 终端窗口（Windows 错误 {status}）"));
        }
        diagnostics::log_info(
            "wsl",
            format!(
                "已直接启动 wsl.exe（distro={}）",
                validated_distro.unwrap_or("default")
            ),
        );
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn validate_distro_name(raw: &str) -> Result<&str, String> {
    let name = raw.trim();
    if name.is_empty() || name.len() > 128 {
        return Err("WSL 发行版名称无效".into());
    }
    // Reject quotes, backslashes, control chars, and ';' (wt.exe subcommand delimiter).
    if name
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '"' | ';' | '\\'))
    {
        return Err("WSL 发行版名称包含不支持的字符".into());
    }
    Ok(name)
}

fn quote_arg(value: &str) -> String {
    if value.is_empty() || value.chars().any(char::is_whitespace) {
        format!("\"{value}\"")
    } else {
        value.to_string()
    }
}

fn wt_parameters(wsl_exe: &Path, distro: Option<&str>) -> Result<String, String> {
    let title = match distro {
        Some(name) => format!("WSL · {}", validate_distro_name(name)?),
        None => "WSL".to_string(),
    };
    let wsl_quoted = quote_arg(&wsl_exe.to_string_lossy());
    let mut cmd = format!("--title \"{title}\" -- {wsl_quoted} --cd ~");
    if let Some(name) = distro {
        let valid = validate_distro_name(name)?;
        cmd.push_str(" --distribution ");
        cmd.push_str(&quote_arg(valid));
    }
    Ok(cmd)
}

fn direct_wsl_parameters(distro: Option<&str>) -> Result<String, String> {
    let mut cmd = String::from("--cd ~");
    if let Some(name) = distro {
        let valid = validate_distro_name(name)?;
        cmd.push_str(" --distribution ");
        cmd.push_str(&quote_arg(valid));
    }
    Ok(cmd)
}

#[cfg(target_os = "windows")]
fn find_windows_terminal() -> Option<PathBuf> {
    // Use symlink_metadata because WindowsApps\wt.exe is an App Execution Alias reparse point.
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local_app_data)
            .join("Microsoft")
            .join("WindowsApps")
            .join("wt.exe");
        if fs::symlink_metadata(&candidate).is_ok() {
            return Some(candidate);
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("wt.exe");
            if fs::symlink_metadata(&candidate).is_ok() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn wsl_executable() -> Result<PathBuf, String> {
    let mut buffer = [0; 260];
    let length = unsafe { GetSystemDirectoryW(Some(&mut buffer)) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(WSL_UNAVAILABLE.into());
    }
    let directory = OsString::from_wide(&buffer[..length]);
    Ok(PathBuf::from(directory).join("wsl.exe"))
}

#[cfg(target_os = "windows")]
fn read_distributions(executable: &Path) -> Result<Vec<WslDistribution>, String> {
    let output = Command::new(executable)
        .args(["--list", "--verbose"])
        .creation_flags(CREATE_NO_WINDOW.0)
        .output()
        .map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                WSL_UNAVAILABLE.to_string()
            } else {
                format!("无法读取 WSL 发行版：{error}")
            }
        })?;
    let stdout = decode_wsl_output(&output.stdout);
    if output.status.success() {
        let distributions = parse_distributions(&stdout);
        if !distributions.is_empty() {
            return Ok(distributions);
        }
    }

    let stderr = decode_wsl_output(&output.stderr);
    let diagnostic = format!("{stdout}\n{stderr}");
    if diagnostic.contains("WSL_E_DEFAULT_DISTRO_NOT_FOUND")
        || diagnostic.contains("WSL_E_DISTRO_NOT_FOUND")
        || diagnostic.contains("Windows Subsystem for Linux has no installed distributions")
        || (output.status.success() && stdout.split_whitespace().eq(["NAME", "STATE", "VERSION"]))
    {
        return Ok(Vec::new());
    }
    if output.status.code() == Some(0x8007019e_u32 as i32)
        || [
            "WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED",
            "WSL_E_WSL_NOT_INSTALLED",
            "WSL is not installed",
            "Windows Subsystem for Linux is not installed",
        ]
        .iter()
        .any(|message| diagnostic.contains(message))
    {
        return Err(WSL_UNAVAILABLE.into());
    }
    diagnostics::log_warn("wsl", format!("读取发行版失败 ({})", output.status));
    Err(LIST_FAILED.into())
}

fn decode_wsl_output(bytes: &[u8]) -> String {
    // WSL can write UTF-16LE without a BOM when its output is redirected.
    let utf16 = bytes.strip_prefix(&[0xff, 0xfe]);
    if utf16.is_some() || bytes.contains(&0) {
        let units: Vec<u16> = utf16
            .unwrap_or(bytes)
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes)
            .trim_start_matches('\u{feff}')
            .into()
    }
}

fn parse_distributions(text: &str) -> Vec<WslDistribution> {
    text.lines()
        .filter_map(|line| {
            let (marker, columns) = line.split_once(' ')?;
            if !matches!(marker, "" | "*") {
                return None;
            }
            // WSL pads the columns. Read version and state from the right to keep spaces in names.
            let (name_and_state, version) = columns.trim_end().rsplit_once(char::is_whitespace)?;
            version.parse::<u32>().ok()?;
            let (name, _) = name_and_state.trim_end().rsplit_once(char::is_whitespace)?;
            let name = name.trim();
            if name.is_empty() {
                return None;
            }
            Some(WslDistribution {
                name: name.into(),
                is_default: marker == "*",
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_wt_and_direct_wsl_parameters_safely() {
        let exe = Path::new(r"C:\Windows\System32\wsl.exe");
        assert_eq!(
            wt_parameters(exe, None).unwrap(),
            r#"--title "WSL" -- C:\Windows\System32\wsl.exe --cd ~"#
        );
        assert_eq!(
            wt_parameters(exe, Some("Ubuntu-24.04")).unwrap(),
            r#"--title "WSL · Ubuntu-24.04" -- C:\Windows\System32\wsl.exe --cd ~ --distribution Ubuntu-24.04"#
        );
        assert_eq!(
            wt_parameters(exe, Some("My Ubuntu")).unwrap(),
            r#"--title "WSL · My Ubuntu" -- C:\Windows\System32\wsl.exe --cd ~ --distribution "My Ubuntu""#
        );
        assert_eq!(direct_wsl_parameters(None).unwrap(), "--cd ~");
        assert_eq!(
            direct_wsl_parameters(Some("Ubuntu-24.04")).unwrap(),
            "--cd ~ --distribution Ubuntu-24.04"
        );
        assert_eq!(
            direct_wsl_parameters(Some("My Ubuntu")).unwrap(),
            r#"--cd ~ --distribution "My Ubuntu""#
        );
    }

    #[test]
    fn rejects_unsafe_distro_names() {
        let exe = Path::new(r"C:\Windows\System32\wsl.exe");
        assert!(wt_parameters(exe, Some("")).is_err());
        assert!(wt_parameters(exe, Some("Ubuntu; calc.exe")).is_err());
        assert!(wt_parameters(exe, Some("Ubuntu\" --eval")).is_err());
        assert!(wt_parameters(exe, Some("Ubuntu\ncalc")).is_err());
        assert!(direct_wsl_parameters(Some(r"bad\path")).is_err());
    }

    #[test]
    fn decodes_utf16le_and_parses_verbose_distribution_table() {
        let text = "  NAME              STATE           VERSION\r\n* Ubuntu-24.04      Running         2\r\n  My Linux Distro   Stopped         2\r\n";
        let mut utf16 = vec![0xff, 0xfe];
        for unit in text.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        let decoded = decode_wsl_output(&utf16);
        let parsed = parse_distributions(&decoded);
        assert_eq!(
            parsed,
            vec![
                WslDistribution {
                    name: "Ubuntu-24.04".into(),
                    is_default: true,
                },
                WslDistribution {
                    name: "My Linux Distro".into(),
                    is_default: false,
                },
            ]
        );
    }
}
