use std::{
    fs::{self, File},
    io::{ErrorKind, Write},
    path::Path,
    sync::Mutex,
};

use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
use std::path::PathBuf;
#[cfg(target_os = "windows")]
use tauri::{AppHandle, Manager};

static CONFIG_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum ProjectLocation {
    Windows { path: String },
    Wsl { distro: String, path: String },
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Project {
    pub(crate) name: String,
    pub(crate) location: ProjectLocation,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct HudConfig {
    // Oldest first, so existing configurations start in the order projects were added.
    pub(crate) projects: Vec<Project>,
}

#[cfg(target_os = "windows")]
pub(crate) fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("hud.json"))
        .map_err(|error| format!("无法定位 HUD 配置目录（{error}）"))
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn load_hud_config(app: AppHandle) -> Result<HudConfig, String> {
    tauri::async_runtime::spawn_blocking(move || HudConfig::load(&config_path(&app)?))
        .await
        .map_err(|error| format!("无法读取 HUD 配置（{error}）"))?
}

impl HudConfig {
    pub(crate) fn mark_project_recent(&mut self, location: &ProjectLocation) {
        if let Some(index) = self
            .projects
            .iter()
            .position(|project| &project.location == location)
        {
            let project = self.projects.remove(index);
            self.projects.push(project);
        }
    }

    pub(crate) fn remove_project(&mut self, location: &ProjectLocation) {
        self.projects
            .retain(|project| &project.location != location);
    }

    pub(crate) fn load(path: &Path) -> Result<Self, String> {
        let _lock = CONFIG_LOCK.lock().map_err(|error| error.to_string())?;
        Self::read(path)
    }

    pub(crate) fn update<T>(
        path: &Path,
        change: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let _lock = CONFIG_LOCK.lock().map_err(|error| error.to_string())?;
        let mut config = Self::read(path)?;
        let result = change(&mut config)?;
        config
            .write(path)
            .map_err(|error| format!("无法保存 HUD 配置（{error}）"))?;
        Ok(result)
    }

    fn read(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(data) => serde_json::from_slice(&data)
                .map_err(|error| format!("无法解析 HUD 配置（{error}）")),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(format!("无法读取 HUD 配置（{error}）")),
        }
    }

    fn write(&self, path: &Path) -> std::io::Result<()> {
        let data = serde_json::to_vec_pretty(self)?;
        if let Some(directory) = path.parent() {
            fs::create_dir_all(directory)?;
        }
        let temp = path.with_extension("json.tmp");
        {
            let mut file = File::create(&temp)?;
            file.write_all(&data)?;
            file.sync_all()?;
        }
        // Replace the last complete configuration only after writing the new file.
        fs::rename(temp, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{thread, time::SystemTime};

    #[test]
    fn preserves_legacy_projects_across_updates() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let directory =
            std::env::temp_dir().join(format!("jarvis-config-{}-{stamp}", std::process::id()));
        let path = directory.join("hud.json");
        assert!(HudConfig::load(&path).unwrap().projects.is_empty());

        let windows = ProjectLocation::Windows {
            path: r"D:\代码 #1".into(),
        };
        let wsl = ProjectLocation::Wsl {
            distro: "Ubuntu-24.04".into(),
            path: "/mnt/d/代码 #1".into(),
        };
        fs::create_dir_all(&directory).unwrap();
        let legacy = serde_json::json!({
            "projects": [
                {"name":"代码 #1", "location":{"kind":"windows", "path":r"D:\代码 #1"}},
                {"name":"代码 #1", "location":{"kind":"wsl", "distro":"Ubuntu-24.04", "path":"/mnt/d/代码 #1"}}
            ],
            "shortcuts":[null,null,null,null,null,null,null,null,{"name":"编辑器", "path":r"D:\编辑器.LNK"}]
        });
        fs::write(&path, legacy.to_string()).unwrap();
        let restored = HudConfig::load(&path).unwrap();
        assert_eq!(restored.projects.len(), 2);
        assert!(restored.projects[0].location == windows);
        assert!(restored.projects[1].location == wsl);
        assert_eq!(fs::read_to_string(&path).unwrap(), legacy.to_string());

        HudConfig::update(&path, |config| {
            config.projects[0].name = "Windows 项目".into();
            Ok(())
        })
        .unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("shortcuts").is_none());
        let upgraded = HudConfig::load(&path).unwrap();
        assert_eq!(upgraded.projects.len(), 2);
        assert_eq!(upgraded.projects[0].name, "Windows 项目");
        assert!(upgraded.projects[0].location == windows);
        assert!(upgraded.projects[1].location == wsl);

        HudConfig::update(&path, |config| {
            config.mark_project_recent(&windows);
            Ok(())
        })
        .unwrap();
        let recent = HudConfig::load(&path).unwrap();
        assert!(recent.projects[0].location == wsl);
        assert!(recent.projects[1].location == windows);

        HudConfig::update(&path, |config| {
            config.remove_project(&wsl);
            config.mark_project_recent(&wsl);
            Ok(())
        })
        .unwrap();
        let remaining = HudConfig::load(&path).unwrap();
        assert_eq!(remaining.projects.len(), 1);
        assert!(remaining.projects[0].location == windows);

        let previous = fs::read(&path).unwrap();
        assert!(
            HudConfig::update(&path, |config| {
                config.projects.clear();
                Err::<(), _>("操作失败".into())
            })
            .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), previous);

        thread::scope(|scope| {
            for name in ["A", "B"] {
                scope.spawn({
                    let path = &path;
                    move || {
                        HudConfig::update(path, |config| {
                            config.projects.push(Project {
                                name: name.into(),
                                location: ProjectLocation::Windows {
                                    path: format!(r"D:\{name}"),
                                },
                            });
                            Ok(())
                        })
                        .unwrap()
                    }
                });
            }
        });
        assert_eq!(HudConfig::load(&path).unwrap().projects.len(), 3);

        fs::write(&path, b"{broken json").unwrap();
        assert!(HudConfig::update(&path, |_| Ok(())).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{broken json");
        fs::remove_dir_all(directory).unwrap();
    }
}
