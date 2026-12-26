use super::{
    CloudStatus, CloudWorkspaceFolders, CustomOAuthInput, FOLDER_FILES_NAME, FOLDER_NOTES_NAME,
    FOLDER_VAULT_NAME, OAUTH_CALLBACK_PATH, OAuthClientCredentials, OAuthCredentialSource,
    WORKSPACE_ROOT_NAME, base64url_no_pad, build_google_auth_url,
    clipboard::SecretClipboardManager,
    escape_drive_query_literal, mask_client_id,
    notes_cache::NotesCache,
    oauth_callback_html, parse_oauth_callback_request, percent_encode_query_component,
    pkce_code_challenge, resolve_custom_oauth_input,
    vault_crypto::{
        DEFAULT_IDLE_LOCK_MINUTES, VaultIdleWatchControl, VaultSession, normalize_idle_timeout,
    },
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    ffi::c_void,
    fmt,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State, Url, WebviewWindow};
use windows::{
    Win32::{
        Foundation::{ERROR_CANCELLED, HLOCAL, HWND, LocalFree},
        Networking::WinHttp::*,
        Security::Cryptography::{
            BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom, CRYPT_INTEGER_BLOB,
            CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, CoTaskMemFree},
        UI::Shell::{
            Common::COMDLG_FILTERSPEC, FOS_ALLOWMULTISELECT, FOS_FORCEFILESYSTEM,
            FOS_OVERWRITEPROMPT, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog,
            FileSaveDialog, IFileOpenDialog, IFileSaveDialog, SIGDN_FILESYSPATH,
        },
    },
    core::{PCWSTR, w},
};
use zeroize::{Zeroize, Zeroizing};

const BUILTIN_CLIENT_ID: Option<&str> = option_env!("JARVIS_GOOGLE_OAUTH_CLIENT_ID");
const BUILTIN_CLIENT_SECRET: Option<&str> = option_env!("JARVIS_GOOGLE_OAUTH_CLIENT_SECRET");
const AUTH_FILE_NAME: &str = "cloud-auth.dat";
const OAUTH_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const ALLOWED_GOOGLE_HOSTS: &[&str] = &["oauth2.googleapis.com", "www.googleapis.com"];

pub(crate) struct CloudState {
    pub(crate) auth_lock: Mutex<()>,
    pub(crate) oauth_cancel_gen: Arc<AtomicU64>,
    pub(crate) vault_session: Mutex<Option<VaultSession>>,
    pub(crate) vault_write_lock: Mutex<()>,
    pub(crate) vault_idle_minutes: AtomicU32,
    pub(crate) vault_lock_on_hide: AtomicBool,
    pub(crate) vault_failed_attempts: AtomicU32,
    pub(crate) vault_lockout_until_ms: AtomicU64,
    pub(crate) allowed_files_folders: Mutex<HashSet<String>>,
    pub(crate) clipboard: SecretClipboardManager,
    pub(crate) idle_watch: VaultIdleWatchControl,
}

impl Default for CloudState {
    fn default() -> Self {
        Self {
            auth_lock: Mutex::new(()),
            oauth_cancel_gen: Arc::new(AtomicU64::new(0)),
            vault_session: Mutex::new(None),
            vault_write_lock: Mutex::new(()),
            vault_idle_minutes: AtomicU32::new(DEFAULT_IDLE_LOCK_MINUTES),
            vault_lock_on_hide: AtomicBool::new(true),
            vault_failed_attempts: AtomicU32::new(0),
            vault_lockout_until_ms: AtomicU64::new(0),
            allowed_files_folders: Mutex::new(HashSet::new()),
            clipboard: SecretClipboardManager::default(),
            idle_watch: VaultIdleWatchControl::default(),
        }
    }
}

impl CloudState {
    pub(crate) fn apply_vault_preferences(
        &self,
        prefs: crate::hud_config::VaultSecurityPreferences,
    ) {
        let minutes = normalize_idle_timeout(prefs.idle_lock_minutes);
        self.vault_idle_minutes.store(minutes, Ordering::Relaxed);
        self.vault_lock_on_hide
            .store(prefs.lock_on_hide, Ordering::Relaxed);
    }

    pub(crate) fn reset_allowed_files_folders(&self, files_root_id: Option<&str>) {
        if let Ok(mut guard) = self.allowed_files_folders.lock() {
            guard.clear();
            if let Some(root) = files_root_id
                && !root.is_empty()
            {
                guard.insert(root.to_owned());
            }
        }
    }

