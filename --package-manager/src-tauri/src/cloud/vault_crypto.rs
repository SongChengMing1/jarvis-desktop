use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use argon2::{Algorithm, Argon2, Params, Version};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fmt,
    fs::{self, File},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

pub const VAULT_FORMAT: &str = "jarvis-cipher-vault";
pub const VAULT_VERSION: u32 = 1;
pub const VAULT_FILE_NAME: &str = "vault.jcv";
pub const DEFAULT_ARGON2_MEMORY_KIB: u32 = 65_536;
pub const DEFAULT_ARGON2_TIME_COST: u32 = 3;
pub const DEFAULT_ARGON2_PARALLELISM: u32 = 1;
pub const DEFAULT_IDLE_LOCK_MINUTES: u32 = 5;
pub const MAX_ENCRYPTED_SNAPSHOTS: usize = 5;
pub const MAX_VAULT_IMPORT_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_VAULT_ENTRIES: usize = 10_000;

/// Pure-Rust constant-time comparison for 32-byte keys or SHA-256 digests.
pub fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= std::hint::black_box(a[i] ^ b[i]);
    }
    std::hint::black_box(diff) == 0
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultKdfParams {
    pub alg: String,
    pub m_cost_kib: u32,
    pub t_cost: u32,
    pub p_cost: u32,
    pub salt_b64: String,
}

