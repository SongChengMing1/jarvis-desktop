use std::{
    cmp::Ordering,
    fmt,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering as AtomicOrdering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::diagnostics;

pub(crate) const GITHUB_OWNER: &str = "SongChengMing1";
pub(crate) const GITHUB_REPO: &str = "TROVE";
#[cfg(target_os = "windows")]
const GITHUB_RELEASES_API: &str =
    "https://api.github.com/repos/SongChengMing1/TROVE/releases?per_page=20";
const CACHE_SCHEMA_VERSION: u32 = 2;
const CACHE_FILE_NAME: &str = "updater-cache.json";
pub(crate) const AUTO_CHECK_THROTTLE_SECS: u64 = 21_600; // 6 hours
pub(crate) const MAX_RATE_LIMIT_BACKOFF_SECS: u64 = 7_200; // 2 hours
#[cfg(target_os = "windows")]
const MANUAL_DEBOUNCE_MS: u64 = 3_000;
#[cfg(target_os = "windows")]
const MAX_RELEASE_RESPONSE_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_NOTES_LINES: usize = 14;
const MAX_NOTES_CHARS: usize = 1_200;
const MAX_CACHED_RELEASES: usize = 20;

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PreIdent {
    Numeric(u64),
    AlphaNum(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNum(_)) => Ordering::Less,
            (Self::AlphaNum(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::AlphaNum(a), Self::AlphaNum(b)) => a.as_bytes().cmp(b.as_bytes()),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SemVer {
    pub(crate) major: u64,
    pub(crate) minor: u64,
    pub(crate) patch: u64,
    pub(crate) pre: Vec<PreIdent>,
}

impl SemVer {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return None;
        }
        let stripped = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        if stripped.is_empty() || stripped.starts_with(['v', 'V']) {
            return None;
        }

        // Split build metadata (+...) and validate per SemVer 2.0.0 §10.
        let main_and_pre = if let Some((left, build)) = stripped.split_once('+') {
            if build.is_empty() {
                return None;
            }
            for seg in build.split('.') {
                if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                    return None;
                }
            }
            left
        } else {
            stripped
        };

        let (core, pre_raw) = match main_and_pre.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (main_and_pre, None),
        };

        let mut core_parts = core.split('.');
        let major = parse_no_leading_zero_u64(core_parts.next()?)?;
        let minor = parse_no_leading_zero_u64(core_parts.next()?)?;
        let patch = parse_no_leading_zero_u64(core_parts.next()?)?;
        if core_parts.next().is_some() {
            return None;
        }

        let mut pre = Vec::new();
        if let Some(p) = pre_raw {
            if p.is_empty() {
                return None;
            }
            for seg in p.split('.') {
                if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                    return None;
                }
                if seg.bytes().all(|b| b.is_ascii_digit()) {
                    pre.push(PreIdent::Numeric(parse_no_leading_zero_u64(seg)?));
                } else {
                    pre.push(PreIdent::AlphaNum(seg.to_owned()));
                }
            }
        }

        Some(Self {
            major,
            minor,
            patch,
            pre,
        })
    }

    pub(crate) fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

