use std::{
    fs::{self, File},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
use tauri::{AppHandle, Manager};

const MAX_CORRUPT_BACKUPS: usize = 3;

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

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum HudTheme {
    #[default]
    Jarvis,
    Ivory,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PerformanceMode {
    #[default]
    Standard,
    Eco,
    Static,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum UiScaleMode {
    #[default]
    Auto,
    Compact,
    Comfortable,
    Large,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TrendingPeriod {
    #[default]
    Daily,
    Weekly,
    Monthly,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct HudPreferences {
    #[serde(default)]
    pub(crate) theme: HudTheme,
    pub(crate) performance_mode: PerformanceMode,
    #[serde(default)]
    pub(crate) ui_scale_mode: UiScaleMode,
    #[serde(default = "default_true")]
    pub(crate) auto_occlusion_pause: bool,
    #[serde(default = "default_true")]
    pub(crate) hide_desktop_icons: bool,
    #[serde(default = "default_true")]
    pub(crate) orbit_rotation: bool,
    #[serde(default = "default_true")]
    pub(crate) background_effects: bool,
    pub(crate) trending_period: TrendingPeriod,
    pub(crate) trending_model_id: String,
}

impl Default for HudPreferences {
    fn default() -> Self {
        Self {
            theme: HudTheme::Jarvis,
            performance_mode: PerformanceMode::Standard,
            ui_scale_mode: UiScaleMode::Auto,
            auto_occlusion_pause: true,
            hide_desktop_icons: true,
            orbit_rotation: true,
            background_effects: true,
            trending_period: TrendingPeriod::Daily,
            trending_model_id: String::new(),
        }
    }
}

impl HudPreferences {
    pub(crate) fn sanitized(mut self) -> Self {
        self.trending_model_id = self.trending_model_id.trim().chars().take(128).collect();
        self
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct HudConfig {
    // Oldest first, so existing configurations start in the order projects were added.
    pub(crate) projects: Vec<Project>,
    pub(crate) preferences: HudPreferences,
}

pub(crate) struct ConfigLoadOutcome {
    pub(crate) config: HudConfig,
    pub(crate) recovered_backup: Option<String>,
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
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        HudConfig::load_or_recover(&config_path(&app)?)
    })
    .await
    .map_err(|error| format!("无法读取 HUD 配置（{error}）"))??;
    if let Some(backup) = outcome.recovered_backup.as_deref() {
        crate::diagnostics::record_config_recovery(backup);
        crate::diagnostics::log_warn(
            "config",
            format!("检测到损坏的 hud.json，已备份为 {backup} 并恢复默认配置"),
        );
    }
    Ok(outcome.config)
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn save_hud_preferences(
    app: AppHandle,
    icons: tauri::State<'_, crate::desktop::DesktopIconsState>,
    preferences: HudPreferences,
) -> Result<HudPreferences, String> {
    let normalized = preferences.sanitized();
    let to_save = normalized.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        HudConfig::update(&config_path(&app)?, |config| {
            config.preferences = to_save.clone();
            Ok(to_save)
        })
    })
    .await
    .map_err(|error| format!("无法保存 HUD 偏好（{error}）"))??;
    icons.set_hidden(saved.hide_desktop_icons);
    Ok(saved)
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

    pub(crate) fn load_or_recover(path: &Path) -> Result<ConfigLoadOutcome, String> {
        let _lock = CONFIG_LOCK.lock().map_err(|error| error.to_string())?;
        match fs::read(path) {
            Ok(data) => match serde_json::from_slice::<Self>(&data) {
                Ok(config) => Ok(ConfigLoadOutcome {
                    config,
                    recovered_backup: None,
                }),
                Err(_) => {
                    let backup_name = Self::backup_corrupt_file(path)
                        .map_err(|error| format!("无法备份损坏的 HUD 配置（{error}）"))?;
                    let default_config = Self::default();
                    default_config
                        .write(path)
                        .map_err(|error| format!("无法写入恢复后的 HUD 配置（{error}）"))?;
                    Ok(ConfigLoadOutcome {
                        config: default_config,
                        recovered_backup: Some(backup_name),
                    })
                }
            },
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(ConfigLoadOutcome {
                config: Self::default(),
                recovered_backup: None,
            }),
            Err(error) => Err(format!("无法读取 HUD 配置（{error}）")),
        }
    }

    fn backup_corrupt_file(path: &Path) -> std::io::Result<String> {
        let dir = path.parent().unwrap_or_else(|| Path::new("."));
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("hud.json");
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_millis());
        let existing_prefix = format!("{file_name}.corrupt-{stamp}-");
        let next_suffix = fs::read_dir(dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let tail = name.strip_prefix(&existing_prefix)?.strip_suffix(".bak")?;
                tail.parse::<u32>().ok()
            })
            .max()
            .map_or(0, |max_suffix| max_suffix.saturating_add(1));
        let backup_name = format!("{file_name}.corrupt-{stamp}-{next_suffix:02}.bak");
        let candidate = dir.join(&backup_name);
        fs::rename(path, &candidate)?;
        Self::prune_corrupt_backups(dir, file_name);
        Ok(backup_name)
    }

    fn prune_corrupt_backups(dir: &Path, file_name: &str) {
        let prefix = format!("{file_name}.corrupt-");
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut backups: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|entry| {
                entry
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".bak"))
            })
            .collect();
        backups.sort();
        while backups.len() > MAX_CORRUPT_BACKUPS {
            let oldest = backups.remove(0);
            let _ = fs::remove_file(oldest);
        }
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

    #[test]
    fn preferences_default_on_legacy_config_and_persist_with_projects() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let directory =
            std::env::temp_dir().join(format!("jarvis-prefs-{}-{stamp}", std::process::id()));
        let path = directory.join("hud.json");
        fs::create_dir_all(&directory).unwrap();

        let legacy = serde_json::json!({
            "projects": [
                {"name": "demo", "location": {"kind": "windows", "path": r"D:\demo"}}
            ]
        });
        fs::write(&path, legacy.to_string()).unwrap();
        let loaded = HudConfig::load(&path).unwrap();
        assert_eq!(loaded.projects.len(), 1);
        assert_eq!(loaded.preferences, HudPreferences::default());

        let partial = serde_json::json!({
            "projects": [
                {"name": "demo", "location": {"kind": "windows", "path": r"D:\demo"}}
            ],
            "preferences": {
                "performanceMode": "eco"
            }
        });
        fs::write(&path, partial.to_string()).unwrap();
        let merged = HudConfig::load(&path).unwrap();
        assert_eq!(merged.preferences.theme, HudTheme::Jarvis);
        assert_eq!(merged.preferences.performance_mode, PerformanceMode::Eco);
        assert_eq!(merged.preferences.ui_scale_mode, UiScaleMode::Auto);
        assert!(merged.preferences.auto_occlusion_pause);
        assert!(merged.preferences.hide_desktop_icons);
        assert!(merged.preferences.orbit_rotation);
        assert!(merged.preferences.background_effects);
        assert_eq!(merged.preferences.trending_period, TrendingPeriod::Daily);

        let updated = HudPreferences {
            theme: HudTheme::Ivory,
            performance_mode: PerformanceMode::Static,
            ui_scale_mode: UiScaleMode::Comfortable,
            auto_occlusion_pause: false,
            hide_desktop_icons: false,
            orbit_rotation: false,
            background_effects: false,
            trending_period: TrendingPeriod::Weekly,
            trending_model_id: "  model-123  ".into(),
        }
        .sanitized();

        HudConfig::update(&path, |config| {
            config.preferences = updated.clone();
            Ok(())
        })
        .unwrap();

        let reloaded = HudConfig::load(&path).unwrap();
        assert_eq!(reloaded.projects.len(), 1);
        assert_eq!(reloaded.preferences, updated);
        assert_eq!(reloaded.preferences.trending_model_id, "model-123");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn recovers_corrupt_config_with_backup_and_retention() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let directory =
            std::env::temp_dir().join(format!("jarvis-recover-{}-{stamp}", std::process::id()));
        let path = directory.join("hud.json");
        fs::create_dir_all(&directory).unwrap();

        let mut backups = Vec::new();
        for idx in 0..5 {
            let broken = format!("{{broken-{idx}");
            fs::write(&path, broken.as_bytes()).unwrap();
            let outcome = HudConfig::load_or_recover(&path).unwrap();
            assert!(outcome.config.projects.is_empty());
            assert_eq!(outcome.config.preferences, HudPreferences::default());
            let backup_name = outcome.recovered_backup.expect("expected corrupt backup");
            assert!(backup_name.starts_with("hud.json.corrupt-"));
            assert!(backup_name.ends_with(".bak"));
            backups.push(backup_name);
        }

        // Restored hud.json should now be valid JSON and load cleanly without recovery.
        let clean = HudConfig::load_or_recover(&path).unwrap();
        assert!(clean.recovered_backup.is_none());

        // Backup retention keeps at most MAX_CORRUPT_BACKUPS files.
        let remaining: Vec<_> = fs::read_dir(&directory)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with("hud.json.corrupt-"))
            })
            .collect();
        assert_eq!(remaining.len(), MAX_CORRUPT_BACKUPS);
        assert!(directory.join(backups.last().unwrap()).exists());

        fs::remove_dir_all(directory).unwrap();
    }
}