impl VaultKdfParams {
    pub fn default_with_salt(salt: &[u8; 32]) -> Self {
        Self {
            alg: "argon2id".to_owned(),
            m_cost_kib: DEFAULT_ARGON2_MEMORY_KIB,
            t_cost: DEFAULT_ARGON2_TIME_COST,
            p_cost: DEFAULT_ARGON2_PARALLELISM,
            salt_b64: base64_encode(salt),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCipherParams {
    pub alg: String,
    pub nonce_b64: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEnvelope {
    pub format: String,
    pub version: u32,
    pub kdf: VaultKdfParams,
    pub cipher: VaultCipherParams,
    pub ciphertext_b64: String,
}

impl VaultEnvelope {
    pub fn header_aad(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}",
            self.format,
            self.version,
            self.kdf.alg,
            self.kdf.m_cost_kib,
            self.kdf.t_cost,
            self.kdf.p_cost,
            self.kdf.salt_b64,
            self.cipher.alg,
            self.cipher.nonce_b64
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultEntryKind {
    Website,
    ApiKey,
    Server,
    Note,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultCustomField {
    pub label: String,
    pub value: String,
    pub secret: bool,
}

impl fmt::Debug for VaultCustomField {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultCustomField")
            .field("label", &"[REDACTED]")
            .field("value", &"[REDACTED]")
            .field("secret", &self.secret)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntry {
    pub id: String,
    pub kind: VaultEntryKind,
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub contact: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub custom_fields: Vec<VaultCustomField>,
    pub created_at: u64,
    pub updated_at: u64,
}

impl fmt::Debug for VaultEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultEntry")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("title", &"[REDACTED]")
            .field("url", &"[REDACTED]")
            .field("username", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .field("contact", &"[REDACTED]")
            .field("base_url", &"[REDACTED]")
            .field("host", &"[REDACTED]")
            .field("port", &"[REDACTED]")
            .field("notes", &"[REDACTED]")
            .field("tags_count", &self.tags.len())
            .field("favorite", &self.favorite)
            .field("custom_fields_count", &self.custom_fields.len())
            .field("created_at", &self.created_at)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

impl Drop for VaultEntry {
    fn drop(&mut self) {
        self.title.zeroize();
        self.url.zeroize();
        self.username.zeroize();
        self.password.zeroize();
        self.contact.zeroize();
        self.base_url.zeroize();
        self.host.zeroize();
        self.port.zeroize();
        self.notes.zeroize();
        for tag in &mut self.tags {
            tag.zeroize();
        }
        self.tags.clear();
        self.custom_fields.clear();
    }
}

impl VaultEntry {
    pub fn to_summary(&self) -> VaultEntrySummary {
        let subtitle_source = match self.kind {
            VaultEntryKind::Website => {
                if !self.username.trim().is_empty() {
                    self.username.as_str()
                } else if !self.contact.trim().is_empty() {
                    self.contact.as_str()
                } else {
                    self.url.as_str()
                }
            }
            VaultEntryKind::ApiKey => {
                if !self.base_url.trim().is_empty() {
                    self.base_url.as_str()
                } else if !self.username.trim().is_empty() {
                    self.username.as_str()
                } else {
                    "API Key"
                }
            }
            VaultEntryKind::Server => {
                if !self.host.trim().is_empty() {
                    self.host.as_str()
                } else {
                    self.username.as_str()
                }
            }
            VaultEntryKind::Note => "私密备忘",
        };
        VaultEntrySummary {
            id: self.id.clone(),
            kind: self.kind,
            title: self.title.clone(),
            subtitle_masked: if self.kind == VaultEntryKind::Note {
                "私密备忘".to_owned()
            } else {
                mask_hint(subtitle_source)
            },
            tags: self.tags.clone(),
            favorite: self.favorite,
            updated_at: self.updated_at,
        }
    }
}

/// Summary projection returned to the list view. Never contains secret plaintext.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntrySummary {
    pub id: String,
    pub kind: VaultEntryKind,
    pub title: String,
    pub subtitle_masked: String,
    pub tags: Vec<String>,
    pub favorite: bool,
    pub updated_at: u64,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPayload {
    pub schema: u32,
    pub updated_at: u64,
    #[serde(default)]
    pub entries: Vec<VaultEntry>,
    #[serde(default)]
    pub pad: String,
}

impl fmt::Debug for VaultPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultPayload")
            .field("schema", &self.schema)
            .field("updated_at", &self.updated_at)
            .field("entries_count", &self.entries.len())
            .field("pad", &"[REDACTED]")
            .finish()
    }
}

pub fn validate_payload(payload: &VaultPayload) -> Result<(), String> {
    if payload.schema != 1 {
        return Err("不支持的密码库数据架构版本".into());
    }
    if payload.entries.len() > MAX_VAULT_ENTRIES {
        return Err("密码库条目数量超出安全上限".into());
    }
    Ok(())
}

impl VaultPayload {
    pub fn new(now: u64) -> Self {
        Self {
            schema: 1,
            updated_at: now,
            entries: Vec::new(),
            pad: String::new(),
        }
    }
}

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct MasterKey(pub [u8; 32]);

pub struct VaultSession {
    pub key: MasterKey,
    pub kdf: VaultKdfParams,
    pub payload: VaultPayload,
    pub remote_file_id: Option<String>,
    pub remote_modified_time: Option<String>,
    pub offline_only: bool,
    pub conflict_remote_envelope: Option<VaultEnvelope>,
    pub conflict_remote_modified_time: Option<String>,
    pub idle_lock_minutes: u32,
    pub last_activity: Instant,
}

impl VaultSession {
    pub fn lock(&mut self) {
        self.key.zeroize();
        self.payload.entries.clear();
        self.payload.pad.zeroize();
        self.conflict_remote_envelope = None;
        self.conflict_remote_modified_time = None;
    }

    pub fn is_idle_expired(&self) -> bool {
        if self.idle_lock_minutes == 0 {
            return false;
        }
        self.last_activity.elapsed() >= Duration::from_secs(u64::from(self.idle_lock_minutes) * 60)
    }

    pub fn touch(&mut self) {
        self.last_activity = Instant::now();
    }
}

impl Drop for VaultSession {
    fn drop(&mut self) {
        self.lock();
    }
}

pub fn normalize_idle_timeout(minutes: u32) -> u32 {
    match minutes {
        0 | 1 | 3 | 5 | 10 => minutes,
        _ => DEFAULT_IDLE_LOCK_MINUTES,
    }
}

/// Computes exponential backoff cooldown in milliseconds after repeated failed unlock attempts.
pub fn compute_lockout_ms(failed_attempts: u32) -> u64 {
    if failed_attempts < 5 {
        return 0;
    }
    let exp = (failed_attempts - 5).min(4);
    (1_000u64 << exp).min(15_000)
}

struct IdleWatchState {
    deadline: Option<Instant>,
    stopped: bool,
}

/// Zero-CPU `Condvar`-based idle timeout controller for the unlocked vault session.
/// Parks indefinitely when disarmed (locked or `idle_lock_minutes == 0`).
#[derive(Clone)]
pub struct VaultIdleWatchControl {
    inner: Arc<(Mutex<IdleWatchState>, Condvar)>,
}

impl Default for VaultIdleWatchControl {
    fn default() -> Self {
        Self {
            inner: Arc::new((
                Mutex::new(IdleWatchState {
                    deadline: None,
                    stopped: false,
                }),
                Condvar::new(),
            )),
        }
    }
}

impl VaultIdleWatchControl {
    pub fn arm_duration(&self, timeout: Duration) {
        let (lock, cvar) = &*self.inner;
        if let Ok(mut state) = lock.lock() {
            state.deadline = if timeout.is_zero() {
                None
            } else {
                Some(Instant::now() + timeout)
            };
            cvar.notify_all();
        }
    }

    pub fn arm_minutes(&self, minutes: u32) {
        let normalized = normalize_idle_timeout(minutes);
        if normalized == 0 {
            self.disarm();
        } else {
            self.arm_duration(Duration::from_secs(u64::from(normalized) * 60));
        }
    }

    pub fn disarm(&self) {
        let (lock, cvar) = &*self.inner;
        if let Ok(mut state) = lock.lock() {
            state.deadline = None;
            cvar.notify_all();
        }
    }

    pub fn stop(&self) {
        let (lock, cvar) = &*self.inner;
        if let Ok(mut state) = lock.lock() {
            state.stopped = true;
            state.deadline = None;
            cvar.notify_all();
        }
    }
}

pub struct VaultIdleWatcher {
    control: VaultIdleWatchControl,
    worker: Option<JoinHandle<()>>,
}

impl VaultIdleWatcher {
    pub fn start(
        control: VaultIdleWatchControl,
        on_expire: impl Fn() + Send + 'static,
    ) -> std::io::Result<Self> {
        let worker_control = control.clone();
        let worker = thread::Builder::new()
            .name("trove-vault-idle".into())
            .spawn(move || {
                let (lock, cvar) = &*worker_control.inner;
                loop {
                    let should_fire = {
                        let Ok(mut state) = lock.lock() else {
                            break;
                        };
                        loop {
                            if state.stopped {
                                return;
                            }
                            let Some(deadline) = state.deadline else {
                                state = match cvar.wait(state) {
                                    Ok(g) => g,
                                    Err(_) => return,
                                };
                                continue;
                            };
                            let now = Instant::now();
                            if now >= deadline {
                                state.deadline = None;
                                break true;
                            }
                            let wait_for = deadline.saturating_duration_since(now);
                            state = match cvar.wait_timeout(state, wait_for) {
                                Ok((g, _)) => g,
                                Err(_) => return,
                            };
                        }
                    };
                    if should_fire {
                        on_expire();
                    }
                }
            })?;
        Ok(Self {
            control,
            worker: Some(worker),
        })
    }
}

impl Drop for VaultIdleWatcher {
    fn drop(&mut self) {
        self.control.stop();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub fn mask_hint(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "—".to_owned();
    }
    if let Some((local, domain)) = trimmed.split_once('@') {
        let chars: Vec<char> = local.chars().collect();
        let masked_local = if chars.len() <= 1 {
            "*".to_owned()
        } else {
            format!("{}***", chars[0])
        };
        return format!("{masked_local}@{domain}");
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let stripped = trimmed
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        return stripped
            .split('/')
            .next()
            .unwrap_or(stripped)
            .chars()
            .take(36)
            .collect();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 3 {
        return format!("{}**", chars[0]);
    }
    if chars.len() <= 8 {
        return format!("{}***{}", chars[0], chars[chars.len() - 1]);
    }
    let head: String = chars.iter().take(2).collect();
    let tail: String = chars.iter().skip(chars.len() - 3).collect();
    format!("{head}***{tail}")
}

pub fn derive_key(password: &str, kdf: &VaultKdfParams) -> Result<MasterKey, String> {
    if kdf.alg != "argon2id" {
        return Err("不支持的密码库安全格式".into());
    }
    if kdf.m_cost_kib < 4096 || kdf.m_cost_kib > 524_288 {
        return Err("密码库安全参数异常，已拒绝解密".into());
    }
    if kdf.t_cost == 0 || kdf.t_cost > 16 || kdf.p_cost == 0 || kdf.p_cost > 16 {
        return Err("密码库安全参数异常，已拒绝解密".into());
    }
    let salt = base64_decode(&kdf.salt_b64).map_err(|_| "密码库安全校验数据无效")?;
    if salt.len() < 16 || salt.len() > 64 {
        return Err("密码库安全校验数据无效".into());
    }
    let params = Params::new(kdf.m_cost_kib, kdf.t_cost, kdf.p_cost, Some(32))
        .map_err(|_| "密码库加密服务初始化失败")?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = MasterKey([0u8; 32]);
    argon2
        .hash_password_into(password.as_bytes(), &salt, &mut key.0)
        .map_err(|_| "密码库密钥校验失败")?;
    Ok(key)
}

pub fn encrypt_payload(
    key: &MasterKey,
    kdf: &VaultKdfParams,
    payload: &VaultPayload,
    nonce_bytes: [u8; 12],
    pad_hex: String,
) -> Result<VaultEnvelope, String> {
    let mut padded = payload.clone();
    padded.schema = 1;
    padded.pad = pad_hex;
    let plaintext =
        Zeroizing::new(serde_json::to_vec(&padded).map_err(|_| "序列化密码库载荷失败")?);

    let envelope_header = VaultEnvelope {
        format: VAULT_FORMAT.to_owned(),
        version: VAULT_VERSION,
        kdf: kdf.clone(),
        cipher: VaultCipherParams {
            alg: "aes-256-gcm".to_owned(),
            nonce_b64: base64_encode(&nonce_bytes),
        },
        ciphertext_b64: String::new(),
    };
    let aad = envelope_header.header_aad();
    let cipher = Aes256Gcm::new_from_slice(&key.0).map_err(|_| "密码库加密服务初始化失败")?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let encrypted = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext.as_slice(),
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "加密密码库失败")?;

    Ok(VaultEnvelope {
        ciphertext_b64: base64_encode(&encrypted),
        ..envelope_header
    })
}

pub fn decrypt_envelope(
    password: &str,
    envelope: &VaultEnvelope,
) -> Result<(MasterKey, VaultPayload), String> {
    if envelope.format != VAULT_FORMAT || envelope.version != VAULT_VERSION {
        return Err("不是受支持的 Trove 加密密码库格式".into());
    }
    if envelope.cipher.alg != "aes-256-gcm" {
        return Err("不支持的密码库安全格式".into());
    }
    let nonce_bytes =
        base64_decode(&envelope.cipher.nonce_b64).map_err(|_| "密码库安全校验数据无效")?;
    if nonce_bytes.len() != 12 {
        return Err("密码库安全校验数据无效".into());
    }
    let ciphertext = base64_decode(&envelope.ciphertext_b64).map_err(|_| "密码库密文损坏")?;
    let key = derive_key(password, &envelope.kdf)?;
    let cipher = Aes256Gcm::new_from_slice(&key.0).map_err(|_| "密码库加密服务初始化失败")?;
    let aad = envelope.header_aad();
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: &ciphertext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| "主密码错误或密文已被篡改")?,
    );
    let payload: VaultPayload =
        serde_json::from_slice(plaintext.as_slice()).map_err(|_| "密码库内部数据损坏")?;
    validate_payload(&payload)?;
    Ok((key, payload))
}

pub fn rekey_payload(
    new_password: &str,
    payload: &VaultPayload,
    kdf: VaultKdfParams,
    nonce_bytes: [u8; 12],
    pad_hex: String,
) -> Result<(MasterKey, VaultEnvelope), String> {
    if new_password.chars().count() < 6 {
        return Err("主密码长度至少需要 6 个字符".into());
    }
    let key = derive_key(new_password, &kdf)?;
    let envelope = encrypt_payload(&key, &kdf, payload, nonce_bytes, pad_hex)?;
    Ok((key, envelope))
}

pub fn merge_vault_entries(local: &[VaultEntry], remote: &[VaultEntry]) -> Vec<VaultEntry> {
    let mut map: BTreeMap<String, VaultEntry> = BTreeMap::new();
    for item in remote {
        map.insert(item.id.clone(), item.clone());
    }
    for item in local {
        match map.get(&item.id) {
            Some(existing) if existing.updated_at > item.updated_at => {}
            _ => {
                map.insert(item.id.clone(), item.clone());
            }
        }
    }
    let mut merged: Vec<VaultEntry> = map.into_values().collect();
    merged.sort_by(|a, b| {
        b.favorite
            .cmp(&a.favorite)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.title.cmp(&b.title))
    });
    merged
}

pub fn save_encrypted_snapshot(
    dir: &Path,
    envelope_bytes: &[u8],
    timestamp_ms: u128,
    max_keep: usize,
) -> Result<usize, String> {
    fs::create_dir_all(dir).map_err(|_| "无法创建密码库快照目录")?;
    if fs::symlink_metadata(dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("密码库快照目录存在非法符号链接".into());
    }
    let name = format!("vault-{timestamp_ms:020}.jcv.bak");
    let target = dir.join(name);
    let tmp = dir.join(format!(
        "vault-{timestamp_ms:020}-{}.tmp",
        std::process::id()
    ));
    {
        let mut f = File::create(&tmp).map_err(|_| "写入本地加密快照失败")?;
        f.write_all(envelope_bytes)
            .map_err(|_| "写入本地加密快照失败")?;
        f.sync_all().map_err(|_| "同步本地加密快照失败")?;
    }
    if crate::shell::atomic_replace_file(&tmp, &target).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err("保存本地加密快照失败".into());
    }

    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|_| "读取密码库快照目录失败")?
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("vault-") && n.ends_with(".jcv.bak"))
        })
        .collect();
    files.sort();
    while files.len() > max_keep {
        if let Some(oldest) = files.first().cloned() {
            let _ = fs::remove_file(oldest);
            files.remove(0);
        }
    }
    Ok(files.len())
}