    pub(crate) fn ensure_files_root_allowed(&self, files_root_id: &str) {
        if let Ok(mut guard) = self.allowed_files_folders.lock()
            && !files_root_id.is_empty()
        {
            guard.insert(files_root_id.to_owned());
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct PersistedCloudAuth {
    custom_client: Option<OAuthClientCredentials>,
    pub(crate) access_token: Option<String>,
    pub(crate) refresh_token: Option<String>,
    pub(crate) expires_at_unix: Option<u64>,
    pub(crate) account_email: Option<String>,
    pub(crate) account_name: Option<String>,
    pub(crate) workspace: Option<CloudWorkspaceFolders>,
    pub(crate) last_verified_at: Option<u64>,
}

impl fmt::Debug for PersistedCloudAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PersistedCloudAuth")
            .field("custom_client", &self.custom_client)
            .field(
                "access_token",
                &self.access_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("expires_at_unix", &self.expires_at_unix)
            .field("account_email", &self.account_email)
            .field("workspace_ready", &self.workspace.is_some())
            .field("last_verified_at", &self.last_verified_at)
            .finish()
    }
}

impl Drop for PersistedCloudAuth {
    fn drop(&mut self) {
        if let Some(ref mut tok) = self.access_token {
            tok.zeroize();
        }
        if let Some(ref mut tok) = self.refresh_token {
            tok.zeroize();
        }
        self.custom_client = None;
    }
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct UserInfoResponse {
    email: Option<String>,
    name: Option<String>,
}

#[derive(Deserialize)]
struct DriveFileListResponse {
    files: Option<Vec<DriveFileMeta>>,
}

#[derive(Deserialize)]
struct DriveFileMeta {
    id: String,
    #[allow(dead_code)]
    name: Option<String>,
}

pub(crate) struct HttpResponse {
    pub(crate) body: Vec<u8>,
}

struct WinHttpHandle(*mut c_void);

impl WinHttpHandle {
    fn new(raw: *mut c_void) -> Result<Self, String> {
        if raw.is_null() {
            Err("无法建立安全 HTTPS 连接".into())
        } else {
            Ok(Self(raw))
        }
    }
}

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = WinHttpCloseHandle(self.0);
        }
    }
}

pub(crate) fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

pub(crate) fn now_unix_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

fn builtin_client() -> Option<OAuthClientCredentials> {
    let id = BUILTIN_CLIENT_ID.unwrap_or_default().trim();
    let secret = BUILTIN_CLIENT_SECRET.unwrap_or_default().trim();
    if id.is_empty() || secret.is_empty() {
        None
    } else {
        Some(OAuthClientCredentials {
            client_id: id.to_owned(),
            client_secret: secret.to_owned(),
        })
    }
}

fn active_client(
    auth: &PersistedCloudAuth,
) -> Result<(OAuthClientCredentials, OAuthCredentialSource), String> {
    if let Some(custom) = &auth.custom_client {
        return Ok((custom.clone(), OAuthCredentialSource::Custom));
    }
    if let Some(builtin) = builtin_client() {
        return Ok((builtin, OAuthCredentialSource::Builtin));
    }
    Err(
        "尚未配置 Google OAuth 客户端凭据，请展开「高级：使用自定义 OAuth 凭据」导入 credentials.json"
            .into(),
    )
}

pub(crate) fn auth_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(AUTH_FILE_NAME))
        .map_err(|_| "无法定位云匣配置目录".into())
}

pub(crate) fn app_data_cloud_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("cloud-vault"))
        .map_err(|_| "无法定位云匣本地数据目录".into())
}

fn dpapi_transform(bytes: &mut [u8], encrypt: bool) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into().map_err(|_| "云匣凭据数据过大")?,
        pbData: bytes.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(|_| "无法使用当前 Windows 账户加解密云匣凭据，请重新配置或重新连接")?;
        if output.pbData.is_null() {
            return Err("系统安全凭据读取失败，请重新连接".into());
        }
        let data = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        Ok(data)
    }
}

pub(crate) fn read_auth_unlocked(path: &Path) -> Result<PersistedCloudAuth, String> {
    let mut raw = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(PersistedCloudAuth::default()),
        Err(_) => return Err("读取云匣加密凭据失败".into()),
    };
    let decrypted = Zeroizing::new(dpapi_transform(&mut raw, false)?);
    serde_json::from_slice(decrypted.as_slice()).map_err(|_| "云匣凭据文件损坏，请重新连接".into())
}

pub(crate) fn write_auth_unlocked(path: &Path, auth: &PersistedCloudAuth) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建云匣配置目录")?;
    }
    let mut plain = Zeroizing::new(serde_json::to_vec(auth).map_err(|_| "序列化云匣凭据失败")?);
    let encrypted = dpapi_transform(plain.as_mut_slice(), true)?;
    let tmp_path = path.with_extension(format!("dat.{}.tmp", std::process::id()));
    {
        let mut file = File::create(&tmp_path).map_err(|_| "写入云匣临时凭据文件失败")?;
        file.write_all(&encrypted)
            .map_err(|_| "写入云匣临时凭据文件失败")?;
        file.sync_all().map_err(|_| "同步云匣临时凭据文件失败")?;
    }
    if crate::shell::atomic_replace_file(&tmp_path, path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err("更新云匣凭据文件失败".to_owned());
    }
    Ok(())
}