impl fmt::Display for SemVer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.pre.is_empty() {
            f.write_str("-")?;
            for (idx, ident) in self.pre.iter().enumerate() {
                if idx > 0 {
                    f.write_str(".")?;
                }
                match ident {
                    PreIdent::Numeric(n) => write!(f, "{n}")?,
                    PreIdent::AlphaNum(s) => f.write_str(s)?,
                }
            }
        }
        Ok(())
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(other.pre.iter()) {
                        let ord = a.cmp(b);
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_no_leading_zero_u64(seg: &str) -> Option<u64> {
    if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if seg.len() > 1 && seg.starts_with('0') {
        return None;
    }
    seg.parse::<u64>().ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UpdateCheckState {
    Idle,
    UpToDate,
    UpdateAvailable,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UpdateErrorKind {
    Offline,
    Timeout,
    RateLimited,
    Tls,
    Server,
    Parse,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct UpdaterPreferences {
    #[serde(default = "default_true")]
    pub(crate) auto_check: bool,
    pub(crate) include_prerelease: Option<bool>,
    pub(crate) skipped_version: Option<String>,
    pub(crate) snooze_until_unix: Option<u64>,
}

impl Default for UpdaterPreferences {
    fn default() -> Self {
        Self {
            auto_check: true,
            include_prerelease: None,
            skipped_version: None,
            snooze_until_unix: None,
        }
    }
}

impl UpdaterPreferences {
    pub(crate) fn sanitized(mut self) -> Self {
        self.skipped_version = self
            .skipped_version
            .as_deref()
            .and_then(SemVer::parse)
            .map(|v| v.to_string());
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateReleaseInfo {
    pub(crate) version: String,
    pub(crate) tag_name: String,
    pub(crate) name: String,
    pub(crate) published_at: Option<String>,
    pub(crate) is_prerelease: bool,
    pub(crate) release_url: String,
    pub(crate) notes: Vec<String>,
    pub(crate) notes_truncated: bool,
    pub(crate) installer_asset_name: Option<String>,
    pub(crate) installer_asset_size: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateStatusSnapshot {
    pub(crate) current_version: String,
    pub(crate) effective_include_prerelease: bool,
    pub(crate) preferences: UpdaterPreferences,
    pub(crate) state: UpdateCheckState,
    pub(crate) latest: Option<UpdateReleaseInfo>,
    pub(crate) last_checked_at_unix: Option<u64>,
    pub(crate) from_cache: bool,
    pub(crate) is_skipped: bool,
    pub(crate) is_snoozed: bool,
    pub(crate) should_notify_banner: bool,
    pub(crate) error_kind: Option<UpdateErrorKind>,
    pub(crate) error_message: Option<String>,
    pub(crate) retry_after_seconds: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct UpdaterCache {
    pub(crate) schema_version: u32,
    pub(crate) last_checked_at_unix: Option<u64>,
    pub(crate) etag: Option<String>,
    pub(crate) rate_limit_reset_at_unix: Option<u64>,
    pub(crate) cached_releases: Vec<UpdateReleaseInfo>,
}

impl Default for UpdaterCache {
    fn default() -> Self {
        Self {
            schema_version: CACHE_SCHEMA_VERSION,
            last_checked_at_unix: None,
            etag: None,
            rate_limit_reset_at_unix: None,
            cached_releases: Vec::new(),
        }
    }
}

#[derive(Deserialize)]
struct GithubAsset {
    name: Option<String>,
    size: Option<u64>,
}

#[derive(Deserialize)]
struct GithubReleaseRaw {
    tag_name: Option<String>,
    name: Option<String>,
    html_url: Option<String>,
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

pub(crate) fn validate_github_release_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err("发布页链接无效".into());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err("发布页链接包含非法字符".into());
    }
    if trimmed.contains("..") {
        return Err("发布页链接包含非法路径段".into());
    }
    let url = tauri::Url::parse(trimmed).map_err(|_| "发布页链接格式无效".to_string())?;
    if url.scheme() != "https" {
        return Err("仅允许通过 HTTPS 打开发布页".into());
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err("发布页链接包含非法的凭据或端口".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("发布页链接不允许附带查询参数或锚点".into());
    }
    let Some(host) = url.host_str() else {
        return Err("发布页链接缺少主机名".into());
    };
    if !host.eq_ignore_ascii_case("github.com") {
        return Err("仅允许打开官方 GitHub 发布页".into());
    }
    let segments: Vec<&str> = url
        .path_segments()
        .ok_or_else(|| "发布页链接路径无效".to_string())?
        .collect();
    if segments
        .iter()
        .any(|s| s.is_empty() || *s == "." || *s == "..")
    {
        return Err("发布页链接路径包含非法段".into());
    }
    let valid_path = match segments.as_slice() {
        [owner, repo, "releases"] => *owner == GITHUB_OWNER && *repo == GITHUB_REPO,
        [owner, repo, "releases", "tag", tag] => {
            *owner == GITHUB_OWNER
                && *repo == GITHUB_REPO
                && !tag.is_empty()
                && tag.len() <= 128
                && tag
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
        }
        _ => false,
    };
    if !valid_path {
        return Err("仅允许打开本仓库的官方发布页".into());
    }
    Ok(url.as_str().to_owned())
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn strip_markdown_links(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        // Handle images `![alt](url)` and links `[text](url)`.
        let is_img = chars[i] == '!' && i + 1 < chars.len() && chars[i + 1] == '[';
        let bracket_start = if is_img { i + 1 } else { i };
        if chars[bracket_start] == '['
            && let Some(close_rel) = chars[bracket_start + 1..].iter().position(|&c| c == ']')
        {
            let close_bracket = bracket_start + 1 + close_rel;
            if close_bracket + 1 < chars.len()
                && chars[close_bracket + 1] == '('
                && let Some(close_paren_rel) =
                    chars[close_bracket + 2..].iter().position(|&c| c == ')')
            {
                if !is_img {
                    let label: String = chars[bracket_start + 1..close_bracket].iter().collect();
                    out.push_str(&label);
                }
                i = close_bracket + 2 + close_paren_rel + 1;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

pub(crate) fn sanitize_release_notes(raw: &str) -> (Vec<String>, bool) {
    let mut lines = Vec::new();
    let mut total_chars = 0usize;
    let mut truncated = false;

    for raw_line in raw.lines() {
        let no_ctrl: String = raw_line
            .chars()
            .filter(|&c| !c.is_control() || c == '\t')
            .collect();
        let no_html = strip_html_tags(&no_ctrl);
        let no_links = strip_markdown_links(&no_html);
        let cleaned = no_links
            .trim()
            .trim_start_matches('#')
            .trim_start_matches(['-', '*', '+', '•'])
            .trim()
            .replace('`', "");
        if cleaned.is_empty() {
            continue;
        }
        if lines.len() >= MAX_NOTES_LINES {
            truncated = true;
            break;
        }
        let remaining = MAX_NOTES_CHARS.saturating_sub(total_chars);
        if remaining == 0 {
            truncated = true;
            break;
        }
        let line_chars = cleaned.chars().count();
        if line_chars > remaining {
            let clipped: String = cleaned.chars().take(remaining).collect();
            if !clipped.is_empty() {
                lines.push(clipped);
            }
            truncated = true;
            break;
        }
        total_chars += line_chars;
        lines.push(cleaned);
    }

    if truncated {
        lines.push("……（完整更新日志请前往 GitHub 查看）".into());
    }
    (lines, truncated)
}

fn parse_github_releases_json(raw_bytes: &[u8]) -> Result<Vec<UpdateReleaseInfo>, String> {
    let raw_list: Vec<GithubReleaseRaw> =
        serde_json::from_slice(raw_bytes).map_err(|_| "解析 GitHub 发布列表失败".to_string())?;
    let mut parsed = Vec::new();
    for item in raw_list.into_iter().take(MAX_CACHED_RELEASES) {
        if item.draft {
            continue;
        }
        let Some(tag_name) = item
            .tag_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(ver) = SemVer::parse(tag_name) else {
            continue;
        };
        let Some(raw_url) = item.html_url.as_deref() else {
            continue;
        };
        let Ok(safe_url) = validate_github_release_url(raw_url) else {
            continue;
        };
        let is_prerelease = item.prerelease || ver.is_prerelease();
        let title_raw = item
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(tag_name);
        let name: String = title_raw
            .chars()
            .filter(|c| !c.is_control())
            .take(120)
            .collect();
        let published_at = item
            .published_at
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 40 && !s.chars().any(char::is_control))
            .map(ToOwned::to_owned);
        let (notes, notes_truncated) = sanitize_release_notes(item.body.as_deref().unwrap_or(""));

        let installer = item.assets.iter().find(|asset| {
            asset
                .name
                .as_deref()
                .map(|n| n.to_ascii_lowercase())
                .is_some_and(|lower| lower.ends_with("-setup.exe") || lower.ends_with(".exe"))
        });
        let installer_asset_name = installer
            .and_then(|a| a.name.as_deref())
            .map(|n| n.chars().filter(|c| !c.is_control()).take(128).collect());
        let installer_asset_size = installer.and_then(|a| a.size);

        parsed.push(UpdateReleaseInfo {
            version: ver.to_string(),
            tag_name: tag_name.to_owned(),
            name,
            published_at,
            is_prerelease,
            release_url: safe_url,
            notes,
            notes_truncated,
            installer_asset_name,
            installer_asset_size,
        });
    }
    Ok(parsed)
}

pub(crate) fn effective_include_prerelease(current: &SemVer, prefs: &UpdaterPreferences) -> bool {
    prefs
        .include_prerelease
        .unwrap_or_else(|| current.is_prerelease())
}

pub(crate) fn select_latest_release(
    releases: &[UpdateReleaseInfo],
    allow_prerelease: bool,
) -> Option<UpdateReleaseInfo> {
    let mut best: Option<(SemVer, &UpdateReleaseInfo)> = None;
    for item in releases {
        let Some(ver) = SemVer::parse(&item.version) else {
            continue;
        };
        let is_pre = item.is_prerelease || ver.is_prerelease();
        if !allow_prerelease && is_pre {
            continue;
        }
        if validate_github_release_url(&item.release_url).is_err() {
            continue;
        }
        match &best {
            Some((best_ver, _)) if ver <= *best_ver => {}
            _ => best = Some((ver, item)),
        }
    }
    best.map(|(_, info)| info.clone())
}

pub(crate) fn evaluate_snapshot(
    current_version_str: &str,
    prefs: &UpdaterPreferences,
    cache: &UpdaterCache,
    now_unix: u64,
    from_cache: bool,
    error: Option<(UpdateErrorKind, String, Option<u64>)>,
) -> UpdateStatusSnapshot {
    let clean_prefs = prefs.clone().sanitized();
    let current = SemVer::parse(current_version_str).unwrap_or(SemVer {
        major: 0,
        minor: 0,
        patch: 0,
        pre: Vec::new(),
    });
    let allow_pre = effective_include_prerelease(&current, &clean_prefs);
    let best = select_latest_release(&cache.cached_releases, allow_pre);

    if let Some((kind, msg, retry)) = error {
        return UpdateStatusSnapshot {
            current_version: current.to_string(),
            effective_include_prerelease: allow_pre,
            preferences: clean_prefs,
            state: UpdateCheckState::Error,
            latest: best,
            last_checked_at_unix: cache.last_checked_at_unix,
            from_cache,
            is_skipped: false,
            is_snoozed: false,
            should_notify_banner: false,
            error_kind: Some(kind),
            error_message: Some(msg),
            retry_after_seconds: retry,
        };
    }

    let Some(best_info) = best else {
        let state = if cache.last_checked_at_unix.is_some() {
            UpdateCheckState::UpToDate
        } else {
            UpdateCheckState::Idle
        };
        return UpdateStatusSnapshot {
            current_version: current.to_string(),
            effective_include_prerelease: allow_pre,
            preferences: clean_prefs,
            state,
            latest: None,
            last_checked_at_unix: cache.last_checked_at_unix,
            from_cache,
            is_skipped: false,
            is_snoozed: false,
            should_notify_banner: false,
            error_kind: None,
            error_message: None,
            retry_after_seconds: None,
        };
    };

    let best_ver = SemVer::parse(&best_info.version).unwrap_or_else(|| current.clone());
    if best_ver <= current {
        return UpdateStatusSnapshot {
            current_version: current.to_string(),
            effective_include_prerelease: allow_pre,
            preferences: clean_prefs,
            state: UpdateCheckState::UpToDate,
            latest: Some(best_info),
            last_checked_at_unix: cache.last_checked_at_unix,
            from_cache,
            is_skipped: false,
            is_snoozed: false,
            should_notify_banner: false,
            error_kind: None,
            error_message: None,
            retry_after_seconds: None,
        };
    }

    let is_skipped = clean_prefs
        .skipped_version
        .as_deref()
        .and_then(SemVer::parse)
        .is_some_and(|sv| best_ver <= sv);
    let is_snoozed = clean_prefs
        .snooze_until_unix
        .is_some_and(|until| now_unix < until);
    let should_notify_banner = !is_skipped && !is_snoozed;

    UpdateStatusSnapshot {
        current_version: current.to_string(),
        effective_include_prerelease: allow_pre,
        preferences: clean_prefs,
        state: UpdateCheckState::UpdateAvailable,
        latest: Some(best_info),
        last_checked_at_unix: cache.last_checked_at_unix,
        from_cache,
        is_skipped,
        is_snoozed,
        should_notify_banner,
        error_kind: None,
        error_message: None,
        retry_after_seconds: None,
    }
}

pub(crate) fn should_fetch_remote(cache: &UpdaterCache, manual: bool, now_unix: u64) -> bool {
    if let Some(reset_at) = cache.rate_limit_reset_at_unix
        && now_unix < reset_at
    {
        return false;
    }
    if manual {
        return true;
    }
    match cache.last_checked_at_unix {
        Some(last) => now_unix.saturating_sub(last) >= AUTO_CHECK_THROTTLE_SECS,
        None => true,
    }
}

pub(crate) fn compute_rate_limit_reset_unix(
    now_unix: u64,
    retry_after_secs: Option<u64>,
    header_reset_unix: Option<u64>,
) -> u64 {
    let raw_target = if let Some(after) = retry_after_secs {
        now_unix.saturating_add(after.max(60))
    } else if let Some(reset) = header_reset_unix {
        reset.max(now_unix.saturating_add(60))
    } else {
        now_unix.saturating_add(900)
    };
    raw_target.min(now_unix.saturating_add(MAX_RATE_LIMIT_BACKOFF_SECS))
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

#[cfg(target_os = "windows")]
fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

pub(crate) fn load_cache(path: &Path) -> UpdaterCache {
    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<UpdaterCache>(&bytes) {
            Ok(mut cache) if cache.schema_version == CACHE_SCHEMA_VERSION => {
                cache
                    .cached_releases
                    .retain(|r| validate_github_release_url(&r.release_url).is_ok());
                cache.cached_releases.truncate(MAX_CACHED_RELEASES);
                cache
            }
            _ => UpdaterCache::default(),
        },
        Err(_) => UpdaterCache::default(),
    }
}

pub(crate) fn save_cache(path: &Path, cache: &UpdaterCache) {
    let Ok(bytes) = serde_json::to_vec_pretty(cache) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let write_ok = File::create(&tmp)
        .and_then(|mut f| {
            f.write_all(&bytes)?;
            f.sync_all()
        })
        .is_ok();
    if write_ok {
        if crate::shell::atomic_replace_file(&tmp, path).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    } else {
        let _ = fs::remove_file(&tmp);
    }
}

#[cfg(target_os = "windows")]
fn cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join(CACHE_FILE_NAME))
        .map_err(|_| "无法定位更新缓存目录".to_string())
}

#[derive(Default)]
pub(crate) struct UpdaterState {
    in_flight: Mutex<bool>,
    last_manual_ms: AtomicU64,
}

#[cfg(target_os = "windows")]
struct InFlightGuard<'a>(&'a Mutex<bool>);

#[cfg(target_os = "windows")]
impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut g) = self.0.lock() {
            *g = false;
        }
    }
}

#[cfg(target_os = "windows")]
fn load_updater_prefs(app: &AppHandle) -> UpdaterPreferences {
    crate::hud_config::config_path(app)
        .ok()
        .and_then(|p| crate::hud_config::HudConfig::load_or_recover(&p).ok())
        .map(|outcome| outcome.config.updater)
        .unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn format_rate_limit_msg(retry_secs: u64) -> String {
    let mins = retry_secs.div_ceil(60).max(1);
    format!("更新检查请求过于频繁，请约 {mins} 分钟后再试")
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn get_update_status(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<UpdateStatusSnapshot, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let prefs = load_updater_prefs(&app);
        let cache = cache_path(&app).map(|p| load_cache(&p)).unwrap_or_default();
        Ok(evaluate_snapshot(
            diagnostics::APP_VERSION,
            &prefs,
            &cache,
            now_unix_secs(),
            true,
            None,
        ))
    })
    .await
    .map_err(|_| "读取更新状态任务意外中断".to_string())?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn check_for_updates(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, UpdaterState>,
    manual: bool,
) -> Result<UpdateStatusSnapshot, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<UpdaterState>();
        let prefs = load_updater_prefs(&app);
        let cpath = cache_path(&app)?;
        let mut cache = load_cache(&cpath);
        let now = now_unix_secs();

        // Check active rate-limit backoff first.
        if let Some(reset_at) = cache.rate_limit_reset_at_unix
            && now < reset_at
        {
            let retry_secs = reset_at.saturating_sub(now);
            let err = manual.then(|| {
                (
                    UpdateErrorKind::RateLimited,
                    format_rate_limit_msg(retry_secs),
                    Some(retry_secs),
                )
            });
            return Ok(evaluate_snapshot(
                diagnostics::APP_VERSION,
                &prefs,
                &cache,
                now,
                true,
                err,
            ));
        }

        // Throttle automatic checks within 6 hours.
        if !should_fetch_remote(&cache, manual, now) {
            return Ok(evaluate_snapshot(
                diagnostics::APP_VERSION,
                &prefs,
                &cache,
                now,
                true,
                None,
            ));
        }

        // Manual debounce (3s) + single-flight lock.
        if manual {
            let now_ms = now_unix_ms();
            let prev_ms = state.last_manual_ms.load(AtomicOrdering::Relaxed);
            if prev_ms > 0 && now_ms.saturating_sub(prev_ms) < MANUAL_DEBOUNCE_MS {
                return Ok(evaluate_snapshot(
                    diagnostics::APP_VERSION,
                    &prefs,
                    &cache,
                    now,
                    true,
                    None,
                ));
            }
            state.last_manual_ms.store(now_ms, AtomicOrdering::Relaxed);
        }

        {
            let mut flight = state
                .in_flight
                .lock()
                .map_err(|_| "更新检查状态锁异常".to_string())?;
            if *flight {
                return Ok(evaluate_snapshot(
                    diagnostics::APP_VERSION,
                    &prefs,
                    &cache,
                    now,
                    true,
                    None,
                ));
            }
            *flight = true;
        }
        let _guard = InFlightGuard(&state.in_flight);

        let endpoint = tauri::Url::parse(GITHUB_RELEASES_API)
            .map_err(|_| "更新服务地址配置无效".to_string())?;
        let ua = format!(
            "Trove/{} (+https://github.com/{GITHUB_OWNER}/{GITHUB_REPO})",
            diagnostics::APP_VERSION
        );
        let mut extra_headers: Vec<(&str, &str)> = vec![
            ("Accept", "application/vnd.github+json"),
            ("X-GitHub-Api-Version", "2022-11-28"),
            ("Accept-Encoding", "gzip"),
        ];
        let etag_owned = cache.etag.clone();
        if let Some(ref etag) = etag_owned {
            extra_headers.push(("If-None-Match", etag.as_str()));
        }

        let opts = crate::http::HttpGetOptions {
            user_agent: &ua,
            extra_headers: &extra_headers,
            max_bytes: MAX_RELEASE_RESPONSE_BYTES,
            total_timeout: Duration::from_secs(12),
        };

        match crate::http::get_with_metadata(&endpoint, &opts) {
            Ok(resp) => match resp.status {
                304 => {
                    cache.last_checked_at_unix = Some(now);
                    cache.rate_limit_reset_at_unix = None;
                    if let Some(next_etag) = resp.etag {
                        cache.etag = Some(next_etag);
                    }
                    save_cache(&cpath, &cache);
                    Ok(evaluate_snapshot(
                        diagnostics::APP_VERSION,
                        &prefs,
                        &cache,
                        now,
                        true,
                        None,
                    ))
                }
                200..=299 => match parse_github_releases_json(&resp.body) {
                    Ok(releases) => {
                        cache.cached_releases = releases;
                        cache.last_checked_at_unix = Some(now);
                        cache.rate_limit_reset_at_unix = None;
                        if let Some(next_etag) = resp.etag {
                            cache.etag = Some(next_etag);
                        }
                        save_cache(&cpath, &cache);
                        Ok(evaluate_snapshot(
                            diagnostics::APP_VERSION,
                            &prefs,
                            &cache,
                            now,
                            false,
                            None,
                        ))
                    }
                    Err(err_msg) => {
                        diagnostics::log_warn(
                            "updater",
                            format!("解析远端版本响应失败：{err_msg}"),
                        );
                        let err = manual.then(|| {
                            (
                                UpdateErrorKind::Parse,
                                "更新服务暂时不可用，请稍后重试".into(),
                                None,
                            )
                        });
                        Ok(evaluate_snapshot(
                            diagnostics::APP_VERSION,
                            &prefs,
                            &cache,
                            now,
                            true,
                            err,
                        ))
                    }
                },
                403 | 429
                    if resp.status == 429
                        || resp.rate_limit_remaining == Some(0)
                        || resp.retry_after.is_some() =>
                {
                    let reset_at =
                        compute_rate_limit_reset_unix(now, resp.retry_after, resp.rate_limit_reset);
                    let retry_secs = reset_at.saturating_sub(now);
                    cache.rate_limit_reset_at_unix = Some(reset_at);
                    save_cache(&cpath, &cache);
                    diagnostics::log_warn(
                        "updater",
                        format!(
                            "GitHub API 触发限流（HTTP {}），退避 {retry_secs} 秒",
                            resp.status
                        ),
                    );
                    let err = manual.then(|| {
                        (
                            UpdateErrorKind::RateLimited,
                            format_rate_limit_msg(retry_secs),
                            Some(retry_secs),
                        )
                    });
                    Ok(evaluate_snapshot(
                        diagnostics::APP_VERSION,
                        &prefs,
                        &cache,
                        now,
                        true,
                        err,
                    ))
                }
                status => {
                    diagnostics::log_warn(
                        "updater",
                        format!("更新检查收到异常状态码 HTTP {status}"),
                    );
                    let err = manual.then(|| {
                        (
                            UpdateErrorKind::Server,
                            "更新服务暂时不可用，请稍后重试".into(),
                            None,
                        )
                    });
                    Ok(evaluate_snapshot(
                        diagnostics::APP_VERSION,
                        &prefs,
                        &cache,
                        now,
                        true,
                        err,
                    ))
                }
            },
            Err(http_err) => {
                diagnostics::log_warn("updater", format!("更新检查失败：{}", http_err.message));
                let kind = match http_err.kind {
                    crate::http::HttpGetErrorKind::Offline => UpdateErrorKind::Offline,
                    crate::http::HttpGetErrorKind::Timeout => UpdateErrorKind::Timeout,
                    crate::http::HttpGetErrorKind::Tls => UpdateErrorKind::Tls,
                    crate::http::HttpGetErrorKind::Parse => UpdateErrorKind::Parse,
                };
                let err = manual.then_some((kind, http_err.message, None));
                Ok(evaluate_snapshot(
                    diagnostics::APP_VERSION,
                    &prefs,
                    &cache,
                    now,
                    true,
                    err,
                ))
            }
        }
    })
    .await
    .map_err(|_| "检查更新任务意外中断".to_string())?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn set_update_preferences(
    window: WebviewWindow,
    app: AppHandle,
    auto_check: bool,
    include_prerelease: Option<bool>,
) -> Result<UpdateStatusSnapshot, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut prefs = load_updater_prefs(&app);
        prefs.auto_check = auto_check;
        prefs.include_prerelease = include_prerelease;
        let saved = crate::hud_config::persist_updater_preferences(&app, prefs)?;
        let cache = cache_path(&app).map(|p| load_cache(&p)).unwrap_or_default();
        Ok(evaluate_snapshot(
            diagnostics::APP_VERSION,
            &saved,
            &cache,
            now_unix_secs(),
            true,
            None,
        ))
    })
    .await
    .map_err(|_| "保存更新偏好任务意外中断".to_string())?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn snooze_update(
    window: WebviewWindow,
    app: AppHandle,
    hours: Option<u32>,
) -> Result<UpdateStatusSnapshot, String> {
    crate::desktop::ensure_main_window(&window)?;
    let clamped_hours = hours.unwrap_or(24).clamp(1, 168);
    tauri::async_runtime::spawn_blocking(move || {
        let now = now_unix_secs();
        let mut prefs = load_updater_prefs(&app);
        prefs.snooze_until_unix = Some(now.saturating_add(u64::from(clamped_hours) * 3_600));
        let saved = crate::hud_config::persist_updater_preferences(&app, prefs)?;
        let cache = cache_path(&app).map(|p| load_cache(&p)).unwrap_or_default();
        Ok(evaluate_snapshot(
            diagnostics::APP_VERSION,
            &saved,
            &cache,
            now,
            true,
            None,
        ))
    })
    .await
    .map_err(|_| "设置稍后提醒任务意外中断".to_string())?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn skip_update_version(
    window: WebviewWindow,
    app: AppHandle,
    version: Option<String>,
) -> Result<UpdateStatusSnapshot, String> {
    crate::desktop::ensure_main_window(&window)?;
    let normalized = match version.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => Some(
            SemVer::parse(v)
                .ok_or_else(|| "版本号格式无效".to_string())?
                .to_string(),
        ),
        None => None,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut prefs = load_updater_prefs(&app);
        prefs.skipped_version = normalized;
        let saved = crate::hud_config::persist_updater_preferences(&app, prefs)?;
        let cache = cache_path(&app).map(|p| load_cache(&p)).unwrap_or_default();
        Ok(evaluate_snapshot(
            diagnostics::APP_VERSION,
            &saved,
            &cache,
            now_unix_secs(),
            true,
            None,
        ))
    })
    .await
    .map_err(|_| "设置跳过版本任务意外中断".to_string())?
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn open_release_url(window: WebviewWindow, url: String) -> Result<(), String> {
    crate::desktop::ensure_main_window(&window)?;
    let safe_url = validate_github_release_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let status = crate::shell::open(std::ffi::OsStr::new(&safe_url), None)
            .map_err(|_| "无法调用系统浏览器打开更新页面".to_string())?;
        if status <= 32 {
            return Err("系统未能打开更新页面".into());
        }
        Ok(())
    })
    .await
    .map_err(|_| "打开更新页面任务意外中断".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_release(tag: &str, prerelease: bool) -> UpdateReleaseInfo {
        let ver = SemVer::parse(tag).unwrap();
        UpdateReleaseInfo {
            version: ver.to_string(),
            tag_name: tag.to_owned(),
            name: format!("Release {tag}"),
            published_at: Some("2026-12-26T08:00:00Z".into()),
            is_prerelease: prerelease || ver.is_prerelease(),
            release_url: format!(
                "https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}/releases/tag/{tag}"
            ),
            notes: vec!["Fix bugs".into()],
            notes_truncated: false,
            installer_asset_name: Some("Trove_x64-setup.exe".into()),
            installer_asset_size: Some(12_345_678),
        }
    }

    #[test]
    fn semver_ordering_and_validation_matrix() {
        let chain = [
            "2.0.9",
            "2.1.0-alpha.2",
            "2.1.0-alpha.3",
            "2.1.0-alpha.10",
            "2.1.0-beta.1",
            "2.1.0-beta.2",
            "2.1.0-rc.1",
            "2.1.0",
        ];
        for pair in chain.windows(2) {
            let a = SemVer::parse(pair[0]).unwrap();
            let b = SemVer::parse(pair[1]).unwrap();
            assert!(a < b, "expected {} < {}", pair[0], pair[1]);
        }

        let spec_chain = [
            "1.0.0-1",
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
        ];
        for pair in spec_chain.windows(2) {
            let a = SemVer::parse(pair[0]).unwrap();
            let b = SemVer::parse(pair[1]).unwrap();
            assert!(a < b, "expected {} < {}", pair[0], pair[1]);
        }

        assert_eq!(
            SemVer::parse("v2.1.0+build.1"),
            SemVer::parse("2.1.0+build.2")
        );
        assert_eq!(
            SemVer::parse("V2.1.0-alpha.3").unwrap().to_string(),
            "2.1.0-alpha.3"
        );

        for invalid in [
            "",
            "latest",
            "v2.1",
            "01.2.3",
            "2.1.0-alpha.01",
            "2.1.0-",
            "2.1.0+",
            "vv2.1.0",
            "2.1.0.0",
        ] {
            assert!(
                SemVer::parse(invalid).is_none(),
                "should reject {invalid:?}"
            );
        }
    }

    #[test]
    fn release_filtering_drafts_channels_and_out_of_order_selection() {
        let raw_json = serde_json::json!([
            {
                "tag_name": "v9.9.9",
                "name": "Draft",
                "html_url": "https://github.com/SongChengMing1/TROVE/releases/tag/v9.9.9",
                "draft": true,
                "prerelease": false
            },
            {
                "tag_name": "v2.0.9",
                "name": "Old Patch",
                "html_url": "https://github.com/SongChengMing1/TROVE/releases/tag/v2.0.9",
                "draft": false,
                "prerelease": false
            },
            {
                "tag_name": "v2.1.0-alpha.3",
                "name": "Alpha 3",
                "html_url": "https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0-alpha.3",
                "draft": false,
                "prerelease": false
            },
            {
                "tag_name": "v2.1.0-alpha.2",
                "name": "Alpha 2",
                "html_url": "https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0-alpha.2",
                "draft": false,
                "prerelease": true
            }
        ]);
        let parsed = parse_github_releases_json(raw_json.to_string().as_bytes()).unwrap();
        assert_eq!(parsed.len(), 3);
        // Defensive prerelease detection even when GitHub prerelease flag is false.
        let alpha3 = parsed
            .iter()
            .find(|r| r.version == "2.1.0-alpha.3")
            .unwrap();
        assert!(alpha3.is_prerelease);

        // Current 2.1.0-alpha.2 with auto channel (None) picks 2.1.0-alpha.3.
        let cache = UpdaterCache {
            last_checked_at_unix: Some(1_000),
            cached_releases: parsed.clone(),
            ..Default::default()
        };
        let snap = evaluate_snapshot(
            "2.1.0-alpha.2",
            &UpdaterPreferences::default(),
            &cache,
            1_050,
            true,
            None,
        );
        assert_eq!(snap.state, UpdateCheckState::UpdateAvailable);
        assert!(snap.effective_include_prerelease);
        assert_eq!(snap.latest.as_ref().unwrap().version, "2.1.0-alpha.3");
        assert!(snap.should_notify_banner);

        // Explicitly disabling prerelease ignores alpha.3 and stays UpToDate (only 2.0.9 is stable).
        let stable_only = UpdaterPreferences {
            include_prerelease: Some(false),
            ..Default::default()
        };
        let snap_stable =
            evaluate_snapshot("2.1.0-alpha.2", &stable_only, &cache, 1_050, true, None);
        assert_eq!(snap_stable.state, UpdateCheckState::UpToDate);

        // Stable current version 2.1.0 with auto channel (None) ignores 2.2.0-alpha.1.
        let cache_with_next_pre = UpdaterCache {
            last_checked_at_unix: Some(1_000),
            cached_releases: vec![make_release("v2.2.0-alpha.1", true)],
            ..Default::default()
        };
        let snap_on_stable = evaluate_snapshot(
            "2.1.0",
            &UpdaterPreferences::default(),
            &cache_with_next_pre,
            1_050,
            true,
            None,
        );
        assert!(!snap_on_stable.effective_include_prerelease);
        assert_eq!(snap_on_stable.state, UpdateCheckState::UpToDate);

        // Enabling include_prerelease = Some(true) on stable 2.1.0 surfaces 2.2.0-alpha.1.
        let opt_in = UpdaterPreferences {
            include_prerelease: Some(true),
            ..Default::default()
        };
        let snap_opt_in =
            evaluate_snapshot("2.1.0", &opt_in, &cache_with_next_pre, 1_050, true, None);
        assert_eq!(snap_opt_in.state, UpdateCheckState::UpdateAvailable);
        assert_eq!(snap_opt_in.latest.unwrap().version, "2.2.0-alpha.1");
    }

    #[test]
    fn github_release_url_whitelist_blocks_attacks() {
        assert_eq!(GITHUB_REPO, "TROVE");
        assert_eq!(CACHE_SCHEMA_VERSION, 2);
        assert_eq!(UpdaterCache::default().schema_version, 2);

        assert!(
            validate_github_release_url(
                "https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0-alpha.3"
            )
            .is_ok()
        );
        assert!(
            validate_github_release_url("https://github.com/SongChengMing1/TROVE/releases").is_ok()
        );

        for bad in [
            // Legacy repository name and wrong-case repository name must be rejected.
            "https://github.com/SongChengMing1/jarvis-desktop/releases/tag/v2.1.0-alpha.3",
            "https://github.com/SongChengMing1/jarvis-desktop/releases",
            "https://github.com/SongChengMing1/trove/releases/tag/v2.1.0-alpha.3",
            "https://github.com/SongChengMing1/trove/releases",
            "http://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0",
            "https://github.com.evil.com/SongChengMing1/TROVE/releases/tag/v2.1.0",
            "https://github.com@evil.com/SongChengMing1/TROVE/releases/tag/v2.1.0",
            "https://github.com:8443/SongChengMing1/TROVE/releases/tag/v2.1.0",
            "https://github.com/OtherUser/TROVE/releases/tag/v2.1.0",
            "https://github.com/SongChengMing1/TROVE/releases/tag/../../other",
            "https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0?redirect=evil",
            "https://github.com/SongChengMing1/TROVE/releases/tag/v2.1.0#frag",
            "javascript:alert(1)",
            "file:///C:/Windows/cmd.exe",
        ] {
            assert!(
                validate_github_release_url(bad).is_err(),
                "expected release URL rejection: {bad}"
            );
        }
    }

    #[test]
    fn release_notes_sanitizes_html_links_and_truncates() {
        let mut raw = String::from(
            "## What's New\n- Fixed <script>alert(1)</script> issue\n- See [docs](https://evil.example/phish) and ![px](https://track.example/1.gif)\n",
        );
        for i in 0..20 {
            raw.push_str(&format!("- Bullet item number {i}\n"));
        }
        let (lines, truncated) = sanitize_release_notes(&raw);
        assert!(truncated);
        assert!(lines.len() <= MAX_NOTES_LINES + 1);
        let joined = lines.join("\n");
        assert!(!joined.contains("<script>"));
        assert!(!joined.contains("evil.example"));
        assert!(!joined.contains("track.example"));
        assert!(joined.contains("docs"));
    }

    #[test]
    fn throttle_rate_limit_skip_and_snooze_state_machine() {
        let mut cache = UpdaterCache {
            last_checked_at_unix: Some(10_000),
            cached_releases: vec![make_release("v2.1.0-alpha.3", true)],
            ..Default::default()
        };
        // Within 6h throttle -> auto skips fetch, manual forces fetch.
        assert!(!should_fetch_remote(&cache, false, 10_000 + 3_600));
        assert!(should_fetch_remote(&cache, true, 10_000 + 3_600));
        assert!(should_fetch_remote(
            &cache,
            false,
            10_000 + AUTO_CHECK_THROTTLE_SECS
        ));

        // Rate limit backoff clamps at +7200s.
        let clamped = compute_rate_limit_reset_unix(10_000, Some(99_999), None);
        assert_eq!(clamped, 10_000 + MAX_RATE_LIMIT_BACKOFF_SECS);
        cache.rate_limit_reset_at_unix = Some(clamped);
        assert!(!should_fetch_remote(&cache, true, 10_100));

        // Skipped alpha.3 silences alpha.3, but alpha.4 resumes banner.
        let prefs_skip = UpdaterPreferences {
            skipped_version: Some("2.1.0-alpha.3".into()),
            ..Default::default()
        };
        let snap_skipped =
            evaluate_snapshot("2.1.0-alpha.2", &prefs_skip, &cache, 10_500, true, None);
        assert!(snap_skipped.is_skipped);
        assert!(!snap_skipped.should_notify_banner);

        cache
            .cached_releases
            .push(make_release("v2.1.0-alpha.4", true));
        let snap_newer =
            evaluate_snapshot("2.1.0-alpha.2", &prefs_skip, &cache, 10_500, true, None);
        assert!(!snap_newer.is_skipped);
        assert!(snap_newer.should_notify_banner);

        // Snooze silences until expiry.
        let prefs_snooze = UpdaterPreferences {
            snooze_until_unix: Some(20_000),
            ..Default::default()
        };
        let snap_snoozed =
            evaluate_snapshot("2.1.0-alpha.2", &prefs_snooze, &cache, 19_999, true, None);
        assert!(snap_snoozed.is_snoozed);
        assert!(!snap_snoozed.should_notify_banner);
        let snap_expired =
            evaluate_snapshot("2.1.0-alpha.2", &prefs_snooze, &cache, 20_000, true, None);
        assert!(!snap_expired.is_snoozed);
        assert!(snap_expired.should_notify_banner);
    }
}
