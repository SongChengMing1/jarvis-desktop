use std::{
    ffi::{OsStr, OsString},
    fs,
    io::ErrorKind,
    os::windows::ffi::OsStringExt,
    path::{Component, Path, PathBuf, Prefix},
    process::Command,
};

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use tauri::{AppHandle, Url, WebviewWindow};
use windows::{
    Win32::{
        Foundation::{ERROR_CANCELLED, ERROR_NO_ASSOCIATION, HWND, S_FALSE},
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, CoTaskMemFree},
        UI::Shell::{
            ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE, AssocQueryStringW, FOS_FORCEFILESYSTEM,
            FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog, SE_ERR_NOASSOC,
            SIGDN_FILESYSPATH,
        },
    },
    core::{PCWSTR, PWSTR, w},
};

use crate::{
    hud_config::{HudConfig, Project, ProjectLocation, config_path},
    shell,
};

const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');
const VSCODE_UNAVAILABLE: &str =
    "找不到 VS Code 的打开协议，请检查或修复 Windows 上的 VS Code 安装";

#[tauri::command]
pub(crate) async fn open_vscode() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| launch_vscode(vscode_executable()?, &[]))
        .await
        .map_err(|error| format!("无法启动 VS Code（{error}）"))?
}

#[tauri::command]
pub(crate) async fn pick_vscode_project(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Option<Project>, String> {
    let owner = window.hwnd().map_err(|error| error.to_string())?.0 as usize;
    tauri::async_runtime::spawn_blocking(move || {
        let path = shell::with_sta(|| select_directory(HWND(owner as _)))
            .map_err(|error| format!("无法选择项目目录（{error}）"))?;
        let Some(path) = path else { return Ok(None) };
        let project = project_from_directory(path)?;
        HudConfig::update(&config_path(&app)?, |config| {
            if config
                .projects
                .iter()
                .any(|saved| saved.location == project.location)
            {
                return Err("项目已添加，可在「全部项目」中打开".into());
            }
            config.projects.push(project.clone());
            Ok(Some(project))
        })
    })
    .await
    .map_err(|error| format!("无法选择项目目录（{error}）"))?
}

#[tauri::command]
pub(crate) async fn open_vscode_project(
    app: AppHandle,
    location: ProjectLocation,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        match &location {
            ProjectLocation::Windows { path } => open_windows_project(Path::new(path)),
            ProjectLocation::Wsl { distro, path } => open_wsl_project(distro, path),
        }?;
        let history = config_path(&app).and_then(|path| {
            HudConfig::update(&path, |config| {
                config.mark_project_recent(&location);
                Ok(())
            })
        });
        Ok(history.err())
    })
    .await
    .map_err(|error| format!("无法打开项目（{error}）"))?
}

#[tauri::command]
pub(crate) async fn remove_vscode_project(
    app: AppHandle,
    location: ProjectLocation,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        HudConfig::update(&config_path(&app)?, |config| {
            config.remove_project(&location);
            Ok(())
        })
    })
    .await
    .map_err(|error| format!("无法从 HUD 移除项目（{error}）"))?
}

fn select_directory(owner: HWND) -> windows::core::Result<Option<String>> {
    unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST,
        )?;
        dialog.SetTitle(w!("选择 Windows 或 WSL 项目目录"))?;
        match dialog.Show(Some(owner)) {
            Ok(()) => {
                let display_name = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
                let path = display_name.to_string();
                CoTaskMemFree(Some(display_name.0.cast()));
                Ok(Some(path?))
            }
            Err(error) if error.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
            Err(error) => Err(error),
        }
    }
}

fn project_from_directory(path: String) -> Result<Project, String> {
    let directory = Path::new(&path);
    let name = directory
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&path)
        .to_owned();
    let location = if let Some(distro) = wsl_distribution(directory) {
        let mut linux_path = String::new();
        for component in directory.components().skip(1) {
            match component {
                Component::RootDir => (),
                Component::Normal(name) => {
                    linux_path.push('/');
                    linux_path.push_str(name.to_str().ok_or("无法读取 WSL 项目路径")?);
                }
                _ => return Err("无法读取 WSL 项目路径".into()),
            }
        }
        if linux_path.is_empty() {
            linux_path.push('/');
        }
        ProjectLocation::Wsl {
            distro: distro.to_owned(),
            path: linux_path,
        }
    } else {
        ProjectLocation::Windows { path }
    };
    Ok(Project { name, location })
}

fn wsl_distribution(directory: &Path) -> Option<&str> {
    let Some(Component::Prefix(prefix)) = directory.components().next() else {
        return None;
    };
    let (host, share) = match prefix.kind() {
        Prefix::UNC(host, share) | Prefix::VerbatimUNC(host, share) => (host, share),
        _ => return None,
    };
    let host = host.to_str()?;
    if host.eq_ignore_ascii_case("wsl.localhost") || host.eq_ignore_ascii_case("wsl$") {
        share.to_str()
    } else {
        None
    }
}

fn require_directory(path: &Path) -> Result<(), String> {
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => Ok(()),
        Ok(_) => Err("所选项目路径不是目录".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            Err("找不到项目目录，可能已被移动或删除".into())
        }
        Err(error) => Err(format!("无法访问项目目录（{error}）")),
    }
}