pub(crate) fn build_status(auth: &PersistedCloudAuth) -> CloudStatus {
    let has_builtin = builtin_client().is_some();
    let credential_source = if auth.custom_client.is_some() {
        OAuthCredentialSource::Custom
    } else if has_builtin {
        OAuthCredentialSource::Builtin
    } else {
        OAuthCredentialSource::Unconfigured
    };
    let connected = auth.refresh_token.as_deref().is_some_and(|t| !t.is_empty())
        || auth.access_token.as_deref().is_some_and(|t| !t.is_empty());
    let workspace_ready = auth.workspace.as_ref().is_some_and(|ws| {
        !ws.root_id.is_empty()
            && !ws.files_id.is_empty()
            && !ws.notes_id.is_empty()
            && !ws.vault_id.is_empty()
    });
    CloudStatus {
        connected,
        credential_source,
        has_builtin_oauth: has_builtin,
        custom_client_id_masked: auth
            .custom_client
            .as_ref()
            .map(|c| mask_client_id(&c.client_id)),
        account_email: auth.account_email.clone(),
        account_name: auth.account_name.clone(),
        workspace_ready,
        workspace_name: WORKSPACE_ROOT_NAME.to_owned(),
        folder_names: vec![
            FOLDER_FILES_NAME.to_owned(),
            FOLDER_NOTES_NAME.to_owned(),
            FOLDER_VAULT_NAME.to_owned(),
        ],
        last_verified_at: auth.last_verified_at,
    }
}

