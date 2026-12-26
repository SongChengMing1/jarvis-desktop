use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;

pub(crate) const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const LOG_FILE_NAME: &str = "hud.log";
const PREV_LOG_FILE_NAME: &str = "hud.prev.log";
#[cfg(target_os = "windows")]
const MAX_LOG_BYTES: u64 = 512 * 1024;
const MAX_MESSAGE_CHARS: usize = 600;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppDiagnostics {
    pub(crate) version: String,
    pub(crate) os: String,
    pub(crate) arch: String,
    pub(crate) log_dir: Option<String>,
    pub(crate) log_path: Option<String>,
    pub(crate) config_recovery_backup: Option<String>,
    pub(crate) previous_unclean_exit: bool,
}

#[derive(Default)]
struct RuntimeInfo {
    log_dir: Option<PathBuf>,
    log_path: Option<PathBuf>,
    config_recovery_backup: Option<String>,
    previous_unclean_exit: bool,
}

pub(crate) struct FileLogger {
    path: PathBuf,
    max_bytes: u64,
}

impl FileLogger {
    pub(crate) fn new(path: PathBuf, max_bytes: u64) -> Self {
        Self { path, max_bytes }
    }

    pub(crate) fn append_line(
        &self,
        epoch_secs: u64,
        level: &str,
        scope: &str,
        message: &str,
    ) -> io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        self.rotate_if_needed()?;
        let line = format_log_line(epoch_secs, level, scope, message);
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        file.write_all(line.as_bytes())?;
        file.write_all(b"\n")?;
        file.flush()
    }

    fn rotate_if_needed(&self) -> io::Result<()> {
        let Ok(meta) = fs::metadata(&self.path) else {
            return Ok(());
        };
        if meta.len() < self.max_bytes {
            return Ok(());
        }
        let backup = self
            .path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(PREV_LOG_FILE_NAME);
        let _ = fs::remove_file(&backup);
        let _ = fs::rename(&self.path, &backup);
        Ok(())
    }
}

static LOGGER: OnceLock<Mutex<FileLogger>> = OnceLock::new();
static RUNTIME: OnceLock<Mutex<RuntimeInfo>> = OnceLock::new();

fn runtime_state() -> &'static Mutex<RuntimeInfo> {
    RUNTIME.get_or_init(|| Mutex::new(RuntimeInfo::default()))
}

#[cfg(target_os = "windows")]
pub(crate) fn default_windows_log_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|base| base.join("com.scm.jarvis-desktop").join("logs"))
}

#[cfg(target_os = "windows")]
pub(crate) fn init_logging(log_dir: PathBuf) {
    let log_path = log_dir.join(LOG_FILE_NAME);
    if let Ok(mut info) = runtime_state().lock() {
        info.log_dir = Some(log_dir);
        info.log_path = Some(log_path.clone());
    }
    if let Some(logger) = LOGGER.get() {
        if let Ok(mut guard) = logger.lock() {
            guard.path = log_path;
        }
    } else {
        let _ = LOGGER.set(Mutex::new(FileLogger::new(log_path, MAX_LOG_BYTES)));
    }
}

pub(crate) fn record_config_recovery(backup_name: &str) {
    if let Ok(mut info) = runtime_state().lock() {
        info.config_recovery_backup = Some(backup_name.to_string());
    }
}

#[cfg(test)]
pub(crate) fn mark_previous_unclean_exit() {
    if let Ok(mut info) = runtime_state().lock() {
        info.previous_unclean_exit = true;
    }
}

pub(crate) fn snapshot() -> AppDiagnostics {
    let info = runtime_state()
        .lock()
        .ok()
        .map(|guard| {
            (
                guard.log_dir.clone(),
                guard.log_path.clone(),
                guard.config_recovery_backup.clone(),
                guard.previous_unclean_exit,
            )
        })
        .unwrap_or((None, None, None, false));
    AppDiagnostics {
        version: APP_VERSION.to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        log_dir: info.0.map(|path| path.to_string_lossy().into_owned()),
        log_path: info.1.map(|path| path.to_string_lossy().into_owned()),
        config_recovery_backup: info.2,
        previous_unclean_exit: info.3,
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs())
}