fn open_windows_project(path: &Path) -> Result<(), String> {
    let url = windows_folder_url(path)?;
    require_directory(path)?;
    let status = shell::open(OsStr::new(&url), None)
        .map_err(|error| format!("无法启动 VS Code（{error}）"))?;
    if status == SE_ERR_NOASSOC as usize {
        return Err(VSCODE_UNAVAILABLE.into());
    }
    if status <= 32 {
        return Err(format!("无法启动 VS Code（Windows 错误 {status}）"));
    }
    Ok(())
}

fn windows_folder_url(path: &Path) -> Result<String, String> {
    if !path.is_absolute() || wsl_distribution(path).is_some() {
        return Err("请选择 Windows 项目目录".into());
    }
    let file_url = Url::from_directory_path(path).map_err(|()| "无法读取 Windows 项目路径")?;
    let mut url = String::from("vscode://file");
    if let Some(host) = file_url.host_str() {
        url.push_str("//");
        url.push_str(host);
    }
    url.push_str(file_url.path());
    Ok(url)
}

fn open_wsl_project(distro: &str, path: &str) -> Result<(), String> {
    let folder_uri = wsl_folder_uri(distro, path)?;
    let executable = vscode_executable()?;
    let distro_root = ["wsl.localhost", "wsl$"]
        .into_iter()
        .map(|host| PathBuf::from(format!(r"\\{host}\{distro}\")))
        .find(|root| root.is_dir())
        .ok_or_else(|| format!("无法访问 WSL 发行版 {distro}，请确认它已安装并可启动"))?;
    let relative = path.trim_start_matches('/').replace('/', "\\");
    require_directory(&distro_root.join(relative))?;
    launch_vscode(executable, &["--folder-uri", &folder_uri])
}

fn launch_vscode(executable: OsString, args: &[&str]) -> Result<(), String> {
    Command::new(executable)
        .args(args)
        .spawn()
        .map_err(|error| format!("无法启动 VS Code（{error}）"))?;
    Ok(())
}

fn wsl_folder_uri(distro: &str, path: &str) -> Result<String, String> {
    if distro.is_empty()
        || matches!(distro, "." | "..")
        || distro
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':') || c.is_control())
        || !path.starts_with('/')
    {
        return Err("无效的 WSL 发行版或项目路径".into());
    }

    let distro_component = utf8_percent_encode(distro, URI_COMPONENT);
    let mut folder_uri = format!("vscode-remote://wsl+{distro_component}");
    for component in path[1..].split('/') {
        if matches!(component, "." | "..") || component.contains(['\\', ':', '\0']) {
            return Err("无效的 WSL 项目路径".into());
        }
        folder_uri.push('/');
        folder_uri.extend(utf8_percent_encode(component, URI_COMPONENT));
    }
    Ok(folder_uri)
}

fn vscode_executable() -> Result<OsString, String> {
    unsafe {
        let mut length = 0;
        let query = |buffer, length| {
            AssocQueryStringW(
                ASSOCF_IS_PROTOCOL,
                ASSOCSTR_EXECUTABLE,
                w!("vscode"),
                PCWSTR::null(),
                buffer,
                length,
            )
        };
        let status = query(None, &mut length);
        if status == ERROR_NO_ASSOCIATION.to_hresult() {
            return Err(VSCODE_UNAVAILABLE.into());
        }
        if status != S_FALSE || length < 2 {
            return Err(format!("无法找到 VS Code 启动程序（{status}）"));
        }

        let mut path = vec![0; length as usize];
        query(Some(PWSTR(path.as_mut_ptr())), &mut length)
            .ok()
            .map_err(|error| format!("无法找到 VS Code 启动程序（{error}）"))?;
        Ok(OsString::from_wide(&path[..length as usize - 1]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_wsl_shares_and_retains_remote_path() {
        for input in [
            r"\\wsl.localhost\Ubuntu-24.04\mnt\d\Blog",
            r"\\wsl$\Ubuntu-24.04\mnt\d\Blog",
            r"\\?\UNC\wsl.localhost\Ubuntu-24.04\mnt\d\Blog",
        ] {
            let project = project_from_directory(input.into()).unwrap();
            assert_eq!(project.name, "Blog");
            assert!(
                matches!(project.location, ProjectLocation::Wsl { distro, path }
                if distro == "Ubuntu-24.04" && path == "/mnt/d/Blog")
            );
        }
    }

    #[test]
    fn folder_uris_encode_special_characters() {
        assert_eq!(
            windows_folder_url(Path::new(r"D:\代码 #1\blog.next")).unwrap(),
            "vscode://file/D:/%E4%BB%A3%E7%A0%81%20%231/blog.next/",
        );
        assert_eq!(
            wsl_folder_uri("Ubuntu-24.04", "/home/me/代码 #1/blog.next").unwrap(),
            "vscode-remote://wsl+Ubuntu-24.04/home/me/%E4%BB%A3%E7%A0%81%20%231/blog.next",
        );
        assert!(wsl_folder_uri("Ubuntu", "/home/../blog").is_err());
    }
}