pub(crate) fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    let status = unsafe { BCryptGenRandom(None, &mut buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    if status.is_ok() {
        Ok(buf)
    } else {
        Err("系统随机数生成器不可用".into())
    }
}

pub(crate) fn random_array<const N: usize>() -> Result<[u8; N], String> {
    let bytes = random_bytes(N)?;
    bytes
        .try_into()
        .map_err(|_| "系统随机数长度异常".to_owned())
}

fn winhttp_error(error: windows::core::Error) -> String {
    match error.code().0 as u32 & 0xffff {
        12002 => "请求超时，请检查网络或代理设置",
        12007 => "无法解析 Google 服务地址，请检查网络或系统代理",
        12175 => "HTTPS 证书校验失败",
        _ => "Google 服务连接失败或已中断，请检查网络与代理",
    }
    .into()
}

pub(crate) fn google_http_error(status: u32) -> String {
    let reason = match status {
        400 => "请求参数无效或授权码已过期",
        401 => "登录已失效，请重新连接 Google Drive",
        403 => "无权访问或未启用 Google Drive API",
        404 => "未找到对应的云端目录或文件",
        409 => "云端资源发生冲突，请刷新重试",
        429 => "请求过于频繁，请稍后再试",
        300..=399 => "已阻止非预期重定向",
        _ => "Google 服务暂时不可用，请稍后重试",
    };
    format!("{reason}（HTTP {status}）")
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn google_http_exchange_limited(
    method: &str,
    url_str: &str,
    bearer_token: Option<&str>,
    content_type: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout_ms: i32,
    allow_308: bool,
    max_response_bytes: usize,
) -> Result<HttpResponse, String> {
    let endpoint = Url::parse(url_str).map_err(|_| "Google 接口地址无效")?;
    if endpoint.scheme() != "https" {
        return Err("仅允许 HTTPS 连接到 Google 服务".into());
    }
    let host_str = endpoint.host_str().ok_or("缺少目标主机地址")?;
    if !ALLOWED_GOOGLE_HOSTS.contains(&host_str) {
        return Err("已阻止向非授权域名发起请求".into());
    }

    let mut header_text = String::from("Accept: application/json\r\n");
    if let Some(ct) = content_type {
        header_text.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    if let Some(token) = bearer_token {
        header_text.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    for (name, value) in extra_headers {
        header_text.push_str(&format!("{name}: {value}\r\n"));
    }
    let headers: Vec<u16> = header_text.encode_utf16().collect();
    let payload = body.unwrap_or(&[]);
    let length = u32::try_from(payload.len()).map_err(|_| "请求体过大")?;

    let method_wide: Vec<u16> = method.encode_utf16().chain([0]).collect();
    let host: Vec<u16> = host_str.encode_utf16().chain([0]).collect();
    let mut path_and_query = endpoint.path().to_owned();
    if let Some(q) = endpoint.query() {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }
    let path_wide: Vec<u16> = path_and_query.encode_utf16().chain([0]).collect();

    let started = Instant::now();
    let max_duration = Duration::from_millis(timeout_ms.max(5000) as u64 + 10_000);
    let mut buffer = [0u8; 8192];
    let mut response = Vec::new();

    unsafe {
        let session = WinHttpHandle::new(WinHttpOpen(
            w!("JARVIS-CloudVault/1"),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        ))?;
        WinHttpSetTimeouts(
            session.0,
            timeout_ms.min(10_000),
            timeout_ms.min(15_000),
            timeout_ms.min(15_000),
            timeout_ms,
        )
        .map_err(winhttp_error)?;
        let connection = WinHttpHandle::new(WinHttpConnect(
            session.0,
            PCWSTR(host.as_ptr()),
            endpoint.port().unwrap_or(443),
            0,
        ))?;
        let req = WinHttpHandle::new(WinHttpOpenRequest(
            connection.0,
            PCWSTR(method_wide.as_ptr()),
            PCWSTR(path_wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            null(),
            WINHTTP_FLAG_SECURE,
        ))?;
        WinHttpSetOption(
            Some(req.0),
            WINHTTP_OPTION_REDIRECT_POLICY,
            Some(&WINHTTP_OPTION_REDIRECT_POLICY_NEVER.to_ne_bytes()),
        )
        .map_err(winhttp_error)?;
        let optional_ptr = if payload.is_empty() {
            None
        } else {
            Some(payload.as_ptr().cast())
        };
        WinHttpSendRequest(req.0, Some(&headers), optional_ptr, length, length, 0)
            .map_err(winhttp_error)?;
        WinHttpReceiveResponse(req.0, null_mut()).map_err(winhttp_error)?;

        let mut status = 0u32;
        let mut size = size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some((&raw mut status).cast()),
            &mut size,
            null_mut(),
        )
        .map_err(winhttp_error)?;

        loop {
            if started.elapsed() > max_duration {
                return Err("Google 请求超时，请重试".into());
            }
            let mut count = 0u32;
            WinHttpReadData(
                req.0,
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                &mut count,
            )
            .map_err(winhttp_error)?;
            if count == 0 {
                break;
            }
            if response.len() + count as usize > max_response_bytes {
                return Err("Google 响应体过大，已终止读取".into());
            }
            response.extend_from_slice(&buffer[..count as usize]);
        }

        if !((200..300).contains(&status) || (allow_308 && status == 308)) {
            return Err(google_http_error(status));
        }
        Ok(HttpResponse { body: response })
    }
}

pub(crate) fn google_http_request(
    method: &str,
    url_str: &str,
    bearer_token: Option<&str>,
    content_type: Option<&str>,
    body: Option<&[u8]>,
    timeout_ms: i32,
) -> Result<Vec<u8>, String> {
    google_http_exchange_limited(
        method,
        url_str,
        bearer_token,
        content_type,
        &[],
        body,
        timeout_ms,
        false,
        MAX_HTTP_RESPONSE_BYTES,
    )
    .map(|r| r.body)
}

pub(crate) fn google_http_request_limited(
    method: &str,
    url_str: &str,
    bearer_token: Option<&str>,
    content_type: Option<&str>,
    body: Option<&[u8]>,
    timeout_ms: i32,
    max_response_bytes: usize,
) -> Result<Vec<u8>, String> {
    google_http_exchange_limited(
        method,
        url_str,
        bearer_token,
        content_type,
        &[],
        body,
        timeout_ms,
        false,
        max_response_bytes,
    )
    .map(|r| r.body)
}

pub(crate) enum FilePickerFilter {
    Jcv,
    Markdown,
}

pub(crate) fn pick_local_files(
    owner: HWND,
    multi: bool,
    filter: FilePickerFilter,
) -> Result<Vec<PathBuf>, String> {
    crate::shell::with_sta(|| unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let mut opts = dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
        if multi {
            opts |= FOS_ALLOWMULTISELECT;
        }
        dialog.SetOptions(opts)?;
        match filter {
            FilePickerFilter::Jcv => {
                let spec = [COMDLG_FILTERSPEC {
                    pszName: w!("Trove 加密密码库 (*.jcv)"),
                    pszSpec: w!("*.jcv"),
                }];
                let _ = dialog.SetFileTypes(&spec);
                dialog.SetTitle(w!("选择要导入的加密密码库 (.jcv)"))?;
            }
            FilePickerFilter::Markdown => {
                let spec = [COMDLG_FILTERSPEC {
                    pszName: w!("Markdown 文档 (*.md;*.markdown)"),
                    pszSpec: w!("*.md;*.markdown"),
                }];
                let _ = dialog.SetFileTypes(&spec);
                dialog.SetTitle(w!("选择要上传的 Markdown 文档"))?;
            }
        }
        match dialog.Show(Some(owner)) {
            Ok(()) => {
                let results = dialog.GetResults()?;
                let count = results.GetCount()?;
                let mut paths = Vec::with_capacity(count as usize);
                for idx in 0..count {
                    let item = results.GetItemAt(idx)?;
                    let pwstr = item.GetDisplayName(SIGDN_FILESYSPATH)?;
                    let path_str = pwstr.to_string().unwrap_or_default();
                    CoTaskMemFree(Some(pwstr.0.cast()));
                    if !path_str.is_empty() {
                        paths.push(PathBuf::from(path_str));
                    }
                }
                Ok(paths)
            }
            Err(err) if err.code() == ERROR_CANCELLED.to_hresult() => Ok(Vec::new()),
            Err(err) => Err(err),
        }
    })
    .map_err(|_| "无法打开系统文件选择框".to_owned())
}

pub(crate) fn pick_local_folder(owner: HWND, title: &str) -> Result<Option<PathBuf>, String> {
    let wide_title: Vec<u16> = title.encode_utf16().chain([0]).collect();
    crate::shell::with_sta(|| unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let opts = dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_PICKFOLDERS;
        dialog.SetOptions(opts)?;
        let _ = dialog.SetTitle(PCWSTR(wide_title.as_ptr()));
        match dialog.Show(Some(owner)) {
            Ok(()) => {
                let item = dialog.GetResult()?;
                let pwstr = item.GetDisplayName(SIGDN_FILESYSPATH)?;
                let path_str = pwstr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(pwstr.0.cast()));
                if path_str.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(PathBuf::from(path_str)))
                }
            }
            Err(err) if err.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
            Err(err) => Err(err),
        }
    })
    .map_err(|_| "无法打开系统文件夹选择框".to_owned())
}

