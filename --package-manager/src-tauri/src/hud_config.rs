use std::{
    fs::{self, File},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    capsule::CapsuleConfig,
    cloud::vault_crypto::{DEFAULT_IDLE_LOCK_MINUTES, normalize_idle_timeout},
    updater::UpdaterPreferences,
};

const MAX_CORRUPT_BACKUPS: usize = 3;

static CONFIG_LOCK: Mutex<()> = Mutex::new(());

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ThemeId {
    #[default]
    Ivory,
    Sage,
    Espresso,
    Slate,
}

impl<'de> Deserialize<'de> for ThemeId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Option::<String>::deserialize(deserializer)?;
        Ok(match raw.as_deref().map(str::trim) {
            Some("sage") => Self::Sage,
            Some("espresso") => Self::Espresso,
            Some("slate") => Self::Slate,
            _ => Self::Ivory,
        })
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FontSizePreset {
    Compact,
    #[default]
    Standard,
    Comfortable,
    Large,
}

impl<'de> Deserialize<'de> for FontSizePreset {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Option::<String>::deserialize(deserializer)?;
        Ok(match raw.as_deref().map(str::trim) {
            Some("compact") => Self::Compact,
            Some("comfortable") => Self::Comfortable,
            Some("large") => Self::Large,
            _ => Self::Standard,
        })
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TrendingPeriod {
    #[default]
    Daily,
    Weekly,
    Monthly,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct HudPreferences {
    pub(crate) trending_period: TrendingPeriod,
    pub(crate) trending_model_id: String,
    #[serde(default = "default_true")]
    pub(crate) quick_chat_hotkey_enabled: bool,
    #[serde(default)]
    pub(crate) theme: ThemeId,
    #[serde(default)]
    pub(crate) font_size: FontSizePreset,
}

impl Default for HudPreferences {
    fn default() -> Self {
        Self {
            trending_period: TrendingPeriod::default(),
            trending_model_id: String::new(),
            quick_chat_hotkey_enabled: true,
            theme: ThemeId::default(),
            font_size: FontSizePreset::default(),
        }
    }
}

impl HudPreferences {
    pub(crate) fn sanitized(mut self) -> Self {
        self.trending_model_id = self.trending_model_id.trim().chars().take(128).collect();
        self
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct VaultSecurityPreferences {
    pub(crate) idle_lock_minutes: u32,
    #[serde(default = "default_true")]
    pub(crate) lock_on_hide: bool,
}

impl Default for VaultSecurityPreferences {
    fn default() -> Self {
        Self {
            idle_lock_minutes: DEFAULT_IDLE_LOCK_MINUTES,
            lock_on_hide: true,
        }
    }
}

impl VaultSecurityPreferences {
    pub(crate) fn sanitized(mut self) -> Self {
        self.idle_lock_minutes = normalize_idle_timeout(self.idle_lock_minutes);
        self
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct HudConfig {
    pub(crate) preferences: HudPreferences,
    pub(crate) capsule: CapsuleConfig,
    pub(crate) vault: VaultSecurityPreferences,
    pub(crate) updater: UpdaterPreferences,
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
        .map_err(|error| format!("无法定位应用配置目录（{error}）"))
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn load_hud_config(app: AppHandle) -> Result<HudConfig, String> {
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        HudConfig::load_or_recover(&config_path(&app)?)
    })
    .await
    .map_err(|error| format!("无法读取应用配置（{error}）"))??;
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
    window: tauri::WebviewWindow,
    app: AppHandle,
    preferences: HudPreferences,
) -> Result<HudPreferences, String> {
    crate::desktop::ensure_main_window(&window)?;
    let normalized = preferences.sanitized();
    let to_save = normalized.clone();
    let app_for_save = app.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        HudConfig::update(&config_path(&app_for_save)?, |config| {
            config.preferences = to_save.clone();
            Ok(to_save)
        })
    })
    .await
    .map_err(|error| format!("无法保存偏好设置（{error}）"))??;
    let _ = app.emit("trove:preferences-updated", &saved);
    Ok(saved)
}

#[cfg(target_os = "windows")]
pub(crate) fn persist_capsule_config(
    app: &AppHandle,
    capsule: CapsuleConfig,
) -> Result<(), String> {
    let clean = capsule.sanitized();
    HudConfig::update(&config_path(app)?, |config| {
        config.capsule = clean;
        Ok(())
    })
}

#[cfg(target_os = "windows")]
pub(crate) fn persist_vault_preferences(
    app: &AppHandle,
    vault: VaultSecurityPreferences,
) -> Result<VaultSecurityPreferences, String> {
    let clean = vault.sanitized();
    HudConfig::update(&config_path(app)?, |config| {
        config.vault = clean;
        Ok(clean)
    })
}

#[cfg(target_os = "windows")]
pub(crate) fn persist_updater_preferences(
    app: &AppHandle,
    updater: UpdaterPreferences,
) -> Result<UpdaterPreferences, String> {
    let clean = updater.sanitized();
    HudConfig::update(&config_path(app)?, |config| {
        config.updater = clean.clone();
        Ok(clean)
    })
}

#[cfg(target_os = "windows")]
pub(crate) fn persist_quick_chat_hotkey(app: &AppHandle, enabled: bool) -> Result<(), String> {
    HudConfig::update(&config_path(app)?, |config| {
        config.preferences.quick_chat_hotkey_enabled = enabled;
        Ok(())
    })
}

impl HudConfig {
    #[cfg(test)]
    pub(crate) fn load(path: &Path) -> Result<Self, String> {
        let _lock = CONFIG_LOCK.lock().map_err(|error| error.to_string())?;
        Self::read(path)
    }

    pub(crate) fn load_or_recover(path: &Path) -> Result<ConfigLoadOutcome, String> {
        let _lock = CONFIG_LOCK.lock().map_err(|error| error.to_string())?;
        match fs::read(path) {
            Ok(data) => match serde_json::from_slice::<Self>(&data) {
                Ok(mut config) => {
                    config.preferences = config.preferences.sanitized();
                    config.capsule = config.capsule.sanitized();
                    config.vault = config.vault.sanitized();
                    config.updater = config.updater.sanitized();
                    Ok(ConfigLoadOutcome {
                        config,
                        recovered_backup: None,
                    })
                }
                Err(_) => {
                    let backup_name = Self::backup_corrupt_file(path)
                        .map_err(|error| format!("无法备份损坏的配置（{error}）"))?;
                    let default_config = Self::default();
                    default_config
                        .write(path)
                        .map_err(|error| format!("无法写入恢复后的配置（{error}）"))?;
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
            Err(error) => Err(format!("无法读取应用配置（{error}）")),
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
            .map_err(|error| format!("无法保存应用配置（{error}）"))?;
        Ok(result)
    }

    fn read(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(data) => {
                let mut config: Self = serde_json::from_slice(&data)
                    .map_err(|error| format!("无法解析应用配置（{error}）"))?;
                config.preferences = config.preferences.sanitized();
                config.capsule = config.capsule.sanitized();
                config.vault = config.vault.sanitized();
                config.updater = config.updater.sanitized();
                Ok(config)
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(format!("无法读取应用配置（{error}）")),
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
        crate::shell::atomic_replace_file(&temp, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capsule::EdgeSide;
    use std::time::SystemTime;

    #[test]
    fn migrates_legacy_v1_and_v2_config_gracefully_and_persists_capsule() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let directory =
            std::env::temp_dir().join(format!("trove-prefs-v21-{}-{stamp}", std::process::id()));
        let path = directory.join("hud.json");
        fs::create_dir_all(&directory).unwrap();

        let legacy = serde_json::json!({
            "projects": [
                {"name": "demo", "location": {"kind": "windows", "path": r"D:\demo"}}
            ],
            "edgePills": {
                "news": {"side": "left", "yRatio": 0.2},
                "trending": {"side": "right", "yRatio": 0.4},
                "cloud": {"side": "right", "yRatio": 0.6}
            },
            "preferences": {
                "theme": "jarvis",
                "performanceMode": "eco",
                "hideDesktopIcons": true,
                "trendingPeriod": "weekly",
                "trendingModelId": "  deepseek-main  "
            }
        });
        fs::write(&path, legacy.to_string()).unwrap();

        let loaded = HudConfig::load(&path).unwrap();
        assert_eq!(loaded.preferences.trending_period, TrendingPeriod::Weekly);
        assert_eq!(loaded.preferences.trending_model_id, "deepseek-main");
        assert!(loaded.preferences.quick_chat_hotkey_enabled);
        assert_eq!(loaded.preferences.theme, ThemeId::Ivory);
        assert_eq!(loaded.preferences.font_size, FontSizePreset::Standard);
        assert_eq!(loaded.capsule, CapsuleConfig::default());

        HudConfig::update(&path, |config| {
            config.capsule = CapsuleConfig {
                enabled: false,
                side: EdgeSide::Left,
                y_ratio: 0.25,
            };
            config.preferences.quick_chat_hotkey_enabled = false;
            config.preferences.theme = ThemeId::Espresso;
            config.preferences.font_size = FontSizePreset::Comfortable;
            Ok(())
        })
        .unwrap();

        let reloaded = HudConfig::load(&path).unwrap();
        assert!(!reloaded.capsule.enabled);
        assert_eq!(reloaded.capsule.side, EdgeSide::Left);
        assert!((reloaded.capsule.y_ratio - 0.25).abs() < 1e-9);
        assert!(!reloaded.preferences.quick_chat_hotkey_enabled);
        assert_eq!(reloaded.preferences.trending_period, TrendingPeriod::Weekly);
        assert_eq!(reloaded.preferences.theme, ThemeId::Espresso);
        assert_eq!(reloaded.preferences.font_size, FontSizePreset::Comfortable);

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn falls_back_unknown_theme_and_font_size_without_corrupt_recovery() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "trove-appearance-v21-{}-{stamp}",
            std::process::id()
        ));
        let path = directory.join("hud.json");
        fs::create_dir_all(&directory).unwrap();

        let raw = serde_json::json!({
            "preferences": {
                "theme": "unknown-legacy",
                "fontSize": "giant"
            }
        });
        fs::write(&path, raw.to_string()).unwrap();

        let outcome = HudConfig::load_or_recover(&path).unwrap();
        assert!(outcome.recovered_backup.is_none());
        assert_eq!(outcome.config.preferences.theme, ThemeId::Ivory);
        assert_eq!(
            outcome.config.preferences.font_size,
            FontSizePreset::Standard
        );

        for (theme_str, expected_theme, size_str, expected_size) in [
            ("ivory", ThemeId::Ivory, "compact", FontSizePreset::Compact),
            ("sage", ThemeId::Sage, "standard", FontSizePreset::Standard),
            (
                "espresso",
                ThemeId::Espresso,
                "comfortable",
                FontSizePreset::Comfortable,
            ),
            ("slate", ThemeId::Slate, "large", FontSizePreset::Large),
        ] {
            let sample = serde_json::json!({
                "preferences": {
                    "theme": theme_str,
                    "fontSize": size_str
                }
            });
            fs::write(&path, sample.to_string()).unwrap();
            let loaded = HudConfig::load(&path).unwrap();
            assert_eq!(loaded.preferences.theme, expected_theme);
            assert_eq!(loaded.preferences.font_size, expected_size);
        }

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn recovers_corrupt_config_with_backup_and_retention() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let directory =
            std::env::temp_dir().join(format!("trove-recover-v21-{}-{stamp}", std::process::id()));
        let path = directory.join("hud.json");
        fs::create_dir_all(&directory).unwrap();

        let mut backups = Vec::new();
        for idx in 0..5 {
            let broken = format!("{{broken-{idx}");
            fs::write(&path, broken.as_bytes()).unwrap();
            let outcome = HudConfig::load_or_recover(&path).unwrap();
            assert_eq!(outcome.config, HudConfig::default());
            let backup_name = outcome.recovered_backup.expect("expected corrupt backup");
            assert!(backup_name.starts_with("hud.json.corrupt-"));
            assert!(backup_name.ends_with(".bak"));
            backups.push(backup_name);
        }

        let clean = HudConfig::load_or_recover(&path).unwrap();
        assert!(clean.recovered_backup.is_none());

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

    #[test]
    fn preserves_vault_and_updater_sections_independently_of_preferences() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "trove-vault-updater-cfg-{}-{stamp}",
            std::process::id()
        ));
        let path = directory.join("hud.json");
        fs::create_dir_all(&directory).unwrap();

        // Legacy hud.json without vault or updater must load defaults without recovery.
        let legacy = serde_json::json!({
            "preferences": { "theme": "sage", "fontSize": "standard" }
        });
        fs::write(&path, legacy.to_string()).unwrap();
        let outcome = HudConfig::load_or_recover(&path).unwrap();
        assert!(outcome.recovered_backup.is_none());
        assert_eq!(outcome.config.vault.idle_lock_minutes, 5);
        assert!(outcome.config.vault.lock_on_hide);
        assert!(outcome.config.updater.auto_check);
        assert_eq!(outcome.config.updater.include_prerelease, None);

        // Persist vault & updater, then overwrite preferences: vault & updater must survive intact.
        HudConfig::update(&path, |cfg| {
            cfg.vault = VaultSecurityPreferences {
                idle_lock_minutes: 10,
                lock_on_hide: false,
            };
            cfg.updater.auto_check = false;
            cfg.updater.include_prerelease = Some(true);
            cfg.updater.skipped_version = Some("2.1.0-alpha.3".into());
            Ok(())
        })
        .unwrap();

        HudConfig::update(&path, |cfg| {
            cfg.preferences.theme = ThemeId::Slate;
            Ok(())
        })
        .unwrap();

        let reloaded = HudConfig::load(&path).unwrap();
        assert_eq!(reloaded.preferences.theme, ThemeId::Slate);
        assert_eq!(reloaded.vault.idle_lock_minutes, 10);
        assert!(!reloaded.vault.lock_on_hide);
        assert!(!reloaded.updater.auto_check);
        assert_eq!(reloaded.updater.include_prerelease, Some(true));
        assert_eq!(
            reloaded.updater.skipped_version.as_deref(),
            Some("2.1.0-alpha.3")
        );

        fs::remove_dir_all(directory).unwrap();
    }
}
