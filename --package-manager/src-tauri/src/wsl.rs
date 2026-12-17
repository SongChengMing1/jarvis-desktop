use std::{
    ffi::{OsStr, OsString},
    io,
    os::windows::{ffi::OsStringExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
};

use base64::{Engine, prelude::BASE64_STANDARD};
use serde::Serialize;
use windows::Win32::System::{SystemInformation::GetSystemDirectoryW, Threading::CREATE_NO_WINDOW};

use crate::shell;

const WSL_UNAVAILABLE: &str = "WSL 不可用，请确认 Windows 已启用或安装 WSL";
const NO_DISTRIBUTIONS: &str = "没有已安装的 WSL 发行版";
const LIST_FAILED: &str = "无法读取 WSL 发行版，请重试";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WslDistribution {
    name: String,
    is_default: bool,
}

#[tauri::command]
pub(crate) async fn list_wsl_distributions() -> Result<Vec<WslDistribution>, String> {
    tauri::async_runtime::spawn_blocking(|| read_distributions(&wsl_executable()?))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn open_wsl_terminal(distro: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let executable = wsl_executable()?;
        let distributions = read_distributions(&executable)?;
        if distributions.is_empty() {
            return Err(NO_DISTRIBUTIONS.into());
        }

        if let Some(name) = distro.as_deref() {
            if !distributions.iter().any(|entry| entry.name == name) {
                return Err(format!("找不到 WSL 发行版「{name}」，请刷新发行版列表"));
            }
        } else if !distributions.iter().any(|entry| entry.is_default) {
            return Err("WSL 没有默认发行版，请从列表选择一个发行版".into());
        }

        // Launch through the shell so the terminal gets its own interactive standard handles.
        let powershell = executable.with_file_name(r"WindowsPowerShell\v1.0\powershell.exe");
        let parameters = powershell_parameters(distro.as_deref());
        let status = shell::open_with_parameters(
            powershell.as_os_str(),
            Some(OsStr::new(&parameters)),
            None,
        )
        .map_err(|error| format!("无法打开 WSL 终端：{error}"))?;
        if status <= 32 {
            return Err(format!("无法打开 PowerShell 窗口（Windows 错误 {status}）"));
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn powershell_parameters(distro: Option<&str>) -> String {
    // NoExit keeps the console visible so WSL's output remains available if it exits early.
    const COMMAND: &str = concat!(
        "-NoLogo -NoProfile -NoExit -Command ",
        "& (Join-Path ([Environment]::SystemDirectory) 'wsl.exe') --cd '~'",
    );
    match distro {
        Some(name) => {
            // Decode the distribution name as data inside PowerShell.
            let name = BASE64_STANDARD.encode(name);
            format!(
                "{COMMAND} --distribution ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{name}')))"
            )
        }
        None => COMMAND.to_string(),
    }
}

fn wsl_executable() -> Result<PathBuf, String> {
    let mut buffer = [0; 260];
    let length = unsafe { GetSystemDirectoryW(Some(&mut buffer)) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(WSL_UNAVAILABLE.into());
    }
    let directory = OsString::from_wide(&buffer[..length]);
    Ok(PathBuf::from(directory).join("wsl.exe"))
}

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
    eprintln!("[wsl] 读取发行版失败 ({})", output.status);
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