pub(crate) fn pick_save_path(owner: HWND, default_name: &str) -> Result<Option<PathBuf>, String> {
    let wide_name: Vec<u16> = default_name.encode_utf16().chain([0]).collect();
    crate::shell::with_sta(|| unsafe {
        let dialog: IFileSaveDialog =
            CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_OVERWRITEPROMPT,
        )?;
        dialog.SetTitle(w!("选择保存位置"))?;
        let _ = dialog.SetFileName(PCWSTR(wide_name.as_ptr()));
        match dialog.Show(Some(owner)) {
            Ok(()) => {
                let item = dialog.GetResult()?;
                let pwstr = item.GetDisplayName(SIGDN_FILESYSPATH)?;
                let path_str = pwstr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(pwstr.0.cast()));
                if path_str.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(PathBuf::from(path_str)))
                }
            }
            Err(err) if err.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
            Err(err) => Err(err),
        }
    })
    .map_err(|_| "无法打开系统保存对话框".to_owned())
}

fn exchange_auth_code(
    client: &OAuthClientCredentials,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> Result<TokenResponse, String> {
    let form = format!(
        "code={}&client_id={}&client_secret={}&redirect_uri={}&grant_type=authorization_code&code_verifier={}",
        percent_encode_query_component(code),
        percent_encode_query_component(&client.client_id),
        percent_encode_query_component(&client.client_secret),
        percent_encode_query_component(redirect_uri),
        percent_encode_query_component(code_verifier),
    );
    let body = google_http_request(
        "POST",
        "https://oauth2.googleapis.com/token",
        None,
        Some("application/x-www-form-urlencoded"),
        Some(form.as_bytes()),
        15_000,
    )?;
    serde_json::from_slice(&body).map_err(|_| "解析 Google 授权令牌响应失败".into())
}

fn refresh_access_token(
    client: &OAuthClientCredentials,
    refresh_token: &str,
) -> Result<TokenResponse, String> {
    let form = format!(
        "client_id={}&client_secret={}&refresh_token={}&grant_type=refresh_token",
        percent_encode_query_component(&client.client_id),
        percent_encode_query_component(&client.client_secret),
        percent_encode_query_component(refresh_token),
    );
    let body = google_http_request(
        "POST",
        "https://oauth2.googleapis.com/token",
        None,
        Some("application/x-www-form-urlencoded"),
        Some(form.as_bytes()),
        15_000,
    )?;
    serde_json::from_slice(&body).map_err(|_| "刷新 Google 登录状态失败，请重新连接".into())
}

fn fetch_user_info(access_token: &str) -> Result<UserInfoResponse, String> {
    let body = google_http_request(
        "GET",
        "https://www.googleapis.com/oauth2/v2/userinfo",
        Some(access_token),
        None,
        None,
        12_000,
    )?;
    serde_json::from_slice(&body).map_err(|_| "读取 Google 账号信息失败".into())
}

pub(crate) fn ensure_valid_access_token(auth: &mut PersistedCloudAuth) -> Result<String, String> {
    let now = now_unix_secs();
    if let Some(token) = auth.access_token.as_deref()
        && !token.is_empty()
        && auth.expires_at_unix.unwrap_or(0) > now + 60
    {
        return Ok(token.to_owned());
    }
    let refresh = auth
        .refresh_token
        .clone()
        .filter(|s| !s.is_empty())
        .ok_or("尚未连接 Google Drive，请先完成授权")?;
    let (client, _) = active_client(auth)?;
    let refreshed = refresh_access_token(&client, &refresh)?;
    let expires_at = now + refreshed.expires_in.unwrap_or(3600);
    auth.access_token = Some(refreshed.access_token.clone());
    auth.expires_at_unix = Some(expires_at);
    if let Some(next_refresh) = refreshed.refresh_token
        && !next_refresh.is_empty()
    {
        auth.refresh_token = Some(next_refresh);
    }
    Ok(refreshed.access_token)
}

pub(crate) fn with_valid_token_and_workspace<T>(
    app: &AppHandle,
    state: &CloudState,
    action: impl FnOnce(&str, &CloudWorkspaceFolders) -> Result<T, String> + Send,
) -> Result<T, String> {
    let path = auth_path(app)?;
    let mut snapshot = {
        let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
        read_auth_unlocked(&path)?
    };
    let prev_access_token = snapshot.access_token.clone();
    let prev_refresh_token = snapshot.refresh_token.clone();
    let prev_expires_at = snapshot.expires_at_unix;
    let existing_ws = snapshot.workspace.clone().filter(|ws| {
        !ws.root_id.is_empty()
            && !ws.files_id.is_empty()
            && !ws.notes_id.is_empty()
            && !ws.vault_id.is_empty()
    });
    let had_workspace = existing_ws.is_some();
    let token = ensure_valid_access_token(&mut snapshot)?;
    let ws = match existing_ws {
        Some(existing) => existing,
        None => ensure_workspace_folders(&token)?,
    };
    let token_changed = snapshot.access_token != prev_access_token
        || snapshot.refresh_token != prev_refresh_token
        || snapshot.expires_at_unix != prev_expires_at;
    if token_changed || !had_workspace {
        let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
        let mut current = read_auth_unlocked(&path)?;
        current.access_token = snapshot.access_token.take();
        current.refresh_token = snapshot.refresh_token.take();
        current.expires_at_unix = snapshot.expires_at_unix;
        current.workspace = Some(ws.clone());
        let _ = write_auth_unlocked(&path, &current);
    }
    state.ensure_files_root_allowed(&ws.files_id);
    action(&token, &ws)
}

fn find_drive_folder(
    access_token: &str,
    name: &str,
    parent_id: Option<&str>,
) -> Result<Option<String>, String> {
    let escaped = escape_drive_query_literal(name);
    let mut query = format!(
        "mimeType = 'application/vnd.google-apps.folder' and name = '{escaped}' and trashed = false"
    );
    if let Some(parent) = parent_id {
        let escaped_parent = escape_drive_query_literal(parent);
        query.push_str(&format!(" and '{escaped_parent}' in parents"));
    } else {
        query.push_str(" and 'root' in parents and 'me' in owners");
    }
    let url = format!(
        "https://www.googleapis.com/drive/v3/files?q={}&fields=files(id,name)&pageSize=5&spaces=drive",
        percent_encode_query_component(&query)
    );
    let body = google_http_request("GET", &url, Some(access_token), None, None, 15_000)?;
    let parsed: DriveFileListResponse =
        serde_json::from_slice(&body).map_err(|_| "解析 Google Drive 目录列表失败")?;
    Ok(parsed
        .files
        .and_then(|mut list| list.drain(..).next())
        .map(|f| f.id))
}

pub(crate) fn create_drive_folder_raw(
    access_token: &str,
    name: &str,
    parent_id: Option<&str>,
) -> Result<String, String> {
    let payload = if let Some(parent) = parent_id {
        serde_json::json!({
            "name": name,
            "mimeType": "application/vnd.google-apps.folder",
            "parents": [parent],
        })
    } else {
        serde_json::json!({
            "name": name,
            "mimeType": "application/vnd.google-apps.folder",
        })
    };
    let body_bytes = serde_json::to_vec(&payload).map_err(|_| "构建目录创建请求失败")?;
    let resp = google_http_request(
        "POST",
        "https://www.googleapis.com/drive/v3/files?fields=id,name",
        Some(access_token),
        Some("application/json; charset=utf-8"),
        Some(&body_bytes),
        15_000,
    )?;
    let meta: DriveFileMeta =
        serde_json::from_slice(&resp).map_err(|_| "解析新建云盘目录响应失败")?;
    Ok(meta.id)
}

fn ensure_folder(
    access_token: &str,
    name: &str,
    parent_id: Option<&str>,
) -> Result<String, String> {
    if let Some(existing_id) = find_drive_folder(access_token, name, parent_id)? {
        return Ok(existing_id);
    }
    create_drive_folder_raw(access_token, name, parent_id)
}

pub(crate) fn ensure_workspace_folders(
    access_token: &str,
) -> Result<CloudWorkspaceFolders, String> {
    let root_id = ensure_folder(access_token, WORKSPACE_ROOT_NAME, None)?;
    let files_id = ensure_folder(access_token, FOLDER_FILES_NAME, Some(&root_id))?;
    let notes_id = ensure_folder(access_token, FOLDER_NOTES_NAME, Some(&root_id))?;
    let vault_id = ensure_folder(access_token, FOLDER_VAULT_NAME, Some(&root_id))?;
    Ok(CloudWorkspaceFolders {
        root_name: WORKSPACE_ROOT_NAME.to_owned(),
        root_id,
        files_id,
        notes_id,
        vault_id,
    })
}

fn write_http_response(stream: &mut TcpStream, status_line: &str, html: &str) {
    let bytes = html.as_bytes();
    let header = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n",
        bytes.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(bytes);
    let _ = stream.flush();
}

fn wait_for_oauth_callback(
    listener: TcpListener,
    expected_state: &str,
    cancel_gen: &AtomicU64,
    start_gen: u64,
) -> Result<String, String> {
    listener
        .set_nonblocking(true)
        .map_err(|_| "无法配置本地 OAuth 回调监听")?;
    let deadline = Instant::now() + OAUTH_TIMEOUT;
    let mut buf = [0u8; 4096];

    loop {
        if cancel_gen.load(Ordering::Relaxed) != start_gen {
            return Err("已取消 Google Drive 授权".into());
        }
        if Instant::now() >= deadline {
            return Err("授权等待超时，请重新点击连接 Google Drive".into());
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                let read_len = stream.read(&mut buf).unwrap_or(0);
                if read_len == 0 {
                    continue;
                }
                let raw_req = String::from_utf8_lossy(&buf[..read_len]);
                if let Some(first_line) = raw_req.lines().next()
                    && !first_line.contains(OAUTH_CALLBACK_PATH)
                {
                    write_http_response(&mut stream, "404 Not Found", "");
                    continue;
                }
                match parse_oauth_callback_request(&raw_req, expected_state) {
                    Ok(code) => {
                        let html = oauth_callback_html(
                            true,
                            "授权已收到，你可以关闭此标签页并返回 Trove 云匣。",
                        );
                        write_http_response(&mut stream, "200 OK", &html);
                        return Ok(code);
                    }
                    Err(msg) => {
                        let html = oauth_callback_html(false, &msg);
                        write_http_response(&mut stream, "400 Bad Request", &html);
                        return Err(msg);
                    }
                }
            }
            Err(err) if err.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(120));
            }
            Err(_) => {
                return Err("本地 OAuth 回调监听异常中断".into());
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn cloud_get_status(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
) -> Result<CloudStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CloudState>();
        let path = auth_path(&app)?;
        let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
        let auth = read_auth_unlocked(&path)?;
        Ok(build_status(&auth))
    })
    .await
    .map_err(|_| "读取云匣状态任务意外中断".to_owned())?
}