pub(crate) fn write_log(level: &str, scope: &str, message: &str) {
    let clean_level = match level.to_ascii_uppercase().as_str() {
        "ERROR" => "ERROR",
        "WARN" | "WARNING" => "WARN",
        _ => "INFO",
    };
    let clean_scope = sanitize_scope(scope);
    let clean_msg = sanitize_log_text(message);
    if clean_level == "ERROR" || clean_level == "WARN" {
        eprintln!("[{clean_scope}] {clean_msg}");
    } else {
        println!("[{clean_scope}] {clean_msg}");
    }
    if let Some(logger) = LOGGER.get()
        && let Ok(guard) = logger.lock()
    {
        let _ = guard.append_line(now_unix_secs(), clean_level, &clean_scope, &clean_msg);
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn log_info(scope: &str, message: impl AsRef<str>) {
    write_log("INFO", scope, message.as_ref());
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn log_warn(scope: &str, message: impl AsRef<str>) {
    write_log("WARN", scope, message.as_ref());
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn log_error(scope: &str, message: impl AsRef<str>) {
    write_log("ERROR", scope, message.as_ref());
}

fn sanitize_scope(scope: &str) -> String {
    let cleaned: String = scope
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
        .take(32)
        .collect();
    if cleaned.is_empty() {
        "hud".into()
    } else {
        cleaned
    }
}

pub(crate) fn sanitize_log_text(input: &str) -> String {
    let single_line: String = input
        .chars()
        .map(|ch| match ch {
            '\r' | '\n' | '\t' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();

    let mut out = String::with_capacity(single_line.len().min(MAX_MESSAGE_CHARS));
    let mut first = true;
    let mut redact_next = false;

    for raw_token in single_line.split_whitespace() {
        if !first {
            out.push(' ');
        }
        first = false;

        if redact_next {
            out.push_str("[REDACTED]");
            redact_next = false;
            continue;
        }

        if raw_token.eq_ignore_ascii_case("bearer") {
            out.push_str("Bearer");
            redact_next = true;
            continue;
        }

        if is_sensitive_key_prefix_token(raw_token) {
            out.push_str(raw_token);
            redact_next = true;
            continue;
        }

        out.push_str(&sanitize_token(raw_token));
    }

    let mut truncated: String = out.chars().take(MAX_MESSAGE_CHARS).collect();
    if out.chars().count() > MAX_MESSAGE_CHARS {
        truncated.push('…');
    }
    truncated
}

fn sanitize_token(token: &str) -> String {
    let lower = token.to_ascii_lowercase();
    if looks_like_secret_prefix(&lower) {
        return "[REDACTED]".into();
    }

    // Mask sensitive query parameters or key=value / key:value pairs.
    if token.contains('?') || token.contains('&') {
        let mut rebuilt = String::with_capacity(token.len());
        let mut rest = token;
        if let Some((head, query)) = token.split_once('?') {
            rebuilt.push_str(head);
            rebuilt.push('?');
            rest = query;
        }
        let mut first = true;
        for part in rest.split('&') {
            if !first {
                rebuilt.push('&');
            }
            first = false;
            if let Some((key, value)) = part.split_once('=')
                && is_sensitive_key(key)
                && !value.is_empty()
            {
                rebuilt.push_str(key);
                rebuilt.push_str("=[REDACTED]");
            } else {
                rebuilt.push_str(part);
            }
        }
        return rebuilt;
    }

    for sep in ['=', ':'] {
        if let Some((key, value)) = token.split_once(sep)
            && is_sensitive_key(key)
            && !value.is_empty()
        {
            return format!("{key}{sep}[REDACTED]");
        }
    }

    token.to_string()
}

fn is_sensitive_key_prefix_token(token: &str) -> bool {
    let trimmed = token.trim();
    if let Some(key) = trimmed
        .strip_suffix(':')
        .or_else(|| trimmed.strip_suffix('='))
    {
        return is_sensitive_key(key);
    }
    false
}

fn looks_like_secret_prefix(lower: &str) -> bool {
    let trimmed = lower.trim_matches(|ch: char| {
        matches!(
            ch,
            '"' | '\'' | ',' | ';' | ')' | '(' | '{' | '}' | '[' | ']'
        )
    });
    (trimmed.starts_with("sk-") && trimmed.len() >= 12)
        || (trimmed.starts_with("sk_live_") && trimmed.len() >= 12)
        || (trimmed.starts_with("sk_test_") && trimmed.len() >= 12)
        || (trimmed.starts_with("gocspx-") && trimmed.len() >= 12)
        || (trimmed.starts_with("aiza") && trimmed.len() >= 16)
        || (trimmed.starts_with("ya29.") && trimmed.len() >= 16)
        || (trimmed.starts_with("1//") && trimmed.len() >= 12)
        || (trimmed.starts_with("eyj") && trimmed.len() >= 16)
        || (trimmed.starts_with("ghp_") && trimmed.len() >= 16)
        || (trimmed.starts_with("gho_") && trimmed.len() >= 16)
        || (trimmed.starts_with("ghu_") && trimmed.len() >= 16)
        || (trimmed.starts_with("github_pat_") && trimmed.len() >= 20)
        || (trimmed.starts_with("glpat-") && trimmed.len() >= 16)
        || (trimmed.starts_with("xoxb-") && trimmed.len() >= 16)
        || (trimmed.starts_with("xoxp-") && trimmed.len() >= 16)
        || (trimmed.starts_with("akia") && trimmed.len() >= 16)
}

fn is_sensitive_key(raw_key: &str) -> bool {
    let key = raw_key
        .trim_matches(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_' && ch != '-')
        .to_ascii_lowercase();
    matches!(
        key.as_str(),
        "api_key"
            | "apikey"
            | "api-key"
            | "x-api-key"
            | "token"
            | "access_token"
            | "accesstoken"
            | "access-token"
            | "refresh_token"
            | "refreshtoken"
            | "refresh-token"
            | "id_token"
            | "idtoken"
            | "client_secret"
            | "clientsecret"
            | "client-secret"
            | "secret"
            | "secret_key"
            | "secretkey"
            | "private_key"
            | "privatekey"
            | "passphrase"
            | "password"
            | "passwd"
            | "master_password"
            | "masterpassword"
            | "master-password"
            | "current_password"
            | "currentpassword"
            | "new_password"
            | "newpassword"
            | "authorization"
            | "code"
    )
}

pub(crate) fn format_log_line(epoch_secs: u64, level: &str, scope: &str, message: &str) -> String {
    let ts = format_utc_timestamp(epoch_secs);
    format!("[{ts}] [{level}] [{scope}] {message}")
}

pub(crate) fn format_utc_timestamp(epoch_secs: u64) -> String {
    let days = (epoch_secs / 86_400) as i64;
    let secs_of_day = epoch_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) fn get_app_diagnostics(window: tauri::WebviewWindow) -> Result<AppDiagnostics, String> {
    crate::desktop::ensure_main_window(&window)?;
    Ok(snapshot())
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) fn log_frontend_event(level: String, scope: String, message: String) {
    let prefixed_scope = format!("ui.{}", sanitize_scope(&scope));
    write_log(&level, &prefixed_scope, &message);
}

#[cfg(target_os = "windows")]
pub(crate) async fn open_logs_dir_internal() -> Result<(), String> {
    let dir = runtime_state()
        .lock()
        .ok()
        .and_then(|guard| guard.log_dir.clone())
        .or_else(default_windows_log_dir)
        .ok_or_else(|| "无法定位诊断日志目录".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        fs::create_dir_all(&dir).map_err(|_| "无法创建日志目录".to_string())?;
        let status = crate::shell::open(dir.as_os_str(), None)
            .map_err(|_| "无法打开日志目录".to_string())?;
        if status <= 32 {
            return Err("系统未能打开日志目录".into());
        }
        Ok(())
    })
    .await
    .map_err(|_| "无法打开日志目录".to_string())?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn open_logs_dir(window: tauri::WebviewWindow) -> Result<(), String> {
    crate::desktop::ensure_main_window(&window)?;
    open_logs_dir_internal().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_utc_timestamp_accurately() {
        assert_eq!(format_utc_timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_timestamp(1_709_164_800), "2024-02-29T00:00:00Z");
        assert_eq!(format_utc_timestamp(1_797_849_600), "2026-12-21T10:40:00Z");
    }

    #[test]
    fn sanitizes_secrets_and_newlines() {
        let raw = "auth failed\nBearer eyJhbGciOiJIUzI1NiJ9 sk-1234567890abcdef \
                   GOCSPX-abcdef123456 https://cb.local/?code=xyz123&state=ok \
                   api_key=mysecret password:topsecret";
        let clean = sanitize_log_text(raw);
        assert!(!clean.contains('\n'));
        assert!(!clean.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!clean.contains("sk-1234567890abcdef"));
        assert!(!clean.contains("GOCSPX-abcdef123456"));
        assert!(!clean.contains("xyz123"));
        assert!(!clean.contains("mysecret"));
        assert!(!clean.contains("topsecret"));
        assert!(clean.contains("Bearer [REDACTED]"));
        assert!(clean.contains("state=ok"));
        assert!(clean.contains("code=[REDACTED]"));
        assert!(clean.contains("api_key=[REDACTED]"));
        assert!(clean.contains("password:[REDACTED]"));
    }

    #[test]
    fn sanitizes_json_spaced_keys_camel_case_and_extended_token_prefixes() {
        let raw = r#"{"password": "MySecret123", "masterPassword": "topsecret"} refreshToken: 1//0gRefreshTokenExample123456 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig sk_live_1234567890abcdef gho_1234567890abcdef glpat-1234567890abcdef xoxb-1234567890abcdef AKIA1234567890ABCDEF"#;
        let clean = sanitize_log_text(raw);
        for leaked in [
            "MySecret123",
            "topsecret",
            "0gRefreshTokenExample123456",
            "eyJhbGciOiJIUzI1NiJ9",
            "sk_live_1234567890abcdef",
            "gho_1234567890abcdef",
            "glpat-1234567890abcdef",
            "xoxb-1234567890abcdef",
            "AKIA1234567890ABCDEF",
        ] {
            assert!(
                !clean.contains(leaked),
                "secret leaked in log: {leaked} -> {clean}"
            );
        }
        assert!(clean.contains("[REDACTED]"));
    }

    #[test]
    fn rotates_log_file_when_exceeding_limit() {
        let stamp = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("jarvis-log-{}-{stamp}", std::process::id()));
        let log_path = dir.join(LOG_FILE_NAME);
        let prev_path = dir.join(PREV_LOG_FILE_NAME);
        let logger = FileLogger::new(log_path.clone(), 120);

        logger
            .append_line(1_797_849_600, "INFO", "desktop", &"a".repeat(90))
            .unwrap();
        assert!(log_path.exists());
        assert!(!prev_path.exists());

        logger
            .append_line(1_797_849_601, "WARN", "desktop", "second-entry")
            .unwrap();
        assert!(prev_path.exists());
        let prev_content = fs::read_to_string(&prev_path).unwrap();
        let curr_content = fs::read_to_string(&log_path).unwrap();
        assert!(prev_content.contains("aaaaaaaaaa"));
        assert!(curr_content.contains("second-entry"));
        assert!(!curr_content.contains("aaaaaaaaaa"));

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn tracks_runtime_recovery_and_unclean_exit_flags() {
        record_config_recovery("hud.json.corrupt-42.bak");
        mark_previous_unclean_exit();
        let snap = snapshot();
        assert_eq!(snap.version, APP_VERSION);
        assert_eq!(
            snap.config_recovery_backup.as_deref(),
            Some("hud.json.corrupt-42.bak")
        );
        assert!(snap.previous_unclean_exit);
    }
}