#[allow(dead_code)]
pub fn load_latest_snapshot(dir: &Path) -> Result<Option<Vec<u8>>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(list) => list,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("读取密码库快照目录失败".into()),
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("vault-") && n.ends_with(".jcv.bak"))
        })
        .collect();
    files.sort();
    let Some(latest) = files.pop() else {
        return Ok(None);
    };
    fs::read(latest)
        .map(Some)
        .map_err(|_| "读取最新加密快照失败".into())
}

pub fn make_pad_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        out.push(if i + 1 < input.len() {
            TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if i + 2 < input.len() {
            TABLE[(b2 & 0x3f) as usize] as char
        } else {
            '='
        });
        i += 3;
    }
    out
}

pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if !clean.len().is_multiple_of(4) {
        return Err("密码库密文编码无效".into());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let c0 = val(chunk[0]).ok_or("密码库密文编码无效")?;
        let c1 = val(chunk[1]).ok_or("密码库密文编码无效")?;
        out.push((c0 << 2) | (c1 >> 4));
        if chunk[2] != b'=' {
            let c2 = val(chunk[2]).ok_or("密码库密文编码无效")?;
            out.push((c1 << 4) | (c2 >> 2));
            if chunk[3] != b'=' {
                let c3 = val(chunk[3]).ok_or("密码库密文编码无效")?;
                out.push((c2 << 6) | c3);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_kdf(salt_byte: u8) -> VaultKdfParams {
        VaultKdfParams {
            alg: "argon2id".to_owned(),
            m_cost_kib: 4096,
            t_cost: 1,
            p_cost: 1,
            salt_b64: base64_encode(&[salt_byte; 32]),
        }
    }

    fn sample_entry(id: &str, title: &str, password: &str, updated_at: u64) -> VaultEntry {
        VaultEntry {
            id: id.to_owned(),
            kind: VaultEntryKind::Website,
            title: title.to_owned(),
            url: "https://example.com".to_owned(),
            username: "commander@gmail.com".to_owned(),
            password: password.to_owned(),
            contact: String::new(),
            base_url: String::new(),
            host: String::new(),
            port: String::new(),
            notes: "secret memo".to_owned(),
            tags: vec!["work".to_owned()],
            favorite: true,
            custom_fields: vec![VaultCustomField {
                label: "PIN".to_owned(),
                value: "9527".to_owned(),
                secret: true,
            }],
            created_at: 100,
            updated_at,
        }
    }

    #[test]
    fn encrypt_decrypt_roundtrip_and_wrong_password_rejected() {
        let kdf = test_kdf(7);
        let key = derive_key("master-pass-123", &kdf).expect("derive");
        let mut payload = VaultPayload::new(1000);
        payload
            .entries
            .push(sample_entry("e1", "Example", "S3cr3t!Pass", 1000));

        let env =
            encrypt_payload(&key, &kdf, &payload, [3u8; 12], "abcd".repeat(16)).expect("encrypt");
        assert_eq!(env.format, VAULT_FORMAT);
        assert_eq!(env.version, VAULT_VERSION);
        assert!(!env.ciphertext_b64.contains("S3cr3t!Pass"));

        let (_dk, dec) = decrypt_envelope("master-pass-123", &env).expect("decrypt");
        assert_eq!(dec.entries.len(), 1);
        assert_eq!(dec.entries[0].password, "S3cr3t!Pass");

        assert!(decrypt_envelope("wrong-password", &env).is_err());
    }

    #[test]
    fn header_aad_and_ciphertext_tampering_rejected() {
        let kdf = test_kdf(9);
        let key = derive_key("good-pass", &kdf).expect("derive");
        let mut payload = VaultPayload::new(1000);
        payload
            .entries
            .push(sample_entry("e1", "Site", "pw!", 1000));
        let env =
            encrypt_payload(&key, &kdf, &payload, [5u8; 12], "deadbeef".to_owned()).expect("enc");

        let mut tampered_header = env.clone();
        tampered_header.kdf.m_cost_kib = 8192;
        assert!(decrypt_envelope("good-pass", &tampered_header).is_err());

        let mut ct = base64_decode(&env.ciphertext_b64).expect("decode ct");
        ct[0] ^= 0x55;
        let mut tampered_ct = env;
        tampered_ct.ciphertext_b64 = base64_encode(&ct);
        assert!(decrypt_envelope("good-pass", &tampered_ct).is_err());
    }

    #[test]
    fn rekey_changes_salt_nonce_and_password() {
        let kdf1 = test_kdf(1);
        let mut payload = VaultPayload::new(10);
        payload
            .entries
            .push(sample_entry("e1", "API", "sk-123456", 10));
        let kdf2 = test_kdf(2);
        let (_k2, env2) = rekey_payload(
            "new-strong-pass",
            &payload,
            kdf2,
            [8u8; 12],
            "ff00".to_owned(),
        )
        .expect("rekey");
        assert_ne!(kdf1.salt_b64, env2.kdf.salt_b64);
        let (_k, dec) = decrypt_envelope("new-strong-pass", &env2).expect("decrypt new");
        assert_eq!(dec.entries[0].password, "sk-123456");
    }

    #[test]
    fn summary_masks_account_and_omits_secrets() {
        let entry = sample_entry("e1", "Mail", "UltraSecret99!", 200);
        let summary = entry.to_summary();
        let json = serde_json::to_string(&summary).expect("serialize");
        assert!(!json.contains("UltraSecret99!"));
        assert!(!json.contains("9527"));
        assert_eq!(summary.subtitle_masked, "c***@gmail.com");
    }

    #[test]
    fn merge_vault_entries_keeps_unique_and_newest() {
        let local = vec![
            sample_entry("a", "A-local", "pw-new", 200),
            sample_entry("b", "B-only-local", "pw-b", 150),
        ];
        let remote = vec![
            sample_entry("a", "A-remote", "pw-old", 100),
            sample_entry("c", "C-only-remote", "pw-c", 300),
        ];
        let merged = merge_vault_entries(&local, &remote);
        assert_eq!(merged.len(), 3);
        let a = merged.iter().find(|e| e.id == "a").unwrap();
        assert_eq!(a.password, "pw-new");
    }

    #[test]
    fn snapshot_rotation_keeps_latest_five() {
        let dir =
            std::env::temp_dir().join(format!("jarvis-vault-snap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for ts in 1..=7u128 {
            let count = save_encrypted_snapshot(&dir, format!("v{ts}").as_bytes(), ts, 5)
                .expect("save snapshot");
            assert!(count <= 5);
        }
        let latest = load_latest_snapshot(&dir)
            .expect("load latest")
            .expect("exists");
        assert_eq!(latest, b"v7");
        let leftover_tmp: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmp.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn redacted_debug_never_leaks_plaintext_secrets() {
        let entry = sample_entry("e1", "Corp Portal", "UltraSecret99!", 200);
        let entry_dbg = format!("{entry:?}");
        assert!(!entry_dbg.contains("UltraSecret99!"));
        assert!(!entry_dbg.contains("secret memo"));
        assert!(!entry_dbg.contains("commander@gmail.com"));
        assert!(!entry_dbg.contains("9527"));

        let cf_dbg = format!("{:?}", entry.custom_fields[0]);
        assert!(!cf_dbg.contains("9527"));
        assert!(!cf_dbg.contains("PIN"));

        let mut payload = VaultPayload::new(100);
        payload.pad = "deadbeefpad".into();
        payload.entries.push(entry);
        let payload_dbg = format!("{payload:?}");
        assert!(!payload_dbg.contains("UltraSecret99!"));
        assert!(!payload_dbg.contains("deadbeefpad"));
    }

    #[test]
    fn constant_time_eq_idle_timeout_lockout_and_idle_watcher_work() {
        let a = [0x42u8; 32];
        let mut b = [0x42u8; 32];
        assert!(ct_eq_32(&a, &b));
        b[31] ^= 1;
        assert!(!ct_eq_32(&a, &b));

        assert_eq!(DEFAULT_IDLE_LOCK_MINUTES, 5);
        assert_eq!(normalize_idle_timeout(0), 0);
        assert_eq!(normalize_idle_timeout(1), 1);
        assert_eq!(normalize_idle_timeout(3), 3);
        assert_eq!(normalize_idle_timeout(5), 5);
        assert_eq!(normalize_idle_timeout(10), 10);
        assert_eq!(normalize_idle_timeout(99), 5);

        assert_eq!(compute_lockout_ms(0), 0);
        assert_eq!(compute_lockout_ms(4), 0);
        assert_eq!(compute_lockout_ms(5), 1_000);
        assert_eq!(compute_lockout_ms(6), 2_000);
        assert_eq!(compute_lockout_ms(7), 4_000);
        assert_eq!(compute_lockout_ms(8), 8_000);
        assert_eq!(compute_lockout_ms(9), 15_000);
        assert_eq!(compute_lockout_ms(20), 15_000);

        // Validate payload schema and entry cap.
        let mut bad_payload = VaultPayload::new(1);
        bad_payload.schema = 99;
        assert!(validate_payload(&bad_payload).is_err());

        // Idle watcher parks when disarmed and fires once after armed duration elapses.
        let control = VaultIdleWatchControl::default();
        let (tx, rx) = std::sync::mpsc::channel();
        let watcher = VaultIdleWatcher::start(control.clone(), move || {
            let _ = tx.send(());
        })
        .expect("idle watcher starts");

        assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
        control.arm_duration(Duration::from_millis(40));
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_ok());
        // Does not fire again while disarmed.
        assert!(rx.recv_timeout(Duration::from_millis(60)).is_err());
        drop(watcher);
    }

    #[test]
    fn user_facing_crypto_errors_omit_internal_jargon() {
        let mut bad_kdf = test_kdf(1);
        bad_kdf.m_cost_kib = 128;
        let err_mem = derive_key("pass", &bad_kdf).err().unwrap();

        let mut bad_salt = test_kdf(1);
        bad_salt.salt_b64 = "!!!".into();
        let err_salt = derive_key("pass", &bad_salt).err().unwrap();

        let bad_env = VaultEnvelope {
            format: VAULT_FORMAT.into(),
            version: VAULT_VERSION,
            kdf: test_kdf(1),
            cipher: VaultCipherParams {
                alg: "aes-256-gcm".into(),
                nonce_b64: "short".into(),
            },
            ciphertext_b64: String::new(),
        };
        let err_nonce = decrypt_envelope("pass", &bad_env).err().unwrap();
        let err_b64 = base64_decode("abc").unwrap_err();

        for msg in [err_mem, err_salt, err_nonce, err_b64] {
            for term in [
                "Argon2", "AES-256", "KDF", "Salt", "Nonce", "DPAPI", "base64",
            ] {
                assert!(
                    !msg.contains(term),
                    "user-facing error must not expose internal term {term}: {msg}"
                );
            }
        }
    }
}