#[tauri::command]
pub(crate) async fn cloud_save_custom_oauth(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    input: CustomOAuthInput,
) -> Result<CloudStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    let creds = resolve_custom_oauth_input(&input)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CloudState>();
        let path = auth_path(&app)?;
        let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
        let mut auth = read_auth_unlocked(&path)?;
        let client_changed = auth
            .custom_client
            .as_ref()
            .is_none_or(|existing| existing.client_id != creds.client_id);
        auth.custom_client = Some(creds);
        if client_changed {
            auth.access_token = None;
            auth.refresh_token = None;
            auth.expires_at_unix = None;
            auth.account_email = None;
            auth.account_name = None;
            auth.workspace = None;
            auth.last_verified_at = None;
            state.reset_allowed_files_folders(None);
        }
        write_auth_unlocked(&path, &auth)?;
        Ok(build_status(&auth))
    })
    .await
    .map_err(|_| "保存 OAuth 凭据任务意外中断".to_owned())?
}

#[tauri::command]
pub(crate) async fn cloud_clear_custom_oauth(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
) -> Result<CloudStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CloudState>();
        let path = auth_path(&app)?;
        let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
        let mut auth = read_auth_unlocked(&path)?;
        if auth.custom_client.take().is_some() {
            auth.access_token = None;
            auth.refresh_token = None;
            auth.expires_at_unix = None;
            auth.account_email = None;
            auth.account_name = None;
            auth.workspace = None;
            auth.last_verified_at = None;
            state.reset_allowed_files_folders(None);
            write_auth_unlocked(&path, &auth)?;
        }
        Ok(build_status(&auth))
    })
    .await
    .map_err(|_| "清除 OAuth 凭据任务意外中断".to_owned())?
}

#[tauri::command]
pub(crate) fn cloud_cancel_oauth(
    window: WebviewWindow,
    state: State<'_, CloudState>,
) -> Result<(), String> {
    crate::desktop::ensure_main_window(&window)?;
    state.oauth_cancel_gen.fetch_add(1, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub(crate) async fn cloud_connect_google_drive(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
) -> Result<CloudStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CloudState>();
        let path = auth_path(&app)?;
        let client = {
            let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
            let auth = read_auth_unlocked(&path)?;
            active_client(&auth)?.0
        };

        let start_gen = state.oauth_cancel_gen.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel_gen = Arc::clone(&state.oauth_cancel_gen);

        let verifier = base64url_no_pad(&random_bytes(32)?);
        let challenge = pkce_code_challenge(&verifier);
        let oauth_state = base64url_no_pad(&random_bytes(16)?);

        let listener =
            TcpListener::bind("127.0.0.1:0").map_err(|_| "无法启动本地临时 OAuth 回调端口")?;
        let port = listener
            .local_addr()
            .map_err(|_| "无法获取本地 OAuth 回调端口")?
            .port();
        let redirect_uri = format!("http://127.0.0.1:{port}{OAUTH_CALLBACK_PATH}");
        let auth_url =
            build_google_auth_url(&client.client_id, &redirect_uri, &oauth_state, &challenge);

        crate::shell::open(std::ffi::OsStr::new(&auth_url), None)
            .map_err(|_| "无法打开默认浏览器进行 Google 授权")?;

        let code = wait_for_oauth_callback(listener, &oauth_state, &cancel_gen, start_gen)?;
        let tokens = exchange_auth_code(&client, &code, &verifier, &redirect_uri)?;
        let user_info = fetch_user_info(&tokens.access_token).ok();
        let workspace = ensure_workspace_folders(&tokens.access_token)?;

        let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
        let mut auth = read_auth_unlocked(&path)?;
        auth.access_token = Some(tokens.access_token);
        auth.expires_at_unix = Some(now_unix_secs() + tokens.expires_in.unwrap_or(3600));
        if let Some(refresh) = tokens.refresh_token
            && !refresh.is_empty()
        {
            auth.refresh_token = Some(refresh);
        }
        if let Some(info) = user_info {
            auth.account_email = info.email;
            auth.account_name = info.name;
        }
        state.reset_allowed_files_folders(Some(&workspace.files_id));
        auth.workspace = Some(workspace);
        auth.last_verified_at = Some(now_unix_secs());
        write_auth_unlocked(&path, &auth)?;
        Ok(build_status(&auth))
    })
    .await
    .map_err(|_| "OAuth 授权任务意外中断".to_owned())?
}

#[tauri::command]
pub(crate) async fn cloud_disconnect_google_drive(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    clear_synced_note_cache: Option<bool>,
) -> Result<CloudStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    let should_clear_notes = clear_synced_note_cache.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CloudState>();
        super::drive_ops::lock_vault_internal(&app, "disconnect");
        state.reset_allowed_files_folders(None);
        if should_clear_notes && let Ok(dir) = app_data_cloud_dir(&app) {
            let _ = NotesCache::new(dir.join("notes-cache")).remove_synced_only();
        }
        let path = auth_path(&app)?;
        let (token_to_revoke, updated_status) = {
            let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
            let mut auth = read_auth_unlocked(&path)?;
            let token = auth
                .refresh_token
                .clone()
                .or_else(|| auth.access_token.clone());
            auth.access_token = None;
            auth.refresh_token = None;
            auth.expires_at_unix = None;
            auth.account_email = None;
            auth.account_name = None;
            auth.workspace = None;
            auth.last_verified_at = None;
            write_auth_unlocked(&path, &auth)?;
            (token, build_status(&auth))
        };

        if let Some(token) = token_to_revoke
            && !token.is_empty()
        {
            let form = format!("token={}", percent_encode_query_component(&token));
            let _ = google_http_request(
                "POST",
                "https://oauth2.googleapis.com/revoke",
                None,
                Some("application/x-www-form-urlencoded"),
                Some(form.as_bytes()),
                5000,
            );
        }

        Ok(updated_status)
    })
    .await
    .map_err(|_| "断开云端连接任务意外中断".to_owned())?
}

#[tauri::command]
pub(crate) async fn cloud_ensure_workspace(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
) -> Result<CloudStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CloudState>();
        let path = auth_path(&app)?;
        let mut snapshot = {
            let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
            read_auth_unlocked(&path)?
        };

        let token = ensure_valid_access_token(&mut snapshot)?;
        let user_info = fetch_user_info(&token).ok();
        let workspace = ensure_workspace_folders(&token)?;

        let _guard = state.auth_lock.lock().map_err(|_| "云匣状态锁异常")?;
        let mut auth = read_auth_unlocked(&path)?;
        auth.access_token = snapshot.access_token.take();
        auth.refresh_token = snapshot.refresh_token.take();
        auth.expires_at_unix = snapshot.expires_at_unix;
        if let Some(info) = user_info {
            auth.account_email = info.email;
            auth.account_name = info.name;
        }
        state.reset_allowed_files_folders(Some(&workspace.files_id));
        auth.workspace = Some(workspace);
        auth.last_verified_at = Some(now_unix_secs());
        write_auth_unlocked(&path, &auth)?;
        Ok(build_status(&auth))
    })
    .await
    .map_err(|_| "校验云端空间任务中断".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_cloud_auth_debug_redacts_tokens_and_secret() {
        let auth = PersistedCloudAuth {
            custom_client: Some(OAuthClientCredentials {
                client_id: "1234567890-abc.apps.googleusercontent.com".into(),
                client_secret: "GOCSPX-top-secret".into(),
            }),
            access_token: Some("ya29.super_access_token".into()),
            refresh_token: Some("1//0gSuperRefreshToken".into()),
            expires_at_unix: Some(12345),
            account_email: Some("user@example.com".into()),
            account_name: Some("User".into()),
            workspace: None,
            last_verified_at: Some(12345),
        };
        let dbg = format!("{auth:?}");
        assert!(!dbg.contains("GOCSPX-top-secret"));
        assert!(!dbg.contains("ya29.super_access_token"));
        assert!(!dbg.contains("1//0gSuperRefreshToken"));
        assert!(dbg.contains("[REDACTED]"));
    }
}
